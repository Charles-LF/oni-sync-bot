import { Context } from "koishi";
import { DataService } from "@koishijs/plugin-console";
import type { Client } from "@koishijs/console";
import {} from "@koishijs/plugin-console";
import {} from "@koishijs/plugin-server";
import type { Config } from "../../config";
import {
  hasOpsAuthority,
  OPS_MIN_AUTHORITY,
  ServiceControl,
  type OpsActionPayload,
  type OpsActionResult,
  type OpsStatusResult,
} from "./ops";
import type {
  ControlResult,
  SnapshotActionResult,
  SnapshotListPayload,
  SnapshotListResult,
  SyncControlPayload,
  SyncIgnorePayload,
  SyncIgnoreResult,
  SyncLogEvent,
  SyncPanelStatus,
  SyncService,
  SyncTaskDetail,
  SyncTaskId,
} from "../../services/sync";
import type { StoredIgnoreRule } from "../../utils/ignore";
import type {
  EditorRankRow,
  FeedbackCommentRow,
  FeedbackListPage,
  FeedbackListQuery,
  FeedbackRow,
  KeywordRankRow,
  RankQuery,
  SyncLogPage,
  SyncLogQuery,
  SyncLogRow,
} from "../../services/database";
import { TtlCache } from "../../utils/cache";
import { formatFeedbackReply, siteUrl } from "../../utils/format";
import { getErrorMessage, logger } from "../../utils/tools";

/** 排行榜接口返回体：附带查询窗口，前端可直接展示「最近 N 天」 */
export interface RankResult<T> {
  entries: T[];
  /** 时间窗口（天） */
  days: number;
  /** 返回条数上限 */
  limit: number;
  /** 参与聚合的记录条数（关键字：查询次数总和；编辑：编辑次数总和） */
  total: number;
}

export type KeywordRankResult = RankResult<KeywordRankRow>;
export type EditorRankResult = RankResult<EditorRankRow>;

/** 排行榜缓存 5 分钟：避免每次刷新页面都扫一遍表 */
const RANK_CACHE_TTL = 5 * 60 * 1000;

/** 与 DatabaseService 保持一致的参数边界（缓存键也用夹紧后的值） */
function clampRankDays(days: number | undefined): number {
  const value = Number(days);
  if (!Number.isFinite(value) || value <= 0) return 30;
  return Math.min(Math.floor(value), 365);
}

function clampRankLimit(limit: number | undefined): number {
  const value = Number(limit);
  if (!Number.isFinite(value) || value <= 0) return 50;
  return Math.min(Math.floor(value), 200);
}

declare module "@koishijs/console" {
  namespace Console {
    interface Services {
      /** 同步任务状态（轻量，高频推送） */
      onisync: DataService<SyncPanelStatus>;
    }
  }

