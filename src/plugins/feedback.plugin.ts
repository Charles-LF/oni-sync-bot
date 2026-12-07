import { Context, Session } from "koishi";
import type { Config } from "../config";
import type { FeedbackRow } from "../services/DatabaseService";
import { getErrorMessage, logger } from "../utils/tools";
import {
  formatFeedbackDailyReport,
  formatFeedbackReply,
  formatFeedbackTicket,
  formatWikiTime,
  normalizeChannelId,
} from "../utils/format";

/** 列表 / 推送里展示的时间统一走这里（与时间卡片一致，固定北京时间） */
function formatTime(at: number): string {
  if (!at) return "-";
  return formatWikiTime(new Date(at).toISOString());
}

/** 内容摘要：列表与推送都用它，避免把整段反馈糊到群消息里 */
function summarize(text: string, max = 60): string {
  const clean = (text ?? "").replace(/\s+/g, " ").trim();
  if (!clean) return "（空）";
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

/**
 * 取一个能让人看懂的名字：优先 QQ 群名片，其次通用用户名。
 *
 * 适配器拿不到对应字段时会返回 undefined，这里逐级回落；
 * 两边都没有时固定用 Charles，避免卡片上出现一长串 openid。
 */
function resolveDisplayName(session?: Session): string {
  const candidates = [
    (session as any)?.qq?.d?.author?.member_nickname,
    session?.author?.name,
  ];
  for (const value of candidates) {
    const name = typeof value === "string" ? value.trim() : "";
    if (name) return name;
  }
  return "Charles";
}

/** 提交者展示：只用昵称，不把 openid 暴露在群里 */
function describeSubmitter(row: Pick<FeedbackRow, "userName">): string {
  return (row.userName ?? "").trim() || "未知";
}

/**
 * 反馈工单插件：接命令 → 调库 → 走 `ctx.oniSync.enqueueDirectMessage`
 * 的安全队列回推（限流 / 日配额 / 退避都由同步服务统一兜底）。
 */
export class FeedbackPlugin {
  static readonly inject = {
    oniDb: { required: true },
    oniSync: { required: true },
  };

  constructor(
    private readonly ctx: Context,
    private readonly config: Config,
  ) {
    this.registerCommands(ctx);
    this.registerDailyReport(ctx);
  }

  /**
   * 每日工单提醒：默认每天 00:00 把待处理工单汇总推到管理员群。
   *
   * 复用 `SyncPlugin` 注册在 ctx 上的内置 cron（不依赖 koishi-plugin-cron）；
   * 推送走同步服务的安全队列，限流 / 配额 / 退避与其它通知一致。
   */
  private registerDailyReport(ctx: Context): void {
    const cron = ctx.get("oniCron");
    // 缺省（老配置没有这个键）跟随默认 00:00；显式留空才是关闭
    const rawCron = this.config.feedbackDailyReportCron;
    const expression = (
      rawCron === undefined ? "0 0 * * *" : String(rawCron)
    ).trim();
    if (!expression) {
      logger.debug("[反馈] 未配置每日提醒 cron，已关闭");
      return;
    }

    const attach = (target: Context): void => {
      const scheduled = target.get("oniCron");
      if (typeof scheduled !== "function") {
        logger.warn("[反馈] cron 调度器未就绪，每日工单提醒已跳过");
        return;
      }
      scheduled(
        expression,
        () => this.pushDailyReport(target),
        "每日工单提醒（待处理工单汇总）",
      );
    };

    // SyncPlugin 先于本插件加载，正常情况下 cron 已经就绪；
    // 若插件被单独重载导致顺序变化，则等 oniCron 服务注册后再挂。
    if (typeof cron === "function") {
      attach(ctx);
    } else if (typeof (ctx as { inject?: unknown }).inject === "function") {
      ctx.inject(["oniCron"], (inner) => attach(inner));
    } else {
      logger.warn("[反馈] cron 调度器未就绪，每日工单提醒已跳过");
    }
  }

  private async pushDailyReport(ctx: Context): Promise<void> {
    const channels = this.adminChannels();
    if (!channels.length) {
      logger.debug("[反馈] 未配置提醒群，跳过每日工单提醒");
      return;
    }

    const limit = Math.max(1, this.config.feedbackDailyReportLimit ?? 20);
    let digest: Awaited<ReturnType<typeof ctx.oniDb.pendingFeedbackDigest>>;
    try {
      digest = await ctx.oniDb.pendingFeedbackDigest(
        Date.now() - 24 * 3600_000,
        limit,
      );
    } catch (error) {
      logger.error(`[反馈] 每日工单提醒读取失败：${getErrorMessage(error)}`);
      return;
    }

    const text = formatFeedbackDailyReport({
      platform: this.config.notifyBotPlatform || "qq",
      pendingTotal: digest.pendingTotal,
      recentTotal: digest.recentTotal,
      items: digest.entries,
    });

    let queued = 0;
    for (const channelId of channels) {
      if (
        ctx.oniSync.enqueueDirectMessage({
          channelId,
          text,
          label: "每日工单提醒",
        })
      ) {
        queued += 1;
      }
    }

    if (queued) {
      logger.info(
        `[反馈] 每日提醒已入队 ${queued} 个群（待处理 ${digest.pendingTotal} 条）`,
      );
    } else {
      logger.warn(
        `[反馈] 每日提醒未入队（推送 bot 未就绪或额度用尽），待处理 ${digest.pendingTotal} 条`,
      );
    }
  }

  /** 管理员群：`feedbackNotifyGroupIds` 优先，留空沿用 `notifyGroupIds` */
  private adminChannels(): string[] {
    const configured = (this.config.feedbackNotifyGroupIds ?? [])
      .map((id) => String(id ?? "").trim())
      .filter(Boolean);
    const targets = configured.length
      ? configured
      : (this.config.notifyGroupIds ?? [])
          .map((id) => String(id ?? "").trim())
          .filter(Boolean);
    return [...new Set(targets.map(normalizeChannelId))].filter(Boolean);
  }

  private registerCommands(ctx: Context): void {
    ctx
      .command(
        "feedback <content:text>",
        "提交反馈 / 工单，管理员回复后会在此通知你",
      )
      .alias("反馈")
      .action(async ({ session }, content = "") => {
        const text = content.trim();
        if (!text) {
          return "📖 用法：feedback <你的反馈内容>，例如「feedback 页面 XX 的耗电数据不对」";
        }
        if (!session?.channelId) {
          return "❌ 当前会话没有频道信息，无法提交反馈";
        }
        if (text.length > 2000) {
          return "❌ 反馈内容太长（上限 2000 字），请精简后重试";
        }

        // 防刷屏：同一用户冷却期内只受理一条（默认 10 分钟，配置可调）
        const cooldownMs =
          Math.max(0, this.config.feedbackCooldownMinutes ?? 10) * 60_000;
        const userId = String(session.userId ?? "");
        if (cooldownMs > 0 && userId) {
          try {
            const last = await ctx.oniDb.latestFeedbackOf(userId);
            const wait = last ? last.createdAt + cooldownMs - Date.now() : 0;
            if (wait > 0) {
              const minutes = Math.max(1, Math.ceil(wait / 60_000));
              return [
                `⏳ 你刚提交过工单 #${last!.id}，请 ${minutes} 分钟后再试。`,
                "如果是同一个问题的补充，可以直接在群里 @管理员 说明。",
              ].join("\n");
            }
          } catch (error) {
            // 冷却检查失败不该拦住正常提交
            logger.debug(`[反馈] 冷却检查失败：${getErrorMessage(error)}`);
          }
        }

        try {
          const row = await ctx.oniDb.createFeedback({
            userId,
            userName: resolveDisplayName(session),
            channelId: String(session.channelId),
            platform: session.platform,
            content: text,
          });
          logger.info(
            `[反馈] #${row.id} 来自 ${row.userName || row.userId || "未知"} @ ${row.channelId}`,
          );
          this.notifyAdmins(ctx, row);
          return [
            `✅ 反馈已提交，工单号：#${row.id}`,
            "管理员回复后会在本群通知您。",
          ].join("\n");
        } catch (error) {
          logger.error(`[反馈] 提交失败：${getErrorMessage(error)}`);
          return `❌ 提交失败：${getErrorMessage(error)}`;
        }
      });

    ctx
      .command(
        "feedback.reply <id:number> <content:text>",
        "回复指定工单，并把回复推送回提交者所在的群",
        { authority: 2 },
      )
      .alias("回复反馈")
      .action(async ({ session }, id, content = "") => {
        const feedbackId = Number(id);
        const reply = content.trim();
        if (!Number.isInteger(feedbackId) || feedbackId <= 0) {
          return "📖 用法：feedback.reply <工单号> <回复内容>";
        }
        if (!reply) {
          return "📖 回复内容不能为空：feedback.reply <工单号> <回复内容>";
        }

        const result = await this.replyAndNotify(
          ctx,
          feedbackId,
          reply,
          resolveDisplayName(session),
        );
        return result.ok ? `✅ ${result.message}` : `⚠️ ${result.message}`;
      });

    ctx
      .command("feedback.list", "查看最近 10 条待处理反馈", { authority: 2 })
      .alias("反馈列表")
      .action(async () => {
        try {
          const rows = await ctx.oniDb.listPendingFeedbacks(10);
          if (rows.length === 0) return "📭 当前没有待处理的反馈";

          const lines = [`📮 待处理反馈（${rows.length} 条）：`];
          for (const row of rows) {
            lines.push(
              `#${row.id} ${formatTime(row.createdAt)} @${row.userName || "未知"} ` +
                `[${row.channelId || "?"}]\n   ${summarize(row.content, 40)}`,
            );
          }
          lines.push("", "用 feedback.reply <工单号> <回复内容> 回复");
          return lines.join("\n");
        } catch (error) {
          return `❌ 读取反馈失败：${getErrorMessage(error)}`;
        }
      });

    ctx
      .command("feedback.view <id:number>", "查看单条工单详情", {
        authority: 2,
      })
      .alias("反馈详情")
      .action(async (_argv, id) => {
        const row = await ctx.oniDb.getFeedback(Number(id));
        if (!row) return `❌ 工单 #${id} 不存在`;
        return [
          `📮 工单 #${row.id}（${row.status === "replied" ? "已回复" : "待处理"}）`,
          `👤 提交者：${describeSubmitter(row)}`,
          `💬 频道：${row.channelId || "未知"}`,
          `⏱️ 时间：${formatTime(row.createdAt)}`,
          "",
          "📝 内容：",
          row.content,
          ...(row.status === "replied"
            ? [
                "",
                `✅ 回复（${row.repliedBy || "管理员"} @ ${formatTime(row.repliedAt)}）：`,
                row.replyContent,
              ]
            : []),
        ].join("\n");
      });
  }

  /**
   * 新工单 → 管理员群提醒。
   *
   * 目标是 `feedbackNotifyGroupIds`，留空则沿用 `notifyGroupIds`；
   * 走同步服务的安全队列（限流 / 日/月配额 / 退避统一兜底），
   * 提醒失败绝不影响用户侧提交结果。
   */
  private notifyAdmins(ctx: Context, row: FeedbackRow): void {
    try {
      const channels = this.adminChannels();
      if (!channels.length) {
        logger.debug("[反馈] 未配置提醒群，跳过新工单提醒");
        return;
      }

      const text = formatFeedbackTicket({
        id: row.id,
        userName: row.userName,
        platform: this.config.notifyBotPlatform || "qq",
        content: row.content,
        createdAt: row.createdAt,
        mentions: (this.config.feedbackNotifyUserIds ?? []).map((id) =>
          String(id ?? "").trim(),
        ),
      });

      let queued = 0;
      for (const channelId of channels) {
        if (
          ctx.oniSync.enqueueDirectMessage({
            channelId,
            text,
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

  /**
   * 写回复 + 回推。
   *
   * 命令与控制台共用这一条路径：先落库（状态置 replied），再入安全队列推送；
   * 推送失败不会回滚状态，但会把失败原因带回去让管理员重试。
   */
  async replyAndNotify(
    ctx: Context,
    id: number,
    replyContent: string,
    adminId: string,
  ): Promise<{ ok: boolean; message: string; entry?: FeedbackRow }> {
    let row: FeedbackRow;
    try {
      row = await ctx.oniDb.replyFeedback(id, replyContent, adminId);
    } catch (error) {
      return { ok: false, message: getErrorMessage(error) };
    }

    const queued = ctx.oniSync.pushFeedbackReply(row);

    if (!queued) {
      return {
        ok: true,
        message:
          `工单 #${id} 已标记为已回复，但推送未发出（未配置推送 bot 或本月主动消息额度已用尽）；` +
          `可让管理员手动转达：\n${formatFeedbackReply({ ...row, platform: "text" })}`,
        entry: row,
      };
    }

    logger.info(
      `[反馈] #${row.id} 已由 ${adminId || "控制台"} 回复，推送排队 → ${row.channelId}`,
    );

    return {
      ok: true,
      message: `工单 #${id} 已回复，通知正在推送`,
      entry: row,
    };
  }
}
