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
 * 给 diff 的 + / - / 空格标记后面补一个空格。
 *
 * QQ 的 monospace 代码块里 `+正文` 会贴在一起很难读，
 * 补成 `+ 正文` 后行首标记与内容有固定间隔（已经是空格的不重复补）。
 */
export function padDiffGutter(lines: string[]): string[] {
  return lines.map((line) => {
    const marker = line[0];
    if (!marker) return line;
    if (marker !== "+" && marker !== "-" && marker !== " ") return line;

    const rest = line.slice(1);
    if (rest.startsWith(" ")) return line;
    return `${marker} ${rest}`;
  });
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

  // 先补行首间距再算长度：截断后的每一行都已经是可读的 `+ 正文`
  const allLines = padDiffGutter(normalized.split("\n"));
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


/** 一行文本 → markdown 引用块（多行内容逐行加 `>`，避免引用被截断） */
export function quoteLines(text: string): string[] {
  return text
    .split("\n")
    .map((line) => `> ${line}`.trimEnd());
}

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

/** 模块 / 模板变更工单里的一行（与 `sync/namespace-watch` 的 WatchedChange 结构兼容） */
