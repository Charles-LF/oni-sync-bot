import { formatWikiTime, quoteLines } from "./common";

export interface FeedbackReplyInput {
  id: number;
  userId?: string;
  /** 平台标识，`qq` 时使用官方 at 标签 */
  platform?: string;
  content: string;
  replyContent: string;
  repliedBy?: string;
  repliedAt?: number;
  /** 回复附带的图片 */
  images?: FeedbackImageRef[];
}

/** QQ 官方 markdown 的 @ 标签 */
export function qqMention(userId?: string): string {
  const id = (userId ?? "").trim();
  if (!id) return "";
  return `<qqbot-at-user id="${id}" />`;
}


/**
 * 清理 QQ 适配器消息元素拼进文本的 `<img .../>` 标记。
 * 旧工单 / 关单理由里也可能残留，展示与写入前都统一过滤。
 */
export function stripImageMarkup(value: unknown): string {
  return String(value ?? "")
    .replace(/<img\b[^>]*>/gi, "")
    .replace(/<image\b[^>]*>[\s\S]*?<\/image>/gi, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n[ \t]+/g, "\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

/** 工单 / 评论图片引用：url 为公网可访问地址 */
export interface FeedbackImageRef {
  url: string;
  width?: number;
  height?: number;
}

/** QQ markdown 图片语法：必须带 #宽px #高px，否则 QQ 只显示 alt 文字 */
function formatQqImages(
  images: FeedbackImageRef[] | undefined,
  prefix = "图片",
): string[] {
  return (images ?? [])
    .filter((image) => image && String(image.url ?? "").trim())
    .map((image, index) => {
      const width = Math.max(1, Math.round(Number(image.width) || 240));
      const height = Math.max(1, Math.round(Number(image.height) || 180));
      return `![${prefix}${index + 1} #${width}px #${height}px](${image.url})`;
    });
}

function formatTextImages(images: FeedbackImageRef[] | undefined): string[] {
  return (images ?? [])
    .filter((image) => image && String(image.url ?? "").trim())
    .map((image, index) => `📷 图片${index + 1}：${image.url}`);
}

/** 工单状态的中文展示（pending / replied / closed） */
export function describeFeedbackStatus(status?: string): string {
  if (status === "closed") return "已关闭";
  if (status === "replied") return "已回复";
  return "待处理";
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
  /** 工单附带图片 */
  images?: FeedbackImageRef[];
}

export function formatFeedbackTicket(input: FeedbackTicketInput): string {
  const isQQ = (input.platform ?? "").toLowerCase() === "qq";
  const rawContent = stripImageMarkup(input.content);
  const content =
    rawContent || (input.images?.length ? "（见图片）" : "（空）");
  const at = input.createdAt
    ? formatWikiTime(new Date(input.createdAt).toISOString())
    : "";
  const mentions = (input.mentions ?? [])
    .map((id) => String(id ?? "").trim())
    .filter(Boolean);
  const userName = (input.userName ?? "").trim();
  // 群里只展示昵称，不回显 openid；老工单没有昵称就显示「未知」
  const submitter = userName || "未知";
  const textImages = formatTextImages(input.images);

  if (!isQQ) {
    return [
      ...(mentions.length ? [`@${mentions.join(" @")}`, ""] : []),
      `📩 新反馈工单 #${input.id}`,
      "",
      "📝 反馈内容",
      content,
      ...(textImages.length ? ["", ...textImages] : []),
      "",
      "—— 工单信息 ——",
      `👤 提交者：${submitter}`,
      `⏱️ 时间：${at || "-"}`,
      "",
      `回复：feedback.reply ${input.id} <内容>`,
      "查看列表：反馈列表",
    ].join("\n");
  }

  const atTags = mentions.map(qqMention).filter(Boolean);
  const qqImages = formatQqImages(input.images);

  return [
    ...(atTags.length ? [atTags.join(" "), ""] : []),
    `**📩 缺氧 BWiki | 新反馈工单 #${input.id}**`,
    "",
    // 内容优先：管理员先看到反馈本身，工单号 / 提交人等放到下面的引用块里
    "> **📝 反馈内容**",
    ...quoteLines(content),
    ...(qqImages.length ? ["", ...qqImages] : []),
    "",
    "---",
    `> **👤 提交者：** ${submitter}`,
    ...(at ? [`> **⏱️ 提交时间：** ${at}`] : []),
    // 处理引导在 QQ 下由卡片按钮承担（回复反馈 / 反馈列表），这里不再写命令
  ].join("\n");
}

/** 每日工单提醒 / 列表里的一行：工单号 + 时间 + 提交者昵称 */
export interface FeedbackDailyReportItem {
  id: number;
  userName?: string;
  createdAt?: number;
  /** pending / replied / closed；`pending` 会额外标注「待回复」 */
  status?: string;
}

export interface FeedbackDailyReportInput {
  /** 推送 bot 的平台标识，`qq` 时用 markdown 卡片 */
  platform?: string;
  /** 未关闭工单总数 */
  openTotal: number;
  /** 其中还没人回复的条数（0 时不展示） */
  pendingTotal?: number;
  /** 其中最近 24 小时新增的条数（0 时不展示） */
  recentTotal?: number;
  items: FeedbackDailyReportItem[];
  /** 列表 / 详情命令的简短别名 */
  listCommand?: string;
  viewCommand?: string;
}

/**
 * 每日工单提醒：未关闭数量 + 工单号 / 时间 / 昵称清单 + 查看命令提示。
 *
 * 与工单卡片同一套样式（粗体标题 + `---` + 引用块），非 QQ 场景退化为纯文本。
 */
export function formatFeedbackDailyReport(
  input: FeedbackDailyReportInput,
): string {
  const isQQ = (input.platform ?? "").toLowerCase() === "qq";
  const openTotal = Math.max(0, Number(input.openTotal) || 0);
  const pendingTotal = Math.max(0, Number(input.pendingTotal) || 0);
  const recentTotal = Math.max(0, Number(input.recentTotal) || 0);
  const listCommand = input.listCommand || "反馈列表";
  const viewCommand = input.viewCommand || "反馈详情";
  const items = (input.items ?? []).filter((item) => item && item.id > 0);

  const extras = [
    pendingTotal > 0 ? `待回复 ${pendingTotal} 条` : "",
    recentTotal > 0 ? `近 24 小时新增 ${recentTotal} 条` : "",
  ].filter(Boolean);
  const countLine = `未关闭：${openTotal} 条${
    extras.length ? `（${extras.join(" · ")}）` : ""
  }`;
  const itemLines = items.map((item) => {
    const at = item.createdAt
      ? formatWikiTime(new Date(item.createdAt).toISOString())
      : "-";
    const who = (item.userName ?? "").trim() || "未知";
    const status = item.status === "pending" ? " · 待回复" : "";
    return `#${item.id} · ${at} · ${who}${status}`;
  });
  const hidden = openTotal - items.length;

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
      : ["", "> ✅ 目前没有未关闭工单"]),
    ...(hidden > 0 ? [`> …还有 ${hidden} 条未列出`] : []),
    "",
    "---",
    `> **📋 查看列表：** \`${listCommand}\``,
    `> **🔍 查看详情：** \`${viewCommand} <工单号>\``,
  ].join("\n");
}

