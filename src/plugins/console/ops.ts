import { execFile } from "node:child_process";
import { freemem, hostname, loadavg, totalmem, uptime } from "node:os";
import { promisify } from "node:util";
import type { Config } from "../../config";
import { getErrorMessage, logger } from "../../utils/tools";

/**
 * 服务运维面板（控制台 /admin）的后端。
 *
 * 只允许操作 Koishi 与 Caddy 两个 systemd 单元。所有命令都通过 execFile
 * 逐参数传入，不经过 shell；配合部署脚本里的 NOPASSWD sudoers 白名单，
 * 即使面板被越权调用也无法执行任意命令。
 *
 * 权限校验有两层：
 * 1. console.addListener 声明 authority = 4；
 * 2. 回调里再显式检查 client.auth，未登录或权限不足一律拒绝。
 * 第 2 层保证在没启用 @koishijs/plugin-auth 时也不会默认放行。
 */

export const OPS_MIN_AUTHORITY = 4;
export const OPS_SYSTEMCTL = "/usr/bin/systemctl";
export const OPS_SUDO = "sudo";

const OPS_ACTIONS = ["start", "stop", "restart", "reload"] as const;

export type OpsServiceKey = "koishi" | "caddy";
export type OpsAction = (typeof OPS_ACTIONS)[number];

export interface OpsServiceStatus {
  key: OpsServiceKey;
  label: string;
  unit: string;
  loadState: string;
  activeState: string;
  subState: string;
  unitFileState: string;
  mainPid: number | null;
  activeSince: number | null;
  memoryBytes: number | null;
  restarts: number | null;
  error?: string;
}

export interface OpsSystemInfo {
  hostname: string;
  nodeVersion: string;
  uptimeSeconds: number;
  loadAverage: number[];
  totalMemory: number;
  freeMemory: number;
  platform: string;
  arch: string;
}

export interface OpsStatusResult {
  ok: boolean;
  checkedAt: number;
  system: OpsSystemInfo;
  services: OpsServiceStatus[];
  error?: string;
}

export interface OpsActionPayload {
  service: OpsServiceKey;
  action: OpsAction;
}

export interface OpsActionResult {
  ok: boolean;
  queued: boolean;
  service: OpsServiceKey;
  action: OpsAction;
  message: string;
}

export interface OpsExecResult {
  stdout: string;
  stderr: string;
}

export type OpsExec = (
  file: string,
  args: string[],
  options?: { timeout?: number },
) => Promise<OpsExecResult>;

interface ClientLike {
  auth?: {
    authority?: number;
    expiredAt?: number;
  } | null;
}

interface ServiceDef {
  key: OpsServiceKey;
  label: string;
  configKey: "opsKoishiService" | "opsCaddyService";
}

const SERVICE_DEFS: readonly ServiceDef[] = [
  { key: "koishi", label: "Koishi", configKey: "opsKoishiService" },
  { key: "caddy", label: "Caddy", configKey: "opsCaddyService" },
];

/**
 * 对 Koishi 自己执行停止/重启/重载时，先返回响应再排队命令，避免连接被提前掐断。
 *
 * 注意：`systemctl show` 故意不带 `--property=...`。带逗号的属性列表在
 * sudoers 里会被当成命令分隔符（需要额外转义），无参数的 `show <unit>`
 * 既便于精确写白名单，也只需要解析我们关心的几个键。
 */
const SELF_ACTION_DELAY_MS = 800;

const execFileAsync = promisify(execFile);

const defaultExec: OpsExec = async (file, args, options = {}) => {
  try {
    const { stdout, stderr } = await execFileAsync(file, args, {
      timeout: options.timeout ?? 10000,
      maxBuffer: 1024 * 1024,
      windowsHide: true,
    });
    return { stdout: String(stdout ?? ""), stderr: String(stderr ?? "") };
  } catch (error) {
    const stderr = String((error as { stderr?: unknown })?.stderr ?? "").trim();
    const stdout = String((error as { stdout?: unknown })?.stdout ?? "").trim();
    const detail = stderr || stdout;
    throw new Error(detail || getErrorMessage(error));
  }
};

