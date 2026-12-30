import type { Config } from "../../config";
import { TtlCache } from "../../utils/cache";
import { normalizeChannelId } from "../../utils/format";

/**
 * 工单网页的身份与权限判断（与教程系统共用登录 session / 管理员列表）。
 *
 * - 管理员：配置 `tutorialAdminIds` 里的用户；
 * - Wiki 组：属于 channel-authority 里默认权限 >= 阈值的「Wiki 编辑群」成员
 *   （只认群成员，不再按用户自身 Koishi 权限等级自动授予）；
 * - 普通用户：登录后既不是管理员也不是 Wiki 组；
 * - 游客：未登录。
 *
 * 群成员校验优先走 QQ 群 OpenAPI（getGuildMember），拿不到时再退回
 * 确认登录所在群 / 历史工单所在群，避免接口不可用导致误判。
 */

export type FeedbackRole = "guest" | "user" | "wiki" | "admin";

export interface FeedbackViewer {
  loggedIn: boolean;
  userId: string;
  displayName: string;
  role: FeedbackRole;
  isAdmin: boolean;
  isWiki: boolean;
  /** 可以回复 / 关闭他人工单（管理员、Wiki 组） */
  canModerate: boolean;
  /** 可以关单（与 canModerate 同一套权限，关单还要求理由必填） */
  canClose: boolean;
  authority: number;
  wikiChannels: string[];
  /** 确认登录时所在的群（网页新建工单会绑定该群作为通知群） */
  channelId?: string;
}

export interface FeedbackAccessDeps {
  config: Config;
  database?: any;
  bots?: Iterable<any>;
  /** 群成员查询结果缓存（默认 60s），由调用方复用同一个实例 */
  cache?: TtlCache<FeedbackAccessBase>;
  /** 单次 QQ 群成员查询超时（毫秒），避免接口卡住页面 */
  memberCheckTimeoutMs?: number;
}

export interface FeedbackAccessBase {
  authority: number;
  wikiChannels: string[];
  wikiMember: boolean;
}

export const GUEST_VIEWER: FeedbackViewer = {
  loggedIn: false,
  userId: "",
  displayName: "",
  role: "guest",
  isAdmin: false,
  isWiki: false,
  canModerate: false,
  canClose: false,
  authority: 0,
  wikiChannels: [],
};

/** 权限阈值：默认 2 级（与 channel-authority 的 Wiki 群权限一致） */
export function staffAuthorityThreshold(config: Config): number {
  const raw = Number(config.feedbackCloseAuthority ?? 2);
  if (!Number.isFinite(raw)) return 2;
  return Math.max(1, Math.floor(raw));
}

export function tutorialAdminIds(config: Config): Set<string> {
  return new Set(
    (config.tutorialAdminIds ?? [])
      .map((id) => String(id ?? "").trim())
      .filter(Boolean),
  );
}

export function isTutorialAdmin(config: Config, userId: string): boolean {
  const id = String(userId ?? "").trim();
  return Boolean(id && tutorialAdminIds(config).has(id));
}

function withTimeout<T>(task: Promise<T>, timeoutMs: number): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return task;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("member-check-timeout")), timeoutMs);
    timer.unref?.();
    task.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/** 从 Koishi binding/user 表查用户自身权限等级（QQ openid → aid → authority） */
async function lookupUserAuthority(
  database: any,
  userId: string,
): Promise<number> {
  if (!database || typeof database.get !== "function" || !userId) return 0;
  try {
    const bindings = await database.get(
      "binding",
      { pid: userId },
      ["aid", "platform"],
    );
    const list = Array.isArray(bindings) ? bindings : [];
    if (list.length === 0) return 0;
    const preferred =
      list.find((item) => String(item?.platform ?? "qq") === "qq") ?? list[0];
    const aid = preferred?.aid;
    if (aid === undefined || aid === null) return 0;
    const users = await database.get("user", { id: aid }, ["id", "authority"]);
    const value = Number((Array.isArray(users) ? users[0] : undefined)?.authority ?? 0);
    return Number.isFinite(value) ? Math.max(0, value) : 0;
  } catch {
    return 0;
  }
}

