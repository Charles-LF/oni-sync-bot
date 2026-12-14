import { Logger } from "koishi";
import { pinyin } from "pinyin-pro";

// 时间 / 频道 ID / 摘要截断属于纯格式化，统一放在 utils/format/；
// 这里重新导出，保持既有调用方（含测试）的 import 路径不变。
export {
  formatWikiTime,
  normalizeChannelId,
  truncateComment,
  siteUrl,
} from "./format";

// 常量定义
const CROSS_SITE_LINK_REGEX: RegExp = /\[\[(en|ru|pt-br):[^\]]*\]\]/g; // 跨站链接正则
const DEV_TEXT_REGEX: RegExp = /(?<!\w)Dev:/g; // 匹配所有 Dev: 字符串的全局正则
const MODULE_NAMESPACE_PREFIX = "Module:Dev/"; // 目标替换前缀
const logger = new Logger("oni-sync");

/**
 * 移除跨站链接 + 替换所有 Dev: 为 Module:Dev/
 * @param text 原始页面文本
 * @returns 处理后的文本
 */
export function cleanPageText(text: string): string {
  const textWithoutCrossLink = text.replace(CROSS_SITE_LINK_REGEX, "");
  const textWithReplacedDev = textWithoutCrossLink.replace(
    DEV_TEXT_REGEX,
    MODULE_NAMESPACE_PREFIX,
  );
  return textWithReplacedDev;
}

/**
 * 处理文本，生成标准化的全拼和首字母
 * @param text 中文文本
 * @returns {pinyin_full: string, pinyin_first: string} 处理后的拼音信息
 */
function generatePinyinInfo(text: string): {
  pinyin_full: string;
  pinyin_first: string;
} {
  if (!text) return { pinyin_full: "", pinyin_first: "" };

  // 过滤特殊字符（保留中文、字母、数字）
  const cleanText = text.replace(/[^\u4e00-\u9fa5a-zA-Z0-9]/g, "");
  if (!cleanText) return { pinyin_full: "", pinyin_first: "" };

  // 生成全拼（无音调，无分隔符，小写）
  const fullPinyin = pinyin(cleanText, {
    toneType: "none",
    type: "string",
    separator: "",
  }).toLowerCase();

  // 生成首字母缩写（小写）
  const firstLetter = pinyin(cleanText, {
    pattern: "initial",
    separator: "",
  }).toLowerCase();

  return {
    pinyin_full: fullPinyin,
    pinyin_first: firstLetter,
  };
}

/**
 * 取出可读的错误信息。
 *
 * QQ 适配器把单条消息的发送失败收集起来，最后统一抛 `AggregateError`，
 * 它自己的 `message` 是空字符串，真正的原因藏在 `errors[]` 里
 * （例如 `400 请求的资源不存在(用户/群已注销) 11255`）。这里统一展开，
 * 避免日志里出现「失败：」后面什么都没有。
 */
export function getErrorMessage(error: unknown): string {
  const inner = (error as { errors?: unknown })?.errors;
  if (Array.isArray(inner) && inner.length > 0) {
    const unique = [
      ...new Set(inner.map((item) => getErrorMessage(item)).filter(Boolean)),
    ];
    if (unique.length > 0) return unique.join("; ");
  }

  const data = (error as { response?: { data?: unknown } })?.response?.data as
    | { message?: string; code?: number }
    | undefined;
  const detail =
    data && typeof data === "object"
      ? [data.message, data.code].filter(Boolean).join(" ")
      : "";
  const raw = error instanceof Error ? error.message.trim() : String(error);
  if (!detail) return raw;
  const base = raw === "[object Object]" ? "" : raw;
  return base && base !== detail ? `${base}（${detail}）` : detail;
}

/**
 * 该错误是否「重试也没用」。
 *
 * 平台 4xx（如群 ID 失效的 11255、参数错误）重试只会拖慢队列并刷日志，
 * 直接把真实原因抛给日志；401 鉴权（token 预热慢）与 429 频控仍按可恢复处理。
 */
export function isPermanentApiError(error: unknown): boolean {
  const message = getErrorMessage(error);
  if (/429|22009|11244|频率|rate limit|too many|unauthorized|鉴权/i.test(message)) {
    return false;
  }
  const inner = (error as { errors?: unknown })?.errors;
  const list = Array.isArray(inner) && inner.length > 0 ? inner : [error];
  return list.every((item) => {
    const status = (item as { response?: { status?: number } })?.response?.status;
    return typeof status === "number" && status >= 400 && status < 500;
  });
}

/**
 * 确保图片标题以 File: 前缀开头
 * MediaWiki 的 titles 参数需要完整页面标题，否则会去主命名空间查找
 * @param fileName 文件名
 * @returns 规范化后的图片标题
 */
function normalizeImageTitle(fileName: string): string {
  const trimmed = fileName.trim();
  const lower = trimmed.toLowerCase();
  if (
    lower.startsWith("file:") ||
    lower.startsWith("image:") ||
    lower.startsWith("文件:")
  ) {
    return trimmed;
  }
  return `File:${trimmed}`;
}

/**
 * 去除 File:/Image:/文件: 前缀，返回纯文件名
 * @param fileName 文件标题
 * @returns 纯文件名
 */
function stripImagePrefix(fileName: string): string {
  const trimmed = fileName.trim();
  const lower = trimmed.toLowerCase();
  const prefixes = ["file:", "image:", "文件:"];
  for (const p of prefixes) {
    if (lower.startsWith(p)) {
      return trimmed.substring(p.length);
    }
  }
  return trimmed;
}

export {
  generatePinyinInfo,
  logger,
  normalizeImageTitle,
  stripImagePrefix,
};

/**
 * 上传返回「文件内容一模一样」时 MediaWiki 会报 `fileexists-no-change`（旧的
 * MediaWiki 是 `duplicate` / `duplicate-archive`）。这不是失败，而是目标站
 * 已是最新版本，必须当作「跳过上传」处理，否则会白白累加 retry_count。
 */
const DUPLICATE_UPLOAD_REGEX =
  /fileexists-no-change|fileexists-unchanged|duplicate-archive|exact duplicate|duplicate/i;

export function isDuplicateUploadError(error: unknown): boolean {
  return DUPLICATE_UPLOAD_REGEX.test(getErrorMessage(error));
}

/**
 * 目标站「永远不会接受」的文件类型（例如 bwiki 不收 `.webp` / `.ico`）。
 *
 * 这类错误重试多少次都一样，继续重试只会把条目推到熔断并刷日志，
 * 因此直接按「跳过」收敛，由忽略名单决定要不要显式记账。
 */
const UNSUPPORTED_UPLOAD_REGEX =
  /filetype-banned|filetype-unrecognized|文件类型.*(?:不允许|禁止)|not a permitted file type/i;

export function isUnsupportedUploadError(error: unknown): boolean {
  return UNSUPPORTED_UPLOAD_REGEX.test(getErrorMessage(error));
}
