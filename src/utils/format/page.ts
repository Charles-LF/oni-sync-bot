import { clipDiff, formatSizeDiff } from "./common";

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
