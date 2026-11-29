import { Context } from "koishi";
import type { Config } from "../config";
import {
  DatabaseService,
  SYNC_CONFIG_KEYS,
  type ChangeItem,
  type SyncLogPage,
  type SyncLogQuery,
  type SyncRunFinish,
  type SyncRunItemRow,
  type SyncRunLogRow,
  type SyncRunRow,
} from "./DatabaseService";
import { WikiService, type RecentChangeItem } from "./WikiService";
import { sleep } from "../utils/async";
import {
  classifySyncResult,
  decideIgnore,
  type IgnoreRuleSet,
  type SyncItemOutcome,
  type SyncResultLike,
} from "../utils/ignore";
import {
  getErrorMessage,
  logger,
  normalizeImageTitle,
  stripImagePrefix,
  generatePinyinInfo,
} from "../utils/tools";
import {
  describeFullSync,
  formatPageChangeCard,
  formatWikiTime,
  normalizeChannelId,
} from "../utils/format";

// ------------------------------------------------------------ 公开类型

export type SyncTaskState = "idle" | "running" | "paused" | "stopped";
export type SyncTaskId = "delta" | "pages" | "images" | "modules";
export type SyncLogLevel = "info" | "warn" | "error";

export interface SyncProgress {
  phase: string;
  current: number;
  total: number;
  synced: number;
  skipped: number;
  failed: number;
  message: string;
}

export interface SyncTaskMeta {
  id: SyncTaskId;
  label: string;
  description: string;
  /** false = 由代码自动调度，前端不提供开始/暂停/停止 */
  controllable: boolean;
}

export interface SyncTaskSnapshot extends SyncTaskMeta {
  state: SyncTaskState;
  progress: SyncProgress;
  startedAt?: number;
  finishedAt?: number;
  lastError?: string;
  lastSummary?: string;
  lastTrigger?: string;
  lastRunId?: string;
}

export interface SyncPanelSnapshot {
  tasks: SyncTaskSnapshot[];
  activeId?: SyncTaskId;
  version: number;
}

export interface SyncPanelStatus extends SyncPanelSnapshot {
  nextDeltaAt?: number;
  deltaCron: string;
  lastSyncTime?: string;
  logCount: number;
  imageIndexCount: number;
  ignoreCount: number;
}

export interface SyncRunSummary {
  synced: number;
  skipped: number;
  failed: number;
  message: string;
}

export interface SyncTaskDetail {
  run: SyncRunRow;
  items: {
    synced: SyncRunItemRow[];
    skipped: SyncRunItemRow[];
    failed: SyncRunItemRow[];
  };
  logs: SyncRunLogRow[];
}

export interface ControlResult {
  ok: boolean;
  message: string;
  status: SyncPanelSnapshot;
}

export interface SyncControlPayload {
  taskId: SyncTaskId;
  action: "start" | "pause" | "resume" | "stop";
}

export interface SyncIgnorePayload {
  type: string;
  name: string;
  reason?: string;
}

export interface SyncIgnoreResult {
  ok: boolean;
  message: string;
  rules: import("../utils/ignore").StoredIgnoreRule[];
}

export type ProgressReporter = (patch: Partial<SyncProgress>) => void;
export type SyncRunner = (
  token: RunToken,
  report: ProgressReporter,
) => Promise<SyncRunSummary>;

export interface SyncItemEvent {
  title: string;
  action: "synced" | "skipped" | "failed";
  reason: string;
  message: string;
  at: number;
}

export interface SyncReporter {
  log?(level: SyncLogLevel, message: string): void;
  item?(item: SyncItemEvent): void;
}

export interface SyncLoopProgress {
  phase: string;
  current: number;
  total: number;
  title?: string;
  synced: number;
  skipped: number;
  failed: number;
}

export interface SyncLoopHooks extends SyncReporter {
  checkpoint?: () => Promise<void>;
  onProgress?: (info: SyncLoopProgress) => void;
}

export interface SyncLoopResult {
  total: number;
  synced: number;
  skipped: number;
  failed: number;
}

export interface SyncResult extends SyncResultLike {
  success: boolean;
  reason?: string;
  detail?: string;
}

export interface IncrementalSyncResult extends SyncRunSummary {
  from: string;
  to: string;
  changes: number;
  pages: number;
  images: number;
  imagesSynced: number;
}

export interface SyncLogEvent {
  runId: string;
  taskId: SyncTaskId;
  level: SyncLogLevel;
  message: string;
  at: number;
  seq: number;
}

/** 只负责“把一段文本发到某个频道”，由插件层注入 */
export interface NotificationSender {
  (channelId: string, message: string): Promise<unknown>;
}

/** 平台没有可用 bot 时抛这个错误：不重试，等下一轮 */
export class NotificationUnavailableError extends Error {
  constructor(message = "没有可用的通知 bot") {
    super(message);
    this.name = "NotificationUnavailableError";
  }
}

// ------------------------------------------------------------ 常量

const DEFAULT_USER = "同步坤器人";
const DEFAULT_IGNORED_PAGES = new Set([
  "教程",
  "MediaWiki:Common.css",
  "首页",
  "Main Page",
]);
const INTERVAL_SUCCESS = 500;
const INTERVAL_FAILED = 1000;
/** 全量图片上传更容易触发目标站限流，沿用旧的慢速间隔 */
const IMAGE_INTERVAL_SUCCESS = 3000;
const IMAGE_INTERVAL_FAILED = 5000;
const PROGRESS_NOTIFY_DELAY = 400;
const MODULE_NAMESPACE = 828;
const NEW_PAGE_PREVIEW_LENGTH = 500;

/** 推送限流：每条消息之后固定等待 1.5 秒 */
const NOTIFY_INTERVAL_MS = 1500;
/** 触发 API 异常后的退避时间 */
const NOTIFY_RETRY_DELAY_MS = 5000;
/** 最多重试 3 次 */
const NOTIFY_MAX_RETRIES = 3;