  interface Events {
    "sync/status"(): SyncPanelStatus;
    "sync/logs"(payload?: SyncLogQuery): Promise<SyncLogPage>;
    "sync/detail"(payload: { id: string }): Promise<SyncLogRow | null>;
    "sync/control"(payload: SyncControlPayload): Promise<ControlResult>;
    "sync/taskDetail"(payload: {
      taskId?: string;
      runId?: string;
    }): Promise<SyncTaskDetail | null>;
    "sync/ignore/list"(payload?: {
      type?: string;
    }): Promise<StoredIgnoreRule[]>;
    "sync/ignore/add"(payload: SyncIgnorePayload): Promise<SyncIgnoreResult>;
    "sync/ignore/remove"(payload: SyncIgnorePayload): Promise<SyncIgnoreResult>;
    /** 待同步 / 熔断明细列表 */
    "sync/snapshot/list"(
      payload: SnapshotListPayload,
    ): Promise<SnapshotListResult>;
    /** 重试单条（重置熔断） */
    "sync/snapshot/retry"(payload: {
      snapshotId: string;
    }): Promise<SnapshotActionResult>;
    /** 重试全部熔断条目 */
    "sync/snapshot/retryAll"(): Promise<SnapshotActionResult>;
    /** 立即同步单条 */
    "sync/snapshot/sync"(payload: {
      snapshotId: string;
    }): Promise<SnapshotActionResult>;
    /** 加入忽略名单 */
    "sync/snapshot/ignore"(payload: {
      snapshotId: string;
      reason?: string;
    }): Promise<SnapshotActionResult>;
    /** 仅用于文档：服务端通过 broadcast 推送实时日志 */
    "sync/log"(payload: SyncLogEvent): void;
    /** Wiki 数据看板：关键字排行榜（别名 get-keyword-rank） */
    "wiki/keyword-rank"(payload?: RankQuery): Promise<KeywordRankResult>;
    /** Wiki 数据看板：编辑排行榜（别名 get-editor-rank） */
    "wiki/editor-rank"(payload?: RankQuery): Promise<EditorRankResult>;
    "get-keyword-rank"(payload?: RankQuery): Promise<KeywordRankResult>;
    "get-editor-rank"(payload?: RankQuery): Promise<EditorRankResult>;
    /** 工单：分页列表（支持按状态筛选），别名 get-feedbacks */
    "feedback/list"(payload?: FeedbackListQuery): Promise<FeedbackListPage>;
    "get-feedbacks"(payload?: FeedbackListQuery): Promise<FeedbackListPage>;
    /** 工单：管理员回复并回推群聊，别名 reply-feedback */
    "feedback/reply"(
      payload: FeedbackReplyPayload,
    ): Promise<FeedbackReplyResult>;
    "reply-feedback"(
      payload: FeedbackReplyPayload,
    ): Promise<FeedbackReplyResult>;
    /** 工单讨论区 */
    "feedback/comments"(payload: {
      id: number;
    }): Promise<FeedbackCommentRow[]>;
    /** 工单关单（需要控制台管理员权限） */
    "feedback/close"(
      payload: FeedbackClosePayload,
    ): Promise<FeedbackReplyResult>;
    /** 服务运维面板：查询 Koishi / Caddy 状态（需要 4 级权限） */
    "ops/status"(this: Client): Promise<OpsStatusResult>;
    /** 服务运维面板：启动 / 停止 / 重启 / 重载 Koishi、Caddy（需要 4 级权限） */
    "ops/action"(
      this: Client,
      payload: OpsActionPayload,
    ): Promise<OpsActionResult>;
  }
}

/** 控制台关单入参 */
export interface FeedbackClosePayload {
  id: number;
  reason?: string;
  adminId?: string;
}

/** 控制台回复工单的入参 */
export interface FeedbackReplyPayload {
  id: number;
  replyContent: string;
  /** 控制台填写的管理员标识（缺失时记为「控制台」） */
  adminId?: string;
}

export interface FeedbackReplyResult {
  ok: boolean;
  message: string;
  entry?: FeedbackRow;
}

class ConsoleSyncData extends DataService<SyncPanelStatus> {
  constructor(
    ctx: Context,
    private readonly provider: SyncService,
  ) {
    super(ctx, "onisync", { authority: 0 });
  }

  async get(): Promise<SyncPanelStatus> {
    return this.provider.status();
  }
}

/**
 * 控制台插件：DataService + RPC 事件 + 短链路由。
 * 所有业务动作都转给 SyncService，插件本身不持有同步状态。
 */
export class ConsolePlugin {
  static readonly inject = {
    oniSync: { required: true },
    oniDb: { required: true },
    console: { required: true },
    server: { required: true },
  };

  /** 排行榜缓存（5 分钟）：控制台刷新不扫表 */
  private readonly keywordRankCache = new TtlCache<KeywordRankResult>(
    RANK_CACHE_TTL,
  );
  private readonly editorRankCache = new TtlCache<EditorRankResult>(
    RANK_CACHE_TTL,
  );
  private readonly serviceControl: ServiceControl;

