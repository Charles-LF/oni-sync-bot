import { Context } from "koishi";
import type { Config } from "../config";
import {
  DatabaseService,
  SYNC_CONFIG_KEYS,
  type ChangeItem,
  type SnapshotType,
  type SyncLogPage,
  type SyncLogQuery,
  type SyncRunFinish,
  type SyncSnapshotRow,
} from "./DatabaseService";
import {
  WikiService,
  type RecentChangeItem,
} from "./WikiService";
import { sleep } from "../utils/async";
import {
  classifySyncResult,
  type SyncItemOutcome,
  type SyncResultLike,
} from "../utils/ignore";
import {
  getErrorMessage,
  logger,
  generatePinyinInfo,
} from "../utils/tools";

export * from "./sync/protocol";
import {
  RunToken,
  SyncAbortedError,
  SyncBusyError,
  type ControlResult,
  type NotificationSender,
  type ProgressReporter,
  type SnapshotActionResult,
  type SnapshotListPayload,
  type SnapshotListResult,
  type SyncControlPayload,
  type SyncIgnorePayload,
  type SyncIgnoreResult,
  type SyncItemEvent,
  type SyncLogEvent,
  type SyncLogLevel,
  type SyncPanelSnapshot,
  type SyncPanelStatus,
  type SyncPhaseSetter,
  type SyncProgress,
  type SyncReporter,
  type SyncResult,
  type SyncRunner,
  type SyncRunSummary,
  type SyncScope,
  type SyncTaskDetail,
  type SyncTaskId,
  type SyncTaskMeta,
  type SyncTaskState,
} from "./sync/protocol";
import { NotificationService } from "./sync/notifications";
import {
  reconcileImages,
  reconcilePages,
  runReconcile,
} from "./sync/reconcile";
import { runDelta } from "./sync/delta";
import {
  cleanupImageVersions,
  drainQueue,
  executeSnapshot,
  forceSync,
  handleDelete,
  handleMove,
  syncImage,
  syncModule,
  syncPage,
  syncSingleImage,
  syncSingleModule,
  syncSinglePage,
  syncSingleTemplate,
  syncTemplate,
} from "./sync/executor";
import { typeOfNamespace } from "./sync/constants";
import {
  NamespaceWatch,
  MODULE_WATCH,
  TEMPLATE_WATCH,
  type WatchedChangeReporter,
  type WatchedTicketState,
  type WatchKind,
} from "./sync/namespace-watch";

// ------------------------------------------------------------ 常量

const PROGRESS_NOTIFY_DELAY = 400;

/** 全局锁最长持有 1 小时；超时视为上次进程异常退出，强制回收 */
const LOCK_TTL_MS = 60 * 60 * 1000;

/** 写 BWiki 的随机间隔（毫秒）：串行 + 抖动，避免触发目标站风控 */
const WRITE_DELAY: Record<SnapshotType, [number, number]> = {
  page: [400, 1200],
  image: [1500, 3500],
  module: [400, 1200],
  template: [400, 1200],
};

const TASK_META: SyncTaskMeta[] = [
  {
    id: "delta",
    label: "增量对账",
    description: "每小时拉取 recentchanges，与本地快照比对后入队",
    controllable: false,
  },
  {
    id: "fallback",
    label: "每日兜底扫描",
    description: "凌晨全量比对元数据，补齐停机期间漏掉的更改",
    controllable: false,
  },
  {
    id: "full",
    label: "手动全量对账",
    description: "扫描原站全部元数据，把差异重新入队（不清空快照）",
    controllable: true,
  },
];

interface TaskRuntime extends SyncTaskMeta {
  state: SyncTaskState;
  progress: SyncProgress;
  startedAt?: number;
  finishedAt?: number;
  lastError?: string;
  lastSummary?: string;
  lastTrigger?: string;
  token?: RunToken;
  stopping: boolean;
}

interface ExecResult {
  success: boolean;
  reason?: string;
  detail?: string;
  /** 成功时源站的新版本（revid / sha1），写回快照 */
  version?: string;
}

function emptyProgress(): SyncProgress {
  return {
    phase: "空闲",
    current: 0,
    total: 0,
    compared: 0,
    diffs: 0,
    synced: 0,
    skipped: 0,
    failed: 0,
    message: "",
  };
}

function randomDelay(type: SnapshotType): number {
  const [min, max] = WRITE_DELAY[type];
  return min + Math.floor(Math.random() * (max - min + 1));
}

/** 一次运行的记录器：日志/条目落库 + 实时广播 */
class RunRecorder implements SyncReporter {
  private logSeq = 0;
  private itemSeq = 0;
  private readonly pending = new Set<Promise<void>>();

  constructor(
    private readonly service: SyncService,
    readonly runId: string,
    readonly taskId: SyncTaskId,
  ) {}

  log(level: SyncLogLevel, message: string): void {
    const seq = ++this.logSeq;
    this.track(
      this.service.appendRunLog(this.runId, this.taskId, level, message, seq),
    );
  }

  item(event: SyncItemEvent): void {
    const seq = ++this.itemSeq;
    this.track(this.service.appendRunItem(this.runId, this.taskId, event, seq));
  }

  async finish(patch: SyncRunFinish): Promise<void> {
    await Promise.all([...this.pending]);
    await this.service.finishRunRecord(this.runId, patch);
  }

  private track(task: Promise<void>): void {
    this.pending.add(task);
    void task.finally(() => this.pending.delete(task));
  }
}

// ------------------------------------------------------------ 服务

/**
 * 同步编排服务（快照对账引擎）。
 *
 * 正确性来源是 `sync_snapshot`：本地记录每个页面 / 图片 / 模块**已同步到哪个源站版本**。
 * 时间水位只作为 recentchanges 的查询起点，漏掉的部分由每日兜底对账补齐。
 *
 * 不接收命令、不碰 session；推送只依赖插件注入的 `NotificationSender`。
 */
