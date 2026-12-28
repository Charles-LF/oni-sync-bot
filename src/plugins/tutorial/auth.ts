import { randomBytes } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { promises as fs } from "node:fs";
import { dirname } from "node:path";
import type { Context } from "koishi";
import { logger } from "../../utils/tools";

/**
 * 教程编辑器的登录态：设备码登录 + 30 天 session。
 *
 * 设备码流程：
 * 1. 浏览器打开 `/tutorial/login`，服务端生成一次性的 8 位登录码（如 ABCD-EFGH），
 *    并把当前浏览器绑定到 `browserId`（HttpOnly cookie）；
 * 2. 用户把页面上的「确认登录 ABCD-EFGH」发到 QQ，机器人用消息发送者的 userId
 *    调用 approveLoginCode() 确认登录码；
 * 3. 只有生成登录码的那个浏览器轮询 claimLoginCode() 才能取到 userId 并换取 session；
 * 4. 登录码 10 分钟有效、只能确认一次、领取一次后立即删除。
 *
 * session 为 32 字节随机 token，默认 30 天有效；状态可落盘到 `.auth.json`。
 */

export const LOGIN_CODE_TTL_MS = 10 * 60 * 1000;
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const SESSION_COOKIE = "oni_tutorial_session";
export const LOGIN_BROWSER_COOKIE = "oni_tutorial_login";
export const LOGIN_BROWSER_TTL_MS = 15 * 60 * 1000;
export const CLEANUP_INTERVAL_MS = 10 * 60 * 1000;

const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const CODE_LENGTH = 8;
const BROWSER_ID_RE = /^[a-f0-9]{16,64}$/;

export interface LoginCodeRecord {
  /** 归一化后的 8 位大写登录码（无连字符） */
  code: string;
  browserId: string;
  expiresAt: number;
  /** 已确认时记录 QQ 发送者的 userId / 昵称 */
  userId?: string;
  displayName?: string;
  approvedAt?: number;
  /** 确认指令是在哪个群发送的（用于判断 Wiki 编辑群成员身份） */
  channelId?: string;
  platform?: string;
}

export interface SessionRecord {
  userId: string;
  displayName?: string;
  expiresAt: number;
  /** 确认登录时所在的群（仅群聊记录；供工单网页判断 Wiki 组） */
  channelId?: string;
  platform?: string;
}

export interface LoginApprovalContext {
  channelId?: string;
  platform?: string;
  isDirect?: boolean;
}

export type LoginApproveResult = "ok" | "used" | "expired" | "not-found";

export type LoginClaimResult =
  | { status: "pending" }
  | { status: "confirmed"; record: LoginCodeRecord }
  | { status: "wrong-browser" }
  | { status: "expired" }
  | { status: "not-found" };

interface PersistedState {
  logins?: Record<string, LoginCodeRecord>;
  sessions?: Record<string, SessionRecord>;
}

/** 归一化用户输入的登录码：忽略大小写、空格、连字符 */
export function normalizeLoginCode(input: unknown): string {
  const raw = String(input ?? "")
    .trim()
    .toUpperCase()
    .replace(/[\s-]+/g, "");
  if (raw.length !== CODE_LENGTH) return "";
  for (const ch of raw) {
    if (!CODE_ALPHABET.includes(ch)) return "";
  }
  return raw;
}