  constructor(
    private readonly ctx: Context,
    private readonly config: Config,
  ) {
    this.serviceControl = new ServiceControl(config);
    ctx.plugin(ConsoleSyncData, ctx.oniSync);

    ctx.oniSync.setStatusListener((status) => {
      ctx.get("console")?.patch("onisync", status);
    });
    ctx.oniSync.setLogSink((event) => {
      try {
        const pending = ctx.console?.broadcast("sync/log", event, {
          authority: 0,
        });
        void pending?.catch((error) => {
          logger.debug(`广播同步日志失败：${getErrorMessage(error)}`);
        });
      } catch (error) {
        logger.debug(`广播同步日志失败：${getErrorMessage(error)}`);
      }
    });

    this.registerListeners(ctx);
    this.registerRoutes(ctx);
  }

  private registerListeners(ctx: Context): void {
    ctx.console.addListener("sync/status", () => ctx.oniSync.status(), {
      authority: 0,
    });
    ctx.console.addListener(
      "sync/logs",
      (payload) => ctx.oniSync.listChanges(payload),
      { authority: 0 },
    );
    ctx.console.addListener(
      "sync/detail",
      (payload) => ctx.oniSync.getChangeDetail(payload.id),
      { authority: 0 },
    );
    ctx.console.addListener(
      "sync/taskDetail",
      (payload) =>
        ctx.oniSync.getTaskDetail({
          taskId: payload.taskId as SyncTaskId | undefined,
          runId: payload.runId,
        }),
      { authority: 0 },
    );
    ctx.console.addListener(
      "sync/ignore/list",
      (payload) => ctx.oniSync.listIgnoreRules(payload?.type),
      { authority: 0 },
    );
    ctx.console.addListener(
      "sync/snapshot/list",
      (payload) => ctx.oniSync.listSnapshots(payload),
      { authority: 0 },
    );
    ctx.console.addListener(
      "sync/control",
      (payload) => ctx.oniSync.control(payload),
      { authority: 4 },
    );
    // 忽略名单是日常运维操作：权限 2 即可（增删都在「忽略规则」抽屉里）
    ctx.console.addListener(
      "sync/ignore/add",
      (payload) => ctx.oniSync.addIgnoreRule(payload),
      { authority: 2 },
    );
    ctx.console.addListener(
      "sync/ignore/remove",
      (payload) => ctx.oniSync.removeIgnoreRule(payload),
      { authority: 2 },
    );
    // 单条重试 / 立即同步 / 忽略：权限 2 即可
    ctx.console.addListener(
      "sync/snapshot/retry",
      (payload) => ctx.oniSync.retrySnapshot(payload.snapshotId),
      { authority: 2 },
    );
    ctx.console.addListener(
      "sync/snapshot/retryAll",
      () => ctx.oniSync.retryAllSnapshots(),
      { authority: 2 },
    );
    ctx.console.addListener(
      "sync/snapshot/sync",
      (payload) => ctx.oniSync.syncSnapshotNow(payload.snapshotId),
      { authority: 2 },
    );
    ctx.console.addListener(
      "sync/snapshot/ignore",
      (payload) =>
        ctx.oniSync.ignoreSnapshot(payload.snapshotId, payload.reason),
      { authority: 2 },
    );

    // Wiki 数据看板：只读统计，权限 0；同时提供需求里命名的 get-* 别名
    const keywordRank = (payload?: RankQuery) =>
      this.getKeywordRank(ctx, payload);
    const editorRank = (payload?: RankQuery) =>
      this.getEditorRank(ctx, payload);
    ctx.console.addListener("wiki/keyword-rank", keywordRank, { authority: 0 });
    ctx.console.addListener("get-keyword-rank", keywordRank, { authority: 0 });
    ctx.console.addListener("wiki/editor-rank", editorRank, { authority: 0 });
    ctx.console.addListener("get-editor-rank", editorRank, { authority: 0 });

    // 工单：列表读取（0，控制台登录即可查看），写入（回复 / 关单）要求 4
    // 注意 QQ 命令里的 feedback.reply 只要求 2，这里是更严格的控制台侧限制
    const feedbackList = (payload?: FeedbackListQuery) =>
      ctx.oniDb.listFeedbacks(payload ?? {});
    const replyFeedback = (payload: FeedbackReplyPayload) =>
      this.replyFeedback(ctx, payload);
    ctx.console.addListener("feedback/list", feedbackList, { authority: 0 });
    ctx.console.addListener("get-feedbacks", feedbackList, { authority: 0 });
    ctx.console.addListener("feedback/reply", replyFeedback, { authority: 4 });
    ctx.console.addListener("reply-feedback", replyFeedback, { authority: 4 });
    ctx.console.addListener(
      "feedback/comments",
      (payload) => ctx.oniDb.listFeedbackComments(Number(payload?.id)),
      { authority: 0 },
    );
    const closeFeedback = (payload: FeedbackClosePayload) =>
      this.closeFeedback(ctx, payload);
    ctx.console.addListener("feedback/close", closeFeedback, { authority: 4 });

    // 服务运维面板：除 listener 的 authority=4 外，回调里再校验一次登录态与等级，
    // 防止没启用 auth 插件时 console/intercept 为空导致越权。
    const assertOpsAuthority = (client: unknown) => {
      if (!hasOpsAuthority(client)) {
        throw new Error("unauthorized: 需要登录控制台且权限等级达到 4 级");
      }
    };
    const control = this.serviceControl;
    ctx.console.addListener(
      "ops/status",
      function (this: Client) {
        assertOpsAuthority(this);
        return control.status();
      },
      { authority: OPS_MIN_AUTHORITY },
    );
    ctx.console.addListener(
      "ops/action",
      function (this: Client, payload: OpsActionPayload) {
        assertOpsAuthority(this);
        return control.action(payload);
      },
      { authority: OPS_MIN_AUTHORITY },
    );
  }

