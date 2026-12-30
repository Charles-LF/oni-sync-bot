import type { Context } from "koishi";
import type { Config } from "../../config";
import type {
  FeedbackCommentRow,
  FeedbackRow,
} from "../../services/database";
import type {
  WatchedChange,
  WatchKind,
} from "../../services/sync/namespace-watch";
import { getErrorMessage, logger } from "../../utils/tools";
import {
  formatFeedbackComment,
  formatFeedbackDailyReport,
  formatFeedbackTicket,
  formatWatchedChangeTicket,
  normalizeChannelId,
} from "../../utils/format";
import { resolveTutorialBaseUrl } from "../tutorial/router";
import { formatImageRefs } from "./images";

export async function reportWatchedChanges(
  ctx: Context,
  config: Config,
  kind: WatchKind,
  changes: WatchedChange[],
): Promise<void> {
    const label = kind === "template" ? "模板" : "模块";
    const systemUser = `system:${kind}-sync`;
    const systemName = `${label}同步检测`;
    const channels = adminChannels(config);
    if (!channels.length) {
      logger.warn(`[${label}检测] 未配置管理员群，变更只入库、不生成工单`);
      return;
    }

    const state = ctx.oniSync.watchedTicketState(kind);
    const existing = state.ticketId
      ? await ctx.oniDb.getFeedback(state.ticketId)
      : undefined;
    // 上一张工单已关闭（或被清理）：重新开始计数，否则旧记录会压住新变更
    const openTicketId =
      existing && existing.status !== "closed" ? state.ticketId : undefined;
    let reported = openTicketId ? { ...state.reported } : {};

    const fresh = changes.filter(
      (change) => reported[change.title] !== change.version,
    );
    if (fresh.length === 0) return;

    const text = formatWatchedChangeTicket({ label, changes: fresh });
    const platform = config.notifyBotPlatform || "qq";
    let ticketId = openTicketId;

    if (openTicketId) {
      // 同一张工单只追加新变更，避免每小时刷一张新工单
      await ctx.oniDb.addFeedbackComment(openTicketId, {
        userId: systemUser,
        userName: systemName,
        role: "system",
        content: text,
      });
    } else {
      const row = await ctx.oniDb.createFeedback({
        userId: systemUser,
        userName: systemName,
        channelId: channels[0],
        platform,
        content: text,
      });
      ticketId = row.id;
      reported = {};
      ctx.oniSync.enqueueDirectMessage({
        channelId: channels[0],
        text: `🤖 ${label}同步检测：源站有 ${fresh.length} 个${label}需要处理，已生成工单 #${row.id}`,
        buttons: [
          {
            label: "🔍 查看工单",
            type: "input",
            text: `/反馈详情 ${row.id}`,
            primary: true,
          },
        ],
        label: `${label}变更 #${row.id}`,
      });
    }

    for (const change of changes) reported[change.title] = change.version;
    await ctx.oniSync.saveWatchedTicketState(kind, { ticketId, reported });
    logger.info(
      `[${label}检测] 记录 ${fresh.length} 个${label}变更（工单 #${ticketId}）`,
    );
  }

export async function pushDailyReport(
  ctx: Context,
  config: Config,
): Promise<void> {
    const channels = adminChannels(config);
    if (!channels.length) {
      logger.debug("[反馈] 未配置提醒群，跳过每日工单提醒");
      return;
    }

    const limit = Math.max(1, config.feedbackDailyReportLimit ?? 20);
    let digest: Awaited<ReturnType<typeof ctx.oniDb.feedbackDigest>>;
    try {
      digest = await ctx.oniDb.feedbackDigest(
        Date.now() - 24 * 3600_000,
        limit,
      );
    } catch (error) {
      logger.error(`[反馈] 每日工单提醒读取失败：${getErrorMessage(error)}`);
      return;
    }

    const pageUrl = ctx.oniSync.feedbackPageUrl();
    const reportText = formatFeedbackDailyReport({
      platform: config.notifyBotPlatform || "qq",
      openTotal: digest.openTotal,
      pendingTotal: digest.pendingTotal,
      recentTotal: digest.recentTotal,
      items: digest.entries,
    });
    const text = pageUrl
      ? `${reportText}\n\n🌐 网页处理：${pageUrl}`
      : reportText;

    let queued = 0;
    for (const channelId of channels) {
      if (
        ctx.oniSync.enqueueDirectMessage({
          channelId,
          text,
          buttons:
            config.notifyBotPlatform === "qq"
              ? [
                  {
                    label: "📋 反馈列表",
                    type: "input",
                    text: "/反馈列表",
                    primary: true,
                  },
                  ...(pageUrl
                    ? [
                        {
                          label: "🌐 网页处理",
                          type: "link" as const,
                          href: pageUrl,
                        },
                      ]
                    : []),
                ]
              : undefined,
          label: "每日工单提醒",
        })
      ) {
        queued += 1;
      }
    }

    if (queued) {
      logger.info(
        `[反馈] 每日提醒已入队 ${queued} 个群（未关闭 ${digest.openTotal} 条）`,
      );
    } else {
      logger.warn(
        `[反馈] 每日提醒未入队（推送 bot 未就绪或额度用尽），未关闭 ${digest.openTotal} 条`,
      );
    }
  }