const TASK_META: SyncTaskMeta[] = [
  {
    id: "delta",
    label: "增量同步",
    description: "按水位同步新编辑与图片，由代码按 cron 自动运行",
    controllable: false,
  },
  {
    id: "pages",
    label: "全量同步页面",
    description: "遍历原站主命名空间全部页面写入 bwiki",
    controllable: true,
  },
  {
    id: "images",
    label: "全量同步图片",
    description: "遍历原站全部文件，SHA1 不一致才转存",
    controllable: true,
  },
  {
    id: "modules",
    label: "全量同步模块",
    description: "遍历 Module 命名空间全部页面写入 bwiki",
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

interface RecentChangeMeta {
  user: string;
  timestamp: string;
  comment: string;
  pageid: number;
  type: "edit" | "new";
}

/** 协作式取消令牌：只在分片边界检查 */
class RunToken {
  private stopped = false;
  private pausedFlag = false;
  private waiters: Array<() => void> = [];

  get paused(): boolean {
    return this.pausedFlag;
  }

  get aborted(): boolean {
    return this.stopped;
  }

  pause(): void {
    if (!this.stopped) this.pausedFlag = true;
  }

  resume(): void {
    this.pausedFlag = false;
    this.flush();
  }

  abort(): void {
    this.stopped = true;
    this.pausedFlag = false;
    this.flush();
  }

  async checkpoint(): Promise<void> {
    if (this.stopped) throw new SyncAbortedError();
    while (this.pausedFlag && !this.stopped) {
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
    if (this.stopped) throw new SyncAbortedError();
  }

  private flush(): void {
    const waiters = this.waiters;
    this.waiters = [];
    for (const resolve of waiters) resolve();
  }
}

export class SyncAbortedError extends Error {
  constructor(message = "同步任务已停止") {
    super(message);
    this.name = "SyncAbortedError";
  }
}

function emptyProgress(): SyncProgress {
  return {
    phase: "空闲",
    current: 0,
    total: 0,
    synced: 0,
    skipped: 0,
    failed: 0,
    message: "",
  };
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
 * 同步编排服务。
 *
 * 负责：全量/增量同步、任务状态机、运行记录、最近更改推送队列。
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
    imageIndexCount?: number;
    ignoreCount?: number;
  } = {};
  private readonly latestRunIds = new Map<SyncTaskId, string>();
  private readonly deltaCron: string;
  private nextDeltaAt?: number;
  private nextDeltaProvider?: () => number | undefined;

  private notificationSender?: NotificationSender;
  private readonly notificationChannels: string[];
  private notificationChain: Promise<void> = Promise.resolve();

  constructor(
    private readonly ctx: Context,
    private readonly config: Config,
    private readonly db: DatabaseService,
    private readonly wiki: WikiService,
  ) {
    this.deltaCron = config.syncCron || "15 * * * *";
    this.notificationChannels = [...new Set(
      (config.notifyGroupIds ?? [])
        .map((id) => normalizeChannelId(String(id)))
        .filter(Boolean),
    )];

    for (const meta of TASK_META) {
      this.runtimes.set(meta.id, {
        ...meta,
        state: "idle",
        progress: emptyProgress(),
        stopping: false,
      });
    }
  }

  async start(): Promise<void> {
    await this.db.loadConfig();
    await this.db.closeDanglingRuns();
    await this.seedIgnoreDefaults();
    await this.refreshStats();
    this.publish(true);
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

  // ------------------------------------------------------------ 外部装配

  setStatusListener(listener: (status: SyncPanelStatus) => void): void {
    this.statusListener = listener;
  }

  setLogSink(sink: (event: SyncLogEvent) => void): void {
    this.logSink = sink;
  }

  setNotificationSender(sender: NotificationSender): void {
    this.notificationSender = sender;
  }

  setNextDeltaAt(at?: number): void {
    this.nextDeltaAt = at;
  }

  /** 控制台/命令读取状态时实时向 cron 调度器取下一次触发时间 */
  setNextDeltaProvider(provider: () => number | undefined): void {
    this.nextDeltaProvider = provider;
  }

  get taskMeta(): SyncTaskMeta[] {
    return TASK_META.map((meta) => ({ ...meta }));
  }

  // ------------------------------------------------------------ 状态

  status(): SyncPanelStatus {
    const snapshot = this.snapshot();
    const lastSync = this.db.getLastSyncTime();

    const status: SyncPanelStatus = {
      ...snapshot,
      deltaCron: this.deltaCron,
      nextDeltaAt: this.nextDeltaProvider?.() ?? this.nextDeltaAt,
      lastSyncTime: lastSync ? new Date(lastSync).toISOString() : undefined,
      logCount: this.statusCache.logCount ?? 0,
      imageIndexCount: this.statusCache.imageIndexCount ?? 0,
      ignoreCount: this.statusCache.ignoreCount ?? 0,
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
      if (runtime.state === "running" || runtime.state === "paused") {
        return runtime.id;
      }
    }
    return undefined;
  }

  private publish(force = true): void {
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
    this.notifyTimer = this.ctx.setTimeout(() => {
      this.notifyTimer = undefined;
      this.version++;
      this.statusListener?.(this.status());
    }, PROGRESS_NOTIFY_DELAY);
  }

  private async refreshStats(): Promise<void> {
    try {
      const page = await this.db.listChanges({ limit: 1 });
      this.statusCache.logCount = page.totalAll;
      this.statusCache.imageIndexCount = await this.db.countImages();
      this.statusCache.ignoreCount = (await this.db.listIgnoreRules()).length;
    } catch (error) {
      logger.debug(`刷新同步统计失败：${getErrorMessage(error)}`);
    }
  }

  // ------------------------------------------------------------ 控制

  async control(payload: SyncControlPayload): Promise<ControlResult> {
    const { taskId, action } = payload;

    if (action === "start") {
      if (taskId === "delta") {
        return {
          ok: false,
          message: "增量同步由代码自动调度，不支持手动启动",
          status: this.snapshot(),
        };
      }
      return this.startFullTask(taskId);
    }

    const result =
      action === "pause"
        ? this.pause(taskId)
        : action === "resume"
          ? this.resume(taskId)
          : this.stop(taskId);
    return { ...result, status: this.snapshot() };
  }

  /** 增量同步：cron 与 `sync.incrementalUpdate` 命令共用 */
  async startDelta(trigger: string): Promise<ControlResult> {
    const ready = await this.ensureReady();
    if (!ready.ok) {
      return { ok: false, message: ready.message, status: this.snapshot() };
    }

    const ignoreRules = await this.db.loadIgnoreRuleSet();
    const result = await this.startTask(
      "delta",
      trigger,
      async (token, report) => {
        const recorder = await this.createRecorder("delta", trigger);
        try {
          const summary = await this.runIncremental(
            token,
            report,
            recorder,
            ignoreRules,
          );
          await recorder.finish({
            state: "completed",
            message: summary.message,
            total: summary.pages + summary.images,
            synced: summary.synced,
            skipped: summary.skipped,
            failed: summary.failed,
          });
          await this.saveLastResult("delta", summary.message);
          return summary;
        } catch (error) {
          await recorder.finish({
            state: runStateOf(error),
            message: getErrorMessage(error),
          });
          throw error;
        }
      },
    );

    return { ...result, status: this.snapshot() };
  }

  /** 全量页面 / 图片 / 模块：可在面板上开始、暂停、停止 */
  private async startFullTask(
    taskId: Exclude<SyncTaskId, "delta">,
  ): Promise<ControlResult> {
    const ready = await this.ensureReady();
    if (!ready.ok) {
      return { ok: false, message: ready.message, status: this.snapshot() };
    }

    const ignoreRules = await this.db.loadIgnoreRuleSet();
    const result = await this.startTask(
      taskId,
      "console",
      async (token, report) => {
        const recorder = await this.createRecorder(taskId, "console");
        const hooks = this.createHooks(token, report, taskId, recorder);

        try {
          const stats = await this.runFullSync(taskId, hooks, ignoreRules);
          const message = describeFullSync(taskId, stats);
          await recorder.finish({
            state: "completed",
            message,
            total: stats.total,
            synced: stats.synced,
            skipped: stats.skipped,
            failed: stats.failed,
          });
          await this.saveLastResult(taskId, message);
          return { ...stats, message };
        } catch (error) {
          await recorder.finish({
            state: runStateOf(error),
            message: getErrorMessage(error),
          });
          throw error;
        }
      },
      true,
    );

    return { ...result, status: this.snapshot() };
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

    if (runtime.state === "paused") return this.resume(id);
    if (runtime.state === "running") {
      return {
        ok: false,
        message: `${runtime.label}已在运行`,
        status: this.snapshot(),
      };
    }

    let yielded = "";
    const active = this.activeId;
    if (active && active !== id) {
      const busy = this.runtimes.get(active)!;
      if (!busy.controllable) {
        return {
          ok: false,
          message: `「${busy.label}」正在运行（优先级最高），请稍后再试`,
          status: this.snapshot(),
        };
      }
      busy.token?.pause();
      busy.state = "paused";
      busy.progress.message = `因启动「${runtime.label}」而自动暂停，可稍后继续`;
      yielded = busy.label;
      this.log(busy.id, "info", `「${busy.label}」让路给「${runtime.label}」`);
    }

    const token = new RunToken();
    runtime.token = token;
    runtime.state = "running";
    runtime.stopping = false;
    runtime.progress = {
      ...emptyProgress(),
      phase: "准备",
      message: "任务已启动",
    };
    runtime.startedAt = Date.now();
    runtime.finishedAt = undefined;
    runtime.lastError = undefined;
    runtime.lastTrigger = trigger;
    this.publish(true);

    this.log(runtime.id, "info", `已启动「${runtime.label}」（触发方式：${trigger}）`);
    void this.executeTask(runtime, token, runner);
    return {
      ok: true,
      message: yielded
        ? `已暂停「${yielded}」，开始${runtime.label}`
        : `${runtime.label}已启动`,
      status: this.snapshot(),
    };
  }

  private async executeTask(
    runtime: TaskRuntime,
    token: RunToken,
    runner: SyncRunner,
  ): Promise<void> {
    try {
      const summary = await runner(token, (patch) =>
        this.reportProgress(runtime, patch),
      );
      runtime.lastSummary = summary.message;
      runtime.progress = {
        ...runtime.progress,
        current: runtime.progress.total || runtime.progress.current,
        message: summary.message,
      };
      runtime.state = "idle";
      this.log(runtime.id, "info", `「${runtime.label}」完成：${summary.message}`);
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
      } else {
        runtime.state = "idle";
        runtime.lastError = getErrorMessage(error);
        this.log(runtime.id, "error", `「${runtime.label}」失败：${runtime.lastError}`);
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
    if (runtime.state !== "running") {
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
    runtime.state = "running";
    runtime.progress.message = "已继续";
    this.publish(true);
    this.log(runtime.id, "info", `「${runtime.label}」已继续`);
    return { ok: true, message: "已继续", status: this.snapshot() };
  }

  private stop(id: SyncTaskId): ControlResult {
    const runtime = this.checkControllable(id, "停止");
    if ("message" in runtime) return runtime;
    if (runtime.state !== "running" && runtime.state !== "paused") {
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
    // 先广播再落库：网页端不必等 IO，且顺序与调用顺序一致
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

  private createHooks(
    token: RunToken,
    report: ProgressReporter,
    taskId: SyncTaskId,
    recorder?: RunRecorder,
  ): SyncLoopHooks {
    const phaseByTask: Record<SyncTaskId, string> = {
      delta: "增量同步",
      pages: "同步页面",
      images: "同步图片",
      modules: "同步模块",
    };

    return {
      checkpoint: () => token.checkpoint(),
      onProgress: (info) => {
        report({
          phase: info.phase || phaseByTask[taskId],
          current: info.current,
          total: info.total,
          synced: info.synced,
          skipped: info.skipped,
          failed: info.failed,
          message: info.title ? `正在处理 ${info.title}` : "准备中…",
        });
      },
      log: (level, message) => recorder?.log(level, message),
      item: (item) => recorder?.item(item),
    };
  }

  // ------------------------------------------------------------ 增量同步

  private async runIncremental(
    token: RunToken,
    report: ProgressReporter,
    recorder: RunRecorder,
    ignoreRules: IgnoreRuleSet,
  ): Promise<IncrementalSyncResult> {
    const startedAt = Date.now();
    const now = new Date();
    const fallbackHours = Math.max(1, this.config.syncFallbackHours ?? 24);
    const overlapMs = Math.max(0, this.config.syncOverlapSeconds ?? 10) * 1000;
    const maxPagesPerRun = Math.max(1, this.config.syncMaxPagesPerRun ?? 300);
    const maxImagesPerRun = Math.max(1, this.config.syncMaxImagesPerRun ?? 100);
    const checkImages = this.config.syncCheckImages ?? true;
    const maxLogRecords = this.config.syncLogLimit ?? 5000;

    const say = (level: SyncLogLevel, message: string) => {
      recorder.log(level, message);
      logger.debug(message);
    };

    const lastSync = this.db.getLastSyncTime();
    const fallbackFrom = now.getTime() - fallbackHours * 3600_000;

    if (lastSync === undefined) {
      say(
        "warn",
        `[增量更新] 没有同步水位，本轮只回溯 ${fallbackHours} 小时（更早的变更请用「全量同步页面」补齐）`,
      );
    }

    let windowStart =
      lastSync !== undefined && lastSync <= now.getTime()
        ? lastSync - overlapMs
        : fallbackFrom;

    const newestStored = await this.db.getNewestChangeTime();
    if (newestStored !== undefined && newestStored + overlapMs < windowStart) {
      const probeEnd = new Date(windowStart + overlapMs);
      const missed = await this.wiki.hasChangesBetween(
        new Date(newestStored + 1000),
        probeEnd,
      );
      if (missed) {
        say(
          "warn",
          `[增量更新] ⚠️ 水位 ${new Date(windowStart + overlapMs).toISOString()} 超前于已入库的最新记录 ` +
            `${new Date(newestStored).toISOString()}，空隙中存在未同步变更，本轮窗口回退补齐`,
        );
        windowStart = newestStored - overlapMs;
      }
    }

    const effectiveFrom = new Date(windowStart);
    say(
      "info",
      `[增量更新] ⏰ 同步区间 ${effectiveFrom.toISOString()} → ${now.toISOString()}` +
        `（${lastSync === undefined ? "首次运行" : `水位 ${new Date(lastSync).toISOString()}`}）`,
    );

    report({
      phase: "拉取变更",
      current: 0,
      total: 0,
      synced: 0,
      skipped: 0,
      failed: 0,
      message: "正在拉取最近更改…",
    });

    const titles = new Map<string, RecentChangeMeta>();
    const fresh: ChangeItem[] = [];
    let changes = 0;

    for await (const batch of this.wiki.iterateRecentChanges(
      effectiveFrom.toISOString(),
      now.toISOString(),
    )) {
      await token.checkpoint();
      const records: ChangeItem[] = [];

      for (const item of batch) {
        const title = item.title?.trim();
        if (!title) continue;
        if (item.ns !== undefined && item.ns !== 0) continue;
        if (!item.rcid || !item.revid) continue;
        if (
          decideIgnore(ignoreRules, "page", title, DEFAULT_IGNORED_PAGES.has(title))
            .ignored
        ) {
          continue;
        }

        changes++;
        const type: "edit" | "new" = item.type === "new" ? "new" : "edit";
        records.push({
          id: String(item.rcid),
          title,
          user: item.user || "未知",
          timestamp: item.timestamp || new Date().toISOString(),
          comment: item.comment || "",
          sizeDiff: (item.newlen ?? 0) - (item.oldlen ?? 0),
          revid: String(item.revid),
          parentid: String(item.parentid ?? item.old_revid ?? ""),
          ns: item.ns ?? 0,
          type,
          pageid: item.pageid ?? 0,
        });

        if (!titles.has(title)) {
          titles.set(title, {
            user: item.user || "未知",
            timestamp: item.timestamp || "",
            comment: item.comment || "",
            pageid: item.pageid ?? 0,
            type,
          });
        }
      }

      if (records.length > 0) {
        fresh.push(...(await this.db.saveChanges(records)));
      }
      report({
        phase: "拉取变更",
        current: changes,
        total: 0,
        message: `已拉取 ${changes} 条变更（新增 ${fresh.length} 条记录）`,
      });
    }

    if (fresh.length > 0) {
      await this.db.trimChanges(maxLogRecords);
      // 最近更改队列有更新：按 GitHub 风格逐条推送（后台串行队列，不阻塞同步）
      void this.processNotificationQueue(
        [...fresh].sort((a, b) => b.timestamp.localeCompare(a.timestamp)),
      ).catch((error) => {
        logger.error(`[通知] 处理推送队列失败：${getErrorMessage(error)}`);
      });
    }

    say(
      "info",
      `[增量更新] 📥 拉取完成：${changes} 条变更 / ${titles.size} 个页面（新入库 ${fresh.length} 条）`,
    );

    if (changes === 0) {
      const newest = await this.wiki.getNewestChange();
      if (newest?.timestamp && Date.parse(newest.timestamp) > windowStart) {
        say(
          "warn",
          `[增量更新] ⚠️ 本轮窗口内 0 条变更，但源站最新变更「${newest.title}」在 ` +
            `${newest.timestamp}（晚于窗口起点），该变更被命名空间/类型过滤排除了`,
        );
      } else {
        say(
          "info",
          `[增量更新] 本轮窗口内没有新变更` +
            (newest ? `（源站最新：${newest.timestamp}「${newest.title}」）` : ""),
        );
      }
    }

    // ---------------------------------------------------------- 同步页面
    const allTitles = [...titles.keys()];
    const pageTitles = allTitles.slice(0, maxPagesPerRun);
    const truncated = pageTitles.length < allTitles.length;
    let synced = 0;
    let skipped = 0;
    let failed = 0;

    report({
      phase: "同步页面",
      current: 0,
      total: pageTitles.length,
      synced,
      skipped,
      failed,
      message: pageTitles.length
        ? `准备同步 ${pageTitles.length} 个页面`
        : "本轮没有页面需要同步",
    });

    for (let i = 0; i < pageTitles.length; i++) {
      await token.checkpoint();
      const title = pageTitles[i];
      const meta = titles.get(title);

      const ignore = decideIgnore(
        ignoreRules,
        "page",
        title,
        DEFAULT_IGNORED_PAGES.has(title),
      );
      if (ignore.ignored) {
        skipped++;
        this.reportItem(recorder, title, {
          success: true,
          reason: "ignored",
          detail: ignore.message,
        });
      } else {
        try {
          await this.db.ensurePage(meta?.pageid ?? 0, title);
          const result = await this.syncOnePage(title, DEFAULT_USER, ignoreRules);
          const outcome = this.reportItem(recorder, title, result);
          if (outcome.action === "synced") {
            synced++;
          } else if (outcome.action === "skipped") {
            skipped++;
          } else {
            failed++;
          }
          if (outcome.action !== "failed" && meta?.user && meta.user !== "未知") {
            await this.db.updateContributor(title, meta.user, meta.timestamp);
          }
        } catch (error) {
          failed++;
          this.reportItem(recorder, title, {
            success: false,
            reason: getErrorMessage(error),
          });
        }
      }

      report({
        phase: "同步页面",
        current: i + 1,
        total: pageTitles.length,
        synced,
        skipped,
        failed,
        message: `${i + 1}/${pageTitles.length} · ${title}`,
      });
      await sleep(failed > 0 ? INTERVAL_FAILED : INTERVAL_SUCCESS);
    }

    if (truncated) {
      say(
        "warn",
        `[增量更新] 本轮只处理了 ${pageTitles.length}/${allTitles.length} 个页面（受 maxPagesPerRun 限制），剩余下一轮继续`,
      );
    }

    // ---------------------------------------------------------- 图片
    let images = 0;
    let imagesSynced = 0;
    if (checkImages) {
      await token.checkpoint();
      report({
        phase: "检查图片",
        current: 0,
        total: 0,
        synced,
        skipped,
        failed,
        message: "正在比对图片指纹…",
      });
      const imageResult = await this.runImagePass(
        token,
        report,
        recorder,
        ignoreRules,
        { maxImagesPerRun },
      );
      images = imageResult.checked;
      imagesSynced = imageResult.synced;
      synced += imageResult.synced;
      skipped += imageResult.skipped;
      failed += imageResult.failed;
    }

    // ---------------------------------------------------------- 水位 / 收尾
    await token.checkpoint();

    let watermark = now.getTime();
    let truncatedNote = "";
    if (truncated) {
      const lastTitle = pageTitles[pageTitles.length - 1];
      const cursor = Date.parse(titles.get(lastTitle)?.timestamp ?? "");
      if (Number.isFinite(cursor)) {
        watermark = cursor;
        truncatedNote = `；剩余 ${allTitles.length - pageTitles.length} 个页面待下一轮`;
      }
    }
    await this.db.setLastSyncTime(watermark);

    const duration = ((Date.now() - startedAt) / 1000).toFixed(1);
    const message =
      `变更 ${changes} 条 / 页面 ${pageTitles.length} 个 / 图片 ${images} 张；` +
      `同步 ${synced}、跳过 ${skipped}、失败 ${failed}，耗时 ${duration}s${truncatedNote}`;
    await this.db.setConfig(`${SYNC_CONFIG_KEYS.lastResultPrefix}delta`, message);
    say("info", `[增量更新] ✅ ${message}`);

    return {
      synced,
      skipped,
      failed,
      message,
      from: effectiveFrom.toISOString(),
      to: new Date(watermark).toISOString(),
      changes,
      pages: pageTitles.length,
      images,
      imagesSynced,
    };
  }

  // ------------------------------------------------------------ 全量同步

  private async runFullSync(
    taskId: Exclude<SyncTaskId, "delta">,
    hooks: SyncLoopHooks,
    ignoreRules: IgnoreRuleSet,
  ): Promise<SyncLoopResult> {
    if (taskId === "pages") return this.syncAllPages(hooks, ignoreRules);
    if (taskId === "images") return this.syncAllImages(hooks, ignoreRules);
    return this.syncAllModules(hooks, ignoreRules);
  }

  private async syncAllPages(
    hooks: SyncLoopHooks,
    ignoreRules: IgnoreRuleSet,
  ): Promise<SyncLoopResult> {
    const emit = (info: Partial<SyncLoopProgress>) =>
      hooks.onProgress?.({
        phase: "同步页面",
        current: 0,
        total: 0,
        synced: 0,
        skipped: 0,
        failed: 0,
        ...info,
      });

    emit({ phase: "列举页面" });
    hooks.log?.("info", "[全量页面] 📥 开始获取原站所有页面（命名空间 0）");
    const pages = await this.wiki.listAllPages(0);
    const total = pages.length;
    hooks.log?.("info", `[全量页面] 📊 原站总计 ${total} 个页面`);

    if (total === 0) return { total: 0, synced: 0, skipped: 0, failed: 0 };

    let successCount = 0;
    let failCount = 0;
    let skipCount = 0;
    const failedPages: string[] = [];

    for (let index = 0; index < total; index++) {
      await hooks.checkpoint?.();
      const title = pages[index].title;
      const outcome = this.reportItem(
        hooks,
        title,
        await this.syncOnePage(title, DEFAULT_USER, ignoreRules),
      );

      if (outcome.action === "failed") {
        failCount++;
        failedPages.push(title);
        await sleep(INTERVAL_FAILED);
      } else {
        successCount++;
        if (outcome.action === "skipped") skipCount++;
        await sleep(INTERVAL_SUCCESS);
      }

      emit({
        current: index + 1,
        total,
        title,
        synced: successCount - skipCount,
        skipped: skipCount,
        failed: failCount,
      });
    }

    const stillFailed: string[] = [];
    if (failedPages.length > 0) {
      hooks.log?.("warn", `[全量页面] 🔄 开始重试 ${failedPages.length} 个失败页面`);
      for (const title of failedPages) {
        await hooks.checkpoint?.();
        const outcome = this.reportItem(
          hooks,
          title,
          await this.syncOnePage(title, DEFAULT_USER, ignoreRules),
          "🔁 重试",
        );
        if (outcome.action === "failed") {
          stillFailed.push(title);
          await sleep(INTERVAL_FAILED);
          continue;
        }
        successCount++;
        failCount--;
        if (outcome.action === "skipped") skipCount++;
        await sleep(INTERVAL_SUCCESS);
      }
    }

    hooks.log?.(
      "info",
      `[全量页面] 🎯 结束：总计 ${total}，成功 ${successCount}（含跳过 ${skipCount}），失败 ${stillFailed.length}`,
    );
    if (stillFailed.length > 0) {
      hooks.log?.(
        "warn",
        `❌ 重试后仍失败：${stillFailed.slice(0, 20).join("、")}` +
          (stillFailed.length > 20 ? ` 等 ${stillFailed.length} 个` : ""),
      );
    }

    return {
      total,
      synced: successCount - skipCount,
      skipped: skipCount,
      failed: stillFailed.length,
    };
  }

  private async syncAllImages(
    hooks: SyncLoopHooks,
    ignoreRules: IgnoreRuleSet,
  ): Promise<SyncLoopResult> {
    const emit = (info: Partial<SyncLoopProgress>) =>
      hooks.onProgress?.({
        phase: "同步图片",
        current: 0,
        total: 0,
        synced: 0,
        skipped: 0,
        failed: 0,
        ...info,
      });

    emit({ phase: "列举图片" });
    hooks.log?.("info", "[全量图片] 📥 开始获取原站所有图片");
    const images = await this.wiki.listAllImages();
    const titles = [...images.keys()];
    const total = titles.length;
    hooks.log?.("info", `[全量图片] 📊 原站总计 ${total} 张图片`);

    if (total === 0) return { total: 0, synced: 0, skipped: 0, failed: 0 };

    let successCount = 0;
    let failCount = 0;
    let skipCount = 0;
    const failedImages: string[] = [];

    for (let index = 0; index < total; index++) {
      await hooks.checkpoint?.();
      const fileName = titles[index];
      const outcome = this.reportItem(
        hooks,
        stripImagePrefix(fileName),
        await this.syncOneImage(fileName, ignoreRules),
      );

      if (outcome.action === "failed") {
        failCount++;
        failedImages.push(fileName);
        await sleep(IMAGE_INTERVAL_FAILED);
      } else {
        successCount++;
        if (outcome.action === "skipped") skipCount++;
        await sleep(IMAGE_INTERVAL_SUCCESS);
      }

      emit({
        current: index + 1,
        total,
        title: stripImagePrefix(fileName),
        synced: successCount - skipCount,
        skipped: skipCount,
        failed: failCount,
      });
    }

    const stillFailed: string[] = [];
    if (failedImages.length > 0) {
      hooks.log?.("warn", `[全量图片] 🔄 开始重试 ${failedImages.length} 张失败图片`);
      for (const fileName of failedImages) {
        await hooks.checkpoint?.();
        const outcome = this.reportItem(
          hooks,
          stripImagePrefix(fileName),
          await this.syncOneImage(fileName, ignoreRules),
          "🔁 重试",
        );
        if (outcome.action === "failed") {
          stillFailed.push(fileName);
          await sleep(IMAGE_INTERVAL_FAILED);
          continue;
        }
        successCount++;
        failCount--;
        if (outcome.action === "skipped") skipCount++;
        await sleep(IMAGE_INTERVAL_SUCCESS);
      }
    }

    hooks.log?.(
      "info",
      `[全量图片] 🎯 结束：总计 ${total}，成功 ${successCount}（含跳过 ${skipCount}），失败 ${stillFailed.length}`,
    );
    return {
      total,
      synced: successCount - skipCount,
      skipped: skipCount,
      failed: stillFailed.length,
    };
  }

  private async syncAllModules(
    hooks: SyncLoopHooks,
    ignoreRules: IgnoreRuleSet,
  ): Promise<SyncLoopResult> {
    const emit = (info: Partial<SyncLoopProgress>) =>
      hooks.onProgress?.({
        phase: "同步模块",
        current: 0,
        total: 0,
        synced: 0,
        skipped: 0,
        failed: 0,
        ...info,
      });

    emit({ phase: "列举模块" });
    hooks.log?.("info", `[全量模块] 📥 开始获取原站所有模块（命名空间 ${MODULE_NAMESPACE}）`);
    const modules = await this.wiki.listAllPages(MODULE_NAMESPACE);
    const total = modules.length;
    hooks.log?.("info", `[全量模块] 📊 原站总计 ${total} 个模块`);

    if (total === 0) return { total: 0, synced: 0, skipped: 0, failed: 0 };

    let successCount = 0;
    let failCount = 0;
    let skipCount = 0;
    const failedModules: string[] = [];

    for (let index = 0; index < total; index++) {
      await hooks.checkpoint?.();
      const title = modules[index].title;
      const outcome = this.reportItem(
        hooks,
        title,
        await this.syncOneModule(title, DEFAULT_USER, ignoreRules),
      );

      if (outcome.action === "failed") {
        failCount++;
        failedModules.push(title);
        await sleep(INTERVAL_FAILED);
      } else {
        successCount++;
        if (outcome.action === "skipped") skipCount++;
        await sleep(INTERVAL_SUCCESS);
      }

      emit({
        current: index + 1,
        total,
        title,
        synced: successCount - skipCount,
        skipped: skipCount,
        failed: failCount,
      });
    }

    const stillFailed: string[] = [];
    if (failedModules.length > 0) {
      hooks.log?.("warn", `[全量模块] 🔄 开始重试 ${failedModules.length} 个失败模块`);
      for (const title of failedModules) {
        await hooks.checkpoint?.();
        const outcome = this.reportItem(
          hooks,
          title,
          await this.syncOneModule(title, DEFAULT_USER, ignoreRules),
          "🔁 重试",
        );
        if (outcome.action === "failed") {
          stillFailed.push(title);
          await sleep(INTERVAL_FAILED);
          continue;
        }
        successCount++;
        failCount--;
        if (outcome.action === "skipped") skipCount++;
        await sleep(INTERVAL_SUCCESS);
      }
    }

    hooks.log?.(
      "info",
      `[全量模块] 🎯 结束：总计 ${total}，成功 ${successCount}（含跳过 ${skipCount}），失败 ${stillFailed.length}`,
    );
    return {
      total,
      synced: successCount - skipCount,
      skipped: skipCount,
      failed: stillFailed.length,
    };
  }

  // ------------------------------------------------------------ 单项执行器

  private async syncOnePage(
    pageTitle: string,
    user: string,
    ignoreRules: IgnoreRuleSet,
  ): Promise<SyncResult> {
    const ignore = decideIgnore(
      ignoreRules,
      "page",
      pageTitle,
      DEFAULT_IGNORED_PAGES.has(pageTitle),
    );
    if (ignore.ignored) {
      logger.debug(`[页面同步] 🚫 ${pageTitle} 跳过：${ignore.message}`);
      return { success: true, reason: "ignored", detail: ignore.message };
    }

    try {
      logger.debug(`[页面同步] 🚀 开始同步页面: ${pageTitle}`);
      const [oldContent, newContent] = await Promise.all([
        this.wiki.getPageContent("source", pageTitle),
        this.wiki.getPageContent("target", pageTitle),
      ]);

      if (oldContent === newContent) {
        logger.debug(`[页面同步] 🟡 ${pageTitle} 内容未改变，跳过`);
        return { success: true, reason: "no_change" };
      }

      await this.wiki.savePage(
        "target",
        pageTitle,
        oldContent,
        `由：${user} 触发更改，此时同步`,
      );
      logger.debug(`[页面同步] ✅ ${pageTitle} 同步成功`);
      return { success: true, reason: "synced" };
    } catch (error) {
      const message = getErrorMessage(error);
      logger.debug(`[页面同步] ❌ ${pageTitle} 同步失败: ${message}`);
      return { success: false, reason: message };
    }
  }

  private async syncOneModule(
    moduleTitle: string,
    user: string,
    ignoreRules: IgnoreRuleSet,
  ): Promise<SyncResult> {
    const ignore = decideIgnore(ignoreRules, "module", moduleTitle);
    if (ignore.ignored) {
      return { success: true, reason: "ignored", detail: ignore.message };
    }

    try {
      let targetTitle = moduleTitle;
      if (/^Dev:/i.test(moduleTitle)) {
        targetTitle = `Module:Dev/${moduleTitle.replace(/^Dev:/i, "")}`;
      }

      const [oldContent, newContent] = await Promise.all([
        this.wiki.getPageContent("source", moduleTitle),
        this.wiki.getPageContent("target", targetTitle),
      ]);

      if (oldContent === newContent) {
        return { success: true, reason: "no_change" };
      }

      await this.wiki.savePage(
        "target",
        targetTitle,
        oldContent,
        `由：${user} 触发更改，此时同步`,
      );
      return { success: true, reason: "synced" };
    } catch (error) {
      return { success: false, reason: getErrorMessage(error) };
    }
  }

  private async syncOneImage(
    fileName: string,
    ignoreRules: IgnoreRuleSet,
  ): Promise<SyncResult> {
    const ignore = decideIgnore(ignoreRules, "image", fileName);
    if (ignore.ignored) {
      return { success: true, reason: "ignored", detail: ignore.message };
    }

    const bareName = stripImagePrefix(fileName);
    try {
      const sourceInfo = await this.wiki.getImageInfo("source", bareName);
      if (!sourceInfo) {
        return {
          success: false,
          reason: "source_missing",
          detail: "源站未找到该图片",
        };
      }

      const targetInfo = await this.wiki.getImageInfo("target", bareName);
      if (targetInfo && targetInfo.sha1 === sourceInfo.sha1) {
        return { success: true, reason: "no_change" };
      }

      const buffer = await this.wiki.downloadImage(sourceInfo.url);
      await this.wiki.uploadImage(bareName, buffer, sourceInfo.mime);
      await this.wiki.deleteOldImageVersions(bareName);
      return { success: true, reason: "synced" };
    } catch (error) {
      const message = getErrorMessage(error);
      if (message.includes("fileexists-no-change")) {
        return { success: true, reason: "no_change" };
      }
      return { success: false, reason: message };
    }
  }

  // ------------------------------------------------------------ 图片增量

  private async runImagePass(
    token: RunToken,
    report: ProgressReporter,
    recorder: RunRecorder,
    ignoreRules: IgnoreRuleSet,
    options: { maxImagesPerRun: number },
  ): Promise<{
    checked: number;
    synced: number;
    skipped: number;
    failed: number;
  }> {
    const index = await this.db.loadImageIndex();
    const remote = await this.wiki.listAllImages();

    if (remote.size === 0) {
      recorder.log("warn", "[增量更新] 图片索引获取失败或源站无图片，跳过图片检查");
      return { checked: 0, synced: 0, skipped: 0, failed: 0 };
    }

    const pending: string[] = [];
    for (const [title, timestamp] of remote) {
      const known = index.get(title);
      if (!known || known.timestamp !== timestamp || !known.synced_at) {
        pending.push(title);
      }
    }

    recorder.log(
      "info",
      `[增量更新] 🖼️ 图片索引 ${remote.size} 张，待处理 ${pending.length} 张`,
    );
    if (pending.length === 0) {
      return { checked: remote.size, synced: 0, skipped: 0, failed: 0 };
    }

    const target = pending.slice(0, options.maxImagesPerRun);
    let synced = 0;
    let skipped = 0;
    let failed = 0;

    for (let i = 0; i < target.length; i += 50) {
      await token.checkpoint();
      const batch = target.slice(i, i + 50);
      const infoMap = await this.wiki.getImageInfos(batch);

      for (let j = 0; j < batch.length; j++) {
        await token.checkpoint();
        const title = batch[j];
        const meta = infoMap.get(normalizeImageTitle(title));
        if (!meta) {
          skipped++;
          this.reportItem(recorder, stripImagePrefix(title), {
            success: true,
            reason: "source_missing",
            detail: "源站已不存在该文件",
          });
          continue;
        }

        const ignore = decideIgnore(ignoreRules, "image", title);
        if (ignore.ignored) {
          skipped++;
          this.reportItem(recorder, stripImagePrefix(title), {
            success: true,
            reason: "ignored",
            detail: ignore.message,
          });
          continue;
        }

        try {
          const result = await this.syncOneImage(stripImagePrefix(title), ignoreRules);
          const outcome = this.reportItem(
            recorder,
            stripImagePrefix(title),
            result,
          );
          if (outcome.action === "synced") {
            synced++;
            await this.db.upsertImages([
              {
                title,
                timestamp: meta.timestamp || remote.get(title) || "",
                sha1: meta.sha1 || "",
                synced_at: Date.now(),
              },
            ]);
          } else if (outcome.action === "skipped") {
            skipped++;
          } else {
            failed++;
          }
        } catch (error) {
          failed++;
          this.reportItem(recorder, stripImagePrefix(title), {
            success: false,
            reason: getErrorMessage(error),
          });
        }

        report({
          phase: "检查图片",
          current: i + j + 1,
          total: target.length,
          message: `${stripImagePrefix(title)}（${synced} 已更新 / ${skipped} 跳过 / ${failed} 失败）`,
        });
        await sleep(failed > 0 ? INTERVAL_FAILED : INTERVAL_SUCCESS);
      }
    }

    return { checked: remote.size, synced, skipped, failed };
  }

  // ------------------------------------------------------------ 命令辅助

  async syncSinglePage(pageTitle: string, user = "sync-bot"): Promise<SyncResult> {
    const rules = await this.db.loadIgnoreRuleSet();
    return this.syncOnePage(pageTitle, user, rules);
  }

  async syncSingleModule(moduleTitle: string, user = "sync-bot"): Promise<SyncResult> {
    const rules = await this.db.loadIgnoreRuleSet();
    return this.syncOneModule(moduleTitle, user, rules);
  }

  async syncSingleImage(fileName: string): Promise<SyncResult> {
    const rules = await this.db.loadIgnoreRuleSet();
    return this.syncOneImage(fileName, rules);
  }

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
    this.statusCache.logCount = page.totalAll;
    return page;
  }

  async getChangeDetail(id: string): Promise<import("./DatabaseService").SyncLogRow | null> {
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

  async getTaskDetail(payload: {
    taskId?: SyncTaskId;
    runId?: string;
  } = {}): Promise<SyncTaskDetail | null> {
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
      type ? (type.trim().toLowerCase() as import("../utils/ignore").IgnoreType) : undefined,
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

  // ------------------------------------------------------------ 推送队列

  /**
   * 最近更改推送：逐条构建 GitHub 风格卡片，串行发送。
   *
   * - 每发送一条消息后固定 `await sleep(1500)`；
   * - API 异常（含 429）等待 5 秒后重试，最多重试 3 次；
   * - 多次调用会串到同一条 Promise 链上，避免并发把限流打满。
   */
  async processNotificationQueue(changes: ChangeItem[]): Promise<void> {
    if (changes.length === 0) return;
    if (!this.notificationSender || this.notificationChannels.length === 0) {
      logger.debug("[通知] 未配置群号或通知发送器，跳过最近更改推送");
      return;
    }

    const run = this.notificationChain.then(() =>
      this.drainNotificationQueue(changes),
    );
    this.notificationChain = run.catch(() => undefined);
    return run;
  }

  private async drainNotificationQueue(changes: ChangeItem[]): Promise<void> {
    for (const change of changes) {
      let message: string;
      try {
        message = await this.buildGitHubStyleMessage(change);
      } catch (error) {
        logger.error(
          `[通知] 构建「${change.title}」的卡片失败：${getErrorMessage(error)}`,
        );
        continue;
      }

      for (const channelId of this.notificationChannels) {
        const result = await this.sendNotificationWithRetry(
          channelId,
          message,
          change,
        );
        // 没有可用 bot 时整条队列直接停掉，避免继续抓 diff、白白等待
        if (result === "unavailable") return;
        await sleep(NOTIFY_INTERVAL_MS);
      }
    }
  }

  private async sendNotificationWithRetry(
    channelId: string,
    message: string,
    change: ChangeItem,
  ): Promise<"sent" | "failed" | "unavailable"> {
    const sender = this.notificationSender;
    if (!sender) return "unavailable";

    for (let attempt = 0; attempt <= NOTIFY_MAX_RETRIES; attempt++) {
      try {
        await sender(channelId, message);
        logger.info(
          `[通知] 已推送「${change.title}」到 ${channelId}` +
            (attempt > 0 ? `（第 ${attempt} 次重试成功）` : ""),
        );
        return "sent";
      } catch (error) {
        if (error instanceof NotificationUnavailableError) {
          logger.warn(`[通知] 跳过 ${channelId}：${getErrorMessage(error)}`);
          return "unavailable";
        }
        if (attempt >= NOTIFY_MAX_RETRIES) {
          logger.error(
            `[通知] 推送「${change.title}」到 ${channelId} 失败（已重试 ${NOTIFY_MAX_RETRIES} 次）：` +
              getErrorMessage(error),
          );
          return "failed";
        }
        logger.warn(
          `[通知] 推送「${change.title}」失败（${attempt + 1}/${NOTIFY_MAX_RETRIES}），` +
            `等待 ${NOTIFY_RETRY_DELAY_MS / 1000}s 后重试：${getErrorMessage(error)}`,
        );
        await sleep(NOTIFY_RETRY_DELAY_MS);
      }
    }

    return "failed";
  }

  /** 生成 GitHub 风格的单条页面变动卡片 */
  async buildGitHubStyleMessage(changeItem: ChangeItem): Promise<string> {
    const isNew =
      changeItem.type === "new" ||
      !changeItem.parentid ||
      changeItem.parentid === "0";

    let diffText: string;
    if (isNew) {
      const preview = await this.wiki.getPagePreview(
        changeItem.title,
        NEW_PAGE_PREVIEW_LENGTH,
      );
      diffText = `🆕 这是一个新建页面。摘要：${preview || "（暂无内容）"}...`;
    } else {
      const diff = await this.wiki.getPageDiff(
        changeItem.parentid,
        changeItem.revid,
      );
      diffText = diff || "（源站未返回可显示的差异，请点击下方链接查看）";
    }

    return formatPageChangeCard({
      title: changeItem.title,
      user: changeItem.user || "未知",
      time: formatWikiTime(changeItem.timestamp),
      sizeDiff: changeItem.sizeDiff,
      comment: changeItem.comment,
      diffText,
      diffUrl: this.wiki.buildDiffUrl(
        changeItem.title,
        changeItem.parentid,
        changeItem.revid,
      ),
    });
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

function runStateOf(error: unknown): "completed" | "stopped" | "failed" {
  if (
    error instanceof SyncAbortedError ||
    (error as { name?: string } | null)?.name === "SyncAbortedError"
  ) {
    return "stopped";
  }
  return "failed";
}

export type { RecentChangeItem };
