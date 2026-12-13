/**
 * 忽略规则与同步结果判定（纯函数 + 纯数据，不依赖 Koishi / 数据库 / mwn）。
 *
 * 规则有两类来源：
 * 1. 数据库 `sync_ignore` 表（运维可增删）；
 * 2. 执行器里保留的内置名单（向后兼容）。
 *
 * `name` 支持 `*` 通配（如 `File:Icon_*`）。比较前统一归一化：
 * 去首尾空白、下划线视作空格、折叠连续空白、忽略大小写；
 * 图片与模块再去掉命名空间前缀，这样 `File:A.png` 与 `A.png` 视为同一条规则。
 */

export const IGNORE_TYPES = ["page", "image", "module", "template"] as const;

export type IgnoreType = (typeof IGNORE_TYPES)[number];

export interface IgnoreRule {
  type: IgnoreType;
  name: string;
  reason?: string;
}

export interface StoredIgnoreRule extends IgnoreRule {
  id: number;
  reason: string;
  createdAt: number;
}

export function isIgnoreType(value: unknown): value is IgnoreType {
  return (
    typeof value === "string" &&
    (IGNORE_TYPES as readonly string[]).includes(value)
  );
}

const IMAGE_PREFIXES = ["file:", "image:", "文件:"];
const MODULE_PREFIX = "module:";
const TEMPLATE_PREFIXES = ["template:", "模板:"];