export class SyncService {
  private readonly runtimes = new Map<SyncTaskId, TaskRuntime>();
  private version = 0;
  private notifyTimer?: () => void;
  private statusListener?: (status: SyncPanelStatus) => void;
  private logSink?: (event: SyncLogEvent) => void;
  private statusCache: {
    logCount?: number;
    snapshotCount?: number;
    pendingCount?: number;
    errorCount?: number;
    ignoreCount?: number;
  } = {};
  private readonly latestRunIds = new Map<SyncTaskId, string>();

  private readonly deltaCron: string;
  private readonly fallbackCron: string;
  private nextDeltaProvider?: () => number | undefined;
  private nextFallbackProvider?: () => number | undefined;

  /** 全局互斥锁：任何向 BWiki 写入的流程都必须持有它 */
  private lockUntil = 0;
  lockLabel = "";
  private disposed = false;

  /** 推送子系统：队列 / 限流 / 配额都在这里，SyncService 只做转发 */
  private readonly notifications: NotificationService;
  /** 模块 / 模板变更检测：只比较版本并报工单，永不自动写目标站 */
  readonly moduleWatch: NamespaceWatch;
  readonly templateWatch: NamespaceWatch;

  constructor(
    private readonly ctx: Context,
    readonly config: Config,
    readonly db: DatabaseService,
    readonly wiki: WikiService,
  ) {
    this.deltaCron = config.syncCron || "15 * * * *";
    this.fallbackCron = config.syncFallbackCron || "0 4 * * *";
    this.notifications = new NotificationService(config, wiki);
    this.moduleWatch = new NamespaceWatch(db, wiki, MODULE_WATCH);
    this.templateWatch = new NamespaceWatch(db, wiki, TEMPLATE_WATCH);

    for (const meta of TASK_META) {
      this.runtimes.set(meta.id, {
        ...meta,
        state: "idle",
        progress: emptyProgress(),
        stopping: false,
      });
    }

    // HMR / 插件重载时上下文会被销毁：立即中止进行中的任务，
    // 否则任务继续跑、后续 publish 新建定时器会抛 "cannot create effect on inactive context"
    ctx.on("dispose", () => this.dispose());
  }

