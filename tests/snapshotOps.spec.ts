import assert from "node:assert/strict";
import { DatabaseService } from "../src/services/DatabaseService";
import { SyncService } from "../src/services/SyncService";
import { IgnoreRuleSet } from "../src/utils/ignore";

/** 只实现 listSnapshots 用到的能力：等值过滤、指定字段、排序与分页 */
class FakeSnapshotDb {
  constructor(public rows: any[]) {}

  async get(table: string, query: any = {}, cursor?: any): Promise<any[]> {
    if (table !== "sync_snapshot") return [];
    let rows = this.rows.filter((row) =>
      Object.entries(query).every(([key, value]) => row[key] === value),
    );

    if (Array.isArray(cursor)) {
      return rows.map((row) =>
        Object.fromEntries(cursor.map((field: string) => [field, row[field]])),
      );
    }

    if (cursor && typeof cursor === "object") {
      const sortKey = cursor.sort ? Object.keys(cursor.sort)[0] : undefined;
      if (sortKey) {
        const dir = cursor.sort[sortKey] === "desc" ? -1 : 1;
        rows = [...rows].sort((a, b) =>
          a[sortKey] > b[sortKey] ? dir : a[sortKey] < b[sortKey] ? -dir : 0,
        );
      }
      const offset = cursor.offset ?? 0;
      const limit = cursor.limit ?? rows.length;
      rows = rows.slice(offset, offset + limit);
    }

    return rows.map((row) => ({ ...row }));
  }
}

function snapshotRows() {
  return [
    { snapshotId: "page:Alpha", title: "Alpha", type: "page", sync_status: "pending", retry_count: 0, updatedAt: 500 },
    { snapshotId: "page:Beta", title: "Beta", type: "page", sync_status: "synced", retry_count: 0, updatedAt: 400 },
    { snapshotId: "image:Logo.png", title: "Logo.png", type: "image", sync_status: "error", retry_count: 3, updatedAt: 300 },
    { snapshotId: "page:Gamma", title: "Gamma", type: "page", sync_status: "pending", retry_count: 1, updatedAt: 200 },
    { snapshotId: "module:Mod:Box", title: "Mod:Box", type: "module", sync_status: "synced", retry_count: 0, updatedAt: 100 },
  ];
}

describe("控制台快照列表", () => {
  it("按状态过滤并返回过滤后的总数", async () => {
    const service = new DatabaseService({ database: new FakeSnapshotDb(snapshotRows()) } as any);
    const page = await service.listSnapshots({ status: "pending" });

    assert.equal(page.total, 2);
    assert.deepEqual(
      page.entries.map((row) => row.title),
      ["Alpha", "Gamma"],
    );
  });

  it("按 updatedAt 倒序分页，total 仍是全量", async () => {
    const service = new DatabaseService({ database: new FakeSnapshotDb(snapshotRows()) } as any);
    const page = await service.listSnapshots({ limit: 2, offset: 2 });

    assert.equal(page.total, 5);
    assert.deepEqual(
      page.entries.map((row) => row.title),
      ["Logo.png", "Gamma"],
    );
  });

  it("关键词按标题模糊匹配，不区分大小写", async () => {
    const service = new DatabaseService({ database: new FakeSnapshotDb(snapshotRows()) } as any);
    const page = await service.listSnapshots({ keyword: "gamma" });

    assert.equal(page.total, 1);
    assert.equal(page.entries[0]?.snapshotId, "page:Gamma");
  });
});

describe("启动迁移：模块改为手动同步", () => {
  const config = {
    syncCron: "15 * * * *",
    notifyGroupIds: [],
    syncTaskLogLimit: 500,
    syncRunKeep: 20,
  } as any;

  const ctx = {
    setTimeout: () => () => {},
    on: () => () => {},
  } as any;

  function createDb() {
    const flags = new Map<string, string>();
    const calls = { purge: 0 };
    const db = {
      async loadConfig() {},
      async closeDanglingRuns() {
        return 0;
      },
      async seedIgnoreDefaults() {
        return 0;
      },
      getConfig(key: string) {
        return flags.get(key) ?? "";
      },
      async setConfig(key: string, value: string) {
        flags.set(key, value);
      },
      async purgeModuleSnapshots() {
        calls.purge++;
        return 3;
      },
      async listChanges() {
        return { entries: [], total: 0, totalAll: 0 };
      },
      async snapshotStats() {
        return { total: 10, synced: 7, pending: 3, error: 0 };
      },
      async listIgnoreRules() {
        return [];
      },
      async isSnapshotEmpty() {
        return false;
      },
      getLastReconcileAt() {
        return "2026-11-30T00:00:00.000Z";
      },
    } as any;
    return { db, calls, flags };
  }

  it("首次启动清理旧模块快照并写标记，之后不再重复", async () => {
    const { db, calls, flags } = createDb();
    const service = new SyncService(ctx, config, db, {} as any);

    await service.start();
    assert.equal(calls.purge, 1);
    assert.equal(flags.get("module_manual_only"), "1");
    assert.equal(service.status().snapshotCount, 10);

    await service.start();
    assert.equal(calls.purge, 1, "写过标记后不应重复清理");
  });
});