/** 归一化：规则与被检查对象都走这一套，保证「写法不同、含义相同」能命中 */
export function normalizeIgnoreName(type: IgnoreType, name: string): string {
  let value = (name ?? "")
    .trim()
    .replace(/_/g, " ")
    .replace(/\s+/g, " ")
    .toLowerCase();
  if (!value) return "";

  if (type === "image") {
    for (const prefix of IMAGE_PREFIXES) {
      if (value.startsWith(prefix)) {
        value = value.slice(prefix.length).trim();
        break;
      }
    }
  } else if (type === "module" && value.startsWith(MODULE_PREFIX)) {
    value = value.slice(MODULE_PREFIX.length).trim();
  } else if (type === "template") {
    for (const prefix of TEMPLATE_PREFIXES) {
      if (value.startsWith(prefix)) {
        value = value.slice(prefix.length).trim();
        break;
      }
    }
  }
  return value;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

interface CompiledRule {
  rule: IgnoreRule;
  normalized: string;
  pattern?: RegExp;
}

/** 一组忽略规则的匹配器（同步开始时加载一次，循环里只做内存匹配） */
export class IgnoreRuleSet {
  private readonly compiled: CompiledRule[];

  constructor(rules: readonly IgnoreRule[] = []) {
    this.compiled = rules
      .filter((rule) => isIgnoreType(rule?.type) && Boolean(rule?.name?.trim()))
      .map((rule) => {
        const normalized = normalizeIgnoreName(rule.type, rule.name);
        return {
          rule,
          normalized,
          pattern: normalized.includes("*")
            ? new RegExp(
                `^${normalized
                  .split("*")
                  .map(escapeRegExp)
                  .join(".*")}$`,
              )
            : undefined,
        };
      });
  }

  static readonly EMPTY = new IgnoreRuleSet();

  get size(): number {
    return this.compiled.length;
  }

  match(type: IgnoreType, name: string): IgnoreRule | undefined {
    const target = normalizeIgnoreName(type, name);
    if (!target) return undefined;

    for (const item of this.compiled) {
      if (item.rule.type !== type) continue;
      if (item.pattern) {
        if (item.pattern.test(target)) return item.rule;
      } else if (item.normalized === target) {
        return item.rule;
      }
    }
    return undefined;
  }
}

export interface IgnoreDecision {
  ignored: boolean;
  message: string;
  rule?: IgnoreRule;
}

/** 是否跳过某个条目：先查数据库驱动的规则，再兜底代码里的静态名单 */
export function decideIgnore(
  rules: IgnoreRuleSet | undefined,
  type: IgnoreType,
  name: string,
  staticMatch = false,
): IgnoreDecision {
  const rule = rules?.match(type, name);
  if (rule) {
    const reason = rule.reason?.trim();
    return {
      ignored: true,
      rule,
      message: `命中忽略规则「${rule.name}」${reason ? `（${reason}）` : ""}`,
    };
  }
  if (staticMatch) return { ignored: true, message: "命中内置忽略名单" };
  return { ignored: false, message: "" };
}

export type SyncAction = "synced" | "skipped" | "failed";

export interface SyncResultLike {
  success: boolean;
  reason?: string;
  detail?: string;
}

export interface SyncItemOutcome {
  action: SyncAction;
  reason: string;
  message: string;
}

const REASON_LABELS: Record<string, string> = {
  synced: "同步成功",
  ignored: "命中忽略规则",
  no_change: "内容未变化",
  source_missing: "源站不存在",
  image_exists: "图片已是最新，跳过上传",
  unsupported_type: "目标站不支持该文件类型",
  skipped: "已跳过",
};

/** 执行器结果 → 统一的三态语义 */
export function classifySyncResult(result: SyncResultLike): SyncItemOutcome {
  const reason = (result.reason ?? "").trim();

  if (!result.success) {
    return {
      action: "failed",
      reason: reason || "unknown",
      message: result.detail?.trim() || reason || "同步失败",
    };
  }

  const detail = result.detail?.trim();
  if (reason === "synced") {
    return { action: "synced", reason, message: detail || REASON_LABELS.synced };
  }

  return {
    action: "skipped",
    reason: reason || "skipped",
    message: detail || REASON_LABELS[reason] || reason || REASON_LABELS.skipped,
  };
}

// ------------------------------------------------------------ 参数校验

export class InvalidIgnoreTypeError extends Error {
  constructor(readonly value: string) {
    super(`类型只能是 ${IGNORE_TYPES.join(" / ")}，收到「${value || "空"}」`);
    this.name = "InvalidIgnoreTypeError";
  }
}

export class EmptyIgnoreNameError extends Error {
  constructor() {
    super("名称不能为空");
    this.name = "EmptyIgnoreNameError";
  }
}

export class DuplicateIgnoreRuleError extends Error {
  constructor(readonly existing: StoredIgnoreRule) {
    super(
      `已存在同名规则：${existing.type}/${existing.name}` +
        (existing.reason ? `（原因：${existing.reason}）` : ""),
    );
    this.name = "DuplicateIgnoreRuleError";
  }
}

export class IgnoreRuleNotFoundError extends Error {
  constructor(type: string, name: string) {
    super(`没有找到规则：${type}/${name}`);
    this.name = "IgnoreRuleNotFoundError";
  }
}

export function parseIgnoreType(value: string): IgnoreType {
  const type = (value ?? "").trim().toLowerCase();
  if (!isIgnoreType(type)) throw new InvalidIgnoreTypeError(value);
  return type;
}

export function requireIgnoreName(type: IgnoreType, name: string): string {
  const trimmed = (name ?? "").trim();
  if (!normalizeIgnoreName(type, trimmed)) throw new EmptyIgnoreNameError();
  return trimmed;
}

// ------------------------------------------------------------ 内置默认规则

/**
 * 内置忽略规则只在版本变化时补种一次；管理员删掉的规则不会被下次启动硬塞回来。
 */
export const IGNORE_SEED_VERSION = "2026-11-24";

/** 目标站直接拒绝或反复传不上去的图片 */
export const DEFAULT_IGNORE_RULES: IgnoreRule[] = [
  { type: "image", name: "Favicon.ico", reason: "目标站不允许 .ico 文件类型" },
  { type: "image", name: "Site-favicon.ico", reason: "目标站不允许 .ico 文件类型" },
  {
    type: "image",
    name: "EX1-453222.gif",
    reason: "上传返回 413 Payload Too Large（文件超出目标站体积上限）",
  },
  {
    type: "image",
    name: "EX1-456658.gif",
    reason: "传输反复中断（TLS bad record mac），文件过大",
  },
  {
    type: "image",
    name: "EX1-462129.gif",
    reason: "上传返回 413 Payload Too Large（文件超出目标站体积上限）",
  },
  {
    type: "image",
    name: "U37-482255.gif",
    reason: "上传返回 413 Payload Too Large（文件超出目标站体积上限）",
  },
  {
    type: "image",
    name: "U51-594211.gif",
    reason: "上传返回 413 Payload Too Large（文件超出目标站体积上限）",
  },
];
