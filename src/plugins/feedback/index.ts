import { Context, Session } from "koishi";
import type { Config } from "../../config";
import type { FeedbackImage, FeedbackRow } from "../../services/database";
import type {
  DirectMessageDispatchResult,
  DirectMessageStatus,
} from "../../services/sync";
import { getErrorMessage, logger } from "../../utils/tools";
import { TtlCache } from "../../utils/cache";
import { MessageRenderer } from "../chat/renderer";
import { registerCommands } from "./commands";
import {
  pushDailyReport,
  reportWatchedChanges,
} from "./notify";
import { registerFeedbackRoutes } from "./web";
import {
  FeedbackImageStore,
  formatImageRefs,
  resolveFeedbackImageDir,
  resolveFeedbackImageMaxBytes,
} from "./images";
import { formatFeedbackReply, normalizeChannelId } from "../../utils/format";
import { resolveTutorialBaseUrl } from "../tutorial/router";

/** 已关闭工单保留天数：超过后连同图片一起清理 */
export const FEEDBACK_CLOSED_RETENTION_DAYS = 30;
const FEEDBACK_CLEANUP_INTERVAL_MS = 6 * 60 * 60 * 1000;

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
  /** 命令回执用（工单网页链接等） */
  readonly renderer: MessageRenderer;
  /** 工单图片文件存储 */
  readonly images: FeedbackImageStore;

  constructor(
    private readonly ctx: Context,
    readonly config: Config,
  ) {
    this.renderer = new MessageRenderer(ctx, config.domain);
    this.images = new FeedbackImageStore(
      resolveFeedbackImageDir(config),
      resolveFeedbackImageMaxBytes(config),
    );
    registerCommands(this, ctx);
    this.registerDailyReport(ctx);
    this.registerClosedTicketCleanup(ctx);
    this.setupWatchedReporting(ctx);
    this.registerWebRoutes(ctx);
  }

  /** 定期清理超过保留期的已关闭工单与图片（启动时先跑一次，之后每 6 小时） */
  private registerClosedTicketCleanup(ctx: Context): void {
    void this.purgeExpiredFeedback().catch(() => undefined);
    const timer = setInterval(() => {
      void this.purgeExpiredFeedback().catch(() => undefined);
    }, FEEDBACK_CLEANUP_INTERVAL_MS);
    timer.unref?.();
    if (typeof (ctx as any)?.on === "function") {
      (ctx as any).on("dispose", () => clearInterval(timer));
    }
  }

  /** 清理 30 天前已关闭的工单（连同评论与图片文件），并清理 24 小时前未引用的上传图片 */
  async purgeExpiredFeedback(
    now = Date.now(),
  ): Promise<{ removed: number; images: number; orphans: number }> {
    const db: any = this.ctx.oniDb;
    if (!db) return { removed: 0, images: 0, orphans: 0 };
    let removed = 0;
    let images = 0;
    let orphans = 0;
    try {
      if (typeof db.purgeClosedFeedbacks === "function") {
        const cutoff =
          now - FEEDBACK_CLOSED_RETENTION_DAYS * 24 * 60 * 60 * 1000;
        const result = await db.purgeClosedFeedbacks(cutoff);
        if (result && result.removed) {
          removed = result.removed;
          images = await this.images.deleteImages(result.images ?? []);
          logger.info(
            `[反馈] 已清理 ${removed} 条 30 天前关闭的工单，删除 ${images} 张图片`,
          );
        }
      }
      if (typeof db.listFeedbackImageFiles === "function") {
        const referenced = new Set<string>(
          await db.listFeedbackImageFiles(),
        );
        orphans = await this.images.cleanupOrphanImages(
          referenced,
          now - 24 * 60 * 60 * 1000,
        );
        if (orphans > 0) {
          logger.info(`[反馈] 已清理 ${orphans} 张 24 小时前未引用的上传图片`);
        }
      }
      return { removed, images, orphans };
    } catch (error) {
      logger.warn(`[反馈] 清理过期工单失败：${getErrorMessage(error)}`);
      return { removed, images, orphans };
    }
  }

  /** 独立工单网页（不放在 Koishi 控制台里，与教程一样挂 ctx.server） */
  private registerWebRoutes(ctx: Context): void {
    const anyCtx = ctx as any;
    if (typeof anyCtx.inject !== "function") return;
    anyCtx.inject(["server"], (inner: Context) => {
      const readService = (target: any, name: string) =>
        target && typeof target.get === "function"
          ? target.get(name)
          : undefined;
      const auth =
        readService(inner, "oniTutorialAuth") ??
        readService(ctx, "oniTutorialAuth");
      if (!auth) {
        logger.warn("[反馈] 未找到共享登录服务，工单网页路由未注册");
        return;
      }
      registerFeedbackRoutes(inner, this.config, {
        auth,
        db: ctx.oniDb as any,
        sync: ctx.oniSync as any,
        host: this,
        ctx,
        database:
          readService(inner, "database") ?? readService(ctx, "database"),
        bots: readService(inner, "bots") ?? readService(ctx, "bots"),
        imageStore: this.images,
        config: this.config,
      });
    });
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
    if (!session) return { allowed: true, known: false };
    const groupId = String(session.guildId || session.channelId || "").trim();
    return this.proactiveStateForChannel(groupId, session.platform);
  }

  /** 按频道查主动消息权限（网页回复 / 关单前检查机器人是否真的能发出去） */
  async proactiveStateForChannel(
    channelIdInput: string,
    platform = "qq",
    options: { refresh?: boolean } = {},
  ): Promise<{ allowed: boolean; known: boolean }> {
    if ((platform || "").toLowerCase() !== "qq") {
      return { allowed: true, known: false };
    }
    const groupId = normalizeChannelId(String(channelIdInput || "").trim());
    if (!groupId) return { allowed: true, known: false };

    const bots = this.ctx?.bots ? [...this.ctx.bots] : [];
    const bot = bots.find((item) => item.platform === "qq" && item.isActive);
    const internal = (bot as any)?.internal;
    if (!internal || typeof internal.getGuildBotState !== "function") {
      return { allowed: true, known: false };
    }

    try {
      if (options.refresh) this.botStateCache.delete(groupId);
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
   * 把通知结果翻译成适合网页展示的失败原因。
   * 平台报错里常见 403 / 主动消息权限不足，统一提示「机器人没有权限」。
   */
  private describePushFailure(
    status: DirectMessageStatus,
    error?: string,
  ): string {
    const detail = String(error ?? "").trim();
    if (status === "timeout") {
      return "等待机器人发送通知超时，消息可能仍在队列中；请稍后确认群内是否收到。";
    }
    if (status === "unavailable") {
      return `通知未发出：${detail || "未配置推送 bot 或本月主动消息额度已用尽"}`;
    }
    if (/配额|额度|quota|limit|用尽/i.test(detail)) {
      return `通知发送失败：${detail}`;
    }
    if (
      /403|401|无权|权限|proactive|forbidden|unauthorized|鉴权/i.test(
        detail,
      )
    ) {
      return `机器人没有权限发送主动消息：${detail || "平台拒绝发送"}`;
    }
    return `通知发送失败：${detail || "机器人没有主动消息权限或平台拒绝发送"}`;
  }

  /**
   * 真正发一条工单通知并等待结果：
   * 1. 先查 QQ 群 `allow_proactive_msg`，明确没权限时直接返回 forbidden；
   * 2. 调用同步服务的 *Await 方法等待队列真实发送结果；
   * 3. 兼容测试 / 旧调用：没有 *Await 方法时退回 boolean 入队。
   */
  private async deliverFeedbackPush(
    ctx: Context,
    kind: "reply" | "closed",
    row: { channelId: string; platform?: string; [key: string]: any },
  ): Promise<{
    notified: boolean;
    status: DirectMessageStatus;
    warning?: string;
  }> {
    const platform = String(
      row.platform || this.config.notifyBotPlatform || "qq",
    ).toLowerCase();
    const proactive = await this.proactiveStateForChannel(
      row.channelId,
      platform,
      { refresh: true },
    );
    if (proactive.known && !proactive.allowed) {
      return {
        notified: false,
        status: "forbidden",
        warning:
          "机器人没有权限在该群发送主动消息（allow_proactive_msg=false）。请群主或管理员在 QQ 群设置 → 机器人 → 允许主动消息 中开启后重试。",
      };
    }

    const sync: any = ctx.oniSync;
    try {
      const awaitMethod =
        kind === "reply"
          ? sync?.pushFeedbackReplyAwait
          : sync?.pushFeedbackClosedAwait;
      if (typeof awaitMethod === "function") {
        const dispatch = (await awaitMethod.call(
          sync,
          row,
        )) as DirectMessageDispatchResult;
        if (dispatch && dispatch.status === "sent") {
          return { notified: true, status: "sent" };
        }
        const status = (dispatch?.status ?? "failed") as DirectMessageStatus;
        return {
          notified: false,
          status,
          warning: this.describePushFailure(status, dispatch?.error),
        };
      }

      const fallback =
        kind === "reply"
          ? sync?.pushFeedbackReply
          : sync?.pushFeedbackClosed;
      const queued =
        typeof fallback === "function" ? fallback.call(sync, row) : false;
      if (queued) return { notified: true, status: "sent" };
      return {
        notified: false,
        status: "unavailable",
        warning: "未配置推送 bot 或本月主动消息额度已用尽，通知未发出。",
      };
    } catch (error) {
      return {
        notified: false,
        status: "failed",
        warning: `通知发送失败：${getErrorMessage(error)}`,
      };
    }
  }

  /**
   * 写回复 + 回推。
   *
   * 命令与工单网页共用这一条路径：先落库（状态置 replied，仍可继续讨论），
   * 再等待主动消息真实发送结果；推送失败不会回滚状态，但会把失败原因带回去。
   */
  async replyAndNotify(
    ctx: Context,
    id: number,
    replyContent: string,
    adminId: string,
    options: { userId?: string; images?: FeedbackImage[] } = {},
  ): Promise<{
    ok: boolean;
    message: string;
    notified?: boolean;
    warning?: string;
    entry?: FeedbackRow;
  }> {
    let row: FeedbackRow;
    try {
      row = await ctx.oniDb.replyFeedback(
        id,
        replyContent,
        adminId,
        options.userId ?? "",
        options.images,
      );
    } catch (error) {
      return { ok: false, message: getErrorMessage(error) };
    }

    const replyImages = formatImageRefs(
      options.images,
      resolveTutorialBaseUrl(ctx, this.config),
    );
    const pushRow = { ...row, replyImages };
    const push = await this.deliverFeedbackPush(ctx, "reply", pushRow);
    if (push.notified) {
      logger.info(
        `[反馈] #${row.id} 已由 ${adminId || "控制台"} 回复，通知已发送 → ${row.channelId}`,
      );
      return {
        ok: true,
        notified: true,
        message: `工单 #${id} 已回复（仍未关闭，可以继续讨论），通知已发送；确认解决后用「关闭工单 ${id} [理由]」结单`,
        entry: row,
      };
    }

    logger.warn(
      `[反馈] #${row.id} 已回复，但通知未发出：${push.warning ?? push.status}`,
    );
    return {
      ok: true,
      notified: false,
      warning: push.warning,
      message:
        `工单 #${id} 已回复（仍未关闭，可以继续讨论），但通知未发出：${push.warning || "未知原因"}；` +
        `可让管理员手动转达：\n${formatFeedbackReply({ ...row, platform: "text", images: replyImages })}`,
      entry: row,
    };
  }

  /** 关单 + 推进同步版本 + 等待通知结果（命令与网页共用） */
  async closeAndNotify(
    ctx: Context,
    id: number,
    closedBy: string,
    reason: string,
  ): Promise<{
    ok: boolean;
    message: string;
    notified?: boolean;
    warning?: string;
    entry?: FeedbackRow;
  }> {
    let row: FeedbackRow;
    try {
      row = await ctx.oniDb.closeFeedback(id, closedBy, reason);
    } catch (error) {
      return { ok: false, message: getErrorMessage(error) };
    }

    // 关单 = 管理员确认源站与镜像站已同步：模块工单要推进已确认版本
    try {
      await ctx.oniSync.acknowledgeClosedTicket(id);
    } catch (error) {
      logger.warn(
        `[反馈] 关单后推进模块/模板版本失败：${getErrorMessage(error)}`,
      );
    }

    const push = await this.deliverFeedbackPush(ctx, "closed", row);
    const base = `工单 #${id} 已关闭${row.closeReason ? `：${row.closeReason}` : ""}`;
    if (push.notified) {
      return { ok: true, notified: true, message: base, entry: row };
    }
    logger.warn(
      `[反馈] #${row.id} 已关闭，但通知未发出：${push.warning ?? push.status}`,
    );
    return {
      ok: true,
      notified: false,
      warning: push.warning,
      message: `${base}，但通知未发出：${push.warning || "未知原因"}`,
      entry: row,
    };
  }
}
