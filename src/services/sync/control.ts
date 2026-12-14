import { getErrorMessage } from "../../utils/tools";
import {
  emptyProgress,
  RunToken,
  SyncAbortedError,
  type ControlResult,
  type SyncControlPayload,
  type SyncProgress,
  type SyncRunner,
  type SyncScope,
  type SyncTaskId,
  type TaskRuntime,
} from "./protocol";
import type { SyncService } from "./index";

/**
 * 任务控制与调度：手动开始/暂停/继续/停止、定时/手动触发入口、任务执行循环。
 *
 * 通过 host 访问运行态与锁；SyncService 保留 control / start* 等公开转发。
 */

  // ------------------------------------------------------------ 控制

export async function control(
  host: SyncService,payload: SyncControlPayload): Promise<ControlResult> {
    const { taskId, action } = payload;

    if (action === "start") {
      if (taskId !== "full") {
        return {
          ok: false,
          message:
            taskId === "delta"
              ? "增量对账由代码自动调度，不支持手动启动"
              : "兜底扫描由代码自动调度，不支持手动启动",
          status: host.snapshot(),
        };
      }
      return startReconcile(host, "all", "console", true);
    }

    const result =
      action === "pause"
        ? pause(host, taskId)
        : action === "resume"
          ? resume(host, taskId)
          : stop(host, taskId);
    return { ...result, status: host.snapshot() };
  }

  /** 增量对账：cron 与 `sync.incrementalUpdate` 命令共用 */
export async function startDelta(
  host: SyncService,trigger: string): Promise<ControlResult> {
    return startTask(host, "delta", trigger, (token, report, setPhase, recorder) =>
      host.runDelta(token, report, setPhase, recorder),
    );
  }

  /** 每日兜底 / 首次基线：全量元数据比对 */
export async function startFallback(
  host: SyncService,trigger: string): Promise<ControlResult> {
    return startTask(host, "fallback", trigger, (token, report, setPhase, recorder) =>
      host.runReconcile("all", token, report, setPhase, trigger, recorder),
    );
  }

  /** 手动全量对账（命令与控制台共用） */
export async function startReconcile(
  host: SyncService,
    scope: SyncScope,
    trigger = "command",
    manual = false,
  ): Promise<ControlResult> {
    return startTask(host, 
      "full",
      trigger,
      (token, report, setPhase, recorder) =>
        host.runReconcile(scope, token, report, setPhase, trigger, recorder),
      manual,
    );
  }