  // ------------------------------------------------------------ 工单

  /**
   * 控制台回复工单：落库 → 复用 `SyncService` 的安全队列回推群聊。
   *
   * 推送失败不会回滚状态，但会把原文带回去，管理员可以手动转达或稍后重试。
   */
  private async replyFeedback(
    ctx: Context,
    payload: FeedbackReplyPayload,
  ): Promise<FeedbackReplyResult> {
    const id = Number(payload?.id);
    const content = (payload?.replyContent ?? "").trim();
    if (!Number.isInteger(id) || id <= 0) {
      return { ok: false, message: "无效的工单号" };
    }
    if (!content) return { ok: false, message: "回复内容不能为空" };

    let entry: FeedbackRow;
    try {
      entry = await ctx.oniDb.replyFeedback(
        id,
        content,
        (payload.adminId ?? "").trim() || "Charles",
      );
    } catch (error) {
      return { ok: false, message: (error as Error).message };
    }

    const queued = ctx.oniSync.pushFeedbackReply(entry);
    return {
      ok: true,
      entry,
      message: queued
        ? `工单 #${id} 已回复（未关闭，可继续讨论），通知已排队推送至 ${entry.channelId}`
        : `工单 #${id} 已回复，但推送未发出（未配置推送 bot 或本月主动消息额度已用尽），请手动转达：\n${formatFeedbackReply({ ...entry, platform: "text" })}`,
    };
  }

  /** 控制台关单：落库 + 通知提交者（权限由监听器声明的 authority=4 保证） */
  private async closeFeedback(
    ctx: Context,
    payload: FeedbackClosePayload,
  ): Promise<FeedbackReplyResult> {
    const id = Number(payload?.id);
    if (!Number.isInteger(id) || id <= 0) {
      return { ok: false, message: "无效的工单号" };
    }

    let entry: FeedbackRow;
    try {
      entry = await ctx.oniDb.closeFeedback(
        id,
        (payload.adminId ?? "").trim() || "Charles",
        payload.reason ?? "",
      );
    } catch (error) {
      return { ok: false, message: (error as Error).message };
    }

    // 关单 = 管理员确认源站与镜像站已同步：模块工单要推进已确认版本
    try {
      await ctx.oniSync.acknowledgeClosedTicket(id);
    } catch (error) {
      logger.warn(`[反馈] 关单后推进模块版本失败：${getErrorMessage(error)}`);
    }

    const queued = ctx.oniSync.pushFeedbackClosed(entry);
    return {
      ok: true,
      entry,
      message: queued
        ? `工单 #${id} 已关闭，已通知提交者`
        : `工单 #${id} 已关闭，但通知未发出（未配置推送 bot 或额度已用尽）`,
    };
  }

