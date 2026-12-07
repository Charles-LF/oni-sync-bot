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

export interface PageChangeCardInput {
  title: string;
  user: string;
  /** 已格式化的时间 */
  time: string;
  sizeDiff: number;
  comment?: string;
  /** 原始 diff / 新建页面摘要，由 clipDiff 统一截断 */
  diffText: string;
}

/**
 * GitHub 风格的“单条页面变动卡片”。
 *
 * 使用数组 join 而不是模板字符串：```diff 围栏里的反引号不会触发转义问题。
 * 底部不再拼裸链接——对比地址交给 QQ 卡片按钮，避免同一条消息里链接重复出现。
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
  ];

  return lines.join("\n");
}

export interface BurstSummaryInput {
  /** 本轮候推送的总条数 */
  total: number;
  /** 已格式化的时间 */
  time: string;
  /** 摘要里展示的条目（调用方取前 N 条） */
  shown: Array<{ title: string; sizeDiff: number; user: string }>;
  /** 未展示 / 只入库的条数 */
  remaining: number;
}

/**
 * 大爆发时的汇总卡片：单条消息代替几十条卡片，避免触发 QQ 刷屏风控。
 *
 * 对比地址不放在正文里，统一交给底部「同步记录」按钮进控制台查看。
 */
export function formatBurstSummary(input: BurstSummaryInput): string {
  const lines = [
    "🐙 缺氧 BWiki | 批量页面变动",
    `⏱️ 时间：${input.time}`,
    `📊 本轮共 ${input.total} 条更改，为避免刷屏已折叠为一条汇总`,
    "",
    `📄 最新 ${input.shown.length} 条：`,
    ...input.shown.map(
      (item) =>
        `• ${item.title || "未知页面"} ${formatSizeDiff(item.sizeDiff)} 字节 @${item.user || "未知"}`,
    ),
  ];

  if (input.remaining > 0) {
    lines.push(`… 其余 ${input.remaining} 条已完成入库`);
  }

  lines.push("", "👉 完整列表与逐条对比请点下方「同步记录」");
  return lines.join("\n");
}

/**
 * 工单回复回推文案。
 *
 * QQ 走 markdown：@ 必须用官方的 `<qqbot-at-user id="..." />` 才会真的提醒到人
 * （纯文本 `@openid` 只会显示一串 ID）；其它平台退化成 `@id` 纯文本。
 */
export interface FeedbackReplyInput {
  id: number;
  userId?: string;
  /** 平台标识，`qq` 时使用官方 at 标签 */
  platform?: string;
  content: string;
  replyContent: string;
  repliedBy?: string;
  repliedAt?: number;
}

/** QQ 官方 markdown 的 @ 标签 */
export function qqMention(userId?: string): string {
  const id = (userId ?? "").trim();
  if (!id) return "";
  return `<qqbot-at-user id="${id}" />`;
}

/** 一行文本 → markdown 引用块（多行内容逐行加 `>`，避免引用被截断） */
function quoteLines(text: string): string[] {
  return text
    .split("\n")
    .map((line) => `> ${line}`.trimEnd());
}

/**
 * 工单提醒卡片（推送给管理员群）。
 *
 * 与回复卡片同一套样式：粗体标题 + `---` 分隔线 + 引用块；
 * 非 QQ 场景退化成纯文本。
 */
export interface FeedbackTicketInput {
  id: number;
  /** 提交者显示名（QQ 群昵称 / 用户名），空时显示「未知」 */
  userName?: string;
  /** 推送 bot 的平台标识，`qq` 时用 markdown 卡片 */
  platform?: string;
  content: string;
  createdAt?: number;
  /** 卡片开头 @ 的管理员（QQ openid），空则不 @ */
  mentions?: string[];
}

export function formatFeedbackTicket(input: FeedbackTicketInput): string {
  const isQQ = (input.platform ?? "").toLowerCase() === "qq";
  const content = (input.content ?? "").trim() || "（空）";
  const at = input.createdAt
    ? formatWikiTime(new Date(input.createdAt).toISOString())
    : "";
  const mentions = (input.mentions ?? [])
    .map((id) => String(id ?? "").trim())
    .filter(Boolean);
  const userName = (input.userName ?? "").trim();
  // 群里只展示昵称，不回显 openid；老工单没有昵称就显示「未知」
  const submitter = userName || "未知";

  if (!isQQ) {
    return [
      ...(mentions.length ? [`@${mentions.join(" @")}`, ""] : []),
      `📩 新反馈工单 #${input.id}`,
      "",
      "📝 反馈内容",
      content,
      "",
      "—— 工单信息 ——",
      `👤 提交者：${submitter}`,
      `⏱️ 时间：${at || "-"}`,
      "",
      `回复：feedback.reply ${input.id} <内容>`,
    ].join("\n");
  }

  const atTags = mentions.map(qqMention).filter(Boolean);

  return [
    ...(atTags.length ? [atTags.join(" "), ""] : []),
    `**📩 缺氧 BWiki | 新反馈工单 #${input.id}**`,
    "",
    // 内容优先：管理员先看到反馈本身，工单号 / 提交人等放到下面的引用块里
    "> **📝 反馈内容**",
    ...quoteLines(content),
    "",
    "---",
    `> **👤 提交者：** ${submitter}`,
    ...(at ? [`> **⏱️ 提交时间：** ${at}`] : []),
    `> **🛠️ 处理：** \`feedback.reply ${input.id} <回复内容>\` 或到控制台「反馈工单」`,
  ].join("\n");
}

