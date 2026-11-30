import { Context } from "koishi";
import { DataService } from "@koishijs/plugin-console";
import {} from "@koishijs/plugin-console";
import {} from "@koishijs/plugin-server";
import type { Config } from "../config";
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
} from "../services/SyncService";
import type { StoredIgnoreRule } from "../utils/ignore";
import type {
  SyncLogPage,
  SyncLogQuery,
  SyncLogRow,
} from "../services/DatabaseService";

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
    "sync/ignore/list"(payload?: { type?: string }): Promise<StoredIgnoreRule[]>;
    "sync/ignore/add"(payload: SyncIgnorePayload): Promise<SyncIgnoreResult>;
    "sync/ignore/remove"(payload: SyncIgnorePayload): Promise<SyncIgnoreResult>;
    /** 待同步 / 熔断明细列表 */
    "sync/snapshot/list"(payload: SnapshotListPayload): Promise<SnapshotListResult>;
    /** 重试单条（重置熔断） */
    "sync/snapshot/retry"(payload: { snapshotId: string }): Promise<SnapshotActionResult>;
    /** 重试全部熔断条目 */
    "sync/snapshot/retryAll"(): Promise<SnapshotActionResult>;
    /** 立即同步单条 */
    "sync/snapshot/sync"(payload: { snapshotId: string }): Promise<SnapshotActionResult>;
    /** 加入忽略名单 */
    "sync/snapshot/ignore"(payload: {
      snapshotId: string;
      reason?: string;
    }): Promise<SnapshotActionResult>;
    /** 仅用于文档：服务端通过 broadcast 推送实时日志 */
    "sync/log"(payload: SyncLogEvent): void;
  }
}

class ConsoleSyncData extends DataService<SyncPanelStatus> {
  constructor(ctx: Context, private readonly provider: SyncService) {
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

  constructor(
    private readonly ctx: Context,
    private readonly config: Config,
  ) {
    ctx.plugin(ConsoleSyncData, ctx.oniSync);

    ctx.oniSync.setStatusListener((status) => {
      ctx.get("console")?.patch("onisync", status);
    });
    ctx.oniSync.setLogSink((event) => {
      try {
        void ctx.get("console")?.broadcast("sync/log", event, { authority: 0 });
      } catch (error) {
        this.ctx.logger("oni-sync-bot").debug("广播同步日志失败", error);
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
      (payload) => ctx.oniSync.ignoreSnapshot(payload.snapshotId, payload.reason),
      { authority: 2 },
    );
  }

  private registerRoutes(ctx: Context): void {
    ctx.server.get("/gg/:id", async (router) => {
      const pageId = Number(router.params.id);
      if (isNaN(pageId)) return (router.body = "❌ 无效的页面ID，必须为数字！");

      const page = await ctx.oniDb.getPageById(pageId);
      if (!page) {
        return (router.body = `❌ 未找到ID为【${pageId}】的页面，请联系管理员更新缓存！`);
      }
      const targetUrl = `https://${this.config.main_site}/${encodeURIComponent(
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

      const targetUrl = `https://${this.config.bwiki_site}/${encodeURIComponent(
        page.title,
      )}`;
      router.redirect(targetUrl);
    });

    ctx.server.use("/ggwiki", async (router) => {
      const fullPath = router.path.replace("/ggwiki", "") || "";

      const decodedPath = decodeURIComponent(fullPath);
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