/**
 * 控制台客户端是否具备 4 级权限。
 *
 * 必须是已登录、未过期且 authority >= 4；未安装 auth 插件时 client.auth
 * 为空，同样返回 false（fail-closed）。
 */
export function hasOpsAuthority(client: unknown): boolean {
  const auth = (client as ClientLike | null | undefined)?.auth;
  if (!auth) return false;
  const authority = Number(auth.authority);
  if (!Number.isFinite(authority) || authority < OPS_MIN_AUTHORITY) {
    return false;
  }
  const expiredAt = Number(auth.expiredAt);
  if (Number.isFinite(expiredAt) && expiredAt <= Date.now()) return false;
  return true;
}

/** 规范化 systemd 单元名：只允许字母数字与 `_.@-`，默认补 `.service` */
export function normalizeUnitName(input: unknown): string {
  const raw = String(input ?? "").trim();
  const base = raw.endsWith(".service") ? raw.slice(0, -8) : raw;
  if (!base || !/^[A-Za-z0-9_.@-]+$/.test(base)) {
    throw new Error(`非法的 systemd 服务名：${raw || "(空)"}`);
  }
  return `${base}.service`;
}

/** 解析 `systemctl show` 的 Key=Value 输出 */
export function parseSystemctlShow(output: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const line of output.split(/\r?\n/)) {
    const index = line.indexOf("=");
    if (index <= 0) continue;
    const key = line.slice(0, index).trim();
    const value = line.slice(index + 1).trim();
    if (key) result[key] = value;
  }
  return result;
}