/** 展示用格式：ABCD-EFGH */
export function formatLoginCode(codeInput: unknown): string {
  const code = normalizeLoginCode(codeInput);
  if (!code) return String(codeInput ?? "");
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

function normalizeDisplayName(value: unknown): string {
  if (typeof value !== "string") return "";
  const text = value.replace(/\s+/g, " ").trim();
  return text.length > 40 ? text.slice(0, 40) : text;
}

export class TutorialAuth {
  private readonly logins = new Map<string, LoginCodeRecord>();
  private readonly sessions = new Map<string, SessionRecord>();
  private persistTimer: ReturnType<typeof setTimeout> | undefined;
  private persistChain: Promise<void> = Promise.resolve();
  private disposed = false;

  constructor(private readonly stateFile?: string) {
    if (stateFile) this.loadSync();
  }

  /**
   * 生成一个新的设备登录码。
   * 传入已有的合法 browserId 则继续绑定同一浏览器，否则生成新的。
   * 同一浏览器未确认的旧码会被清掉，避免 Map 越积越多。
   */
  createLoginCode(existingBrowserId?: string): {
    code: string;
    displayCode: string;
    browserId: string;
    expiresAt: number;
  } {
    const now = Date.now();
    this.prune(now);
    const browserId =
      typeof existingBrowserId === "string" &&
      BROWSER_ID_RE.test(existingBrowserId)
        ? existingBrowserId
        : randomBytes(16).toString("hex");

    for (const [key, record] of this.logins) {
      if (record.browserId === browserId && !record.userId) {
        this.logins.delete(key);
      }
    }

    let code = "";
    for (let attempt = 0; attempt < 40; attempt++) {
      const bytes = randomBytes(CODE_LENGTH);
      let candidate = "";
      for (let i = 0; i < CODE_LENGTH; i++) {
        candidate += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
      }
      if (!this.logins.has(candidate)) {
        code = candidate;
        break;
      }
    }
    if (!code) throw new Error("无法生成登录码，请重试");

    const expiresAt = now + LOGIN_CODE_TTL_MS;
    this.logins.set(code, { code, browserId, expiresAt });
    this.schedulePersist();
    return {
      code,
      displayCode: formatLoginCode(code),
      browserId,
      expiresAt,
    };
  }

  /**
   * QQ 确认登录：把发送确认指令的 userId（及昵称）绑定到登录码。
   * 第一个确认的 QQ 账号生效；之后同一登录码不能再被确认。
   */
  approveLoginCode(
    codeInput: unknown,
    userId: unknown,
    displayName?: string,
    context?: LoginApprovalContext,
  ): LoginApproveResult {
    const code = normalizeLoginCode(codeInput);
    const owner = String(userId ?? "").trim();
    if (!code || !owner) return "not-found";
    const record = this.logins.get(code);
    if (!record) return "not-found";
    if (record.expiresAt <= Date.now()) {
      this.logins.delete(code);
      this.schedulePersist();
      return "expired";
    }
    if (record.userId) return "used";
    record.userId = owner;
    const name = normalizeDisplayName(displayName);
    if (name) record.displayName = name;
    if (context && !context.isDirect) {
      const channelId = String(context.channelId ?? "").trim();
      if (channelId) {
        record.channelId = channelId;
        const platform = String(context.platform ?? "").trim();
        if (platform) record.platform = platform;
      }
    }
    record.approvedAt = Date.now();
    this.schedulePersist();
    return "ok";
  }

  /**
   * 浏览器领取登录结果：
   * - 必须带生成登录码时的同一浏览器 cookie；
   * - 已确认时删除登录码并返回 userId（一次性）；
   * - 未确认返回 pending，其它浏览器返回 wrong-browser。
   */
  claimLoginCode(codeInput: unknown, browserId?: string): LoginClaimResult {
    const code = normalizeLoginCode(codeInput);
    if (!code) return { status: "not-found" };
    const record = this.logins.get(code);
    if (!record) return { status: "not-found" };
    if (record.expiresAt <= Date.now()) {
      this.logins.delete(code);
      this.schedulePersist();
      return { status: "expired" };
    }
    if (
      typeof browserId !== "string" ||
      !browserId ||
      browserId !== record.browserId
    ) {
      return { status: "wrong-browser" };
    }
    if (!record.userId) return { status: "pending" };
    this.logins.delete(code);
    this.schedulePersist();
    return { status: "confirmed", record };
  }

  createSession(
    userId: string,
    displayName?: string,
    context?: { channelId?: string; platform?: string },
  ): { token: string; expiresAt: number } {
    const owner = String(userId ?? "").trim();
    if (!owner) throw new Error("缺少用户 ID");
    const now = Date.now();
    this.prune(now);

    const token = randomBytes(32).toString("hex");
    const expiresAt = now + SESSION_TTL_MS;
    const name = normalizeDisplayName(displayName);
    const channelId = String(context?.channelId ?? "").trim();
    const platform = String(context?.platform ?? "").trim();
    this.sessions.set(token, {
      userId: owner,
      ...(name ? { displayName: name } : {}),
      ...(channelId ? { channelId } : {}),
      ...(channelId && platform ? { platform } : {}),
      expiresAt,
    });
    this.schedulePersist();
    return { token, expiresAt };
  }

  getSession(token: unknown): SessionRecord | null {
    if (typeof token !== "string" || !token) return null;
    const record = this.sessions.get(token);
    if (!record) return null;
    if (record.expiresAt <= Date.now()) {
      this.sessions.delete(token);
      this.schedulePersist();
      return null;
    }
    return record;
  }

  destroySession(token: unknown): void {
    if (typeof token !== "string" || !token) return;
    if (this.sessions.delete(token)) this.schedulePersist();
  }

  /** 清理过期登录码 / session，返回是否发生了删除 */
  cleanup(now = Date.now()): boolean {
    return this.prune(now);
  }

  /** 挂一个定时清理器；随插件 dispose 自动停止 */
  startCleanup(ctx: Context, intervalMs = CLEANUP_INTERVAL_MS): void {
    const timer = setInterval(() => {
      this.cleanup();
    }, intervalMs);
    timer.unref?.();
    ctx.on("dispose", () => {
      clearInterval(timer);
      this.dispose();
    });
  }

  dispose(): void {
    const pending = Boolean(this.persistTimer);
    this.disposed = true;
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = undefined;
    }
    if (pending) this.flushSync();
  }

  /** 立即落盘（测试与优雅退出用） */
  flush(): Promise<void> {
    if (!this.stateFile) return Promise.resolve();
    const payload: PersistedState = {
      logins: Object.fromEntries(this.logins),
      sessions: Object.fromEntries(this.sessions),
    };
    const text = JSON.stringify(payload);
    const file = this.stateFile;
    const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;

    this.persistChain = this.persistChain
      .then(async () => {
        await fs.mkdir(dirname(file), { recursive: true });
        await fs.writeFile(tmp, text, { encoding: "utf8", mode: 0o600 });
        await fs.rename(tmp, file);
      })
      .catch(async (error) => {
        await fs.rm(tmp, { force: true }).catch(() => undefined);
        logger.warn(`[教程] 保存登录态失败：${(error as Error).message}`);
      });
    return this.persistChain;
  }

  /** 同步落盘：插件卸载时调用，保证定时器里的待写数据不丢 */
  private flushSync(): void {
    if (!this.stateFile) return;
    const payload: PersistedState = {
      logins: Object.fromEntries(this.logins),
      sessions: Object.fromEntries(this.sessions),
    };
    const file = this.stateFile;
    const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    try {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(tmp, JSON.stringify(payload), {
        encoding: "utf8",
        mode: 0o600,
      });
      renameSync(tmp, file);
    } catch (error) {
      try {
        rmSync(tmp, { force: true });
      } catch {
        // ignore
      }
      logger.warn(`[教程] 保存登录态失败：${(error as Error).message}`);
    }
  }

  private prune(now: number): boolean {
    let changed = false;
    for (const [code, record] of this.logins) {
      if (record.expiresAt <= now) {
        this.logins.delete(code);
        changed = true;
      }
    }
    for (const [token, record] of this.sessions) {
      if (record.expiresAt <= now) {
        this.sessions.delete(token);
        changed = true;
      }
    }
    if (changed) this.schedulePersist();
    return changed;
  }

  private schedulePersist(): void {
    if (!this.stateFile || this.disposed) return;
    if (this.persistTimer) clearTimeout(this.persistTimer);
    this.persistTimer = setTimeout(() => {
      this.persistTimer = undefined;
      void this.flush();
    }, 250);
    this.persistTimer.unref?.();
  }

  private loadSync(): void {
    if (!this.stateFile) return;
    let text: string;
    try {
      text = readFileSync(this.stateFile, "utf8");
    } catch {
      return;
    }
    try {
      const parsed = JSON.parse(text) as PersistedState;
      const now = Date.now();
      for (const [rawCode, record] of Object.entries(parsed.logins ?? {})) {
        if (!record) continue;
        const code = normalizeLoginCode(rawCode);
        if (
          !code ||
          typeof record.browserId !== "string" ||
          !BROWSER_ID_RE.test(record.browserId) ||
          typeof record.expiresAt !== "number" ||
          record.expiresAt <= now
        ) {
          continue;
        }
        const userId =
          typeof record.userId === "string" ? record.userId.trim() : "";
        const displayName = normalizeDisplayName(record.displayName);
        const channelId =
          typeof record.channelId === "string" ? record.channelId.trim() : "";
        const platform =
          typeof record.platform === "string" ? record.platform.trim() : "";
        this.logins.set(code, {
          code,
          browserId: record.browserId,
          expiresAt: record.expiresAt,
          ...(userId ? { userId } : {}),
          ...(displayName ? { displayName } : {}),
          ...(channelId ? { channelId } : {}),
          ...(channelId && platform ? { platform } : {}),
          ...(typeof record.approvedAt === "number"
            ? { approvedAt: record.approvedAt }
            : {}),
        });
      }
      for (const [token, record] of Object.entries(parsed.sessions ?? {})) {
        if (
          record &&
          typeof record.userId === "string" &&
          typeof record.expiresAt === "number" &&
          record.expiresAt > now
        ) {
          const displayName = normalizeDisplayName(record.displayName);
          const channelId =
            typeof record.channelId === "string" ? record.channelId.trim() : "";
          const platform =
            typeof record.platform === "string" ? record.platform.trim() : "";
          this.sessions.set(token, {
            userId: record.userId,
            ...(displayName ? { displayName } : {}),
            ...(channelId ? { channelId } : {}),
            ...(channelId && platform ? { platform } : {}),
            expiresAt: record.expiresAt,
          });
        }
      }
    } catch (error) {
      logger.warn(
        `[教程] 读取登录态文件失败，已忽略：${(error as Error).message}`,
      );
    }
  }
}

