import assert from "node:assert/strict";
import { SyncService } from "../src/services/sync";
import type { SyncLogEvent } from "../src/services/sync";

const ctx = {
  setTimeout: (_fn: () => void, _ms: number) => () => {},
  on: () => () => {},
} as any;

const config = {
  syncCron: "15 * * * *",
  syncFallbackCron: "0 4 * * *",
  notifyGroupIds: [],
  syncTaskLogLimit: 500,
  syncRunKeep: 20,
} as any;

class FakeRunDb {
  readonly events: string[] = [];
  readonly logs: Array<Record<string, any>> = [];
  readonly items: Array<Record<string, any>> = [];
  finished: Record<string, any> | undefined;

  async beginRun(taskId: string, trigger: string): Promise<string> {
    this.events.push(`begin:${taskId}:${trigger}`);
    return "run-1";
  }

  async appendRunLogs(
    runId: string,
    logs: Array<{ seq: number; level: string; message: string; at: number }>,
  ): Promise<void> {
    this.events.push("write-log");
    for (const log of logs) this.logs.push({ id: `${runId}#${log.seq}`, ...log });
  }

  async appendRunItems(
    runId: string,
    items: Array<Record<string, any>>,
  ): Promise<void> {
    this.events.push("write-item");
    for (const item of items) this.items.push({ id: `${runId}#${item.seq}`, ...item });
  }

  async finishRun(_runId: string, patch: Record<string, any>): Promise<void> {
    this.events.push("finish-run");
    this.finished = patch;
  }

  async trimRunLogs(): Promise<number> {
    return 0;
  }

  async trimRuns(): Promise<number> {
    return 0;
  }
}

function createService(db: FakeRunDb) {
  return new SyncService(ctx, config, db as any, {} as any);
}

describe("同步任务实时日志", () => {
  it("日志先落库再广播，条目不会再额外广播重复的日志", async () => {
    const db = new FakeRunDb();
    const service = createService(db);
    const events: SyncLogEvent[] = [];
    service.setLogSink((event) => {
      // 广播前日志必须已经写进运行记录，避免前端刷新时丢失
      assert.ok(db.events.includes("write-log"));
      events.push(event);
    });

    const recorder = await service.createRecorder("full", "console");
    recorder.log("info", "开始扫描");
    recorder.item({
      title: "page/Foo",
      action: "synced",
      reason: "ok",
      message: "已同步",
      at: 100,
    });
    await recorder.finish({ state: "completed", message: "done" });

    assert.deepEqual(
      events.map((event) => [event.taskId, event.level, event.message, event.seq]),
      [["full", "info", "开始扫描", 1]],
      "条目日志由 reportItem 的 log 负责，item 不再重复广播",
    );
    assert.equal(db.logs.length, 1);
    assert.equal(db.logs[0].message, "开始扫描");
    assert.equal(db.items.length, 1);
    assert.deepEqual(db.finished?.state, "completed");
  });

  it("控制类日志走当前运行记录：落库并带正确的 runId 广播，结束后回退为兜底广播", async () => {
    const db = new FakeRunDb();
    const service = createService(db);
    const events: SyncLogEvent[] = [];
    service.setLogSink((event) => events.push(event));

    const recorder = await service.createRecorder("full", "console");
    service.logTask("full", "info", "已启动");
    service.logTask("full", "info", "已暂停");
    await recorder.finish({ state: "completed", message: "done" });
    service.releaseRecorder("full", recorder);
    service.logTask("full", "info", "结束后兜底");

    assert.deepEqual(
      events.map((event) => [event.runId, event.message, event.seq]),
      [
        ["run-1", "已启动", 1],
        ["run-1", "已暂停", 2],
        ["run-1", "结束后兜底", 0],
      ],
    );
    assert.deepEqual(
      db.logs.map((log) => log.message),
      ["已启动", "已暂停"],
      "进行中的控制日志要写进 run_logs，兜底日志不落库",
    );
  });

  it("释放旧记录器时不会误删新记录器", async () => {
    const db = new FakeRunDb();
    const service = createService(db);
    const events: SyncLogEvent[] = [];
    service.setLogSink((event) => events.push(event));

    const first = await service.createRecorder("full", "console");
    const second = await service.createRecorder("full", "console");
    service.releaseRecorder("full", first);
    service.logTask("full", "info", "仍走新记录器");

    await second.finish({ state: "completed", message: "done" });
    assert.equal(events.at(-1)?.message, "仍走新记录器");
    assert.ok(events.at(-1)!.seq > 0, "新记录器仍然生效并落库序号");
  });
});