function parseInteger(value: string | undefined): number | null {
  if (!value) return null;
  if (!/^-?\d+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function parseTimestamp(value: string | undefined): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function parseServiceStatus(
  def: ServiceDef,
  unit: string,
  output: string,
): OpsServiceStatus {
  const props = parseSystemctlShow(output);
  return {
    key: def.key,
    label: def.label,
    unit,
    loadState: props.LoadState || "unknown",
    activeState: props.ActiveState || "unknown",
    subState: props.SubState || "unknown",
    unitFileState: props.UnitFileState || "unknown",
    mainPid: parseInteger(props.MainPID),
    activeSince: parseTimestamp(props.ActiveEnterTimestamp),
    memoryBytes: parseInteger(props.MemoryCurrent),
    restarts: parseInteger(props.NRestarts),
  };
}

export function buildSystemInfo(): OpsSystemInfo {
  return {
    hostname: hostname(),
    nodeVersion: process.version,
    uptimeSeconds: Math.floor(uptime()),
    loadAverage: loadavg().map((value) => Number(value.toFixed(2))),
    totalMemory: totalmem(),
    freeMemory: freemem(),
    platform: process.platform,
    arch: process.arch,
  };
}

/** 构造 systemctl 的完整参数（含可选 sudo -n），供状态查询与动作共用 */
export function buildSystemctlArgs(
  useSudo: boolean,
  systemctlArgs: string[],
): { file: string; args: string[] } {
  const base = [OPS_SYSTEMCTL, ...systemctlArgs];
  if (!useSudo) return { file: base[0], args: base.slice(1) };
  return { file: OPS_SUDO, args: ["-n", ...base] };
}

/** 面板动作 -> systemctl 子命令；Koishi 没有 ExecReload，交给 systemd 回退为重启 */
export function systemctlActionFor(action: OpsAction): string {
  return action === "reload" ? "reload-or-restart" : action;
}

function isServiceKey(value: unknown): value is OpsServiceKey {
  return value === "koishi" || value === "caddy";
}

function isOpsAction(value: unknown): value is OpsAction {
  return typeof value === "string" && (OPS_ACTIONS as readonly string[]).includes(value);
}

export class ServiceControl {
  private readonly exec: OpsExec;
  private readonly selfActionDelayMs: number;

  constructor(
    private readonly config: Config,
    options: { exec?: OpsExec; selfActionDelayMs?: number } = {},
  ) {
    this.exec = options.exec ?? defaultExec;
    this.selfActionDelayMs = options.selfActionDelayMs ?? SELF_ACTION_DELAY_MS;
  }

  private unitOf(def: ServiceDef): string {
    // schema 默认值在 Koishi 启动时补全；这里再兜底一次，便于单测和旧配置
    const configured = this.config[def.configKey] || def.key;
    return normalizeUnitName(configured);
  }

  private get useSudo(): boolean {
    // 缺省 true：部署脚本创建的 koishi 是普通用户，需要通过 sudoers 白名单调用 systemctl
    return this.config.opsUseSudo !== false;
  }

  private async runSystemctl(
    systemctlArgs: string[],
    useSudo = this.useSudo,
  ): Promise<OpsExecResult> {
    const command = buildSystemctlArgs(useSudo, systemctlArgs);
    return this.exec(command.file, command.args, { timeout: 10000 });
  }

  private async serviceStatus(def: ServiceDef): Promise<OpsServiceStatus> {
    const unit = this.unitOf(def);
    const base = parseServiceStatus(def, unit, "");
    try {
      // `systemctl show` 是只读查询，普通用户即可执行。
      // 走 sudo 会让面板每 10 秒轮询都在 auth.log 留下 PAM session 记录；
      // 只有真正修改服务状态的动作才需要 sudo 白名单。
      const { stdout } = await this.runSystemctl(["show", unit], false);
      return parseServiceStatus(def, unit, stdout);
    } catch (error) {
      return { ...base, error: getErrorMessage(error) };
    }
  }

  async status(): Promise<OpsStatusResult> {
    const checkedAt = Date.now();
    const services = await Promise.all(
      SERVICE_DEFS.map((def) => this.serviceStatus(def)),
    );
    const errors = services
      .map((service) => (service.error ? `${service.label}: ${service.error}` : ""))
      .filter(Boolean);
    return {
      ok: errors.length === 0,
      checkedAt,
      system: buildSystemInfo(),
      services,
      ...(errors.length ? { error: errors.join("；") } : {}),
    };
  }

  async action(payload: OpsActionPayload): Promise<OpsActionResult> {
    const service = payload?.service;
    const action = payload?.action;
    if (!isServiceKey(service)) {
      throw new Error("未知的服务，只支持 koishi / caddy");
    }
    if (!isOpsAction(action)) {
      throw new Error("未知的操作，只支持 start / stop / restart / reload");
    }

    const def = SERVICE_DEFS.find((item) => item.key === service)!;
    const unit = this.unitOf(def);
    const systemctlArgs = [
      "--no-block",
      systemctlActionFor(action),
      unit,
    ];
    const commandText = `systemctl ${systemctlArgs.join(" ")}`;

    // 停止/重启/重载 Koishi 会结束当前进程：先返回结果，再延迟提交命令，
    // 让控制台的 WebSocket 响应能发出去。systemctl --no-block 只负责排队任务。
    if (service === "koishi" && action !== "start") {
      const timer = setTimeout(() => {
        this.runSystemctl(systemctlArgs).catch((error) => {
          logger.warn(
            `[服务运维] 执行 ${commandText} 失败：${getErrorMessage(error)}`,
          );
        });
      }, this.selfActionDelayMs);
      timer.unref?.();
      return {
        ok: true,
        queued: true,
        service,
        action,
        message:
          action === "stop"
            ? `已提交 ${commandText}：Koishi 即将停止，之后需要 SSH 登录服务器执行 systemctl start koishi 才能恢复`
            : `已提交 ${commandText}：Koishi 将在几秒后重新上线，控制台可能短暂断开`,
      };
    }

    try {
      await this.runSystemctl(systemctlArgs);
      return {
        ok: true,
        queued: true,
        service,
        action,
        message: `已提交 ${commandText}`,
      };
    } catch (error) {
      return {
        ok: false,
        queued: false,
        service,
        action,
        message: `${commandText} 失败：${getErrorMessage(error)}`,
      };
    }
  }
}
