import { Logger } from "koishi";
import { pinyin } from "pinyin-pro";

// 时间 / 频道 ID / 摘要截断属于纯格式化，统一放在 format.ts；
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

function getErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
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
  getErrorMessage,
  normalizeImageTitle,
  stripImagePrefix,
};
