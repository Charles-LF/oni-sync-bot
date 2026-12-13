import { Context } from "koishi";
import type { Config } from "../config";
import {
  DatabaseService,
  SYNC_CONFIG_KEYS,
  type ChangeItem,
  type SnapshotStatus,
  type SnapshotType,
  type SyncLogPage,
  type SyncLogQuery,
  type SyncRunFinish,
  type SyncSnapshotRow,
} from "./DatabaseService";
import {
  WikiService,
  buildSyncSummary,
  parseRevisionMarker,
  type BatchImageInfo,
  type RecentChangeItem,
} from "./WikiService";
import { sleep } from "../utils/async";
import {
  classifySyncResult,
  decideIgnore,
  type SyncItemOutcome,
  type SyncResultLike,
} from "../utils/ignore";
import {
  getErrorMessage,
  isDuplicateUploadError,
  isUnsupportedUploadError,
  logger,
  normalizeImageTitle,
  stripImagePrefix,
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
  NamespaceWatch,
  MODULE_WATCH,
  TEMPLATE_WATCH,
  collectWatchedCandidate,
  type WatchedCandidate,
  type WatchedChangeReporter,
  type WatchedTicketState,
  type WatchKind,
} from "./sync/namespace-watch";

// ------------------------------------------------------------ 常量

const DEFAULT_USER = "同步坤器人";
const DEFAULT_IGNORED_PAGES = new Set([
  "教程",
  "MediaWiki:Common.css",
  "首页",
  "Main Page",
]);
const PROGRESS_NOTIFY_DELAY = 400;
const MODULE_NAMESPACE = 828;
/** MediaWiki 的 Template 命名空间 */
const TEMPLATE_NAMESPACE = 10;
const FILE_NAMESPACE = 6;

/** 单条失败达到该次数即熔断（转 error，不再自动重试） */
const MAX_RETRY = 3;

/** 全局锁最长持有 1 小时；超时视为上次进程异常退出，强制回收 */
const LOCK_TTL_MS = 60 * 60 * 1000;

/** 写 BWiki 的随机间隔（毫秒）：串行 + 抖动，避免触发目标站风控 */
const WRITE_DELAY: Record<SnapshotType, [number, number]> = {
  page: [400, 1200],
  image: [1500, 3500],
  module: [400, 1200],
  template: [400, 1200],
};

/** 对账时每批处理的标题数 */
const META_BATCH = 50;

/**
 * recentchanges 查询窗口：有游标时向前回看 `syncOverlapSeconds`（默认 600s），
 * 抵消写入延迟与时钟差；没有游标时回看 `syncFallbackHours`。
 */
const RC_OVERLAP_SECONDS = 600;

/** 每轮对账最多做正文校验的无标记页面数（避免把两边 API 打爆） */
const PAGE_VERIFY_PER_RUN = 50;

/** 解析轮转游标：非法值一律按 0 处理 */
function parseVerifyCursor(raw: string): number {
  const value = Number(raw);
  return Number.isInteger(value) && value > 0 ? value : 0;
}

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