// ------------------------------------------------------------ 工单：提交 / 补充 / 关单 / 详情

function feedbackItemLine(item: FeedbackDailyReportItem): string {
  const at = item.createdAt
    ? formatWikiTime(new Date(item.createdAt).toISOString())
    : "-";
  const who = (item.userName ?? "").trim() || "未知";
  const status = item.status === "pending" ? " · 待回复" : "";
  return `#${item.id} · ${at} · ${who}${status}`;
}

export interface FeedbackAcceptedInput {
  id: number;
  platform?: string;
  /** 本群是否允许机器人主动发消息；false 时提示「可能收不到回复」 */
  allowProactive?: boolean;
  /** 反馈页地址（独立网页 /feedback），QQ 下作为跳转按钮 */
  feedbackUrl?: string;
  createdAt?: number;
}

/** 提交成功后的被动回复：QQ 走 markdown；缺主动消息权限时给出提醒与反馈页入口 */
export function formatFeedbackAccepted(input: FeedbackAcceptedInput): string {
  const isQQ = (input.platform ?? "").toLowerCase() === "qq";
  const at = input.createdAt
    ? formatWikiTime(new Date(input.createdAt).toISOString())
    : "";
  const url = (input.feedbackUrl ?? "").trim();
  const warn = input.allowProactive === false;

  if (!isQQ) {
    return [
      `✅ 反馈已提交，工单号：#${input.id}`,
      ...(at ? [`⏱️ 提交时间：${at}`] : []),
      "",
      warn
        ? "⚠️ 本群机器人没有主动消息权限，管理员回复后你可能收不到通知；" +
          "请群主在群设置中开启机器人的主动消息，或稍后到反馈页查看。"
        : "管理员回复后会推送到本群，也可以随时用「反馈详情 <工单号>」查看进度。",
      ...(url ? ["", `📮 反馈页：${url}`] : []),
    ].join("\n");
  }

  return [
    "**✅ 缺氧 BWiki | 反馈已提交**",
    "",
    `> **🎫 工单号：** #${input.id}`,
    ...(at ? [`> **⏱️ 提交时间：** ${at}`] : []),
    ...(warn
      ? [
          "",
          "---",
          "> **⚠️ 本群未开启「主动消息」权限**",
          "> 机器人无法主动发消息，管理员回复后你**可能收不到通知**。",
          "> 请群主在「群设置 → 机器人 → 允许主动消息」中开启，",
          "> 也可以点下方按钮到反馈页查看进度。",
        ]
      : [
          "",
          "> 管理员回复后会推送到本群；也可以点下方「查看进度」或「网页查看」按钮随时查看。",
        ]),
  ].join("\n");
}