  // ------------------------------------------------------------ 数据看板

  /** 关键字排行：`x` / `查wiki` 的查询日志聚合，5 分钟内复用结果 */
  private async getKeywordRank(
    ctx: Context,
    payload: RankQuery = {},
  ): Promise<KeywordRankResult> {
    const days = clampRankDays(payload?.days);
    const limit = clampRankLimit(payload?.limit);
    const key = `${days}:${limit}`;
    // 手动刷新时先失效缓存，否则点「刷新」看不到新数据
    if (payload?.refresh) this.keywordRankCache.delete(key);

    return this.keywordRankCache.get(key, async () => {
      const entries = await ctx.oniDb.keywordRank({ days, limit });
      return {
        entries,
        days,
        limit,
        total: entries.reduce((sum, row) => sum + row.count, 0),
      };
    });
  }

  /** 编辑排行：按 `sync_logs.user` 聚合，5 分钟内复用结果 */
  private async getEditorRank(
    ctx: Context,
    payload: RankQuery = {},
  ): Promise<EditorRankResult> {
    const days = clampRankDays(payload?.days);
    const limit = clampRankLimit(payload?.limit);
    const key = `${days}:${limit}`;
    if (payload?.refresh) this.editorRankCache.delete(key);

    return this.editorRankCache.get(key, async () => {
      const entries = await ctx.oniDb.editorRank({ days, limit });
      return {
        entries,
        days,
        limit,
        total: entries.reduce((sum, row) => sum + row.edits, 0),
      };
    });
  }

  private registerRoutes(ctx: Context): void {
    ctx.server.get("/gg/:id", async (router) => {
      const pageId = Number(router.params.id);
      if (isNaN(pageId)) return (router.body = "❌ 无效的页面ID，必须为数字！");

      const page = await ctx.oniDb.getPageById(pageId);
      if (!page) {
        return (router.body = `❌ 未找到ID为【${pageId}】的页面，请联系管理员更新缓存！`);
      }
      const targetUrl = `${siteUrl(this.config.main_site)}/${encodeURIComponent(
        page.title,
      )}?variant=zh`;
      router.redirect(targetUrl);
    });

    ctx.server.get("/bw/:id", async (router) => {
      const pageId = Number(router.params.id);
      if (isNaN(pageId)) return (router.body = "❌ 无效的页面ID，必须为数字！");

      const page = await ctx.oniDb.getPageById(pageId);
      if (!page) {
        return (router.body = `❌ 未找到ID为【${pageId}】的页面，请联系管理员更新缓存！`);
      }

      const targetUrl = `${siteUrl(this.config.bwiki_site)}/${encodeURIComponent(
        page.title,
      )}`;
      router.redirect(targetUrl);
    });

    ctx.server.use("/ggwiki", async (router) => {
      const fullPath = router.path.replace("/ggwiki", "") || "";

      let decodedPath: string;
      try {
        decodedPath = decodeURIComponent(fullPath);
      } catch {
        return (router.body = "❌ 非法路径访问！");
      }
      if (decodedPath.includes("..")) {
        return (router.body = "❌ 非法路径访问！");
      }

      if (!/^(\/[\p{L}\p{N}_\-:.%]+)*\/?$/u.test(fullPath)) {
        return (router.body = "❌ 路径包含非法字符！");
      }

      const queryString = router.querystring ? `?${router.querystring}` : "";
      const targetUrl = `https://${this.config.main_site}${fullPath}${queryString}`;
      router.redirect(targetUrl);
    });
  }
}