/** 一条待同步候选（来自 recentchanges 或强制命令） */
interface Candidate {
  type: SnapshotType;
  title: string;
  version: string;
  user?: string;
  timestamp?: string;
  comment?: string;
  sizeDiff?: number;
  pageid?: number;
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

function typeOfNamespace(ns: number | undefined): SnapshotType | undefined {
  if (ns === MODULE_NAMESPACE) return "module";
  if (ns === TEMPLATE_NAMESPACE) return "template";
  if (ns === FILE_NAMESPACE) return "image";
  if (ns === 0 || ns === undefined) return "page";
  return undefined;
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
  private lockLabel = "";
  private disposed = false;

  /** 推送子系统：队列 / 限流 / 配额都在这里，SyncService 只做转发 */
  private readonly notifications: NotificationService;
  /** 模块 / 模板变更检测：只比较版本并报工单，永不自动写目标站 */
  private readonly moduleWatch: NamespaceWatch;
  private readonly templateWatch: NamespaceWatch;

  constructor(
    private readonly ctx: Context,
    private readonly config: Config,
    private readonly db: DatabaseService,
    private readonly wiki: WikiService,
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

  private publish(force = true): void {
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

  private async refreshStats(): Promise<void> {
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
  private trackSnapshotTransition(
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

  private get isLocked(): boolean {
    return this.lockUntil > Date.now();
  }

  /**
   * 全局互斥锁：`try...finally` 保证释放；超过 1 小时视为进程异常退出并强制回收。
   */
  private async withSyncLock<T>(label: string, fn: () => Promise<T>): Promise<T> {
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
  protected pauseBetweenWrites(type: SnapshotType): Promise<void> {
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

  // ------------------------------------------------------------ 增量对账

  private async runDelta(
    token: RunToken,
    report: ProgressReporter,
    setPhase: SyncPhaseSetter,
    recorder: SyncReporter,
  ): Promise<SyncRunSummary> {
    setPhase("reconciling");
    // 以数据库为准初始化计数，随后按批次增量维护（扫描过程中面板也能看到变化）
    await this.refreshStats();
    this.publish(true);
    const now = new Date();
    const cursor = this.db.getRecentChangesCursor();
    const overlapMs =
      Math.max(0, Math.floor(this.config.syncOverlapSeconds ?? RC_OVERLAP_SECONDS)) *
      1000;
    const since =
      cursor !== undefined && cursor <= now.getTime()
        ? cursor - overlapMs
        : now.getTime() - Math.max(1, this.config.syncFallbackHours ?? 24) * 3600_000;

    report({
      phase: "拉取最近更改",
      compared: 0,
      diffs: 0,
      message: `窗口 ${new Date(since).toISOString()} → ${now.toISOString()}`,
    });

    const candidates = new Map<string, Candidate>();
    const logEvents: Array<{
      kind: "delete" | "move" | "upload";
      title: string;
      ns: number;
      /** recentchanges 中的先后顺序，用来避免“删除后又被重建”被误删 */
      seq: number;
    }> = [];
    const lastEventSeq = new Map<string, number>();
    const records: ChangeItem[] = [];
    /** 模块 / 模板只做变更检测（不记录、不入队、不推送卡片），单独收集 */
    const watchedCandidates: Record<WatchKind, Map<string, WatchedCandidate>> = {
      module: new Map(),
      template: new Map(),
    };
    let changes = 0;
    let eventSeq = 0;

    for await (const batch of this.wiki.iterateRecentChanges(
      new Date(since).toISOString(),
      now.toISOString(),
    )) {
      await token.checkpoint();

      for (const item of batch) {
        const title = item.title?.trim();
        if (!title) continue;
        const type = typeOfNamespace(item.ns);
        if (!type) continue;
        // 模块 / 模板永远不自动写目标站：只收集候选，交给 Watch 比对版本
        if (type === "module" || type === "template") {
          collectWatchedCandidate(watchedCandidates[type], item, type);
          continue;
        }

        const snapshotId = DatabaseService.snapshotIdOf(type, title);
        const seq = ++eventSeq;

        if (item.type === "log") {
          const logtype = (item.logtype ?? "").toLowerCase();
          const action = (item.logaction ?? "").toLowerCase();
          if (logtype === "delete" || action === "delete") {
            lastEventSeq.set(snapshotId, seq);
            logEvents.push({ kind: "delete", title, ns: item.ns ?? 0, seq });
          } else if (logtype === "move" || action === "move") {
            lastEventSeq.set(snapshotId, seq);
            logEvents.push({ kind: "move", title, ns: item.ns ?? 0, seq });
          } else if (
            type === "image" &&
            (logtype === "upload" ||
              action === "upload" ||
              action === "overwrite" ||
              action === "revert")
          ) {
            // 上传 / 覆盖不会产生文件描述页的 edit 事件，只有 upload 日志；
            // 不把这类日志转成候选，增量对账就永远拉不到图片更新。
            lastEventSeq.set(snapshotId, seq);
            changes++;
            logEvents.push({ kind: "upload", title, ns: item.ns ?? 0, seq });
          } else {
            continue;
          }
          records.push(toChangeRecord(item, type, logtype || action));
          continue;
        }

        if (!item.revid) continue;
        lastEventSeq.set(snapshotId, seq);
        changes++;
        records.push(toChangeRecord(item, type, item.type ?? "edit"));

        // 同标题只保留最新一次修订（时间正序，后出现的覆盖前面的）
        candidates.set(snapshotId, {
          type,
          title,
          version: String(item.revid),
          user: item.user,
          timestamp: item.timestamp,
          comment: item.comment,
          sizeDiff: (item.newlen ?? 0) - (item.oldlen ?? 0),
          pageid: item.pageid,
        });
      }

      report({
        phase: "拉取最近更改",
        compared: candidates.size,
        message: `已拉取 ${changes} 条编辑/上传 / ${logEvents.length} 条日志`,
      });
    }

    // 删除 / 移动：立即在 BWiki 上处理（串行 + 抖动）；上传只更新候选
    for (const event of logEvents) {
      await token.checkpoint();
      const type = typeOfNamespace(event.ns) ?? "page";
      const snapshotId = DatabaseService.snapshotIdOf(type, event.title);
      if (event.kind === "upload") {
        candidates.set(snapshotId, {
          type,
          title: event.title,
          version: "",
          comment: "源站图片上传 / 覆盖",
        });
        continue;
      }

      // 同一窗口里“删除后又被重建/覆盖”时，删除日志不应把新内容删掉
      if ((lastEventSeq.get(snapshotId) ?? 0) > event.seq) {
        recorder.log?.(
          "info",
          `[日志事件] 源站${event.kind === "delete" ? "删除" : "移动"} ` +
            `${type}/${event.title} 后已有新变更，跳过`,
        );
        continue;
      }

      candidates.delete(snapshotId);
      if (event.kind === "delete") {
        recorder.log?.("info", `[日志事件] 源站删除 ${type}/${event.title}`);
        await this.handleDelete(type, event.title);
      } else {
        recorder.log?.("info", `[日志事件] 源站移动 ${type}/${event.title}`);
        const moved = await this.handleMove(type, event.title);
        if (moved) {
          candidates.set(DatabaseService.snapshotIdOf(type, moved), {
            type,
            title: moved,
            version:
              type === "image" ? "" : await this.wiki.getLatestRevision(moved),
            comment: "页面移动后重新同步",
          });
        }
      }
      await this.pauseBetweenWrites(type === "image" ? "image" : "page");
    }

    // 图片候选的版本用源站 sha1（页面的 revid 对图片没有意义）。
    // 批量查询失败时保留空版本，交给 syncImage 再判定，最多多一次无谓的入队。
    const imageCandidates = [...candidates.values()].filter(
      (candidate) => candidate.type === "image",
    );
    if (imageCandidates.length > 0) {
      let imageInfos = new Map<string, BatchImageInfo>();
      try {
        imageInfos = await this.wiki.getImageInfos(
          imageCandidates.map((candidate) => candidate.title),
        );
      } catch (error) {
        logger.warn(
          `[增量] 批量查询源站图片 sha1 失败：${getErrorMessage(error)}`,
        );
      }
      for (const candidate of imageCandidates) {
        const info =
          imageInfos.get(candidate.title) ??
          imageInfos.get(normalizeImageTitle(candidate.title));
        if (info?.sha1) candidate.version = info.sha1;
      }
    }

    // 与本地快照比对：只有版本不同且未熔断的才入队
    const snapshots = await this.db.getSnapshots([...candidates.keys()]);
    const pending: SyncSnapshotRow[] = [];
    let skippedByCircuit = 0;

    for (const [snapshotId, candidate] of candidates) {
      const prev = snapshots.get(snapshotId);
      if (prev?.sync_status === "error" && prev.retry_count >= MAX_RETRY) {
        skippedByCircuit++;
        continue;
      }
      if (
        prev?.sync_status === "synced" &&
        prev.last_synced_version === candidate.version
      ) {
        continue;
      }
      pending.push({
        snapshotId,
        title: candidate.title,
        type: candidate.type,
        // 待同步行的 `last_synced_version` 必须保留「上一次真正推上去的版本」，
        // 写入待同步的新版本会让后续执行误认为已经是最新而跳过
        last_synced_version: prev?.last_synced_version ?? "",
        retry_count: prev?.retry_count ?? 0,
        sync_status: "pending",
        updatedAt: Date.now(),
      });
    }

    await this.db.upsertSnapshots(pending);
    for (const row of pending) {
      this.trackSnapshotTransition(snapshots.get(row.snapshotId), row);
    }
    await this.db.setRecentChangesCursor(now.getTime());

    // 模块 / 模板变更只报警不写站：失败也不该影响页面 / 图片的增量结果
    for (const kind of ["module", "template"] as const) {
      const watch = this.watchOf(kind);
      const candidates = watchedCandidates[kind];
      if (!watch.isBaselineReady()) {
        // 基线还没完成（启动时 Wiki 可能尚未登录）：每小时顺带重试一次，
        // 避免要等到第二天兜底才有基线
        void watch.ensureBaseline();
      } else if (candidates.size > 0) {
        try {
          await watch.detect(candidates);
        } catch (error) {
          logger.warn(
            `[${watch.label}检测] 增量比对失败，本轮跳过：${getErrorMessage(error)}`,
          );
        }
      }
    }

    if (records.length > 0) {
      const fresh = await this.db.saveChanges(records);
      if (fresh.length > 0) await this.db.trimChanges(this.config.syncLogLimit ?? 5000);
      this.enqueueNotifications(fresh);
    }

    report({
      phase: "对账完成",
      compared: candidates.size,
      diffs: pending.length,
      message:
        `变更 ${changes} 条，待同步 ${pending.length} 条` +
        (skippedByCircuit > 0 ? `，熔断跳过 ${skippedByCircuit} 条` : ""),
    });

    const drain = await this.drainQueue(token, report, setPhase, recorder);
    await this.refreshStats();
    await this.publish(true);

    const message =
      `变更 ${changes} 条 / 待同步 ${pending.length} 条；` +
      `成功 ${drain.synced}、跳过 ${drain.skipped}、失败 ${drain.failed}`;
    return { ...drain, message };
  }

  // ------------------------------------------------------------ 全量对账

  private async runReconcile(
    scope: SyncScope,
    token: RunToken,
    report: ProgressReporter,
    setPhase: SyncPhaseSetter,
    trigger: string,
    recorder: SyncReporter,
  ): Promise<SyncRunSummary> {
    setPhase("reconciling");
    await this.refreshStats();
    this.publish(true);
    const compared = { value: 0 };
    const diffs = { value: 0 };

    const bump = (next: { compared: number; diffs: number }, phase: string) => {
      compared.value = next.compared;
      diffs.value = next.diffs;
      report({
        phase,
        compared: next.compared,
        diffs: next.diffs,
        message: `已比对 ${next.compared} 条，发现差异 ${next.diffs} 条`,
      });
    };

    if (scope === "all" || scope === "page") {
      await this.reconcilePages("page", 0, token, (next) =>
        bump(next, "对账：页面"),
      );
    }
    if (scope === "all" || scope === "image") {
      await this.reconcileImages(token, (next) => bump(next, "对账：图片"));
    }
    // 模块 / 模板：只检测源站版本变化并报工单，永远不写目标站。
    // - `all`（每日兜底 / 首次基线）里顺带比对一次，补增量漏掉的变更
    // - 首次运行时先完成基线入库；基线没完成前不检测、不提醒
    let watchedFound = 0;
    if (scope === "all") {
      for (const watch of [this.moduleWatch, this.templateWatch]) {
        try {
          watchedFound += await watch.detectFull();
        } catch (error) {
          logger.warn(
            `[${watch.label}检测] 兜底比对失败，本轮跳过：${getErrorMessage(error)}`,
          );
        }
      }
    }
    // 手动 `sync.reconcile module|template`：立即做一次全量检测
    if (scope === "module" || scope === "template") {
      const watch = this.watchOf(scope);
      watchedFound = await watch.detectFull();
      report({
        phase: `${watch.label}检测`,
        compared: watchedFound,
        diffs: watchedFound,
        message: `发现 ${watchedFound} 个${watch.label}变更（只提醒，不自动同步）`,
      });
    }

    // 只有全量对账跑完才算“基线完成”；单类型手动对账不改变这个标记
    if (scope === "all") {
      await this.db.setLastReconcileAt();
    }

    report({
      phase: "对账完成",
      compared: compared.value,
      diffs: diffs.value,
      message: `已比对 ${compared.value} 条，发现差异 ${diffs.value} 条`,
    });

    const drain = await this.drainQueue(token, report, setPhase, recorder);
    await this.refreshStats();
    await this.publish(true);

    const prefix = trigger === "baseline" ? "首次基线" : "对账";
    const message =
      scope === "module" || scope === "template"
        ? `${this.watchOf(scope).label}检测：发现 ${watchedFound} 个变更（只提醒，不写目标站）`
        : `${prefix}：比对 ${compared.value} 条，差异 ${diffs.value} 条；` +
          `成功 ${drain.synced}、跳过 ${drain.skipped}、失败 ${drain.failed}` +
          (watchedFound > 0 ? `；模块 / 模板变更 ${watchedFound} 个` : "");
    return { ...drain, message };
  }

  /**
   * 页面对账：流式拉取源站元数据，按批查询目标站元数据并比对。
   *
   * 正常情况下只读元数据（lastrevid + 最近一次编辑摘要里的 rev 标记）。
   * 目标站最新编辑不是本插件写的（导入页 / 人工编辑 / 旧版本没有标记）时，
   * 无法用标记判断，改为**读两边正文比对**；这类页面每轮最多 50 个，
   * 用轮转位置保证跑完全站。
   *
   * 模块 / 模板不走这里：它们只做「源站版本 vs 本地基线」检测（见 `NamespaceWatch`）。
   */
  private async reconcilePages(
    type: "page",
    namespace: number,
    token: RunToken,
    onProgress: (stats: { compared: number; diffs: number }) => void,
  ): Promise<void> {
    let compared = 0;
    let diffs = 0;
    // 无 rev 标记页面的正文校验预算与轮转位置
    let verifyBudget = PAGE_VERIFY_PER_RUN;
    const verifySkip = parseVerifyCursor(
      this.db.getConfig(SYNC_CONFIG_KEYS.pageVerifySkip),
    );
    let verifySeen = 0;
    let verifyAttempted = 0;

    for await (const batch of this.wiki.iteratePagesWithInfo(
      "source",
      namespace,
      META_BATCH,
    )) {
      await token.checkpoint();

      const ids = batch.map((page) =>
        DatabaseService.snapshotIdOf(type, page.title),
      );
      const [targetMeta, existing] = await Promise.all([
        this.wiki.getTargetPagesMeta(batch.map((page) => page.title)),
        this.db.getSnapshots(ids),
      ]);

      // 一批页面全都查不到，只可能是本次请求失败（限流 / 网关错误），
      // 不能当成「目标站全缺」把整批重新入队
      if (batch.length > 0 && targetMeta.size === 0) {
        logger.warn(
          `[对账] 目标站页面元数据查询失败（${batch.length} 条），本轮跳过该批次`,
        );
        onProgress({ compared, diffs });
        continue;
      }

      type PageDecision = (typeof batch)[number];
      type Decision = {
        src: PageDecision;
        status: SnapshotStatus | "verify" | "defer";
      };
      const decisions: Decision[] = [];

      for (const src of batch) {
        compared++;
        const snapshotId = DatabaseService.snapshotIdOf(type, src.title);
        const prev = existing.get(snapshotId);

        // 已熔断的条目不再被自动对账改写，等人工处理
        if (prev?.sync_status === "error" && prev.retry_count >= MAX_RETRY) {
          decisions.push({ src, status: "defer" });
          continue;
        }

        const target = targetMeta.get(src.title);
        if (!target || target.missing) {
          decisions.push({ src, status: "pending" });
          continue;
        }

        const marker = parseRevisionMarker(target.comment);
        if (marker) {
          decisions.push({
            src,
            status: marker === src.revid ? "synced" : "pending",
          });
          continue;
        }

        // 没有 rev 标记：导入页 / 人工编辑 / 旧版本同步，标记不可信。
        // 按轮转位置分批做正文比对，避免一轮把整站正文全拉一遍。
        if (verifySeen < verifySkip || verifyBudget <= 0) {
          verifySeen++;
          decisions.push({ src, status: "defer" });
          continue;
        }
        verifySeen++;
        verifyBudget--;
        verifyAttempted++;
        decisions.push({ src, status: "verify" });
      }

      const verifyTitles = decisions
        .filter((decision) => decision.status === "verify")
        .map((decision) => decision.src.title);
      if (verifyTitles.length > 0) {
        const [sourceContents, targetContents] = await Promise.all([
          this.wiki.getPageContents("source", verifyTitles),
          this.wiki.getPageContents("target", verifyTitles),
        ]);
        for (const decision of decisions) {
          if (decision.status !== "verify") continue;
          const source = sourceContents.get(decision.src.title);
          const target = targetContents.get(decision.src.title);
          // 读取失败（undefined）不能当成「内容不同」，保持快照原样、下轮再试
          decision.status =
            source === undefined || target === undefined
              ? "defer"
              : source === target
                ? "synced"
                : "pending";
        }
      }

      const rows: SyncSnapshotRow[] = [];
      for (const { src, status } of decisions) {
        // defer = 本轮跳过（保持原快照）；verify 在上一段已经全部落定
        if (status === "defer" || status === "verify") continue;
        const snapshotId = DatabaseService.snapshotIdOf(type, src.title);
        const prev = existing.get(snapshotId);

        if (status === "pending") diffs++;
        rows.push({
          snapshotId,
          title: src.title,
          type,
          // 只有确认同步过（或本次建立基线）才记录源站版本；
          // 待同步行保留上一次真正推上去的版本，否则执行阶段会误判“已是最新”
          last_synced_version:
            status === "synced" ? src.revid : (prev?.last_synced_version ?? ""),
          retry_count: prev?.retry_count ?? 0,
          sync_status: status,
          updatedAt: Date.now(),
        });
      }

      await this.db.upsertSnapshots(rows);
      for (const row of rows) {
        this.trackSnapshotTransition(existing.get(row.snapshotId), row);
      }
      onProgress({ compared, diffs });
      this.publish(false);
    }

    // 预算没用完说明已经扫到结尾，下一轮从头的未校验页面开始；
    // 否则从本轮停下的位置继续，保证所有无标记页面最终都被校验一遍。
    const nextSkip =
      verifyBudget > 0 ? 0 : verifySkip + verifyAttempted;
    await this.db.setConfig(
      SYNC_CONFIG_KEYS.pageVerifySkip,
      String(nextSkip),
    );

    onProgress({ compared, diffs });
  }

  /**
   * 图片对账。
   *
   * BWiki 会对部分图片做二次处理（转码 / 压缩），跨站 sha1 天然可能对不上，
   * 因此判断依据是**本地快照记录的源站 sha1**：
   * - 目标站没有这张图 → 待同步（补传 / 源站已删）
   * - 目标站有图，且源站 sha1 与上次成功上传的版本一致 → 已同步
   * - 源站 sha1 变了 → 待同步
   *
   * 只比 sha1 会让「被 BWiki 处理过的图」每次对账都重新入队，
   * 一天几百上千条，队列永远清不完。
   */
  private async reconcileImages(
    token: RunToken,
    onProgress: (stats: { compared: number; diffs: number }) => void,
  ): Promise<void> {
    let compared = 0;
    let diffs = 0;

    // 上传后的清理只能覆盖“本轮新上传”的图片，升级前已经留下的旧版本
    // 需要在对账时补清。每次按配置限额清理，避免一次删太多触发目标站风控。
    const cleanupBudget = Math.max(
      0,
      this.config.syncImageVersionCleanupPerRun ?? 0,
    );
    let cleanupImages = 0;
    let cleanupVersions = 0;
    let cleanupCandidates = 0;
    const cleanupTargets: Array<{ title: string; archived: string[] }> = [];

    for await (const batch of this.wiki.iterateImagesWithSha1(META_BATCH)) {
      await token.checkpoint();

      const ids = batch.map((image) =>
        DatabaseService.snapshotIdOf("image", image.title),
      );
      const [targetMeta, existing] = await Promise.all([
        this.wiki.getTargetImagesSha1(batch.map((image) => image.title)),
        this.db.getSnapshots(ids),
      ]);

      if (batch.length > 0 && targetMeta.size === 0) {
        logger.warn(
          `[对账] 目标站图片 sha1 查询失败（${batch.length} 条），本轮跳过该批次`,
        );
        onProgress({ compared, diffs });
        continue;
      }

      const rows: SyncSnapshotRow[] = [];
      for (const src of batch) {
        compared++;
        const snapshotId = DatabaseService.snapshotIdOf("image", src.title);
        const prev = existing.get(snapshotId);

        if (prev?.sync_status === "error" && prev.retry_count >= MAX_RETRY) {
          continue;
        }

        const target = targetMeta.get(src.title);
        if (
          cleanupBudget > 0 &&
          target &&
          !target.missing &&
          (target.archived?.length ?? 0) > 0
        ) {
          cleanupCandidates++;
          cleanupTargets.push({
            title: src.title,
            archived: target.archived ?? [],
          });
        }
        const exactMatch =
          Boolean(target) && !target!.missing && target!.sha1 === src.sha1;
        // 快照里记录的版本就是这个源站 sha1：说明这一版已经成功推过
        // （BWiki 可能转过码导致 sha1 跨站不等，因此不能只信 exactMatch）
        const recordedMatch =
          Boolean(prev?.last_synced_version) &&
          prev!.last_synced_version === src.sha1;
        const status: SnapshotStatus =
          !target || target.missing
            ? "pending"
            : exactMatch || recordedMatch
              ? "synced"
              : "pending";

        if (status === "pending") diffs++;
        rows.push({
          snapshotId,
          title: src.title,
          type: "image",
          last_synced_version:
            status === "synced" ? src.sha1 : (prev?.last_synced_version ?? ""),
          retry_count: prev?.retry_count ?? 0,
          sync_status: status,
          updatedAt: Date.now(),
        });
      }

      await this.db.upsertSnapshots(rows);
      for (const row of rows) {
        this.trackSnapshotTransition(existing.get(row.snapshotId), row);
      }

      for (const item of cleanupTargets) {
        if (cleanupImages >= cleanupBudget) break;
        await token.checkpoint();
        cleanupImages++;
        const result = await this.wiki.deleteOldImageVersions(
          item.title,
          item.archived,
        );
        cleanupVersions += result.deleted;
        if (result.failed > 0) {
          logger.warn(
            `[对账] ${item.title} 有 ${result.failed} 个旧版本删除失败，后续对账会重试`,
          );
        }
        await this.pauseBetweenWrites("image");
      }
      cleanupTargets.length = 0;

      onProgress({ compared, diffs });
      this.publish(false);
    }

    if (cleanupCandidates > 0) {
      if (cleanupImages > 0) {
        logger.info(
          `[对账] 已清理 ${cleanupImages} 张图片的 ${cleanupVersions} 个历史版本`,
        );
      }
      if (cleanupCandidates > cleanupImages) {
        logger.warn(
          `[对账] ${cleanupCandidates} 张图片仍有多余历史版本，本轮已按上限清理 ` +
            `${cleanupImages} 张，剩余会在后续对账继续清理`,
        );
      }
    }

    onProgress({ compared, diffs });
  }

  // ------------------------------------------------------------ 队列执行

  /**
   * 执行待同步队列：`page → image` 串行，每条之间随机停顿。
   *
   * 模块不在自动队列里（只支持手动同步），失败累计到 `MAX_RETRY` 后转 error（熔断）。
   */
  private async drainQueue(
    token: RunToken,
    report: ProgressReporter,
    setPhase: SyncPhaseSetter,
    recorder: SyncReporter,
  ): Promise<{ synced: number; skipped: number; failed: number }> {
    setPhase("syncing");

    const limits = {
      page: Math.max(1, this.config.syncMaxPagesPerRun ?? 300),
      image: Math.max(1, this.config.syncMaxImagesPerRun ?? 100),
    };
    const rows = await this.db.listPendingSnapshots(limits);
    const ignoreRules = await this.db.loadIgnoreRuleSet();

    report({
      phase: "同步队列",
      current: 0,
      total: rows.length,
      message: rows.length ? `准备同步 ${rows.length} 条` : "队列为空",
    });

    let synced = 0;
    let skipped = 0;
    let failed = 0;

    for (let i = 0; i < rows.length; i++) {
      await token.checkpoint();
      const row = rows[i];

      const ignore = decideIgnore(
        ignoreRules,
        row.type,
        row.title,
        row.type === "page" && DEFAULT_IGNORED_PAGES.has(row.title),
      );

      let result: ExecResult;
      if (ignore.ignored) {
        result = { success: true, reason: "ignored", detail: ignore.message };
      } else {
        try {
          result = await this.executeSnapshot(row);
        } catch (error) {
          result = { success: false, reason: getErrorMessage(error) };
        }
      }

      const outcome = this.reportItem(recorder, `${row.type}/${row.title}`, result);
      await this.applySnapshotResult(row, result, outcome);

      if (outcome.action === "synced") synced++;
      else if (outcome.action === "skipped") skipped++;
      else failed++;

      report({
        phase: "同步队列",
        current: i + 1,
        total: rows.length,
        synced,
        skipped,
        failed,
        message: `${i + 1}/${rows.length} · ${row.type}/${row.title}`,
      });

      await this.pauseBetweenWrites(row.type);
    }

    return { synced, skipped, failed };
  }

  /** 执行一条快照对应的同步动作（不更新快照） */
  private async executeSnapshot(row: SyncSnapshotRow): Promise<ExecResult> {
    if (row.type === "image") {
      return this.syncImage(row.title, row.last_synced_version);
    }
    if (row.type === "module") return this.syncModule(row.title);
    if (row.type === "template") return this.syncTemplate(row.title);
    return this.syncPage(row.title);
  }

  private async syncPage(title: string, user = DEFAULT_USER): Promise<ExecResult> {
    const [source, target] = await Promise.all([
      this.wiki.getPageContentWithRevision("source", title),
      this.wiki.getPageContentWithRevision("target", title),
    ]);

    if (!source.revid && !source.content) {
      // 源站已删除：标记为已处理，避免进入重试 / 熔断循环
      return { success: true, reason: "source_missing", detail: "源站页面不存在" };
    }

    if (source.content && source.content === target.content) {
      return { success: true, reason: "no_change", version: source.revid };
    }

    await this.wiki.savePage(
      "target",
      title,
      source.content,
      buildSyncSummary(user, source.revid),
    );
    return { success: true, reason: "synced", version: source.revid };
  }

  private async syncModule(title: string, user = DEFAULT_USER): Promise<ExecResult> {
    const targetTitle = /^Dev:/i.test(title)
      ? `Module:Dev/${title.replace(/^Dev:/i, "")}`
      : title;

    const [source, target] = await Promise.all([
      this.wiki.getPageContentWithRevision("source", title),
      this.wiki.getPageContentWithRevision("target", targetTitle),
    ]);

    if (!source.revid && !source.content) {
      return { success: true, reason: "source_missing", detail: "源站模块不存在" };
    }
    if (source.content && source.content === target.content) {
      return { success: true, reason: "no_change", version: source.revid };
    }

    await this.wiki.savePage(
      "target",
      targetTitle,
      source.content,
      buildSyncSummary(user, source.revid),
    );
    return { success: true, reason: "synced", version: source.revid };
  }

  /** 模板同步：与模块同构，但不做 `Dev:` 路径映射 */
  private async syncTemplate(title: string, user = DEFAULT_USER): Promise<ExecResult> {
    const [source, target] = await Promise.all([
      this.wiki.getPageContentWithRevision("source", title),
      this.wiki.getPageContentWithRevision("target", title),
    ]);

    if (!source.revid && !source.content) {
      return { success: true, reason: "source_missing", detail: "源站模板不存在" };
    }
    if (source.content && source.content === target.content) {
      return { success: true, reason: "no_change", version: source.revid };
    }

    await this.wiki.savePage(
      "target",
      title,
      source.content,
      buildSyncSummary(user, source.revid),
    );
    return { success: true, reason: "synced", version: source.revid };
  }

  private async syncImage(
    fileName: string,
    recordedVersion?: string,
  ): Promise<ExecResult> {
    const bareName = stripImagePrefix(fileName);
    const source = await this.wiki.getImageInfo("source", bareName);
    if (!source) {
      // 源站已删除：没有可同步的内容，收敛为“已处理”，避免无限重试
      return { success: true, reason: "source_missing", detail: "源站已不存在该文件" };
    }

    const target = await this.wiki.getImageInfo("target", bareName);
    // BWiki 会对部分图片做转码 / 压缩，上传后目标站 sha1 与源站不再相同。
    // 只要目标站存在这张图、且源站 sha1 与本地快照记录的版本一致，
    // 就说明这个版本早就推上去了，不能因为 sha1 跨站不等而反复重传。
    const uploaded = (recordedVersion ?? "").trim();
    const sameSha1 = Boolean(target) && target!.sha1 === source.sha1;
    const sameAsUploaded = uploaded !== "" && uploaded === source.sha1;
    if (Boolean(target) && (sameSha1 || sameAsUploaded)) {
      // 目标站已是最新版本，但历史上可能还留着旧版本（升级前上传的存量）；
      // 顺手清一次，保证最终只保留最新版本。
      await this.cleanupImageVersions(bareName);
      return { success: true, reason: "no_change", version: source.sha1 };
    }

    const buffer = await this.wiki.downloadImage(source.url);
    try {
      await this.wiki.uploadImage(bareName, buffer, source.mime);
    } catch (error) {
      // 目标站已存在完全相同的文件（fileexists-no-change / duplicate）：
      // 这是「已是最新」而不是失败，直接当跳过处理，绝不累加 retry_count
      if (isDuplicateUploadError(error)) {
        logger.debug(
          `[图片] ${bareName} 目标站已是最新，跳过上传：${getErrorMessage(error)}`,
        );
        await this.cleanupImageVersions(bareName);
        return {
          success: true,
          reason: "image_exists",
          detail: "图片已是最新，跳过上传",
          version: source.sha1,
        };
      }
      // 目标站不支持的文件类型（.webp/.ico 等）：重试无意义，按跳过收敛
      if (isUnsupportedUploadError(error)) {
        logger.warn(
          `[图片] ${bareName} 目标站不接受该文件类型，跳过：${getErrorMessage(error)}`,
        );
        return {
          success: true,
          reason: "unsupported_type",
          detail: `目标站不支持该文件类型：${getErrorMessage(error)}`,
          version: source.sha1,
        };
      }
      throw error;
    }
    await this.cleanupImageVersions(bareName);
    return { success: true, reason: "synced", version: source.sha1 };
  }

  /** 清理目标站该文件的历史版本；失败只告警，不影响本次同步结果 */
  private async cleanupImageVersions(fileName: string): Promise<void> {
    try {
      const result = await this.wiki.deleteOldImageVersions(fileName);
      if (result.deleted > 0) {
        logger.info(`[图片] ${fileName} 已清理 ${result.deleted} 个旧版本`);
      }
      if (result.failed > 0) {
        logger.warn(`[图片] ${fileName} 有 ${result.failed} 个旧版本删除失败`);
      }
    } catch (error) {
      logger.warn(
        `[图片] ${fileName} 清理旧版本失败：${getErrorMessage(error)}`,
      );
    }
  }

  /**
   * 把一次执行结果写回本地快照（插入或更新都走 upsert，保证手工操作也落库）：
   * - 成功 / 跳过：写回源站版本，`retry_count` 归零，`sync_status = synced`
   * - 失败：`retry_count + 1` 并保持 `pending`（回到队列等下一轮重试），
   *   累计到 `MAX_RETRY` 转 `error` 熔断
   */
  private async persistSnapshotOutcome(
    base: { snapshotId: string; title: string; type: SnapshotType },
    prev: SyncSnapshotRow | undefined,
    result: ExecResult,
    outcome: SyncItemOutcome,
  ): Promise<void> {
    const updatedAt = Date.now();

    if (outcome.action === "synced" || outcome.action === "skipped") {
      const next: SyncSnapshotRow = {
        snapshotId: base.snapshotId,
        title: base.title,
        type: base.type,
        last_synced_version: result.version || prev?.last_synced_version || "",
        retry_count: 0,
        sync_status: "synced",
        updatedAt,
      };
      await this.db.upsertSnapshots([next]);
      this.trackSnapshotTransition(prev, next);
      return;
    }

    const retry = (prev?.retry_count ?? 0) + 1;
    const status: SnapshotStatus = retry >= MAX_RETRY ? "error" : "pending";
    const next: SyncSnapshotRow = {
      snapshotId: base.snapshotId,
      title: base.title,
      type: base.type,
      last_synced_version: prev?.last_synced_version ?? "",
      retry_count: retry,
      sync_status: status,
      updatedAt,
    };
    await this.db.upsertSnapshots([next]);
    this.trackSnapshotTransition(prev, next);

    if (status === "error") {
      logger.error(
        `[同步熔断] ${base.type}/${base.title} 连续失败 ${retry} 次，已暂停自动重试：${outcome.message}`,
      );
    }
  }

  /** 根据执行结果更新快照（成功写版本，失败累计重试 / 熔断） */
  private async applySnapshotResult(
    row: SyncSnapshotRow,
    result: ExecResult,
    outcome: SyncItemOutcome,
  ): Promise<void> {
    await this.persistSnapshotOutcome(row, row, result, outcome);
  }

  // ------------------------------------------------------------ 日志事件

  /** 源站删除：同步删除 BWiki 页面 / 文件与本地快照 */
  private async handleDelete(type: SnapshotType, title: string): Promise<void> {
    // 文件（命名空间 6）也用 action=delete 删除，目标站会连同当前版本
    // 和全部历史版本一起删掉；deletePage 已把「本来就不存在」视为成功。
    const reason =
      type === "image" ? "源站文件已删除，同步删除" : "源站页面已删除，同步删除";
    const ok = await this.wiki.deletePage("target", title, reason);
    await this.db.deleteSnapshotsByTitle(type, title);
    if (ok) {
      logger.info(`[日志事件] 源站删除 ${title} → BWiki 已删除`);
    } else {
      logger.warn(`[日志事件] 源站删除 ${title} → BWiki 删除失败，请手动处理`);
    }
  }

  /** 源站移动：删除旧标题，返回新标题（由调用方入队） */
  private async handleMove(type: SnapshotType, oldTitle: string): Promise<string> {
    const newTitle = await this.wiki.getMoveTarget(oldTitle);
    await this.db.deleteSnapshotsByTitle(type, oldTitle);
    await this.wiki.deletePage("target", oldTitle, `源站页面已移动至 ${newTitle || "新标题"}`);

    if (!newTitle) {
      logger.warn(`[日志事件] ${oldTitle} 发生移动但未取到目标标题，跳过`);
      return "";
    }
    logger.info(`[日志事件] 源站移动 ${oldTitle} → ${newTitle}`);
    return newTitle;
  }

  // ------------------------------------------------------------ 强制同步（命令）

  private async forceSync(
    type: SnapshotType,
    title: string,
    run: () => Promise<ExecResult>,
  ): Promise<SyncResult> {
    if (this.isLocked) {
      return {
        success: false,
        reason: "busy",
        detail: `「${this.lockLabel}」正在运行，请稍后再试`,
      };
    }

    const snapshotId = DatabaseService.snapshotIdOf(type, title);
    const prev = await this.db.getSnapshot(snapshotId);

    // 忽略名单依然有效：强制同步不等于绕过“永不同步”的约定。
    // 但快照要收敛成 synced，否则这条记录会永远挂在「待同步」里。
    const ignoreRules = await this.db.loadIgnoreRuleSet();
    const ignore = decideIgnore(
      ignoreRules,
      type,
      title,
      type === "page" && DEFAULT_IGNORED_PAGES.has(title),
    );
    if (ignore.ignored) {
      if (prev && prev.sync_status !== "synced") {
        await this.persistSnapshotOutcome(
          { snapshotId, title, type },
          prev,
          { success: true, reason: "ignored", detail: ignore.message },
          classifySyncResult({ success: true, reason: "ignored" }),
        );
      }
      return { success: true, reason: "ignored", detail: ignore.message };
    }

    try {
      return await this.withSyncLock(`手动同步 ${title}`, async () => {
        // 抛错也要落库：失败必须回到队列重试，不能悄悄什么都没发生
        let exec: ExecResult;
        try {
          exec = await run();
        } catch (error) {
          exec = { success: false, reason: getErrorMessage(error) };
        }
        const outcome = classifySyncResult(exec);
        await this.persistSnapshotOutcome(
          { snapshotId, title, type },
          prev,
          exec,
          outcome,
        );
        return exec;
      });
    } catch (error) {
      return { success: false, reason: getErrorMessage(error) };
    }
  }

  async syncSinglePage(pageTitle: string, user = "sync-bot"): Promise<SyncResult> {
    return this.forceSync("page", pageTitle, () => this.syncPage(pageTitle, user));
  }

  async syncSingleModule(moduleTitle: string, user = "sync-bot"): Promise<SyncResult> {
    const title = normalizeWatchedTitle("module", moduleTitle);
    return this.forceSync("module", title, () => this.syncModule(title, user));
  }

  async syncSingleTemplate(templateTitle: string, user = "sync-bot"): Promise<SyncResult> {
    const title = normalizeWatchedTitle("template", templateTitle);
    return this.forceSync("template", title, () => this.syncTemplate(title, user));
  }

  async syncSingleImage(fileName: string): Promise<SyncResult> {
    return this.forceSync("image", normalizeImageTitle(fileName), () =>
      this.syncImage(fileName),
    );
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

  private watchOf(kind: WatchKind): NamespaceWatch {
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

  private reportItem(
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


/**
 * 把 bwiki 的中文本地化前缀换成源站规范名。
 *
 * 源站（wiki.gg）只认 `Template:` / `Module:`，而管理员常常直接从 bwiki 复制
 * `模板:Foo` / `模块:Foo`；不归一化会查不到源站页面，误判成「源站不存在」。
 */
function normalizeWatchedTitle(
  kind: "module" | "template",
  title: string,
): string {
  const trimmed = String(title ?? "").trim();
  if (!trimmed) return trimmed;
  const aliases =
    kind === "template"
      ? [
          ["模板:", "Template:"],
          ["template:", "Template:"],
        ]
      : [
          ["模块:", "Module:"],
          ["module:", "Module:"],
        ];
  const lower = trimmed.toLowerCase();
  for (const [from, to] of aliases) {
    if (lower.startsWith(from.toLowerCase())) {
      return `${to}${trimmed.slice(from.length).trim()}`;
    }
  }
  return trimmed;
}

function toChangeRecord(
  item: RecentChangeItem,
  type: SnapshotType,
  kind: string,
): ChangeItem {
  const ns = item.ns ?? 0;
  return {
    id: String(item.rcid ?? `${ns}:${item.title}:${item.timestamp}`),
    title: item.title ?? "",
    user: item.user || "未知",
    timestamp: item.timestamp || new Date().toISOString(),
    comment: item.comment || "",
    sizeDiff: (item.newlen ?? 0) - (item.oldlen ?? 0),
    revid: String(item.revid ?? ""),
    parentid: String(item.parentid ?? item.old_revid ?? ""),
    ns,
    type: item.type === "new" ? "new" : item.type === "log" ? "log" : "edit",
    pageid: item.pageid ?? 0,
    logKind: kind,
    entityType: type,
  };
}

export type { RecentChangeItem };