/** 读取 channel-authority 配置为 >= 阈值的频道（Wiki 编辑群） */
async function listWikiChannels(
  database: any,
  threshold: number,
): Promise<Array<{ platform: string; id: string }>> {
  if (!database || typeof database.get !== "function") return [];
  try {
    const channels = await database.get("channel", {});
    const rows = Array.isArray(channels) ? channels : [];
    const out: Array<{ platform: string; id: string }> = [];
    for (const row of rows) {
      const level = Number(row?.defaultAuthority ?? 0);
      if (!Number.isFinite(level) || level < threshold) continue;
      const id = String(row?.id ?? "").trim();
      if (!id) continue;
      out.push({ platform: String(row?.platform || "qq"), id });
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * 通过 QQ 群 OpenAPI 检查用户是否在群里。
 *
 * 群聊事件的 userId 是该群的 member_openid，与 group_openid 配对可查；
 * 接口不可用 / 无权限时返回 false，调用方会继续用其它兜底依据。
 */
async function checkQqGroupMember(
  bots: Iterable<any> | undefined,
  channelId: string,
  userId: string,
  timeoutMs: number,
): Promise<boolean> {
  if (!bots || !channelId || !userId) return false;
  let list: any[] = [];
  try {
    list = Array.from(bots);
  } catch {
    return false;
  }
  for (const bot of list) {
    if (!bot || bot.platform !== "qq") continue;
    if (bot.isActive === false) continue;
    const internal = bot.internal;
    try {
      if (internal && typeof internal.getGuildMember === "function") {
        const member = await withTimeout(
          Promise.resolve(internal.getGuildMember(channelId, userId)),
          timeoutMs,
        );
        if (member) return true;
      } else if (typeof bot.getGuildMember === "function") {
        const member = await withTimeout(
          Promise.resolve(bot.getGuildMember(channelId, userId)),
          timeoutMs,
        );
        if (member) return true;
      }
    } catch {
      // 不在群里 / 接口不可用 / 超时：换下一个 bot 或按未命中处理
    }
  }
  return false;
}

/** 兜底：该用户是否在某个 Wiki 群里提交过工单（说明至少当时在群内） */
async function hasFeedbackInChannels(
  database: any,
  userId: string,
  channelIds: string[],
): Promise<boolean> {
  if (!database || typeof database.get !== "function") return false;
  if (!userId || channelIds.length === 0) return false;
  try {
    const rows = await database.get("feedbacks", { userId }, [
      "id",
      "userId",
      "channelId",
    ]);
    if (!Array.isArray(rows)) return false;
    const targets = new Set(channelIds.map((id) => normalizeChannelId(id)));
    return rows.some((row) => {
      const id = normalizeChannelId(String(row?.channelId ?? ""));
      return Boolean(id && targets.has(id));
    });
  } catch {
    return false;
  }
}

export async function resolveFeedbackAccessBase(
  deps: FeedbackAccessDeps,
  userId: string,
  confirmedChannelId?: string,
): Promise<FeedbackAccessBase> {
  const threshold = staffAuthorityThreshold(deps.config);
  const [authority, wikiChannels] = await Promise.all([
    lookupUserAuthority(deps.database, userId),
    listWikiChannels(deps.database, threshold),
  ]);

  let wikiMember = false;
  const confirmed = normalizeChannelId(String(confirmedChannelId ?? "").trim());
  if (confirmed) {
    wikiMember = wikiChannels.some(
      (channel) => normalizeChannelId(channel.id) === confirmed,
    );
  }
  if (!wikiMember && wikiChannels.length > 0) {
    const timeoutMs = deps.memberCheckTimeoutMs ?? 4000;
    for (const channel of wikiChannels) {
      if (channel.platform !== "qq") continue;
      if (
        await checkQqGroupMember(deps.bots, channel.id, userId, timeoutMs)
      ) {
        wikiMember = true;
        break;
      }
    }
    if (!wikiMember) {
      wikiMember = await hasFeedbackInChannels(
        deps.database,
        userId,
        wikiChannels.map((channel) => channel.id),
      );
    }
  }

  return {
    authority,
    wikiMember,
    wikiChannels: wikiMember ? wikiChannels.map((channel) => channel.id) : [],
  };
}

export async function resolveFeedbackViewer(
  deps: FeedbackAccessDeps,
  input: { userId?: string; displayName?: string; channelId?: string },
): Promise<FeedbackViewer> {
  const userId = String(input.userId ?? "").trim();
  if (!userId) return { ...GUEST_VIEWER };

  const config = deps.config;
  const threshold = staffAuthorityThreshold(config);
  const admin = isTutorialAdmin(config, userId);
  const confirmedChannelId = String(input.channelId ?? "").trim();

  let base: FeedbackAccessBase;
  if (deps.cache) {
    const cacheKey = `${userId}:${normalizeChannelId(confirmedChannelId)}`;
    base = await deps.cache.get(cacheKey, () =>
      resolveFeedbackAccessBase(deps, userId, confirmedChannelId),
    );
  } else {
    base = await resolveFeedbackAccessBase(deps, userId, confirmedChannelId);
  }

  const isWiki = base.wikiMember;
  const canModerate = admin || isWiki;
  const role: FeedbackRole = admin ? "admin" : canModerate ? "wiki" : "user";
  const displayName =
    String(input.displayName ?? "").trim() || userId;

  return {
    loggedIn: true,
    userId,
    displayName,
    role,
    isAdmin: admin,
    isWiki,
    canModerate,
    canClose: canModerate,
    authority: base.authority,
    wikiChannels: base.wikiChannels,
    ...(confirmedChannelId ? { channelId: confirmedChannelId } : {}),
  };
}
