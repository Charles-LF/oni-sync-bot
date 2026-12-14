import { Context, Session } from "koishi";
import type { Config } from "../config";
import type { FeedbackRow } from "../services/DatabaseService";
import { getErrorMessage, logger } from "../utils/tools";
import { TtlCache } from "../utils/cache";
import { registerCommands } from "./feedback/commands";
import {
  pushDailyReport,
  reportWatchedChanges,
} from "./feedback/notify";
import { formatFeedbackReply } from "../utils/format";

/**
 * 反馈工单插件：接命令 → 调库 → 走 `ctx.oniSync.enqueueDirectMessage`
 * 的安全队列回推（限流 / 日配额 / 退避都由同步服务统一兜底）。
 */
export class FeedbackPlugin {
  static readonly inject = {
    oniDb: { required: true },
    oniSync: { required: true },
  };

  /** 群机器人主动消息开关缓存：5 分钟内复用，避免每条反馈都打一次 QQ OpenAPI */
  private readonly botStateCache = new TtlCache<boolean>(5 * 60_000);

  constructor(
    private readonly ctx: Context,
    readonly config: Config,
  ) {
    registerCommands(this, ctx);
    this.registerDailyReport(ctx);
    this.setupWatchedReporting(ctx);
  }

  /**
   * 模块 / 模板变更：由 `NamespaceWatch` 检测出来，这里负责建工单 / 追加评论 / 推送。
   *
   * 放插件层而不是服务层，是因为「创建工单 + 通知管理员」属于反馈业务，
   * 同步服务只关心版本差异。
   */
  private setupWatchedReporting(ctx: Context): void {
    for (const kind of ["module", "template"] as const) {
      ctx.oniSync.setWatchedChangeReporter(kind, (changes) =>
        reportWatchedChanges(ctx, this.config, kind, changes),
      );
    }
  }

  /**
   * 把模块 / 模板变更写进工单并提醒管理员。
   *
   * 去重规则：同一时刻只保留一张未关闭的工单；已列过的条目（标题 + 版本）
   * 不再重复提醒，只有新出现的变更才追加一条系统评论。
   */

  /** 关单所需的最小权限（可配置，默认 2） */
  get closeAuthority(): number {
    return Math.max(1, this.config.feedbackCloseAuthority ?? 2);
  }

  /** 会员（可回复 / 可查看他人工单）的最小权限：与 `feedback.reply` 一致 */

  /**
   * 取会话用户的 Koishi 权限等级。
   *
   * 命令链路里 Koishi 已经在 attach 阶段观察过 user；互动按钮等场景再兜底
   * 调一次 `observeUser`，拿不到就按 0 处理（拒绝敏感操作）。
   */
  async authorityOf(session?: Session): Promise<number> {
    const cached = (session as any)?.user?.authority;
    if (cached !== undefined && cached !== null && cached !== "") {
      const value = Number(cached);
      if (Number.isFinite(value)) return value;
    }
    try {
      const observe = (session as any)?.observeUser;
      if (typeof observe === "function") {
        const user = await observe.call(session, ["authority"]);
        return Number((user as any)?.authority ?? 0) || 0;
      }
    } catch {
      // 读权限失败按最低权限处理
    }
    return 0;
  }

  /**
   * 本群机器人能否主动发消息（QQ 官方 `getGuildBotState.allow_proactive_msg`）。
   *
   * `known=false` 表示查询不可用 / 非 QQ：此时不打扰用户，按可用处理。
   */
  async proactiveState(
    session?: Session,
  ): Promise<{ allowed: boolean; known: boolean }> {
    if (!session || session.platform !== "qq") {
      return { allowed: true, known: false };
    }
    const groupId = String(session.guildId || session.channelId || "").trim();
    if (!groupId) return { allowed: true, known: false };

    const bots = this.ctx?.bots ? [...this.ctx.bots] : [];
    const bot = bots.find((item) => item.platform === "qq" && item.isActive);
    const internal = (bot as any)?.internal;
    if (!internal || typeof internal.getGuildBotState !== "function") {
      return { allowed: true, known: false };
    }

    try {
      const allowed = await this.botStateCache.get(groupId, async () => {
        const state = await internal.getGuildBotState(groupId);
        return Boolean(state?.allow_proactive_msg);
      });
      return { allowed, known: true };
    } catch (error) {
      logger.debug(`[反馈] 查询主动消息权限失败：${getErrorMessage(error)}`);
      return { allowed: true, known: false };
    }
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
        () => pushDailyReport(target, this.config),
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


  /** 管理员群：`feedbackNotifyGroupIds` 优先，留空沿用 `notifyGroupIds` */

  /**
   * 写回复 + 回推。
   *
   * 命令与控制台共用这一条路径：先落库（状态置 replied，仍可继续讨论），
   * 再入安全队列推送；推送失败不会回滚状态，但会把失败原因带回去让管理员重试。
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
          `工单 #${id} 已回复，但推送未发出（未配置推送 bot 或本月主动消息额度已用尽）；` +
          `可让管理员手动转达：\n${formatFeedbackReply({ ...row, platform: "text" })}`,
        entry: row,
      };
    }

    logger.info(
      `[反馈] #${row.id} 已由 ${adminId || "控制台"} 回复，推送排队 → ${row.channelId}`,
    );

    return {
      ok: true,
      message:
        `工单 #${id} 已回复（仍未关闭，可以继续讨论），通知正在推送；` +
        `确认解决后用「关闭工单 ${id} [理由]」结单`,
      entry: row,
    };
  }
}