/** 每日工单提醒里的一行：工单号 + 时间 + 提交者昵称 */
export interface FeedbackDailyReportItem {
  id: number;
  userName?: string;
  createdAt?: number;
}

export interface FeedbackDailyReportInput {
  /** 推送 bot 的平台标识，`qq` 时用 markdown 卡片 */
  platform?: string;
  /** 当前待处理工单总数 */
  pendingTotal: number;
  /** 其中最近 24 小时新增的条数（0 时不展示） */
  recentTotal?: number;
  items: FeedbackDailyReportItem[];
  /** 列表 / 详情命令的简短别名 */
  listCommand?: string;
  viewCommand?: string;
}

/**
 * 每日工单提醒：待处理数量 + 工单号 / 时间 / 昵称清单 + 查看命令提示。
 *
 * 与工单卡片同一套样式（粗体标题 + `---` + 引用块），非 QQ 场景退化为纯文本。
 */
export function formatFeedbackDailyReport(
  input: FeedbackDailyReportInput,
): string {
  const isQQ = (input.platform ?? "").toLowerCase() === "qq";
  const pendingTotal = Math.max(0, Number(input.pendingTotal) || 0);
  const recentTotal = Math.max(0, Number(input.recentTotal) || 0);
  const listCommand = input.listCommand || "反馈列表";
  const viewCommand = input.viewCommand || "反馈详情";
  const items = (input.items ?? []).filter((item) => item && item.id > 0);

  const countLine = `待处理：${pendingTotal} 条${
    recentTotal > 0 ? `（近 24 小时新增 ${recentTotal} 条）` : ""
  }`;
  const itemLines = items.map((item) => {
    const at = item.createdAt
      ? formatWikiTime(new Date(item.createdAt).toISOString())
      : "-";
    const who = (item.userName ?? "").trim() || "未知";
    return `#${item.id} · ${at} · ${who}`;
  });
  const hidden = pendingTotal - items.length;

  if (!isQQ) {
    return [
      "📮 每日工单提醒",
      "",
      countLine,
      ...(itemLines.length ? ["", ...itemLines] : []),
      ...(hidden > 0 ? [`…还有 ${hidden} 条未列出`] : []),
      "",
      `查看列表：${listCommand}`,
      `查看详情：${viewCommand} <工单号>`,
    ].join("\n");
  }

  return [
    "**📮 缺氧 BWiki | 每日工单提醒**",
    "",
    `> **⏳ ${countLine}**`,
    ...(itemLines.length
      ? ["", "---", ...itemLines.map((line) => `> 🎫 ${line}`)]
      : ["", "> ✅ 目前没有待处理工单"]),
    ...(hidden > 0 ? [`> …还有 ${hidden} 条未列出`] : []),
    "",
    "---",
    `> **📋 查看列表：** \`${listCommand}\``,
    `> **🔍 查看详情：** \`${viewCommand} <工单号>\``,
  ].join("\n");
}

/**
 * 工单回复回推文案。
 *
 * QQ 走「卡片」样式：粗体标题 + `---` 分隔线 + 引用块，和查词结果卡片一致；
 * @ 必须用官方 `<qqbot-at-user id="..." />` 才会真的提醒到人。
 * 其它场景（命令回执 / 手动转达）退化成纯文本，不出现星号与引用符。
 */
export function formatFeedbackReply(input: FeedbackReplyInput): string {
  const isQQ = (input.platform ?? "").toLowerCase() === "qq";
  const mention = isQQ
    ? qqMention(input.userId)
    : input.userId
      ? `@${input.userId}`
      : "";

  const summary = (input.content ?? "").replace(/\s+/g, " ").trim();
  const brief = summary.length > 120 ? `${summary.slice(0, 120)}…` : summary || "（空）";
  const reply = (input.replyContent ?? "").trim() || "（空）";
  const at = input.repliedAt
    ? formatWikiTime(new Date(input.repliedAt).toISOString())
    : "";
  const who = input.repliedBy || "管理员";

  if (!isQQ) {
    return [
      ...(mention ? [mention, ""] : []),
      `📮 工单 #${input.id} 已回复`,
      "",
      "💬 原反馈",
      brief,
      "",
      "📝 管理员回复",
      reply,
      "",
      `⏱️ ${at ? `${at} · ` : ""}来自 ${who}`,
    ].join("\n");
  }

  return [
    ...(mention ? [mention, ""] : []),
    "**📮 缺氧 BWiki | 反馈回复**",
    "",
    `**🎫 工单号：** #${input.id}`,
    "",
    "---",
    "> **💬 原反馈**",
    ...quoteLines(brief),
    "",
    "---",
    "> **📝 管理员回复**",
    ...quoteLines(reply),
    "",
    "---",
    ...(at ? [`> **⏱️ 回复时间：** ${at}`] : []),
    `> **👤 回复人：** ${who}`,
  ].join("\n");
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