export function adminChannels(config: Config): string[] {
    const configured = (config.feedbackNotifyGroupIds ?? [])
      .map((id) => String(id ?? "").trim())
      .filter(Boolean);
    const targets = configured.length
      ? configured
      : (config.notifyGroupIds ?? [])
          .map((id) => String(id ?? "").trim())
          .filter(Boolean);
    return [...new Set(targets.map(normalizeChannelId))].filter(Boolean);
  }

export function notifyAdmins(
  ctx: Context,
  config: Config,
  row: FeedbackRow,
): void {
    try {
      const channels = adminChannels(config);
      if (!channels.length) {
        logger.debug("[反馈] 未配置提醒群，跳过新工单提醒");
        return;
      }

      const platform = config.notifyBotPlatform || "qq";
      const baseUrl = resolveTutorialBaseUrl(ctx, config);
      const text = formatFeedbackTicket({
        id: row.id,
        userName: row.userName,
        platform,
        content: row.content,
        createdAt: row.createdAt,
        mentions: (config.feedbackNotifyUserIds ?? []).map((id) =>
          String(id ?? "").trim(),
        ),
        images: formatImageRefs(row.images, baseUrl),
      });

      let queued = 0;
      for (const channelId of channels) {
        if (
          ctx.oniSync.enqueueDirectMessage({
            channelId,
            text,
            // QQ 下底部的「处理」提示换成两个按钮：点击即把命令填进输入框
            buttons:
              platform === "qq"
                ? [
                    {
                      label: "💬 回复反馈",
                      type: "input",
                      text: `/回复反馈 ${row.id} `,
                      primary: true,
                    },
                    {
                      label: "📋 反馈列表",
                      type: "input",
                      text: "/反馈列表",
                    },
                  ]
                : undefined,
            label: `新工单 #${row.id}`,
          })
        ) {
          queued += 1;
        }
      }
      if (queued) {
        logger.info(
          `[反馈] #${row.id} 已提醒 ${queued} 个群：${channels.join(", ")}`,
        );
      } else {
        logger.warn(
          `[反馈] #${row.id} 提醒未入队（推送 bot 未就绪或额度用尽），可到控制台「反馈工单」查看`,
        );
      }
    } catch (error) {
      logger.error(`[反馈] 新工单提醒失败：${getErrorMessage(error)}`);
    }
  }

export function notifyComment(
  ctx: Context,
  config: Config,
  row: FeedbackRow,
    comment: FeedbackCommentRow,
  ): void {
    try {
      const channels = adminChannels(config);
      if (!channels.length) {
        logger.debug("[反馈] 未配置提醒群，跳过补充内容提醒");
        return;
      }

      const platform = config.notifyBotPlatform || "qq";
      const baseUrl = resolveTutorialBaseUrl(ctx, config);
      const text = formatFeedbackComment({
        id: row.id,
        platform,
        userName: comment.userName,
        content: comment.content,
        createdAt: comment.createdAt,
        images: formatImageRefs(comment.images, baseUrl),
      });

      for (const channelId of channels) {
        ctx.oniSync.enqueueDirectMessage({
          channelId,
          text,
          buttons:
            platform === "qq"
              ? [
                  {
                    label: "💬 回复反馈",
                    type: "input",
                    text: `/回复反馈 ${row.id} `,
                    primary: true,
                  },
                  {
                    label: "🔍 工单详情",
                    type: "input",
                    text: `/反馈详情 ${row.id}`,
                  },
                ]
              : undefined,
          label: `工单 #${row.id} 补充`,
        });
      }
    } catch (error) {
      logger.error(`[反馈] 补充内容提醒失败：${getErrorMessage(error)}`);
    }
  }
