import type { Context } from "koishi";
import type {
  SyncRunFinish,
  SyncRunItemDraft,
  SyncRunItemRow,
  SyncRunLogDraft,
  SyncRunLogRow,
  SyncRunRow,
} from "../DatabaseService";
import { getErrorMessage, logger } from "../../utils/tools";

/**
 * 同步运行记录的数据访问：runs / run_items / run_logs。
 *
 * 对外仍由 DatabaseService 转发；createRunId 静态方法留在 DatabaseService。
 */
/** 生成一次运行的唯一 id（taskId + 时间 + 随机后缀） */
export function createRunId(taskId: string, at = Date.now()): string {
  return `${taskId}-${at.toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

function pad(seq: number): string {
  return String(seq).padStart(7, "0");
}

export class RunRepository {
  constructor(private readonly ctx: Context) {}

  async beginRun(taskId: string, trigger: string): Promise<string> {
    const id = createRunId(taskId);
    await this.ctx.database.create("sync_runs", {
      id,
      taskId,
      trigger,
      state: "running",
      startedAt: Date.now(),
      finishedAt: 0,
      message: "",
      total: 0,
      synced: 0,
      skipped: 0,
      failed: 0,
    });
    return id;
  }

  async finishRun(runId: string, patch: SyncRunFinish): Promise<void> {
    await this.ctx.database.set(
      "sync_runs",
      { id: runId },
      {
        state: patch.state,
        message: patch.message,
        finishedAt: Date.now(),
        total: patch.total ?? 0,
        synced: patch.synced ?? 0,
        skipped: patch.skipped ?? 0,
        failed: patch.failed ?? 0,
      },
    );
  }

  async appendRunLogs(runId: string, logs: SyncRunLogDraft[]): Promise<void> {
    if (logs.length === 0) return;
    const rows = logs.map((log) => ({
      id: `${runId}#${pad(log.seq)}`,
      runId,
      level: log.level,
      message: log.message,
      at: log.at,
    }));
    for (let i = 0; i < rows.length; i += 100) {
      await this.ctx.database.upsert("sync_run_logs", rows.slice(i, i + 100));
    }
  }

  async appendRunItems(runId: string, items: SyncRunItemDraft[]): Promise<void> {
    if (items.length === 0) return;
    const rows = items.map((item) => ({
      id: `${runId}#${pad(item.seq)}`,
      runId,
      title: item.title,
      action: item.action,
      reason: item.reason,
      at: item.at,
    }));
    for (let i = 0; i < rows.length; i += 100) {
      await this.ctx.database.upsert("sync_run_items", rows.slice(i, i + 100));
    }
  }

  async latestRun(taskId?: string): Promise<SyncRunRow | undefined> {
    const rows = await this.ctx.database.get(
      "sync_runs",
      taskId ? { taskId } : {},
      { sort: { startedAt: "desc" }, limit: 1 },
    );
    return rows[0];
  }

  async getRun(runId: string): Promise<SyncRunRow | undefined> {
    const rows = await this.ctx.database.get("sync_runs", { id: runId });
    return rows[0];
  }

  async listRunItems(runId: string, limit = 2000): Promise<SyncRunItemRow[]> {
    return this.ctx.database.get(
      "sync_run_items",
      { runId },
      { sort: { id: "asc" }, limit },
    );
  }

  async listRunLogs(runId: string, limit = 2000): Promise<SyncRunLogRow[]> {
    return this.ctx.database.get(
      "sync_run_logs",
      { runId },
      { sort: { id: "asc" }, limit },
    );
  }

  async trimRunLogs(runId: string, keep: number): Promise<number> {
    const limit = Math.max(1, Math.floor(keep));
    const rows = await this.ctx.database.get("sync_run_logs", { runId }, ["id"]);
    const overflow = rows.length - limit;
    if (overflow <= 0) return 0;

    const ids = rows.map((row) => row.id).sort().slice(0, overflow);
    for (let i = 0; i < ids.length; i += 100) {
      await this.ctx.database.remove("sync_run_logs", {
        id: { $in: ids.slice(i, i + 100) },
      });
    }
    return ids.length;
  }

  async trimRuns(keep: number): Promise<number> {
    const limit = Math.max(1, Math.floor(keep));
    const runs = await this.ctx.database.get("sync_runs", {}, ["id", "startedAt"]);
    const overflow = runs.length - limit;
    if (overflow <= 0) return 0;

    const stale = runs
      .sort((a, b) => b.startedAt - a.startedAt)
      .slice(limit)
      .map((run) => run.id);

    for (const runId of stale) {
      await this.ctx.database.remove("sync_run_logs", { runId });
      await this.ctx.database.remove("sync_run_items", { runId });
      await this.ctx.database.remove("sync_runs", { id: runId });
    }
    return stale.length;
  }

  /** 进程重启后，上次遗留的 running 记录不可能再结束，标记为 stopped */
  async closeDanglingRuns(): Promise<void> {
    try {
      const result = await this.ctx.database.set(
        "sync_runs",
        { state: "running" },
        {
          state: "stopped",
          message: "进程重启，任务已中断",
          finishedAt: Date.now(),
        },
      );
      const affected = (result as { matched?: number } | undefined)?.matched;
      if (affected) {
        logger.info(`[同步任务] 已把 ${affected} 条中断的运行记录标记为 stopped`);
      }
    } catch (error) {
      logger.debug(`清理中断运行记录失败：${getErrorMessage(error)}`);
    }
  }
}
