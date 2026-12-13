import { formatShortDateTime } from "../shared/time";
import type {
  IgnoreRuleView,
  SyncRunRow,
  SyncStatusKind,
  TaskState,
} from "./types";

/** 同步运维专用格式化；时间相关的基础函数统一放在 `shared/time.ts` */

export { formatClock, formatDateTime as formatTime } from "../shared/time";

export function formatISO(value?: string): string {
  if (!value) return "-";
  const time = Date.parse(value);
  if (!Number.isFinite(time)) return value;
  return formatShortDateTime(time);
}

export function formatSize(diff: number): string {
  if (!diff) return "±0";
  return diff > 0 ? `+${diff}` : `${diff}`;
}

export function sizeClass(diff: number): string {
  if (diff > 0) return "plus";
  if (diff < 0) return "minus";
  return "zero";
}

export function stateLabel(state: TaskState): string {
  switch (state) {
    case "reconciling":
      return "比对中";
    case "syncing":
      return "同步中";
    case "paused":
      return "已暂停";
    case "stopped":
      return "已停止";
    default:
      return "空闲";
  }
}

export function runStateLabel(state: SyncRunRow["state"]): string {
  switch (state) {
    case "running":
      return "运行中";
    case "completed":
      return "已完成";
    case "stopped":
      return "已停止";
    default:
      return "失败";
  }
}

export function typeLabel(type: IgnoreRuleView["type"]): string {
  if (type === "page") return "页面";
  if (type === "image") return "图片";
  if (type === "module") return "模块";
  return "模板";
}

/** 最近更改的同步状态列 */
export function syncStatusLabel(status?: SyncStatusKind): string {
  switch (status) {
    case "synced":
      return "已同步";
    case "pending":
      return "待重试";
    case "error":
      return "已熔断";
    default:
      return "未记录";
  }
}

export function syncStatusClass(status?: SyncStatusKind): string {
  switch (status) {
    case "synced":
      return "is-synced";
    case "pending":
      return "is-pending";
    case "error":
      return "is-error";
    default:
      return "is-unknown";
  }
}

/**
 * 日志行的展示态。
 *
 * 早期版本会把「图片内容完全一致」当成失败记成 ❌ error，红一片还吓人；
 * 现在后端已按「跳过」处理，历史日志也在这里统一纠偏成黄色 ⏭️。
 */
export type LogTone = "ok" | "skip" | "error" | "info";

const DUPLICATE_UPLOAD_REGEX =
  /fileexists-no-change|fileexists-unchanged|duplicate-archive|exact duplicate/i;

const IMAGE_EXISTS_TEXT = "图片已是最新，跳过上传";

// ⏭️ 是「U+23ED + 变体选择符」，只匹配单个码点会把 FE0F 留在字符串开头
const ICON_PREFIX_REGEX = /^(?:\[[^\]]*\]\s*)?(?:✅|❌|⏭)\uFE0F?\s*/;

export function normalizeLogLine(line: {
  level: "info" | "warn" | "error";
  message: string;
}): { level: "info" | "warn" | "error"; message: string; tone: LogTone } {
  const message = line.message ?? "";

  // 图片已是最新：无论旧日志里是什么标记，统一显示成黄色跳过
  if (DUPLICATE_UPLOAD_REGEX.test(message) || message.includes(IMAGE_EXISTS_TEXT)) {
    const target = message.replace(ICON_PREFIX_REGEX, "").trim();
    // 后端用全角「：」分隔标题与原因，标题本身可能带半角冒号（Module:Mod:X）
    const index =
      target.indexOf("：") >= 0 ? target.indexOf("：") : target.indexOf(":");
    const title = index > 0 ? target.slice(0, index) : target;
    return {
      level: "warn",
      message: `⏭️ ${title}：${IMAGE_EXISTS_TEXT}`,
      tone: "skip",
    };
  }

  if (line.level === "error") return { level: line.level, message, tone: "error" };
  if (line.level === "warn") return { level: line.level, message, tone: "skip" };
  if (message.includes("✅")) return { level: line.level, message, tone: "ok" };
  if (message.includes("⏭️")) return { level: line.level, message, tone: "skip" };
  if (message.includes("❌")) return { level: line.level, message, tone: "error" };
  return { level: line.level, message, tone: "info" };
}