export interface FeedbackCommentInput {
  id: number;
  platform?: string;
  userName?: string;
  content: string;
  createdAt?: number;
  /** 讨论区当前条数（可选，用于提示） */
  commentTotal?: number;
  /** 评论附带图片 */
  images?: FeedbackImageRef[];
}

/** 提交者补充内容后给管理员群的提醒卡片 */
export function formatFeedbackComment(input: FeedbackCommentInput): string {
  const isQQ = (input.platform ?? "").toLowerCase() === "qq";
  const rawContent = stripImageMarkup(input.content);
  const content =
    rawContent || (input.images?.length ? "（见图片）" : "（空）");
  const at = input.createdAt
    ? formatWikiTime(new Date(input.createdAt).toISOString())
    : "";
  const who = (input.userName ?? "").trim() || "未知";
  const total = Math.max(0, Number(input.commentTotal) || 0);
  const textImages = formatTextImages(input.images);

  if (!isQQ) {
    return [
      `💬 工单 #${input.id} 有新补充`,
      "",
      `👤 补充人：${who}`,
      ...(at ? [`⏱️ 时间：${at}`] : []),
      "",
      "💬 补充内容",
      content,
      ...(textImages.length ? ["", ...textImages] : []),
      "",
      `回复：feedback.reply ${input.id} <内容>`,
      `查看详情：feedback.view ${input.id}`,
    ].join("\n");
  }

  const qqImages = formatQqImages(input.images);
  return [
    `**💬 缺氧 BWiki | 工单 #${input.id} 有新补充**`,
    "",
    `> **👤 补充人：** ${who}`,
    ...(at ? [`> **⏱️ 时间：** ${at}`] : []),
    ...(total > 0 ? [`> **🧵 讨论：** 共 ${total} 条`] : []),
    "",
    "---",
    "> **💬 补充内容**",
    ...quoteLines(content),
    ...(qqImages.length ? ["", ...qqImages] : []),
    "",
    "---",
    "> **🛠️ 处理：** 点击下方「回复反馈」继续讨论",
  ].join("\n");
}

export interface FeedbackClosedInput {
  id: number;
  /** 提交者（平台内的 userId），QQ 下用它生成官方 at 标签；空则不 @ */
  userId?: string;
  platform?: string;
  closedBy?: string;
  reason?: string;
  closedAt?: number;
}

/**
 * 关单后推给提交者的通知。
 *
 * 和回复回推一样开头先 @ 提交者：QQ 下 @ 必须用官方 `<qqbot-at-user>` 才会真的
 * 提醒到人；其它平台退化成 `@id` 纯文本。
 */
