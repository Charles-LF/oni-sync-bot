/** 控制台前端共享的类型（与服务端事件负载保持一致） */

export type TaskState = "idle" | "reconciling" | "syncing" | "paused" | "stopped";
export type TaskId = "delta" | "fallback" | "full";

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

export interface TaskSnapshot {
  id: TaskId;
  label: string;
  description: string;
  controllable: boolean;
  state: TaskState;
  progress: SyncProgress;
  startedAt?: number;
  finishedAt?: number;
  lastError?: string;
  lastSummary?: string;
  lastTrigger?: string;
  lastRunId?: string;
}

export interface SyncStatus {
  tasks: TaskSnapshot[];
  activeId?: TaskId;
  version: number;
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
  locked: boolean;
  lockUntil?: number;
  lockLabel?: string;
}

/** 最近更改条目的快照状态 */
export type SyncStatusKind = "synced" | "pending" | "error" | "unknown";

export interface ChangeItem {
  id: string;
  title: string;
  user: string;
  timestamp: string;
  comment: string;
  sizeDiff: number;
  ns?: number;
  syncStatus?: SyncStatusKind;
  retryCount?: number;
}

export interface ChangeDetail extends ChangeItem {
  diffHtml: string;
  revid: string;
  parentid: string;
  ns: number;
}

export interface DiffLine {
  type: "add" | "del" | "meta" | "context";
  text: string;
}

/** 控制台明细抽屉：待同步 / 熔断条目 */
export interface SyncSnapshotView {
  snapshotId: string;
  title: string;
  type: "page" | "image" | "module" | "template";
  version: string;
  retryCount: number;
  status: "synced" | "pending" | "error";
  updatedAt: number;
}

export interface SnapshotPage {
  entries: SyncSnapshotView[];
  total: number;
}

export type SnapshotFilter = "pending" | "error";

export interface SnapshotActionResult {
  ok: boolean;
  message: string;
}

/** 一次运行（`sync_runs`） */
export interface SyncRunRow {
  id: string;
  taskId: string;
  trigger: string;
  state: "running" | "completed" | "stopped" | "failed";
  startedAt: number;
  finishedAt: number;
  message: string;
  total: number;
  synced: number;
  skipped: number;
  failed: number;
}

export interface SyncRunItemRow {
  id: string;
  runId: string;
  title: string;
  action: "synced" | "skipped" | "failed";
  reason: string;
  at: number;
}

export interface SyncRunLogRow {
  id?: string;
  level: "info" | "warn" | "error";
  message: string;
  at: number;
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

/** `sync/log` 广播的实时日志 */
export interface SyncLogEvent {
  runId: string;
  taskId: TaskId;
  level: "info" | "warn" | "error";
  message: string;
  at: number;
  seq: number;
}

export interface IgnoreRuleView {
  id: number;
  type: "page" | "image" | "module" | "template";
  name: string;
  reason: string;
  createdAt: number;
}

/** 任务详情里切换的 Tab */
export type RunTab = "synced" | "skipped" | "failed" | "logs";