/** 从 Cookie 请求头里取指定字段（不依赖签名 / 第三方 cookie 库） */
export function parseCookie(
  header: string | undefined,
  name: string,
): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index === -1) continue;
    const key = part.slice(0, index).trim();
    if (key !== name) continue;
    const raw = part.slice(index + 1).trim();
    try {
      return decodeURIComponent(raw);
    } catch {
      return raw;
    }
  }
  return undefined;
}

function buildHttpOnlyCookie(
  name: string,
  value: string,
  options: { secure?: boolean; maxAgeMs?: number } = {},
  defaultTtl = SESSION_TTL_MS,
): string {
  const maxAge = Math.floor((options.maxAgeMs ?? defaultTtl) / 1000);
  const parts = [
    `${name}=${encodeURIComponent(value)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${maxAge}`,
  ];
  if (options.secure) parts.push("Secure");
  return parts.join("; ");
}

export function buildSessionCookie(
  token: string,
  options: { secure?: boolean; maxAgeMs?: number } = {},
): string {
  return buildHttpOnlyCookie(SESSION_COOKIE, token, options, SESSION_TTL_MS);
}

/** 退出登录：立即过期 session cookie */
export function buildClearSessionCookie(
  options: { secure?: boolean } = {},
): string {
  return buildHttpOnlyCookie(SESSION_COOKIE, "", {
    secure: options.secure,
    maxAgeMs: 0,
  });
}

/** 登录页浏览器绑定 cookie：把登录码和首次打开登录页的浏览器绑定起来 */
export function buildLoginBrowserCookie(
  browserId: string,
  options: { secure?: boolean; maxAgeMs?: number } = {},
): string {
  return buildHttpOnlyCookie(
    LOGIN_BROWSER_COOKIE,
    browserId,
    options,
    LOGIN_BROWSER_TTL_MS,
  );
}