export function formatFeedbackClosed(input: FeedbackClosedInput): string {
  const isQQ = (input.platform ?? "").toLowerCase() === "qq";
  const mention = isQQ
    ? qqMention(input.userId)
    : input.userId
      ? `@${input.userId}`
      : "";
  const who = (input.closedBy ?? "").trim() || "管理员";
  const reason = stripImageMarkup(input.reason);
  const at = input.closedAt
    ? formatWikiTime(new Date(input.closedAt).toISOString())
    : "";

  if (!isQQ) {
    return [
      ...(mention ? [mention, ""] : []),
      `🔒 工单 #${input.id} 已关闭`,
      "",
      `👤 关单人：${who}`,
      ...(at ? [`⏱️ 时间：${at}`] : []),
      ...(reason ? [`📝 理由：${reason}`] : []),
      "",
      "该工单不再接受补充；如需继续反馈，请提交新工单。",
    ].join("\n");
  }

  return [
    ...(mention ? [mention, ""] : []),
    `**🔒 缺氧 BWiki | 工单 #${input.id} 已关闭**`,
    "",
    `> **👤 关单人：** ${who}`,
    ...(at ? [`> **⏱️ 时间：** ${at}`] : []),
    ...(reason ? [`> **📝 理由：** ${reason}`] : []),
    "",
    "---",
    "> 该工单不再接受补充；如需继续反馈，请用 `反馈 <内容>` 新建工单。",
  ].join("\n");
}

/** 讨论区一条消息（`feedback.view` 用） */
export interface FeedbackThreadEntry {
  role: "user" | "admin" | "system";
  userName?: string;
  content: string;
  createdAt?: number;
  images?: FeedbackImageRef[];
}

export interface FeedbackThreadInput {
  id: number;
  platform?: string;
  status?: string;
  userName?: string;
  channelId?: string;
  content: string;
  createdAt?: number;
  entries?: FeedbackThreadEntry[];
  closedBy?: string;
  closedAt?: number;
  closeReason?: string;
  images?: FeedbackImageRef[];
}

const ROLE_LABEL: Record<FeedbackThreadEntry["role"], string> = {
  user: "提交者",
  admin: "管理员",
  system: "系统",
};

/** 工单详情卡片：内容 + 完整讨论 + 关单信息 */
export function formatFeedbackThread(input: FeedbackThreadInput): string {
  const isQQ = (input.platform ?? "").toLowerCase() === "qq";
  const at = input.createdAt
    ? formatWikiTime(new Date(input.createdAt).toISOString())
    : "";
  const status = describeFeedbackStatus(input.status);
  const who = (input.userName ?? "").trim() || "未知";
  const entryList = input.entries ?? [];
  const commentTotal = entryList.length;
  const cleanContent = stripImageMarkup(input.content);
  const cleanCloseReason = stripImageMarkup(input.closeReason);

  const textImages = formatTextImages(input.images);
  if (!isQQ) {
    return [
      `📮 工单 #${input.id}（${status}）`,
      "",
      `👤 提交者：${who}`,
      `💬 频道：${input.channelId || "未知"}`,
      ...(at ? [`⏱️ 提交时间：${at}`] : []),
      "",
      "📝 反馈内容",
      cleanContent || (input.images?.length ? "（见图片）" : "（空）"),
      ...(textImages.length ? ["", ...textImages] : []),
      ...(entryList.length
        ? [
            "",
            `💬 讨论（${commentTotal} 条）`,
            ...entryList.map((entry) => {
              const time = entry.createdAt
                ? formatWikiTime(new Date(entry.createdAt).toISOString())
                : "-";
              const entryImages = formatTextImages(entry.images);
              const entryContent = stripImageMarkup(entry.content);
              return [
                `[${ROLE_LABEL[entry.role]}] ${entry.userName || "未知"} · ${time}`,
                entryContent || (entry.images?.length ? "（见图片）" : "（空）"),
                ...entryImages,
              ].join("\n");
            }),
          ]
        : []),
      ...(input.status === "closed"
        ? [
            "",
            `🔒 已由 ${input.closedBy || "管理员"} 关闭${
              cleanCloseReason ? `：${cleanCloseReason}` : ""
            }`,
          ]
        : []),
      "",
      ...(input.status === "closed"
        ? [`查看列表：反馈列表`]
        : [
            `补充内容：feedback.comment ${input.id} <内容>`,
            `关闭工单：feedback.close ${input.id} [理由]`,
          ]),
    ].join("\n");
  }

  const qqImages = formatQqImages(input.images);
  return [
    `**📮 缺氧 BWiki | 工单 #${input.id}（${status}）**`,
    "",
    `> **👤 提交者：** ${who}`,
    ...(at ? [`> **⏱️ 提交时间：** ${at}`] : []),
    ...(input.channelId ? [`> **💬 频道：** ${input.channelId}`] : []),
    "",
    "---",
    "> **📝 反馈内容**",
    ...quoteLines(cleanContent || (input.images?.length ? "（见图片）" : "（空）")),
    ...(qqImages.length ? ["", ...qqImages] : []),
    ...(entryList.length
      ? [
          "",
          "---",
          `> **💬 讨论（${commentTotal} 条）**`,
          "",
          ...entryList.flatMap((entry) => {
            const time = entry.createdAt
              ? formatWikiTime(new Date(entry.createdAt).toISOString())
              : "";
            const name = `**${ROLE_LABEL[entry.role]} ${entry.userName || "未知"}**${
              time ? ` · ${time}` : ""
            }`;
            const entryImages = formatQqImages(entry.images);
            const entryContent = stripImageMarkup(entry.content);
            return [
              `> ${name}`,
              ...quoteLines(
                entryContent || (entry.images?.length ? "（见图片）" : "（空）"),
              ),
              ...(entryImages.length ? ["", ...entryImages] : []),
              "",
            ];
          }),
        ]
      : []),
    ...(input.status === "closed"
      ? [
          "---",
          `> **🔒 已关闭：** ${input.closedBy || "管理员"}${
            input.closedAt
              ? ` · ${formatWikiTime(new Date(input.closedAt).toISOString())}`
              : ""
          }`,
          ...(cleanCloseReason
            ? [`> **📝 关单理由：** ${cleanCloseReason}`]
            : []),
        ]
      : []),
  ].join("\n");
}