export async function startTask(
  host: SyncService,
    id: SyncTaskId,
    trigger: string,
    runner: SyncRunner,
    manual = false,
  ): Promise<ControlResult> {
    const runtime = host.runtimes.get(id);
    if (!runtime) {
      return { ok: false, message: `未知任务：${id}`, status: host.snapshot() };
    }
    if (manual && !runtime.controllable) {
      return {
        ok: false,
        message: `${runtime.label}由代码自动调度，不支持手动启动`,
        status: host.snapshot(),
      };
    }
    if (host.isLocked) {
      return {
        ok: false,
        message: `「${host.lockLabel}」正在运行，请稍后再试`,
        status: host.snapshot(),
      };
    }
    if (runtime.state === "paused") return resume(host, id);
    if (
      runtime.state === "reconciling" ||
      runtime.state === "syncing"
    ) {
      return {
        ok: false,
        message: `${runtime.label}已在运行`,
        status: host.snapshot(),
      };
    }

    const active = host.activeId;
    if (active && active !== id) {
      const busy = host.runtimes.get(active)!;
      if (!busy.controllable) {
        return {
          ok: false,
          message: `「${busy.label}」正在运行，请稍后再试`,
          status: host.snapshot(),
        };
      }
      busy.token?.pause();
      busy.state = "paused";
      busy.progress.message = `因启动「${runtime.label}」而自动暂停，可稍后继续`;
      host.logTask(
        busy.id,
        "info",
        `「${busy.label}」让路给「${runtime.label}」`,
      );
    }

    const ready = await host.ensureReady();
    if (!ready.ok) {
      return { ok: false, message: ready.message, status: host.snapshot() };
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
    // 先建运行记录再发布运行态：抽屉打开时一定能查到本次 run，
    // 启动日志也直接写进本次运行（落库 + 广播）
    const recorder = await host.createRecorder(runtime.id, trigger);
    host.publish(true);
    host.logTask(
      runtime.id,
      "info",
      `已启动「${runtime.label}」（触发方式：${trigger}）`,
    );
    void executeTask(host, runtime, token, runner, recorder);
    return {
      ok: true,
      message: `${runtime.label}已启动`,
      status: host.snapshot(),
    };
  }

export async function executeTask(
  host: SyncService,
    runtime: TaskRuntime,
    token: RunToken,
    runner: SyncRunner,
    existingRecorder?: Awaited<ReturnType<SyncService["createRecorder"]>>,
  ): Promise<void> {
    const recorder =
      existingRecorder ??
      (await host.createRecorder(runtime.id, runtime.lastTrigger ?? ""));
    try {
      const summary = await host.withSyncLock(runtime.label, () =>
        runner(
          token,
          (patch) => reportProgress(host, runtime, patch),
          (phase) => {
            runtime.state = phase;
            host.publish(true);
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
      host.logTask(
        runtime.id,
        "info",
        `「${runtime.label}」完成：${summary.message}`,
      );
      await recorder.finish({
        state: "completed",
        message: summary.message,
        total: runtime.progress.total,
        synced: summary.synced,
        skipped: summary.skipped,
        failed: summary.failed,
      });
      await host.saveLastResult(runtime.id, summary.message);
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
        host.logTask(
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
        host.logTask(
          runtime.id,
          "error",
          `「${runtime.label}」失败：${runtime.lastError}`,
        );
        await recorder.finish({
          state: "failed",
          message: runtime.lastError,
        });
      }
    } finally {
      runtime.stopping = false;
      runtime.token = undefined;
      runtime.finishedAt = Date.now();
      host.releaseRecorder(runtime.id, recorder);
      await host.refreshStats();
      host.publish(true);
    }
  }

export function pause(
  host: SyncService,id: SyncTaskId): ControlResult {
    const runtime = checkControllable(host, id, "暂停");
    if ("message" in runtime) return runtime;
    if (runtime.state !== "reconciling" && runtime.state !== "syncing") {
      return {
        ok: false,
        message:
          runtime.state === "paused" ? "任务已处于暂停状态" : "当前没有运行中的任务",
        status: host.snapshot(),
      };
    }
    runtime.token?.pause();
    runtime.state = "paused";
    runtime.progress.message = "已暂停，点击「继续」恢复";
    host.publish(true);
    host.logTask(runtime.id, "info", `「${runtime.label}」已暂停`);
    return { ok: true, message: "已暂停", status: host.snapshot() };
  }

export function resume(
  host: SyncService,id: SyncTaskId): ControlResult {
    const runtime = checkControllable(host, id, "继续");
    if ("message" in runtime) return runtime;
    if (runtime.state !== "paused") {
      return {
        ok: false,
        message: "当前没有暂停中的任务",
        status: host.snapshot(),
      };
    }
    runtime.token?.resume();
    runtime.state = "syncing";
    runtime.progress.message = "已继续";
    host.publish(true);
    host.logTask(runtime.id, "info", `「${runtime.label}」已继续`);
    return { ok: true, message: "已继续", status: host.snapshot() };
  }

export function stop(
  host: SyncService,id: SyncTaskId): ControlResult {
    const runtime = checkControllable(host, id, "停止");
    if ("message" in runtime) return runtime;
    if (runtime.state !== "reconciling" && runtime.state !== "syncing" && runtime.state !== "paused") {
      return {
        ok: false,
        message: "当前没有运行中的任务",
        status: host.snapshot(),
      };
    }
    runtime.stopping = true;
    runtime.token?.abort();
    runtime.progress.message = "正在停止…（等待当前请求结束）";
    host.publish(true);
    host.logTask(runtime.id, "info", `「${runtime.label}」收到停止请求`);
    return { ok: true, message: "正在停止", status: host.snapshot() };
  }

export function checkControllable(
  host: SyncService,
    id: SyncTaskId,
    action: string,
  ): TaskRuntime | ControlResult {
    const runtime = host.runtimes.get(id);
    if (!runtime) {
      return { ok: false, message: `未知任务：${id}`, status: host.snapshot() };
    }
    if (!runtime.controllable) {
      return {
        ok: false,
        message: `${runtime.label}由代码自动调度，不支持${action}`,
        status: host.snapshot(),
      };
    }
    return runtime;
  }

export function reportProgress(
  host: SyncService,runtime: TaskRuntime, patch: Partial<SyncProgress>): void {
    runtime.progress = { ...runtime.progress, ...patch };
    host.publish(false);
  }

export async function ensureReady(
  host: SyncService,): Promise<{ ok: boolean; message: string }> {
    const ready = await host.wiki.ensureReady();
    if (ready.gg && ready.bwiki) return { ok: true, message: "" };
    return {
      ok: false,
      message: `Wiki 机器人未就绪（WIKIGG ${ready.gg ? "✅" : "❌"} / bwiki ${ready.bwiki ? "✅" : "❌"}）`,
    };
  }
