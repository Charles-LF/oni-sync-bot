import type {
  SnapshotStatus,
  SnapshotType,
  SyncRunItemRow,
  SyncRunLogRow,
  SyncRunRow,
} from "../database";
import type { StoredIgnoreRule, SyncResultLike } from "../../utils/ignore";

/**
 * 同步服务的对外协议：控制台 / 插件层用到的全部类型、错误类与运行令牌。
 *
 * 抽成独立模块只是为了让 `SyncService` 专注在同步流程本身；
 * `SyncService` 仍会 `export *` 转发这里的一切，外部 import 路径不需要改。
 */

// ------------------------------------------------------------ 公开类型

/** idle / reconciling（比对中）/ syncing（同步中）之外，保留暂停与停止 */
export type SyncTaskState =
  | "idle"
  | "reconciling"
  | "syncing"
  | "paused"
  | "stopped";

export type SyncTaskId = "delta" | "fallback" | "full";
export type SyncScope = "all" | "page" | "image" | "module" | "template";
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
  rules: StoredIgnoreRule[];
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

/** 直发消息最终发送结果：网页回复 / 关单时用来判断是否真的发出去了 */
export type DirectMessageStatus =
  | "sent"
  | "failed"
  | "unavailable"
  | "forbidden"
  | "timeout";

export interface DirectMessageResult {
  status: DirectMessageStatus;
  /** 失败原因（平台报错 / 额度用尽 / 权限不足等） */
  error?: string;
}

export interface DirectMessageDispatchResult extends DirectMessageResult {
  /** 是否成功进入发送队列 */
  queued: boolean;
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
  /** 发送结束后的回调（等待真实发送结果用） */
  onResult?: (result: DirectMessageResult) => void;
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

// ------------------------------------------------------------ 运行令牌

/** 一次同步任务的停止/暂停信号：各阶段在循环里 `await checkpoint()` 让出控制权 */
export class RunToken {
  private stopped = false;
  private pausedFlag = false;
  private waiters: Array<() => void> = [];

  get paused(): boolean {
    return this.pausedFlag;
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

/** 单个任务在内存中的运行态（由 SyncService 维护） */
export interface TaskRuntime extends SyncTaskMeta {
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

export function emptyProgress(): SyncProgress {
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
