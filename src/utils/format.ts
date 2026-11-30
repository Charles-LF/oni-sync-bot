/**
 * 纯文本拼接与格式化（无 I/O、无 Koishi 依赖）。
 *
 * 这里集中放“给人看”的字符串：时间、字节数、diff 截断、QQ 卡片。
 * 用数组 join 拼接多行文本，避免在模板字符串里转义 Markdown 代码块的反引号。
 */

/** MediaWiki ISO 时间 → 北京时间可读字符串（与运行机器时区无关） */
export function formatWikiTime(isoString: string): string {
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) return isoString;

  const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000;
  const beijing = new Date(date.getTime() + BEIJING_OFFSET_MS);
  const pad = (n: number) => String(n).padStart(2, "0");

  const y = beijing.getUTCFullYear();
  const m = pad(beijing.getUTCMonth() + 1);
  const d = pad(beijing.getUTCDate());
  const hh = pad(beijing.getUTCHours());
  const mm = pad(beijing.getUTCMinutes());

  return `${y}-${m}-${d} ${hh}:${mm}`;
}

/** 字节变化量：+123 / -45 / ±0 */
export function formatSizeDiff(diff: number): string {
  if (!Number.isFinite(diff) || diff === 0) return "±0";
  return diff > 0 ? `+${diff}` : `${diff}`;
}

/** 规范化 channelId：兼容 group: / channel: / qq: 前缀 */
export function normalizeChannelId(rawId: string): string {
  const trimmed = (rawId ?? "").trim();
  if (!trimmed) return "";
  const lower = trimmed.toLowerCase();
  if (lower.startsWith("group:")) return trimmed.slice(6).trim();
  if (lower.startsWith("channel:")) return trimmed.slice(8).trim();
  if (lower.startsWith("qq:")) return trimmed.slice(3).trim();
  return trimmed;
}

/** 截断摘要到指定长度，超出部分用 ... */
export function truncateComment(text: string, max = 10): string {
  const clean = (text ?? "").trim();
  if (!clean) return "";
  if (clean.length <= max) return clean;
  return `${clean.slice(0, max)}...`;
}

/** 代码块里再出现反引号会把围栏提前闭合，这里换成相近的全角符号 */
export function sanitizeCodeBlock(text: string): string {
  return (text ?? "").replace(/```/g, "ˋˋˋ");
}

/**
 * 截断 diff：超过字符数或行数上限时截断，并追加固定提示。
 *
 * 返回“行数组”，调用方直接展开进 ```diff 代码块即可，
 * 不在这里拼接围栏，避免反引号出现在模板字符串里。
 */
export function clipDiff(
  text: string,
  maxChars = 1500,
  maxLines = 40,
): string[] {
  const normalized = sanitizeCodeBlock(text ?? "")
    .replace(/\r\n/g, "\n")
    .replace(/\s+$/g, "");

  if (!normalized) return ["（未获取到差异内容）"];

  const allLines = normalized.split("\n");
  let lines = allLines;
  let truncated = false;

  if (lines.length > maxLines) {
    lines = lines.slice(0, maxLines);
    truncated = true;
  }

  let body = lines.join("\n");
  if (body.length > maxChars) {
    body = body.slice(0, maxChars);
    truncated = true;
  }

  const result = body.split("\n");
  if (truncated) result.push("... (内容过长，已达显示上限)");
  return result;
}

export interface PageChangeCardInput {
  title: string;
  user: string;
  /** 已格式化的时间 */
  time: string;
  sizeDiff: number;
  comment?: string;
  /** 原始 diff / 新建页面摘要，由 clipDiff 统一截断 */
  diffText: string;
  diffUrl: string;
  /** 底部链接文案，日志事件用「同步记录」 */
  diffLabel?: string;
}

/**
 * GitHub 风格的“单条页面变动卡片”。
 *
 * 使用数组 join 而不是模板字符串：```diff 围栏里的反引号不会触发转义问题。
 */
export function formatPageChangeCard(input: PageChangeCardInput): string {
  const comment = (input.comment ?? "").trim() || "无";
  const diffLines = clipDiff(input.diffText, 1500, 40);

  const lines = [
    "🐙 缺氧 BWiki | 页面变动",
    `🏷️ 页面：${input.title}`,
    `👤 用户：${input.user || "未知"}`,
    `⏱️ 时间：${input.time} | 变更：${formatSizeDiff(input.sizeDiff)} 字节`,
    "",
    "📝 提交摘要：",
    comment,
    "",
    "📄 变更详情：",
    "```diff",
    ...diffLines,
    "```",
    `🔗 ${input.diffLabel ?? "点击查看对比"}：${input.diffUrl}`,
  ];

  return lines.join("\n");
}

/** 全量同步的结束摘要：控制台、群通知与 last_result 共用 */
export function describeFullSync(
  target: "pages" | "images" | "modules",
  stats: { total: number; synced: number; skipped: number; failed: number },
): string {
  const meta = {
    pages: { label: "页面", unit: "个", verb: "同步" },
    images: { label: "图片", unit: "张", verb: "转存" },
    modules: { label: "模块", unit: "个", verb: "同步" },
  }[target];

  return `${meta.label} ${stats.total} ${meta.unit}：${meta.verb} ${stats.synced}、跳过 ${stats.skipped}、失败 ${stats.failed}`;
}

/** 把站点域名规范成带协议的 URL */
export function siteUrl(site: string): string {
  const trimmed = (site ?? "").trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  return /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
}

/** MediaWiki 对比链接（默认指向原站，因为修订号属于原站） */
export function buildMediaWikiDiffUrl(
  baseSite: string,
  title: string,
  revid: string,
  parentid?: string,
): string {
  const base = siteUrl(baseSite);
  const params = [
    `title=${encodeURIComponent(title)}`,
    `diff=${encodeURIComponent(revid || "prev")}`,
  ];
  if (parentid) params.push(`oldid=${encodeURIComponent(parentid)}`);
  return `${base}/index.php?${params.join("&")}`;
}
