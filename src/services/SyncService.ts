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
  type SyncRunItemRow,
  type SyncRunLogRow,
  type SyncRunRow,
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
  type IgnoreRuleSet,
  type SyncItemOutcome,
  type SyncResultLike,
} from "../utils/ignore";
import {
  getErrorMessage,
  isDuplicateUploadError,
  isPermanentApiError,
  isUnsupportedUploadError,
  logger,
  normalizeImageTitle,
  stripImagePrefix,
  generatePinyinInfo,
} from "../utils/tools";
import {
  formatBurstSummary,
  formatFeedbackClosed,
  formatFeedbackReply,
  formatPageChangeCard,
  formatWikiTime,
  normalizeChannelId,
  siteUrl,
} from "../utils/format";
import { MinuteRateLimiter } from "../utils/rateLimit";

// ------------------------------------------------------------ 公开类型

/** idle / reconciling（比对中）/ syncing（同步中）之外，保留暂停与停止 */
export type SyncTaskState =
  | "idle"
  | "reconciling"
  | "syncing"
  | "paused"
  | "stopped";

export type SyncTaskId = "delta" | "fallback" | "full";
export type SyncScope = "all" | "page" | "image" | "module";
export type SyncLogLevel = "info" | "warn" | "error";

export interface SyncProgress {
  phase: string;
  current: number;
  total: number;
  /** 已比对条数（对账阶段） */
  compared: number;
  /** 发现差异条数 */
  diffs: number;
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
  deltaCron: string;
  fallbackCron: string;
  nextDeltaAt?: number;
  nextFallbackAt?: number;
  lastReconcileAt?: string;
  logCount: number;
  snapshotCount: number;
  pendingCount: number;
  errorCount: number;
  ignoreCount: number;
  /** 全局互斥锁是否被占用 */
  locked: boolean;
  lockUntil?: number;
  lockLabel?: string;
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

/**
 * 卡片按钮：QQ 下渲染成官方 keyboard。
 *
 * - `input`：指令按钮，点击后把 `text` 填进输入框（用户补一句内容再发）
 * - `link`：跳转按钮，直接打开 `href`
 *
 * 非 QQ 平台不发按钮，文案里已经带了等价命令提示。
 */
export interface OutboundButton {
  label: string;
  type?: "input" | "link";
  text?: string;
  href?: string;
  primary?: boolean;
}

/** 控制台 / 插件推给群里的普通消息（走同一套安全队列） */
export interface OutboundMessage {
  channelId: string;
  text: string;
  actions?: Array<{ label: string; url: string }>;
  /** QQ markdown 卡片底部的按钮 */
  buttons?: OutboundButton[];
  /** 日志里显示的名字，如「工单 #12 回复」 */
  label: string;
}

/** 控制台明细抽屉用：快照行 + 操作结果 */
export interface SyncSnapshotView {
  snapshotId: string;
  title: string;
  type: SnapshotType;
  version: string;
  retryCount: number;
  status: SnapshotStatus;
  updatedAt: number;
}

export interface SnapshotListPayload {
  status?: "pending" | "error";
  type?: SnapshotType;
  offset?: number;
  limit?: number;
  keyword?: string;
}

export interface SnapshotListResult {
  entries: SyncSnapshotView[];
  total: number;
}

export interface SnapshotActionResult {
  ok: boolean;
  message: string;
}

export type ProgressReporter = (patch: Partial<SyncProgress>) => void;
export type SyncPhaseSetter = (phase: "reconciling" | "syncing") => void;
export type SyncRunner = (
  token: RunToken,
  report: ProgressReporter,
  setPhase: SyncPhaseSetter,
  recorder: SyncReporter,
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

export interface SyncResult extends SyncResultLike {
  success: boolean;
  reason?: string;
  detail?: string;
}

export interface SyncLogEvent {
  runId: string;
  taskId: SyncTaskId;
  level: SyncLogLevel;
  message: string;
  at: number;
  seq: number;
}

/** QQ 卡片底部的按钮 */
export interface NotificationAction {
  label: string;
  url: string;
}

export interface NotificationPayload {
  text: string;
  actions: NotificationAction[];
  /** 指令 / 跳转按钮（QQ 才渲染，其它平台忽略） */
  buttons?: OutboundButton[];
}

/** 只负责“把一段文本 + 按钮发到某个频道”，由插件层注入 */
export interface NotificationSender {
  (channelId: string, payload: NotificationPayload): Promise<unknown>;
}

/** 平台没有可用 bot 时抛这个错误：不重试，等下一轮 */
export class NotificationUnavailableError extends Error {
  constructor(message = "没有可用的通知 bot") {
    super(message);
    this.name = "NotificationUnavailableError";
  }
}

/** 全局互斥锁被占用（非异常情况，按“稍后再试”处理） */
export class SyncBusyError extends Error {
  constructor(message = "当前已有同步任务在执行") {
    super(message);
    this.name = "SyncBusyError";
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
const PROGRESS_NOTIFY_DELAY = 400;
const MODULE_NAMESPACE = 828;
const FILE_NAMESPACE = 6;
const NEW_PAGE_PREVIEW_LENGTH = 500;

/** 单条失败达到该次数即熔断（转 error，不再自动重试） */
const MAX_RETRY = 3;

/** 全局锁最长持有 1 小时；超时视为上次进程异常退出，强制回收 */
const LOCK_TTL_MS = 60 * 60 * 1000;

/** 写 BWiki 的随机间隔（毫秒）：串行 + 抖动，避免触发目标站风控 */
const WRITE_DELAY: Record<SnapshotType, [number, number]> = {
  page: [400, 1200],
  image: [1500, 3500],
  module: [400, 1200],
};

/** 对账时每批处理的标题数 */
const META_BATCH = 50;

/**
 * recentchanges 查询窗口：有游标时向前回看 `syncOverlapSeconds`（默认 600s），
 * 抵消写入延迟与时钟差；没有游标时回看 `syncFallbackHours`。
 */
const RC_OVERLAP_SECONDS = 600;

/** 推送队列上限，超出的丢弃最早的 */
const NOTIFY_QUEUE_MAX = 100;
/** 每条消息之后的限流间隔 */
const NOTIFY_INTERVAL_MS = 1500;
/** 普通失败退避 */
const NOTIFY_RETRY_DELAY_MS = 5000;
/** 命中 429 / 频率风控时的指数退避：15s → 45s（后续保持 45s） */
const NOTIFY_RATE_LIMIT_BACKOFF = [15_000, 45_000];
/** 最多重试 3 次 */
const NOTIFY_MAX_RETRIES = 3;
/** 降级汇总里展示多少条摘要 */
const NOTIFY_SUMMARY_ITEMS = 5;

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

  private notificationSender?: NotificationSender;
  private readonly notificationChannels: string[];
  private readonly consoleUrl: string;
  private readonly notifyPerMinute: number;
  private readonly notifyDailyLimit: number;
  private readonly notifyMonthlyLimit: number;
  private readonly notifyBurstThreshold: number;
  private readonly notifyLimiter: MinuteRateLimiter;
  /** 单频道当日已发条数，跨天自动清零 */
  private readonly notifyDailyUsage = new Map<
    string,
    { day: string; count: number }
  >();
  /** 单频道当月已发条数（主动消息额度），跨月自动清零 */
  private readonly notifyMonthlyUsage = new Map<
    string,
    { month: string; count: number }
  >();
  private notificationQueue: ChangeItem[] = [];
  /** 直发消息队列（工单回复等），与卡片流共用限流 / 日配额 */
  private readonly messageQueue: OutboundMessage[] = [];
  private notificationDrain?: Promise<void>;

  constructor(
    private readonly ctx: Context,
    private readonly config: Config,
    private readonly db: DatabaseService,
    private readonly wiki: WikiService,
  ) {
    this.deltaCron = config.syncCron || "15 * * * *";
    this.fallbackCron = config.syncFallbackCron || "0 4 * * *";
    this.consoleUrl =
      (config.notifyConsoleUrl ?? "").trim() || `${siteUrl(config.domain)}/`;
    // QQ 官方单群限制：20 条/分钟、1000 条/天，默认留一点余量
    this.notifyPerMinute = Math.max(1, config.notifyPerMinute ?? 20);
    this.notifyDailyLimit = Math.max(1, config.notifyDailyLimit ?? 990);
    this.notifyMonthlyLimit = Math.max(0, config.notifyMonthlyLimit ?? 0);
    this.notifyBurstThreshold = Math.max(1, config.notifyBurstThreshold ?? 10);
    this.notifyLimiter = new MinuteRateLimiter(this.notifyPerMinute);
    this.notificationChannels = [
      ...new Set(
        (config.notifyGroupIds ?? [])
          .map((id) => normalizeChannelId(String(id)))
          .filter(Boolean),
      ),
    ];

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
    this.notificationSender = undefined;
  }

  async start(): Promise<void> {
    await this.db.loadConfig();
    await this.db.closeDanglingRuns();
    await this.seedIgnoreDefaults();
    await this.purgeLegacyModuleSnapshots();
    await this.refreshStats();
    this.publish(true);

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

  setNotificationSender(sender: NotificationSender): void {
    this.notificationSender = sender;
  }

  setNextDeltaProvider(provider: () => number | undefined): void {
    this.nextDeltaProvider = provider;
  }

  setNextFallbackProvider(provider: () => number | undefined): void {
    this.nextFallbackProvider = provider;
  }

  get taskMeta(): SyncTaskMeta[] {
    return TASK_META.map((meta) => ({ ...meta }));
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
        // 模块只支持手动同步：不拉记录、不入队、不推送，避免误灌 8000+ 模块
        if (type === "module") continue;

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
    // 模块只支持手动同步：`all` 不包含模块，只有显式 `sync.reconcile module` 才比对
    if (scope === "module") {
      await this.reconcilePages("module", MODULE_NAMESPACE, token, (next) =>
        bump(next, "对账：模块"),
      );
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
      `${prefix}：比对 ${compared.value} 条，差异 ${diffs.value} 条；` +
      `成功 ${drain.synced}、跳过 ${drain.skipped}、失败 ${drain.failed}`;
    return { ...drain, message };
  }

  /**
   * 页面 / 模块对账：流式拉取源站元数据，按批查询目标站元数据并比对。
   *
   * 只读元数据（pageid / lastrevid / 最新编辑摘要），**不读正文**；
   * 内存中最多同时保留一个批次的标题。
   */
  private async reconcilePages(
    type: "page" | "module",
    namespace: number,
    token: RunToken,
    onProgress: (stats: { compared: number; diffs: number }) => void,
  ): Promise<void> {
    let compared = 0;
    let diffs = 0;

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

      const rows: SyncSnapshotRow[] = [];
      for (const src of batch) {
        compared++;
        const snapshotId = DatabaseService.snapshotIdOf(type, src.title);
        const prev = existing.get(snapshotId);

        // 已熔断的条目不再被自动对账改写，等人工处理
        if (prev?.sync_status === "error" && prev.retry_count >= MAX_RETRY) {
          continue;
        }

        const target = targetMeta.get(src.title);
        let status: SnapshotStatus;
        if (!target || target.missing) {
          status = "pending";
        } else {
          const marker = parseRevisionMarker(target.comment);
          if (marker) {
            status = marker === src.revid ? "synced" : "pending";
          } else {
            // 历史页面（旧版本同步，没有 rev 标记）：无法可靠比对，
            // 信任一次并把当前 revid 记为基线，避免首次升级重灌整站。
            status = "synced";
          }
        }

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
    return this.forceSync("module", moduleTitle, () =>
      this.syncModule(moduleTitle, user),
    );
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
        : row.type === "module"
          ? "模块不自动重试，请稍后再次点「立即同步」"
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

  // ------------------------------------------------------------ 推送队列

  /**
   * 最近更改推送：先入有界队列（>100 丢弃最早的），再串行发送。
   *
   * 两级策略：
   * - 队列 ≤ `notifyBurstThreshold`：逐条发 GitHub 风格卡片（每条间隔 1.5s）；
   * - 队列 > `notifyBurstThreshold`（原站大爆发）：**禁止逐条发**，
   *   只发一条汇总（前 5 条摘要 + 控制台按钮），其余详情仅入库。
   *
   * 另外每个频道还有「每分钟 N 条」滑动窗口与「每天 M 条」硬熔断，防封号。
   */
  enqueueNotifications(changes: ChangeItem[]): void {
    if (changes.length === 0) return;
    if (!this.notificationSender || this.notificationChannels.length === 0) {
      logger.debug("[通知] 未配置群号或通知发送器，跳过最近更改推送");
      return;
    }

    this.notificationQueue.push(...changes);
    const dropped = this.trimNotificationQueue();
    if (dropped > 0) {
      logger.warn(
        `[通知] 推送队列超过 ${NOTIFY_QUEUE_MAX} 条，丢弃最早的 ${dropped} 条（详情仍已入库）`,
      );
    }

    this.kickNotifications();
  }

  /** 队列防溢出：超过上限时丢弃最早的，返回丢弃条数 */
  private trimNotificationQueue(): number {
    let dropped = 0;
    while (this.notificationQueue.length > NOTIFY_QUEUE_MAX) {
      this.notificationQueue.shift();
      dropped++;
    }
    return dropped;
  }

  // ------------------------------------------------------------ 直发消息（工单回复等）

  /**
   * 把一条普通消息塞进同一个安全队列。
   *
   * 复用最近更改推送的限流器 / 日配额 / 指数退避，所以工单回复也享受
   * 「每频道 20 条/分钟、990 条/天、429 自动退避」的保护，不会因为管理员连点被封号。
   */
  enqueueDirectMessage(message: OutboundMessage): boolean {
    if (!this.notificationSender) {
      logger.warn(`[通知] 未配置推送 bot，无法发送「${message.label}」`);
      return false;
    }
    // 主动消息月额度：先用完的频道直接拒收，调用方会给出「手动转达」提示
    if (!this.checkMonthlyQuota(message.channelId)) {
      logger.warn(
        `[通知] ${message.channelId} 本月主动消息额度已用尽，「${message.label}」未推送`,
      );
      return false;
    }

    this.messageQueue.push(message);
    while (this.messageQueue.length > NOTIFY_QUEUE_MAX) {
      this.messageQueue.shift();
      logger.warn(`[通知] 直发队列超过 ${NOTIFY_QUEUE_MAX} 条，丢弃最早的一条`);
    }

    this.kickNotifications();
    return true;
  }

  /** 控制台反馈工单页地址（卡片按钮跳转用） */
  feedbackPageUrl(): string {
    return `${this.consoleUrl.replace(/\/+$/, "")}/feedbacks`;
  }

  /**
   * 工单回复回推：@提交者 + 原反馈摘要 + 回复内容，走同一个安全队列。
   * QQ 下附带「补充内容 / 工单详情」按钮，方便直接接着讨论。
   * 返回 false 表示推送队列不可用（未配置 bot）。
   */
  pushFeedbackReply(row: {
    id: number;
    userId?: string;
    channelId: string;
    platform?: string;
    content: string;
    replyContent: string;
    repliedBy?: string;
    repliedAt?: number;
  }): boolean {
    // 老工单可能没记 platform：回落到推送 bot 的平台，保证 @ 标签可用
    const platform =
      (row.platform || this.config.notifyBotPlatform || "qq").toLowerCase();

    return this.enqueueDirectMessage({
      channelId: row.channelId,
      text: formatFeedbackReply({ ...row, platform }),
      buttons:
        platform === "qq"
          ? [
              {
                label: "✏️ 补充内容",
                type: "input",
                text: `/补充反馈 ${row.id} `,
                primary: true,
              },
              {
                label: "🔍 工单详情",
                type: "input",
                text: `/反馈详情 ${row.id}`,
              },
            ]
          : undefined,
      label: `工单 #${row.id} 回复`,
    });
  }

  /** 关单通知：@ 提交者，推到提交者所在群 */
  pushFeedbackClosed(row: {
    id: number;
    /** 提交者（平台内的 userId），QQ 下用它生成官方 at 标签 */
    userId?: string;
    channelId: string;
    platform?: string;
    closedBy?: string;
    closeReason?: string;
    closedAt?: number;
  }): boolean {
    const platform =
      (row.platform || this.config.notifyBotPlatform || "qq").toLowerCase();
    return this.enqueueDirectMessage({
      channelId: row.channelId,
      text: formatFeedbackClosed({
        id: row.id,
        userId: row.userId,
        platform,
        closedBy: row.closedBy,
        reason: row.closeReason,
        closedAt: row.closedAt,
      }),
      label: `工单 #${row.id} 关闭`,
    });
  }

  /** 兼容旧调用：入队并等待本轮发送完成（测试与命令用） */
  async processNotificationQueue(changes: ChangeItem[]): Promise<void> {
    if (changes.length === 0) return;
    this.enqueueNotifications(changes);
    await this.notificationDrain;
  }

  /** 启动后台发送（已在发送中则复用同一个 Promise） */
  private kickNotifications(): void {
    if (this.notificationDrain) return;
    this.notificationDrain = (async () => {
      try {
        await this.drainNotifications();
      } finally {
        this.notificationDrain = undefined;
        // 发送结束时队列里还有新条目（并发入队），再补一轮
        if (this.notificationQueue.length > 0 || this.messageQueue.length > 0) {
          this.kickNotifications();
        }
      }
    })();
  }

  private async drainNotifications(): Promise<void> {
    if (!this.notificationSender) return;

    while (
      this.notificationQueue.length > 0 ||
      this.messageQueue.length > 0
    ) {
      // 直发消息（工单回复等）优先：它们是一次性的人工动作，不该排在卡片流后面
      const direct = this.messageQueue.shift();
      if (direct) {
        await this.sendDirectMessage(direct);
        continue;
      }

      // 所有频道当天配额都触顶：剩余推送直接放弃（详情已入库，不再空转）
      if (!this.notificationChannels.some((id) => this.checkDailyQuota(id))) {
        logger.warn(
          `[通知] 所有频道今日配额已用尽，放弃剩余 ${this.notificationQueue.length} 条推送（详情请到控制台查看）`,
        );
        this.notificationQueue.length = 0;
        return;
      }

      // 大爆发：一次性折叠成汇总，发完直接清空，剩余详情只留在数据库
      if (this.notificationQueue.length > this.notifyBurstThreshold) {
        await this.flushBurstSummary();
        continue;
      }

      const change = this.notificationQueue.shift()!;
      let text: string;
      try {
        text = await this.buildGitHubStyleMessage(change);
      } catch (error) {
        logger.error(
          `[通知] 构建「${change.title}」的卡片失败：${getErrorMessage(error)}`,
        );
        continue;
      }

      const payload: NotificationPayload = {
        text,
        actions:
          change.type === "log"
            ? [{ label: "同步记录", url: this.consoleUrl }]
            : [
                {
                  label: "查看对比",
                  url: this.wiki.buildDiffUrl(
                    change.title,
                    change.parentid,
                    change.revid,
                  ),
                },
                { label: "同步记录", url: this.consoleUrl },
              ],
      };

      for (const channelId of this.notificationChannels) {
        if (!this.checkDailyQuota(channelId)) continue;
        const result = await this.sendNotificationWithRetry(
          channelId,
          payload,
          change.title,
        );
        if (result === "unavailable") return;
        await sleep(NOTIFY_INTERVAL_MS);
      }
    }
  }

  /**
   * 直发一条普通消息（工单回复等）：单频道、单条，同样受限流与日配额保护。
   */
  private async sendDirectMessage(message: OutboundMessage): Promise<void> {
    if (!this.checkDailyQuota(message.channelId)) return;

    const result = await this.sendNotificationWithRetry(
      message.channelId,
      {
        text: message.text,
        actions: message.actions ?? [],
        buttons: message.buttons,
      },
      message.label,
    );
    if (result !== "unavailable") await sleep(NOTIFY_INTERVAL_MS);
  }

  /**
   * 大爆发降级：只发一条汇总（前 5 条摘要），然后清空队列。
   *
   * 清空是刻意的——几百条逐条推送必然触发 QQ 风控甚至封号，
   * 剩余条目的详情已经写进 `sync_logs`，控制台随时可查。
   */
  private async flushBurstSummary(): Promise<void> {
    const batch = this.notificationQueue.slice();
    this.notificationQueue.length = 0;

    const total = batch.length;
    const shown = batch.slice(0, NOTIFY_SUMMARY_ITEMS);
    const text = formatBurstSummary({
      total,
      time: formatWikiTime(new Date().toISOString()),
      shown: shown.map((item) => ({
        title: item.title,
        sizeDiff: item.sizeDiff,
        user: item.user,
      })),
      remaining: total - shown.length,
    });
    const payload: NotificationPayload = {
      text,
      actions: [{ label: "同步记录", url: this.consoleUrl }],
    };

    logger.warn(
      `[通知] 待推送 ${total} 条（超过阈值 ${this.notifyBurstThreshold}），` +
        `已降级为一条汇总，剩余详情仅入库`,
    );

    for (const channelId of this.notificationChannels) {
      if (!this.checkDailyQuota(channelId)) continue;
      const result = await this.sendNotificationWithRetry(
        channelId,
        payload,
        `批量汇总（${total} 条）`,
      );
      if (result === "unavailable") return;
      await sleep(NOTIFY_INTERVAL_MS);
    }
  }

  private async sendNotificationWithRetry(
    channelId: string,
    payload: NotificationPayload,
    label: string,
  ): Promise<"sent" | "failed" | "unavailable"> {
    const sender = this.notificationSender;
    if (!sender) return "unavailable";

    for (let attempt = 0; attempt <= NOTIFY_MAX_RETRIES; attempt++) {
      try {
        await this.waitForNotificationSlot(channelId);
        await sender(channelId, payload);
        this.recordDailySend(channelId);
        logger.info(
          `[通知] 已推送「${label}」到 ${channelId}` +
            (attempt > 0 ? `（第 ${attempt} 次重试成功）` : ""),
        );
        return "sent";
      } catch (error) {
        if (error instanceof NotificationUnavailableError) {
          logger.warn(`[通知] 跳过 ${channelId}：${getErrorMessage(error)}`);
          return "unavailable";
        }
        // 群 ID 失效、参数错误这类 4xx 重试也没用，直接把平台给的原因写进日志
        if (isPermanentApiError(error)) {
          logger.error(
            `[通知] 推送「${label}」到 ${channelId} 失败（不可恢复，已放弃重试）：` +
              getErrorMessage(error),
          );
          return "failed";
        }
        if (attempt >= NOTIFY_MAX_RETRIES) {
          logger.error(
            `[通知] 推送「${label}」到 ${channelId} 失败（已重试 ${NOTIFY_MAX_RETRIES} 次）：` +
              getErrorMessage(error),
          );
          return "failed";
        }
        const delay = this.retryDelayFor(error, attempt);
        logger.warn(
          `[通知] 推送「${label}」失败（${attempt + 1}/${NOTIFY_MAX_RETRIES}），` +
            `等待 ${Math.round(delay / 1000)}s 后重试：${getErrorMessage(error)}`,
        );
        await sleep(delay);
      }
    }

    return "failed";
  }

  /**
   * 主动消息配额：每频道每分钟最多 `notifyPerMinute` 条。
   * 超出时等到窗口滑动出空位，避免平台 429 / 风控。
   */
  private async waitForNotificationSlot(channelId: string): Promise<void> {
    const delay = this.notifyLimiter.delayFor(channelId);
    if (delay > 0) {
      logger.info(
        `[通知] ${channelId} 已达 ${this.notifyPerMinute} 条/分钟上限，等待 ${Math.ceil(delay / 1000)}s`,
      );
      await sleep(delay);
    }
    // 重试同样占用配额，所以在这里（真正发出前）记录
    this.notifyLimiter.record(channelId);
  }

  // ------------------------------------------------------------ 日限额

  /** 本地日期键（YYYY-MM-DD），跨天即视为新配额 */
  private todayKey(now = new Date()): string {
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  }

  /** 当日已发条数；跨天自动清零 */
  private dailyUsed(channelId: string): number {
    const day = this.todayKey();
    const usage = this.notifyDailyUsage.get(channelId);
    if (!usage || usage.day !== day) {
      this.notifyDailyUsage.set(channelId, { day, count: 0 });
      return 0;
    }
    return usage.count;
  }

  private recordDailySend(channelId: string): void {
    const used = this.dailyUsed(channelId);
    this.notifyDailyUsage.set(channelId, {
      day: this.todayKey(),
      count: used + 1,
    });
    this.recordMonthlySend(channelId);
  }

  /** 日限额熔断：超出后当天不再向该频道发送，并告警（每个频道只警告一次） */
  private checkDailyQuota(channelId: string): boolean {
    const used = this.dailyUsed(channelId);
    if (used < this.notifyDailyLimit) return true;

    if (used === this.notifyDailyLimit) {
      logger.error(
        `[通知] ${channelId} 今日已推送 ${used} 条，达到上限 ${this.notifyDailyLimit} 条，` +
          `暂停发送至次日 0 点（详情请到控制台查看）`,
      );
      // 记一条超额标记，避免同一天反复刷日志
      this.notifyDailyUsage.set(channelId, {
        day: this.todayKey(),
        count: used + 1,
      });
    }
    return false;
  }

  /** 本地月份键（YYYY-MM），跨月即视为新额度 */
  private monthKey(now = new Date()): string {
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${now.getFullYear()}-${pad(now.getMonth() + 1)}`;
  }

  /** 当月已发条数；跨月自动清零。`notifyMonthlyLimit = 0` 表示不限制 */
  private monthlyUsed(channelId: string): number {
    const month = this.monthKey();
    const usage = this.notifyMonthlyUsage.get(channelId);
    if (!usage || usage.month !== month) {
      this.notifyMonthlyUsage.set(channelId, { month, count: 0 });
      return 0;
    }
    return usage.count;
  }

  private recordMonthlySend(channelId: string): void {
    if (this.notifyMonthlyLimit <= 0) return;
    const used = this.monthlyUsed(channelId);
    this.notifyMonthlyUsage.set(channelId, {
      month: this.monthKey(),
      count: used + 1,
    });
  }

  /**
   * 主动消息月额度：管理员隔几小时回复工单，早已超出被动回复的有效期，
   * 平台按「主动消息」计月度额度。用尽后不再发，避免撞平台拒绝。
   */
  private checkMonthlyQuota(channelId: string): boolean {
    if (this.notifyMonthlyLimit <= 0) return true;
    const used = this.monthlyUsed(channelId);
    if (used < this.notifyMonthlyLimit) return true;

    if (used === this.notifyMonthlyLimit) {
      logger.error(
        `[通知] ${channelId} 本月主动消息已达上限 ${this.notifyMonthlyLimit} 条，` +
          `暂停发送至下月（可调高 notifyMonthlyLimit）`,
      );
      this.notifyMonthlyUsage.set(channelId, {
        month: this.monthKey(),
        count: used + 1,
      });
    }
    return false;
  }

  /**
   * 平台限流错误退避：429 / 频率类错误 15s → 45s 指数退避，
   * 其他网络抖动 5s 后重试。
   */
  private retryDelayFor(error: unknown, attempt = 0): number {
    const message = getErrorMessage(error);
    if (/429|22009|11244|频率|rate limit|too many/i.test(message)) {
      const index = Math.min(attempt, NOTIFY_RATE_LIMIT_BACKOFF.length - 1);
      return NOTIFY_RATE_LIMIT_BACKOFF[index];
    }
    return NOTIFY_RETRY_DELAY_MS;
  }

  /** 生成 GitHub 风格的单条页面变动卡片 */
  async buildGitHubStyleMessage(changeItem: ChangeItem): Promise<string> {
    const isNew =
      changeItem.type === "new" ||
      !changeItem.parentid ||
      changeItem.parentid === "0";

    let diffText: string;
    if (changeItem.type === "log") {
      diffText = `🗒️ 日志事件：${changeItem.comment || "无摘要"}`;
    } else if (isNew) {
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
      diffText = diff || "（源站未返回可显示的差异，请点击下方按钮查看）";
    }

    return formatPageChangeCard({
      title: changeItem.title,
      user: changeItem.user || "未知",
      time: formatWikiTime(changeItem.timestamp),
      sizeDiff: changeItem.sizeDiff,
      comment: changeItem.comment,
      diffText,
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