describe("上下文释放保护", () => {
  const config = {
    syncCron: "15 * * * *",
    notifyGroupIds: [],
    syncTaskLogLimit: 500,
    syncRunKeep: 20,
  } as any;

  function createService() {
    let timerCalls = 0;
    const ctx = {
      on: () => () => {},
      // 上下文失活后 Koishi 会直接抛错
      setTimeout: () => {
        timerCalls++;
        throw new Error("cannot create effect on inactive context");
      },
    } as any;
    const service = new SyncService(ctx, config, {} as any, {} as any);
    return { service, timerCalls: () => timerCalls };
  }

  it("定时器创建失败不影响节流推送", () => {
    const { service, timerCalls } = createService();
    assert.doesNotThrow(() => (service as any).publish(false));
    assert.equal(timerCalls(), 1);
  });

  it("释放后不再创建定时器", () => {
    const { service, timerCalls } = createService();
    (service as any).dispose();
    const before = timerCalls();
    assert.doesNotThrow(() => (service as any).publish(false));
    assert.equal(timerCalls(), before);
  });
});

describe("立即同步：快照落库与失败重排", () => {
  const ctx = {
    setTimeout: () => () => {},
    on: () => () => {},
  } as any;

  function createStore(rows: any[]) {
    const store = new Map(rows.map((item) => [item.snapshotId, { ...item }]));
    const db = {
      store,
      async getSnapshot(id: string) {
        return store.get(id);
      },
      async upsertSnapshots(next: any[]) {
        for (const row of next) store.set(row.snapshotId, { ...row });
      },
      async patchSnapshot(id: string, patch: any) {
        Object.assign(store.get(id), patch);
      },
      async loadIgnoreRuleSet() {
        return IgnoreRuleSet.EMPTY;
      },
      async listChanges() {
        return { entries: [], total: 0, totalAll: 0 };
      },
      async snapshotStats() {
        const rows = [...store.values()];
        return {
          total: rows.length,
          synced: rows.filter((row) => row.sync_status === "synced").length,
          pending: rows.filter((row) => row.sync_status === "pending").length,
          error: rows.filter((row) => row.sync_status === "error").length,
        };
      },
      async listIgnoreRules() {
        return [];
      },
    } as any;
    return { db };
  }

  function createSync(db: any, wiki: any) {
    return new SyncService(ctx, {} as any, db, wiki);
  }

  it("成功时把源站版本写回快照并标记 synced", async () => {
    const { db } = createStore([
      {
        snapshotId: "page:T",
        title: "T",
        type: "page",
        last_synced_version: "",
        retry_count: 2,
        sync_status: "pending",
        updatedAt: 0,
      },
    ]);
    const wiki = {
      async getPageContentWithRevision(side: string) {
        return side === "source"
          ? { content: "new", revid: "42", timestamp: "" }
          : { content: "old", revid: "1", timestamp: "" };
      },
      async savePage() {},
    } as any;

    const result = await createSync(db, wiki).syncSnapshotNow("page:T");

    assert.equal(result.ok, true);
    const snap = db.store.get("page:T");
    assert.equal(snap.sync_status, "synced");
    assert.equal(snap.last_synced_version, "42");
    assert.equal(snap.retry_count, 0);
  });

  it("抛错时不丢状态：回到 pending 并累计重试次数", async () => {
    const { db } = createStore([
      {
        snapshotId: "page:E",
        title: "E",
        type: "page",
        last_synced_version: "",
        retry_count: 0,
        sync_status: "pending",
        updatedAt: 0,
      },
    ]);
    const wiki = {
      async getPageContentWithRevision() {
        throw new Error("boom");
      },
    } as any;

    const result = await createSync(db, wiki).syncSnapshotNow("page:E");

    assert.equal(result.ok, false);
    const snap = db.store.get("page:E");
    assert.equal(snap.sync_status, "pending", "失败要留在队列里等重试");
    assert.equal(snap.retry_count, 1);
    assert.match(result.message, /重新排队/);
  });

  it("连续失败达到 3 次转为 error 熔断", async () => {
    const { db } = createStore([
      {
        snapshotId: "page:E3",
        title: "E3",
        type: "page",
        last_synced_version: "",
        retry_count: 2,
        sync_status: "pending",
        updatedAt: 0,
      },
    ]);
    const wiki = {
      async getPageContentWithRevision() {
        throw new Error("boom");
      },
    } as any;

    const result = await createSync(db, wiki).syncSnapshotNow("page:E3");

    assert.equal(result.ok, false);
    const snap = db.store.get("page:E3");
    assert.equal(snap.sync_status, "error");
    assert.equal(snap.retry_count, 3);
    assert.match(result.message, /熔断/);
  });
});