export interface FeedbackListCardInput {
  platform?: string;
  rows: FeedbackDailyReportItem[];
  /** 未关闭总数（可能大于 rows.length） */
  total?: number;
}

/** 未关闭工单列表卡片（`feedback.list` 命令） */
export function formatFeedbackListCard(input: FeedbackListCardInput): string {
  const isQQ = (input.platform ?? "").toLowerCase() === "qq";
  const rows = (input.rows ?? []).filter((row) => row && row.id > 0);
  const total = Math.max(rows.length, Number(input.total) || 0);

  if (!isQQ) {
    return [
      `📮 未关闭工单（${total} 条）：`,
      ...rows.map((row) => {
        const at = row.createdAt
          ? formatWikiTime(new Date(row.createdAt).toISOString())
          : "-";
        return `#${row.id} ${at} @${row.userName || "未知"}`;
      }),
      ...(total > rows.length ? [`…还有 ${total - rows.length} 条未列出`] : []),
      "",
      "查看详情：feedback.view <工单号>",
    ].join("\n");
  }

  return [
    `**📮 缺氧 BWiki | 未关闭工单（${total}）**`,
    "",
    ...(rows.length
      ? rows.map((row) => `> 🎫 ${feedbackItemLine(row)}`)
      : ["> ✅ 当前没有未关闭工单"]),
    ...(total > rows.length ? [`> …还有 ${total - rows.length} 条未列出`] : []),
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

  const summary = stripImageMarkup(input.content).replace(/\s+/g, " ");
  const brief = summary.length > 120 ? `${summary.slice(0, 120)}…` : summary || "（空）";
  const reply =
    stripImageMarkup(input.replyContent) ||
    (input.images?.length ? "（见图片）" : "（空）");
  const at = input.repliedAt
    ? formatWikiTime(new Date(input.repliedAt).toISOString())
    : "";
  const who = input.repliedBy || "管理员";
  const textImages = formatTextImages(input.images);

  if (!isQQ) {
    return [
      ...(mention ? [mention, ""] : []),
      `📮 工单 #${input.id} 已回复（仍在讨论中，确认解决后管理员会关单）`,
      "",
      "💬 原反馈",
      brief,
      "",
      "📝 管理员回复",
      reply,
      ...(textImages.length ? ["", ...textImages] : []),
      "",
      `⏱️ ${at ? `${at} · ` : ""}来自 ${who}`,
      "",
      `补充内容：feedback.comment ${input.id} <内容>`,
      `查看详情：feedback.view ${input.id}`,
    ].join("\n");
  }

  const qqImages = formatQqImages(input.images);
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
    ...(qqImages.length ? ["", ...qqImages] : []),
    "",
    "---",
    ...(at ? [`> **⏱️ 回复时间：** ${at}`] : []),
    `> **👤 回复人：** ${who}`,
    "> **🔄 工单状态：** 未关闭，可继续补充讨论",
  ].join("\n");
}

/** 全量同步的结束摘要：控制台、群通知与 last_result 共用 */