  /** 释放：中止任务、取消定时器、断开 UI 回调 */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    logger.debug("[同步] 插件上下文已释放，停止进行中的任务");
    for (const runtime of this.runtimes.values()) runtime.token?.abort();
    if (this.notifyTimer) {
      try {
        this.notifyTimer();
      } catch {
        // disposer 重复调用无副作用
      }
      this.notifyTimer = undefined;
    }
    this.statusListener = undefined;
    this.logSink = undefined;
    this.notifications.dispose();
  }

  async start(): Promise<void> {
    await this.db.loadConfig();
    await this.db.closeDanglingRuns();
    await this.seedIgnoreDefaults();
    await this.purgeLegacyModuleSnapshots();
    await this.refreshStats();
    this.publish(true);

    // 模块 / 模板检测：首次基线在后台跑（不阻塞启动）。基线全部入库后才会开始比对，
    // 所以这里只要失败就会在下次兜底同步时自动重试。
    for (const watch of [this.moduleWatch, this.templateWatch]) {
      void watch.ensureBaseline().then((result) => {
        if (!result.ok) {
          logger.warn(
            `[${watch.label}检测] 首次基线未完成，将在下次兜底同步时重试`,
          );
        }
      });
    }
    // 快照为空 → 首次基线；上次完整对账没跑完（中途重启）也会重新补齐
    const empty = await this.db.isSnapshotEmpty();
    const neverReconciled = this.db.getLastReconcileAt() === undefined;
    if (empty || neverReconciled) {
      logger.info(
        "本地快照为空或上次全量对账未完成，5 秒后执行对账（只比对元数据）",
      );
      try {
        this.ctx.setTimeout(() => {
          void this.startFallback("baseline").then((result) => {
            if (!result.ok) {
              logger.warn(`[对账] 首次基线未能启动：${result.message}`);
            }
          });
        }, 5000);
      } catch (error) {
        logger.warn(`[对账] 无法安排首次基线（上下文已失活）：${getErrorMessage(error)}`);
      }
    }
  }

  private async seedIgnoreDefaults(): Promise<void> {
    try {
      const inserted = await this.db.seedIgnoreDefaults();
      if (inserted > 0) {
        logger.info(`[忽略规则] 已补种 ${inserted} 条内置规则`);
      }
    } catch (error) {
      logger.warn(`[忽略规则] 补种内置规则失败：${getErrorMessage(error)}`);
    }
  }

  /**
   * 模块改为「只手动同步」的一次性迁移：清掉自动对账年代留下的模块快照，
   * 否则它们会一直挂在「待同步」里（自动队列已不再消费模块）。
   */
  private async purgeLegacyModuleSnapshots(): Promise<void> {
    if (this.db.getConfig(SYNC_CONFIG_KEYS.moduleManualOnly) === "1") return;
    try {
      const removed = await this.db.purgeModuleSnapshots();
      await this.db.setConfig(SYNC_CONFIG_KEYS.moduleManualOnly, "1");
      if (removed > 0) {
        logger.info(
          `[快照] 模块已改为手动同步，清理 ${removed} 条旧的模块快照`,
        );
      }
    } catch (error) {
      logger.warn(`[快照] 清理旧模块快照失败：${getErrorMessage(error)}`);
    }
  }

  // ------------------------------------------------------------ 外部装配

  setStatusListener(listener: (status: SyncPanelStatus) => void): void {
    this.statusListener = listener;
  }

  setLogSink(sink: (event: SyncLogEvent) => void): void {
    this.logSink = sink;
  }

  setNextDeltaProvider(provider: () => number | undefined): void {
    this.nextDeltaProvider = provider;
  }

  setNextFallbackProvider(provider: () => number | undefined): void {
    this.nextFallbackProvider = provider;
  }

  // ------------------------------------------------------------ 状态

  status(): SyncPanelStatus {
    const snapshot = this.snapshot();
    const lastReconcile = this.db.getLastReconcileAt();

    const status: SyncPanelStatus = {
      ...snapshot,
      deltaCron: this.deltaCron,
      fallbackCron: this.fallbackCron,
      nextDeltaAt: this.nextDeltaProvider?.(),
      nextFallbackAt: this.nextFallbackProvider?.(),
      lastReconcileAt: lastReconcile
        ? new Date(lastReconcile).toISOString()
        : undefined,
      logCount: this.statusCache.logCount ?? 0,
      snapshotCount: this.statusCache.snapshotCount ?? 0,
      pendingCount: this.statusCache.pendingCount ?? 0,
      errorCount: this.statusCache.errorCount ?? 0,
      ignoreCount: this.statusCache.ignoreCount ?? 0,
      locked: this.isLocked,
      lockUntil: this.lockUntil > Date.now() ? this.lockUntil : undefined,
      lockLabel: this.lockLabel || undefined,
    };

    for (const task of status.tasks) {
      if (!task.lastSummary) {
        task.lastSummary =
          this.db.getConfig(`${SYNC_CONFIG_KEYS.lastResultPrefix}${task.id}`) ||
          undefined;
      }
      task.lastRunId = this.latestRunIds.get(task.id);
    }

    return status;
  }

  private snapshot(): SyncPanelSnapshot {
    return {
      tasks: [...this.runtimes.values()].map((runtime) => ({
        id: runtime.id,
        label: runtime.label,
        description: runtime.description,
        controllable: runtime.controllable,
        state: runtime.stopping ? "stopped" : runtime.state,
        progress: { ...runtime.progress },
        startedAt: runtime.startedAt,
        finishedAt: runtime.finishedAt,
        lastError: runtime.lastError,
        lastSummary: runtime.lastSummary,
        lastTrigger: runtime.lastTrigger,
      })),
      activeId: this.activeId,
      version: this.version,
    };
  }

  private get activeId(): SyncTaskId | undefined {
    for (const runtime of this.runtimes.values()) {
      if (
        runtime.state === "reconciling" ||
        runtime.state === "syncing" ||
        runtime.state === "paused"
      ) {
        return runtime.id;
      }
    }
    return undefined;
  }

  publish(force = true): void {
    if (this.disposed) return;

    if (force) {
      if (this.notifyTimer) {
        this.notifyTimer();
        this.notifyTimer = undefined;
      }
      this.version++;
      this.statusListener?.(this.status());
      return;
    }

    if (this.notifyTimer) return;
    try {
      this.notifyTimer = this.ctx.setTimeout(() => {
        this.notifyTimer = undefined;
        this.version++;
        this.statusListener?.(this.status());
      }, PROGRESS_NOTIFY_DELAY);
    } catch (error) {
      // 上下文已失活（HMR / 插件卸载）时不再安排节流推送
      this.notifyTimer = undefined;
      logger.debug(`[同步] 节流推送创建失败：${getErrorMessage(error)}`);
    }
  }

  async refreshStats(): Promise<void> {
    try {
      const page = await this.db.listChanges({ limit: 1 });
      this.statusCache.logCount = page.totalAll;
      const stats = await this.db.snapshotStats();
      this.statusCache.snapshotCount = stats.total;
      this.statusCache.pendingCount = stats.pending;
      this.statusCache.errorCount = stats.error;
      this.statusCache.ignoreCount = (await this.db.listIgnoreRules()).length;
    } catch (error) {
      logger.debug(`刷新同步统计失败：${getErrorMessage(error)}`);
    }
  }

  /**
   * 对账 / 队列执行时增量维护快照计数，让控制台在扫描过程中就能看到
   * 「本地快照 / 待同步 / 已熔断」实时变化，而不必等任务结束再全表统计。
   */
  trackSnapshotTransition(
    prev: SyncSnapshotRow | undefined,
    next: SyncSnapshotRow,
  ): void {
    const cache = this.statusCache;
    if (!prev) cache.snapshotCount = (cache.snapshotCount ?? 0) + 1;

    const from = prev?.sync_status;
    const to = next.sync_status;
    if (from === to) return;

    if (from === "pending") {
      cache.pendingCount = Math.max(0, (cache.pendingCount ?? 0) - 1);
    } else if (from === "error") {
      cache.errorCount = Math.max(0, (cache.errorCount ?? 0) - 1);
    }

    if (to === "pending") {
      cache.pendingCount = (cache.pendingCount ?? 0) + 1;
    } else if (to === "error") {
      cache.errorCount = (cache.errorCount ?? 0) + 1;
    }
  }

  // ------------------------------------------------------------ 全局锁

  get isLocked(): boolean {
    return this.lockUntil > Date.now();
  }

  /**
   * 全局互斥锁：`try...finally` 保证释放；超过 1 小时视为进程异常退出并强制回收。
   */
  async withSyncLock<T>(label: string, fn: () => Promise<T>): Promise<T> {
    const now = Date.now();
    if (this.isLocked) {
      throw new SyncBusyError(
        `「${this.lockLabel || "同步任务"}」正在运行，请稍后再试`,
      );
    }
    if (this.lockUntil > 0 && this.lockUntil <= now) {
      logger.warn(
        `[同步锁] 「${this.lockLabel}」超过 1 小时未释放，判定为进程异常，强制回收`,
      );
    }

    this.lockUntil = now + LOCK_TTL_MS;
    this.lockLabel = label;
    this.publish(true);
    try {
      return await fn();
    } finally {
      this.lockUntil = 0;
      this.lockLabel = "";
      this.publish(true);
    }
  }

  /** 写操作之间的随机停顿（串行 + 抖动，测试可覆盖） */
  pauseBetweenWrites(type: SnapshotType): Promise<void> {
    return sleep(randomDelay(type));
  }

  // ------------------------------------------------------------ 控制

  async control(payload: SyncControlPayload): Promise<ControlResult> {
    const { taskId, action } = payload;

    if (action === "start") {
      if (taskId !== "full") {
        return {
          ok: false,
          message:
            taskId === "delta"
              ? "增量对账由代码自动调度，不支持手动启动"
              : "兜底扫描由代码自动调度，不支持手动启动",
          status: this.snapshot(),
        };
      }
      return this.startReconcile("all", "console", true);
    }

    const result =
      action === "pause"
        ? this.pause(taskId)
        : action === "resume"
          ? this.resume(taskId)
          : this.stop(taskId);
    return { ...result, status: this.snapshot() };
  }

  /** 增量对账：cron 与 `sync.incrementalUpdate` 命令共用 */
  async startDelta(trigger: string): Promise<ControlResult> {
    return this.startTask("delta", trigger, (token, report, setPhase, recorder) =>
      this.runDelta(token, report, setPhase, recorder),
    );
  }

  /** 每日兜底 / 首次基线：全量元数据比对 */
  async startFallback(trigger: string): Promise<ControlResult> {
    return this.startTask("fallback", trigger, (token, report, setPhase, recorder) =>
      this.runReconcile("all", token, report, setPhase, trigger, recorder),
    );
  }

  /** 手动全量对账（命令与控制台共用） */
  async startReconcile(
    scope: SyncScope,
    trigger = "command",
    manual = false,
  ): Promise<ControlResult> {
    return this.startTask(
      "full",
      trigger,
      (token, report, setPhase, recorder) =>
        this.runReconcile(scope, token, report, setPhase, trigger, recorder),
      manual,
    );
  }

  private async startTask(
    id: SyncTaskId,
    trigger: string,
    runner: SyncRunner,
    manual = false,
  ): Promise<ControlResult> {
    const runtime = this.runtimes.get(id);
    if (!runtime) {
      return { ok: false, message: `未知任务：${id}`, status: this.snapshot() };
    }
    if (manual && !runtime.controllable) {
      return {
        ok: false,
        message: `${runtime.label}由代码自动调度，不支持手动启动`,
        status: this.snapshot(),
      };
    }
    if (this.isLocked) {
      return {
        ok: false,
        message: `「${this.lockLabel}」正在运行，请稍后再试`,
        status: this.snapshot(),
      };
    }
    if (runtime.state === "paused") return this.resume(id);
    if (
      runtime.state === "reconciling" ||
      runtime.state === "syncing"
    ) {
      return {
        ok: false,
        message: `${runtime.label}已在运行`,
        status: this.snapshot(),
      };
    }

    const active = this.activeId;
    if (active && active !== id) {
      const busy = this.runtimes.get(active)!;
      if (!busy.controllable) {
        return {
          ok: false,
          message: `「${busy.label}」正在运行，请稍后再试`,
          status: this.snapshot(),
        };
      }
      busy.token?.pause();
      busy.state = "paused";
      busy.progress.message = `因启动「${runtime.label}」而自动暂停，可稍后继续`;
      this.log(busy.id, "info", `「${busy.label}」让路给「${runtime.label}」`);
    }

    const ready = await this.ensureReady();
    if (!ready.ok) {
      return { ok: false, message: ready.message, status: this.snapshot() };
    }

    const token = new RunToken();
    runtime.token = token;
    runtime.state = "reconciling";
    runtime.stopping = false;
    runtime.progress = { ...emptyProgress(), phase: "准备", message: "任务已启动" };
    runtime.startedAt = Date.now();
    runtime.finishedAt = undefined;
    runtime.lastError = undefined;
    runtime.lastTrigger = trigger;
    this.publish(true);

    this.log(runtime.id, "info", `已启动「${runtime.label}」（触发方式：${trigger}）`);
    void this.executeTask(runtime, token, runner);
    return {
      ok: true,
      message: `${runtime.label}已启动`,
      status: this.snapshot(),
    };
  }

  private async executeTask(
    runtime: TaskRuntime,
    token: RunToken,
    runner: SyncRunner,
  ): Promise<void> {
    const recorder = await this.createRecorder(runtime.id, runtime.lastTrigger ?? "");
    try {
      const summary = await this.withSyncLock(runtime.label, () =>
        runner(
          token,
          (patch) => this.reportProgress(runtime, patch),
          (phase) => {
            runtime.state = phase;
            this.publish(true);
          },
          recorder,
        ),
      );
      runtime.lastSummary = summary.message;
      runtime.progress = {
        ...runtime.progress,
        current: runtime.progress.total || runtime.progress.current,
        message: summary.message,
      };
      runtime.state = "idle";
      this.log(runtime.id, "info", `「${runtime.label}」完成：${summary.message}`);
      await recorder.finish({
        state: "completed",
        message: summary.message,
        total: runtime.progress.total,
        synced: summary.synced,
        skipped: summary.skipped,
        failed: summary.failed,
      });
      await this.saveLastResult(runtime.id, summary.message);
    } catch (error) {
      if (error instanceof SyncAbortedError) {
        runtime.state = "stopped";
        const { current, total } = runtime.progress;
        const detail =
          runtime.progress.message &&
          !runtime.progress.message.startsWith("正在停止")
            ? ` · ${runtime.progress.message}`
            : "";
        runtime.progress.message = `已停止（已处理 ${current}/${total || "?"}）${detail}`;
        this.log(
          runtime.id,
          "warn",
          `「${runtime.label}」已停止（已处理 ${current}/${total || "?"}）`,
        );
        await recorder.finish({
          state: "stopped",
          message: runtime.progress.message,
        });
      } else {
        runtime.state = "idle";
        runtime.lastError = getErrorMessage(error);
        this.log(runtime.id, "error", `「${runtime.label}」失败：${runtime.lastError}`);
        await recorder.finish({
          state: "failed",
          message: runtime.lastError,
        });
      }
    } finally {
      runtime.stopping = false;
      runtime.token = undefined;
      runtime.finishedAt = Date.now();
      await this.refreshStats();
      this.publish(true);
    }
  }

  private pause(id: SyncTaskId): ControlResult {
    const runtime = this.checkControllable(id, "暂停");
    if ("message" in runtime) return runtime;
    if (runtime.state !== "reconciling" && runtime.state !== "syncing") {
      return {
        ok: false,
        message:
          runtime.state === "paused" ? "任务已处于暂停状态" : "当前没有运行中的任务",
        status: this.snapshot(),
      };
    }
    runtime.token?.pause();
    runtime.state = "paused";
    runtime.progress.message = "已暂停，点击「继续」恢复";
    this.publish(true);
    this.log(runtime.id, "info", `「${runtime.label}」已暂停`);
    return { ok: true, message: "已暂停", status: this.snapshot() };
  }

  private resume(id: SyncTaskId): ControlResult {
    const runtime = this.checkControllable(id, "继续");
    if ("message" in runtime) return runtime;
    if (runtime.state !== "paused") {
      return {
        ok: false,
        message: "当前没有暂停中的任务",
        status: this.snapshot(),
      };
    }
    runtime.token?.resume();
    runtime.state = "syncing";
    runtime.progress.message = "已继续";
    this.publish(true);
    this.log(runtime.id, "info", `「${runtime.label}」已继续`);
    return { ok: true, message: "已继续", status: this.snapshot() };
  }

  private stop(id: SyncTaskId): ControlResult {
    const runtime = this.checkControllable(id, "停止");
    if ("message" in runtime) return runtime;
    if (runtime.state !== "reconciling" && runtime.state !== "syncing" && runtime.state !== "paused") {
      return {
        ok: false,
        message: "当前没有运行中的任务",
        status: this.snapshot(),
      };
    }
    runtime.stopping = true;
    runtime.token?.abort();
    runtime.progress.message = "正在停止…（等待当前请求结束）";
    this.publish(true);
    this.log(runtime.id, "info", `「${runtime.label}」收到停止请求`);
    return { ok: true, message: "正在停止", status: this.snapshot() };
  }

  private checkControllable(
    id: SyncTaskId,
    action: string,
  ): TaskRuntime | ControlResult {
    const runtime = this.runtimes.get(id);
    if (!runtime) {
      return { ok: false, message: `未知任务：${id}`, status: this.snapshot() };
    }
    if (!runtime.controllable) {
      return {
        ok: false,
        message: `${runtime.label}由代码自动调度，不支持${action}`,
        status: this.snapshot(),
      };
    }
    return runtime;
  }

  private reportProgress(runtime: TaskRuntime, patch: Partial<SyncProgress>): void {
    runtime.progress = { ...runtime.progress, ...patch };
    this.publish(false);
  }

  private log(id: SyncTaskId, level: SyncLogLevel, message: string): void {
    this.logSink?.({
      runId: this.latestRunIds.get(id) ?? `task-${id}`,
      taskId: id,
      level,
      message,
      at: Date.now(),
      seq: 0,
    });
    logger.debug(`[同步任务] ${message}`);
  }

  private async ensureReady(): Promise<{ ok: boolean; message: string }> {
    const ready = await this.wiki.ensureReady();
    if (ready.gg && ready.bwiki) return { ok: true, message: "" };
    return {
      ok: false,
      message: `Wiki 机器人未就绪（WIKIGG ${ready.gg ? "✅" : "❌"} / bwiki ${ready.bwiki ? "✅" : "❌"}）`,
    };
  }

  // ------------------------------------------------------------ 运行记录

  private async createRecorder(
    taskId: SyncTaskId,
    trigger: string,
  ): Promise<RunRecorder> {
    let runId = "";
    try {
      runId = await this.db.beginRun(taskId, trigger);
    } catch (error) {
      logger.warn(`创建运行记录失败，本次仅广播日志：${getErrorMessage(error)}`);
      runId = DatabaseService.createRunId(taskId);
    }
    this.latestRunIds.set(taskId, runId);
    return new RunRecorder(this, runId, taskId);
  }

  /** @internal 供 RunRecorder 调用 */
  async appendRunLog(
    runId: string,
    taskId: SyncTaskId,
    level: SyncLogLevel,
    message: string,
    seq: number,
  ): Promise<void> {
    const at = Date.now();
    this.logSink?.({ runId, taskId, level, message, at, seq });
    try {
      await this.db.appendRunLogs(runId, [{ seq, level, message, at }]);
    } catch (error) {
      logger.debug(`写入运行日志失败：${getErrorMessage(error)}`);
    }
  }

  /** @internal 供 RunRecorder 调用 */
  async appendRunItem(
    runId: string,
    taskId: SyncTaskId,
    event: SyncItemEvent,
    seq: number,
  ): Promise<void> {
    try {
      await this.db.appendRunItems(runId, [
        {
          seq,
          title: event.title,
          action: event.action,
          reason: event.message || event.reason,
          at: event.at,
        },
      ]);
    } catch (error) {
      logger.debug(`写入运行条目失败：${getErrorMessage(error)}`);
    }
    this.logSink?.({
      runId,
      taskId,
      level: "info",
      message: `${event.title}：${event.message || event.reason}`,
      at: event.at,
      seq,
    });
  }

  /** @internal 供 RunRecorder 调用 */
  async finishRunRecord(runId: string, patch: SyncRunFinish): Promise<void> {
    try {
      await this.db.finishRun(runId, patch);
      await this.db.trimRunLogs(runId, this.config.syncTaskLogLimit ?? 500);
      await this.db.trimRuns(this.config.syncRunKeep ?? 20);
    } catch (error) {
      logger.warn(`保存运行结果失败：${getErrorMessage(error)}`);
    }
  }

  private async saveLastResult(taskId: SyncTaskId, summary: string): Promise<void> {
    try {
      await this.db.setConfig(
        `${SYNC_CONFIG_KEYS.lastResultPrefix}${taskId}`,
        summary,
      );
    } catch (error) {
      logger.debug(`保存任务结果失败：${getErrorMessage(error)}`);
    }
  }

  // ------------------------------------------------------------ 增量对账（实现见 ./sync/delta.ts）

  private runDelta(
    token: RunToken,
    report: ProgressReporter,
    setPhase: SyncPhaseSetter,
    recorder: SyncReporter,
  ): Promise<SyncRunSummary> {
    return runDelta(this, token, report, setPhase, recorder);
  }


  // ------------------------------------------------------------ 全量对账（实现见 ./sync/reconcile.ts）

  private runReconcile(
    scope: SyncScope,
    token: RunToken,
    report: ProgressReporter,
    setPhase: SyncPhaseSetter,
    trigger: string,
    recorder: SyncReporter,
  ): Promise<SyncRunSummary> {
    return runReconcile(this, scope, token, report, setPhase, trigger, recorder);
  }

  reconcilePages(
    type: "page",
    namespace: number,
    token: RunToken,
    onProgress: (stats: { compared: number; diffs: number }) => void,
  ): Promise<void> {
    return reconcilePages(this, type, namespace, token, onProgress);
  }

  reconcileImages(
    token: RunToken,
    onProgress: (stats: { compared: number; diffs: number }) => void,
  ): Promise<void> {
    return reconcileImages(this, token, onProgress);
  }


  // ------------------------------------------------------------ 队列执行 / 强制同步（实现见 ./sync/executor.ts）

  async drainQueue(
    token: RunToken,
    report: ProgressReporter,
    setPhase: SyncPhaseSetter,
    recorder: SyncReporter,
  ): Promise<{ synced: number; skipped: number; failed: number }> {
    return drainQueue(this, token, report, setPhase, recorder);
  }

  private executeSnapshot(row: SyncSnapshotRow) {
    return executeSnapshot(this, row);
  }

  private forceSync(
    type: SnapshotType,
    title: string,
    run: () => Promise<ExecResult>,
  ): Promise<SyncResult> {
    return forceSync(this, type, title, run);
  }

  async handleDelete(type: SnapshotType, title: string): Promise<void> {
    return handleDelete(this, type, title);
  }

  async handleMove(type: SnapshotType, oldTitle: string): Promise<string> {
    return handleMove(this, type, oldTitle);
  }

  async syncSinglePage(pageTitle: string, user = "sync-bot"): Promise<SyncResult> {
    return syncSinglePage(this, pageTitle, user);
  }

  async syncSingleModule(moduleTitle: string, user = "sync-bot"): Promise<SyncResult> {
    return syncSingleModule(this, moduleTitle, user);
  }

  async syncSingleTemplate(templateTitle: string, user = "sync-bot"): Promise<SyncResult> {
    return syncSingleTemplate(this, templateTitle, user);
  }

  async syncSingleImage(fileName: string): Promise<SyncResult> {
    return syncSingleImage(this, fileName);
  }

  // 以下为测试 / 内部使用的薄封装
  syncPage(title: string, user?: string) {
    return syncPage(this, title, user);
  }

  syncModule(title: string, user?: string) {
    return syncModule(this, title, user);
  }

  syncTemplate(title: string, user?: string) {
    return syncTemplate(this, title, user);
  }

  syncImage(fileName: string, lastSyncedVersion = "") {
    return syncImage(this, fileName, lastSyncedVersion);
  }

  cleanupImageVersions(fileName: string) {
    return cleanupImageVersions(this, fileName);
  }


  // ------------------------------------------------------------ 页面索引 / 贡献者

  async refreshPageCache(): Promise<{ count: number }> {
    const pages = await this.wiki.listAllPages(0);
    const rows = pages.map((page) => {
      const pinyin = generatePinyinInfo(page.title);
      return {
        id: page.pageid,
        title: page.title,
        pinyin_full: pinyin.pinyin_full,
        pinyin_first: pinyin.pinyin_first,
      };
    });
    await this.db.upsertPages(rows);
    return { count: pages.length };
  }

  async syncContributor(title: string): Promise<string> {
    if (!this.wiki.isGGBotReady()) return "❌ WIKIGG Bot 尚未就绪，请稍后重试";
    const data = await this.wiki.getPageContributor(title);
    if (!data) return `❌ 页面 "${title}" 不存在或未被编辑`;

    await this.db.updateContributor(title, data.contributor, data.timestamp);
    return `✅ 页面 ${title} 的贡献者已同步为：${data.contributor}，时间：${data.changeTime}`;
  }

  async syncAllContributors(source: string): Promise<string> {
    if (!this.wiki.isGGBotReady()) return "❌ WIKIGG Bot 尚未就绪";
    const pages = await this.db.getPages({});
    if (pages.length === 0) return "⚠️ 数据库中没有页面数据";

    let successCount = 0;
    let failCount = 0;
    for (const page of pages) {
      await sleep(800);
      const data = await this.wiki.getPageContributor(page.title);
      if (data) {
        await this.db.updateContributor(page.title, data.contributor, data.timestamp);
        successCount++;
      } else {
        failCount++;
      }
    }

    logger.info(`[${source}] 同步贡献者完成，成功 ${successCount}，失败 ${failCount}`);
    return `✅ 同步完成，成功: ${successCount}，失败: ${failCount}`;
  }

  // ------------------------------------------------------------ 最近更改 / 忽略

  async listChanges(query: SyncLogQuery = {}): Promise<SyncLogPage> {
    const page = await this.db.listChanges(query);
    const ids = page.entries.map((entry) =>
      DatabaseService.snapshotIdOf(
        typeOfNamespace(entry.ns) ?? "page",
        entry.title,
      ),
    );
    const snapshots = await this.db.getSnapshots(ids);

    page.entries = page.entries.map((entry, index) => {
      const snapshot = snapshots.get(ids[index]);
      return {
        ...entry,
        syncStatus: snapshot?.sync_status ?? "unknown",
        retryCount: snapshot?.retry_count ?? 0,
      };
    });

    this.statusCache.logCount = page.totalAll;
    return page;
  }

  async getChangeDetail(
    id: string,
  ): Promise<import("./DatabaseService").SyncLogRow | null> {
    // `database.get({id: undefined})` 会退化成“取第一条”，必须挡住空参数
    if (!id) return null;
    const row = await this.db.getChange(id);
    if (!row) return null;
    if (row.diffHtml || !row.revid) return row;

    // 控制台 diff 抽屉优先用原始 `<pre>` body（保留高亮与实体解码）
    let html = await this.wiki.getPageDiffHtml(row.parentid, row.revid);
    if (!html) {
      html = await this.wiki.getPageDiff(row.parentid, row.revid);
    }
    if (html) {
      await this.db.saveDiffHtml(id, html);
      row.diffHtml = html;
    }
    return row;
  }

  async getTaskDetail(
    payload: { taskId?: SyncTaskId; runId?: string } = {},
  ): Promise<SyncTaskDetail | null> {
    const run = payload.runId
      ? await this.db.getRun(payload.runId)
      : await this.db.latestRun(payload.taskId);
    if (!run) return null;

    const [items, logs] = await Promise.all([
      this.db.listRunItems(run.id),
      this.db.listRunLogs(run.id),
    ]);

    return {
      run,
      items: {
        synced: items.filter((item) => item.action === "synced"),
        skipped: items.filter((item) => item.action === "skipped"),
        failed: items.filter((item) => item.action === "failed"),
      },
      logs,
    };
  }

  async listIgnoreRules(type?: string) {
    return this.db.listIgnoreRules(
      type
        ? (type.trim().toLowerCase() as import("../utils/ignore").IgnoreType)
        : undefined,
    );
  }

  async addIgnoreRule(payload: SyncIgnorePayload): Promise<SyncIgnoreResult> {
    try {
      const rule = await this.db.addIgnoreRule(payload);
      this.statusCache.ignoreCount = (await this.db.listIgnoreRules()).length;
      this.publish(true);
      return {
        ok: true,
        message: `已添加忽略规则：${rule.type}/${rule.name}`,
        rules: await this.db.listIgnoreRules(),
      };
    } catch (error) {
      return {
        ok: false,
        message: getErrorMessage(error),
        rules: await this.db.listIgnoreRules().catch(() => []),
      };
    }
  }

  async removeIgnoreRule(payload: SyncIgnorePayload): Promise<SyncIgnoreResult> {
    try {
      const message = await this.db.removeIgnoreRule(payload);
      this.statusCache.ignoreCount = (await this.db.listIgnoreRules()).length;
      this.publish(true);
      return { ok: true, message, rules: await this.db.listIgnoreRules() };
    } catch (error) {
      return {
        ok: false,
        message: getErrorMessage(error),
        rules: await this.db.listIgnoreRules().catch(() => []),
      };
    }
  }

  // ------------------------------------------------------------ 快照明细 / 操作

  async listSnapshots(payload: SnapshotListPayload = {}): Promise<SnapshotListResult> {
    const page = await this.db.listSnapshots({
      status: payload.status,
      type: payload.type,
      offset: payload.offset,
      limit: payload.limit,
      keyword: payload.keyword,
    });
    return {
      total: page.total,
      entries: page.entries.map((row) => ({
        snapshotId: row.snapshotId,
        title: row.title,
        type: row.type,
        version: row.last_synced_version,
        retryCount: row.retry_count,
        status: row.sync_status,
        updatedAt: row.updatedAt,
      })),
    };
  }

  /** 控制台「重试」：重置熔断标记，重新排队 */
  async retrySnapshot(snapshotId: string): Promise<SnapshotActionResult> {
    if (!snapshotId) return { ok: false, message: "缺少快照 ID" };
    const ok = await this.db.retrySnapshot(snapshotId);
    await this.refreshStats();
    this.publish(true);
    return {
      ok,
      message: ok ? "已重新排队，下一轮同步会重试" : "快照不存在或已恢复",
    };
  }

  async retryAllSnapshots(): Promise<SnapshotActionResult> {
    const count = await this.db.resetAllErrorSnapshots();
    await this.refreshStats();
    this.publish(true);
    return { ok: true, message: `已重新排队 ${count} 条` };
  }

  /** 控制台「立即同步」：对单条快照强制执行一次（忽略快照状态，尊重忽略名单） */
  async syncSnapshotNow(snapshotId: string): Promise<SnapshotActionResult> {
    if (!snapshotId) return { ok: false, message: "缺少快照 ID" };
    const row = await this.db.getSnapshot(snapshotId);
    if (!row) return { ok: false, message: "快照不存在，请刷新列表后重试" };

    const label = `${row.type}/${row.title}`;
    const result = await this.forceSync(row.type, row.title, () =>
      this.executeSnapshot(row),
    );
    await this.refreshStats();
    this.publish(true);

    // 以落库后的真实状态为准，避免「提示成功但快照没变」
    const after = await this.db.getSnapshot(snapshotId);

    if (result.success) {
      if (result.reason === "busy") {
        return { ok: false, message: result.detail ?? "同步任务正在运行，请稍后再试" };
      }
      if (result.reason === "ignored") {
        return { ok: true, message: `${label} 在忽略名单中，已跳过同步` };
      }
      if (result.reason === "no_change") {
        return { ok: true, message: `${label} 与源站一致，已写入本地快照` };
      }
      return {
        ok: true,
        message: `已同步 ${label}，本地快照已更新（${after?.last_synced_version || "无版本号"}）`,
      };
    }

    if (result.reason === "busy") {
      return { ok: false, message: result.detail ?? "同步任务正在运行，请稍后再试" };
    }

    const retry = after?.retry_count ?? 0;
    const detail = result.detail ?? result.reason ?? "未知错误";
    const suffix =
      after?.sync_status === "error"
        ? `已熔断（连续失败 ${retry} 次），请在「已熔断」里重试或加入忽略名单`
        : row.type === "module" || row.type === "template"
          ? `${row.type === "template" ? "模板" : "模块"}不自动重试，请稍后再次点「立即同步」`
          : `已重新排队，第 ${retry} 次自动重试`;
    return { ok: false, message: `${label} 同步失败：${detail}；${suffix}` };
  }

  /** 把条目加入忽略名单，并标记为已处理（幂等） */
  async ignoreSnapshot(
    snapshotId: string,
    reason = "控制台手动忽略",
  ): Promise<SnapshotActionResult> {
    if (!snapshotId) return { ok: false, message: "缺少快照 ID" };
    const row = await this.db.getSnapshot(snapshotId);
    if (!row) return { ok: false, message: "快照不存在" };

    try {
      await this.db.addIgnoreRule({ type: row.type, name: row.title, reason });
    } catch (error) {
      // 已存在同名规则时继续，保证“忽略”动作幂等
      logger.debug(`忽略规则已存在或写入失败：${getErrorMessage(error)}`);
    }
    await this.db.patchSnapshot(snapshotId, {
      retry_count: 0,
      sync_status: "synced",
    });
    await this.refreshStats();
    this.publish(true);
    return { ok: true, message: `已忽略 ${row.type}/${row.title}` };
  }

  // ------------------------------------------------------------ 推送（转发给 NotificationService）

  setNotificationSender(sender: NotificationSender): void {
    this.notifications.setSender(sender);
  }

  enqueueNotifications(
    changes: Parameters<NotificationService["enqueueNotifications"]>[0],
  ): void {
    this.notifications.enqueueNotifications(changes);
  }

  enqueueDirectMessage(
    message: Parameters<NotificationService["enqueueDirectMessage"]>[0],
  ): boolean {
    return this.notifications.enqueueDirectMessage(message);
  }

  feedbackPageUrl(): string {
    return this.notifications.feedbackPageUrl();
  }

  pushFeedbackReply(
    row: Parameters<NotificationService["pushFeedbackReply"]>[0],
  ): boolean {
    return this.notifications.pushFeedbackReply(row);
  }

  pushFeedbackClosed(
    row: Parameters<NotificationService["pushFeedbackClosed"]>[0],
  ): boolean {
    return this.notifications.pushFeedbackClosed(row);
  }

  async processNotificationQueue(changes: ChangeItem[]): Promise<void> {
    await this.notifications.processNotificationQueue(changes);
  }

  buildGitHubStyleMessage(changeItem: ChangeItem): Promise<string> {
    return this.notifications.buildGitHubStyleMessage(changeItem);
  }

  // ------------------------------------------------------------ 模块 / 模板变更检测

  watchOf(kind: WatchKind): NamespaceWatch {
    return kind === "template" ? this.templateWatch : this.moduleWatch;
  }

  /** 插件层注入「发现变更后怎么办」（建工单 + 推送） */
  setWatchedChangeReporter(
    kind: WatchKind,
    reporter: WatchedChangeReporter | undefined,
  ): void {
    this.watchOf(kind).setReporter(reporter);
  }

  watchedTicketState(kind: WatchKind): WatchedTicketState {
    return this.watchOf(kind).ticketState();
  }

  saveWatchedTicketState(
    kind: WatchKind,
    state: WatchedTicketState,
  ): Promise<void> {
    return this.watchOf(kind).saveTicketState(state);
  }

  /**
   * 关单即视为源站与镜像站已同步：哪一类工单匹配就推进哪一类。
   * 对普通工单（id 不匹配）不做任何事。
   */
  async acknowledgeClosedTicket(ticketId?: number): Promise<number> {
    if (ticketId === undefined) return 0;
    const moduleAcked = await this.moduleWatch.acknowledge(ticketId);
    if (moduleAcked > 0) return moduleAcked;
    return this.templateWatch.acknowledge(ticketId);
  }

  /** 手动触发一次全量检测，返回发现的变化条数 */
  scanWatched(kind: WatchKind): Promise<number> {
    return this.watchOf(kind).detectFull();
  }

  scanModules(): Promise<number> {
    return this.moduleWatch.detectFull();
  }

  scanTemplates(): Promise<number> {
    return this.templateWatch.detectFull();
  }

  // ------------------------------------------------------------ 结果上报

  reportItem(
    reporter: SyncReporter | undefined,
    title: string,
    result: SyncResultLike,
    tag?: string,
  ): SyncItemOutcome {
    const outcome = classifySyncResult(result);
    reporter?.item?.({ title, ...outcome, at: Date.now() });

    const icon =
      outcome.action === "failed"
        ? "❌"
        : outcome.action === "synced"
          ? "✅"
          : "⏭️";
    reporter?.log?.(
      outcome.action === "failed" ? "error" : "info",
      `${tag ? `${tag} ` : ""}${icon} ${title}：${outcome.message}`,
    );
    return outcome;
  }
}




export type { RecentChangeItem };
