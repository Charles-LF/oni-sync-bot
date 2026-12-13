import assert from "node:assert/strict";
import { DatabaseService } from "../src/services/DatabaseService";
import type { SyncSnapshotRow } from "../src/services/DatabaseService";
import { WikiService } from "../src/services/WikiService";
import { SyncService } from "../src/services/SyncService";
import {
  buildSyncSummary,
  parseRevisionMarker,
} from "../src/services/WikiService";
import { IgnoreRuleSet } from "../src/utils/ignore";

/** 只实现快照相关能力的假数据库 */
class FakeSnapshotDb {
  readonly rows = new Map<string, any>();

  private static matches(row: any, query: any): boolean {
    return Object.entries(query ?? {}).every(([key, expect]) => {
      if (expect && typeof expect === "object" && "$in" in (expect as any)) {
        return (expect as any).$in.includes(row[key]);
      }
      return row[key] === expect;
    });
  }

  async get(table: string, query: any = {}, cursor?: any): Promise<any[]> {
    if (table !== "sync_snapshot") return [];
    let rows = [...this.rows.values()].filter((row) =>
      FakeSnapshotDb.matches(row, query),
    );
    if (cursor && !Array.isArray(cursor)) {
      if (cursor.sort?.updatedAt === "desc") {
        rows = [...rows].sort((a, b) => b.updatedAt - a.updatedAt);
      }
      const offset = cursor.offset ?? 0;
      rows = rows.slice(offset, offset + (cursor.limit ?? rows.length));
    }
    return rows.map((row) => ({ ...row }));
  }

  async upsert(table: string, data: any): Promise<unknown> {
    if (table !== "sync_snapshot") return {};
    for (const row of Array.isArray(data) ? data : [data]) {
      this.rows.set(row.snapshotId, { ...row });
    }
    return { inserted: 1 };
  }

  async set(table: string, query: any, patch: any): Promise<{ matched: number }> {
    if (table !== "sync_snapshot") return { matched: 0 };
    let matched = 0;
    for (const row of this.rows.values()) {
      if (!FakeSnapshotDb.matches(row, query)) continue;
      Object.assign(row, patch);
      matched++;
    }
    return { matched };
  }

  async remove(table: string, query: any = {}): Promise<{ removed: number }> {
    if (table !== "sync_snapshot") return { removed: 0 };
    let removed = 0;
    for (const [id, row] of [...this.rows.entries()]) {
      if (!FakeSnapshotDb.matches(row, query)) continue;
      this.rows.delete(id);
      removed++;
    }
    return { removed };
  }
}

function createDb() {
  const raw = new FakeSnapshotDb();
  const service = new DatabaseService({ database: raw } as any);
  return { raw, service };
}

function row(overrides: Partial<SyncSnapshotRow> = {}): SyncSnapshotRow {
  return {
    snapshotId: "page:电解器",
    title: "电解器",
    type: "page",
    last_synced_version: "100",
    retry_count: 0,
    sync_status: "synced",
    updatedAt: Date.now(),
    ...overrides,
  };
}

describe("本地快照表", () => {
  it("注册 sync_snapshot 表，主键为 snapshotId", () => {
    const extended: Array<{ name: string; fields: any; options: any }> = [];
    const ctx = {
      model: {
        extend(name: string, fields: any, options: any) {
          extended.push({ name, fields, options });
        },
      },
    } as any;

    new DatabaseService(ctx);

    const table = extended.find((item) => item.name === "sync_snapshot");
    assert.ok(table, "sync_snapshot 未注册");
    assert.equal(table!.options.primary, "snapshotId");
    for (const field of [
      "title",
      "type",
      "last_synced_version",
      "retry_count",
      "sync_status",
    ]) {
      assert.ok(field in table!.fields, `缺少字段 ${field}`);
    }
  });

  it("snapshotId 由 type + title 组成，避免同名冲突", () => {
    assert.equal(DatabaseService.snapshotIdOf("page", "Foo"), "page:Foo");
    assert.equal(DatabaseService.snapshotIdOf("image", "Foo"), "image:Foo");
  });

  it("统计与按类型取待同步队列（页面先于图片，模块不进自动队列）", async () => {
    const { service } = createDb();
    await service.upsertSnapshots([
      row({ snapshotId: "module:M", title: "M", type: "module", sync_status: "pending" }),
      row({ snapshotId: "image:I", title: "I", type: "image", sync_status: "pending" }),
      row({ snapshotId: "page:P", title: "P", type: "page", sync_status: "pending" }),
      row({ snapshotId: "page:S", title: "S", type: "page", sync_status: "synced" }),
      row({ snapshotId: "page:E", title: "E", type: "page", sync_status: "error" }),
    ]);

    const stats = await service.snapshotStats();
    assert.deepEqual(stats, { total: 5, synced: 1, pending: 3, error: 1 });

    const pending = await service.listPendingSnapshots({ page: 10, image: 10 });
    assert.deepEqual(
      pending.map((item) => item.type),
      ["page", "image"],
      "模块只支持手动同步，不能出现在自动队列里",
    );
  });

  it("每类待同步都有独立配额", async () => {
    const { service } = createDb();
    await service.upsertSnapshots([
      row({ snapshotId: "page:A", title: "A", sync_status: "pending" }),
      row({ snapshotId: "page:B", title: "B", sync_status: "pending" }),
      row({ snapshotId: "image:A", title: "A", type: "image", sync_status: "pending" }),
    ]);

    const pending = await service.listPendingSnapshots({
      page: 1,
      image: 5,
    });
    assert.deepEqual(pending.map((item) => item.snapshotId), ["page:A", "image:A"]);
  });

  it("旧模块快照可一次性清理（模块改为手动同步的迁移）", async () => {
    const { service } = createDb();
    await service.upsertSnapshots([
      row({ snapshotId: "module:M", title: "M", type: "module", sync_status: "pending" }),
      row({ snapshotId: "page:P", title: "P", sync_status: "pending" }),
    ]);

    assert.equal(await service.purgeModuleSnapshots(), 1);
    assert.equal(await service.getSnapshot("module:M"), undefined);
    assert.ok(await service.getSnapshot("page:P"));
  });

  it("熔断重试可把 error 重置为 pending", async () => {
    const { service } = createDb();
    await service.upsertSnapshots([
      row({ sync_status: "error", retry_count: 3 }),
    ]);

    assert.equal(await service.retrySnapshot("page:电解器"), true);
    const snap = await service.getSnapshot("page:电解器");
    assert.equal(snap?.sync_status, "pending");
    assert.equal(snap?.retry_count, 0);
  });

  it("按标题删除时只影响指定类型", async () => {
    const { service } = createDb();
    await service.upsertSnapshots([
      row({ snapshotId: "page:Foo", title: "Foo" }),
      row({ snapshotId: "image:Foo", title: "Foo", type: "image" }),
    ]);

    const removed = await service.deleteSnapshotsByTitle("page", "Foo");
    assert.equal(removed, 1);
    assert.equal(await service.getSnapshot("image:Foo") !== undefined, true);
    assert.equal(await service.getSnapshot("page:Foo"), undefined);
  });
});

describe("源站版本标记", () => {
  it("摘要里写入 revid，并能解析回来", () => {
    const summary = buildSyncSummary("同步坤器人", "12345");
    assert.ok(summary.includes("oni-sync rev 12345"));
    assert.equal(parseRevisionMarker(summary), "12345");
  });

  it("老摘要没有标记时返回空串", () => {
    assert.equal(parseRevisionMarker("由：同步坤器人 触发更改，此时同步"), "");
  });
});

// ------------------------------------------------------------ 对账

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
  syncMaxPagesPerRun: 10,
  syncMaxImagesPerRun: 10,
  syncFallbackHours: 24,
} as any;

function createSync(db: any, wiki: any) {
  const service = new SyncService(ctx, config, db, wiki);
  (service as any).pauseBetweenWrites = async () => {};
  return service;
}

const token = { checkpoint: async () => {} } as any;

describe("对账：页面元数据比对", () => {
  const sourcePages = [
    { title: "A", pageid: 1, revid: "10", length: 100 },
    { title: "B", pageid: 2, revid: "20", length: 200 },
    { title: "C", pageid: 3, revid: "30", length: 300 },
    { title: "D", pageid: 4, revid: "40", length: 400 },
  ];

  function wikiWithTargets(targets: Record<string, any>) {
    return {
      async *iteratePagesWithInfo() {
        yield sourcePages;
      },
      async getTargetPagesMeta() {
        return new Map(Object.entries(targets));
      },
    } as any;
  }

  function dbStub(rows: any[] = []) {
    const store = new Map(rows.map((item) => [item.snapshotId, item]));
    const config = new Map<string, string>();
    return {
      store,
      config,
      async getSnapshots(ids: string[]) {
        const map = new Map();
        for (const id of ids) {
          const found = store.get(id);
          if (found) map.set(id, found);
        }
        return map;
      },
      async upsertSnapshots(list: any[]) {
        for (const item of list) store.set(item.snapshotId, item);
      },
      getConfig(key: string, fallback = "") {
        return config.get(key) ?? fallback;
      },
      async setConfig(key: string, value: string) {
        config.set(key, value);
      },
    } as any;
  }

  it("标记一致 → synced；标记不一致 → pending", async () => {
    const db = dbStub();
    const wiki = wikiWithTargets({
      A: { title: "A", missing: false, comment: buildSyncSummary("bot", "10") },
      B: { title: "B", missing: false, comment: buildSyncSummary("bot", "19") },
    });
    const service = createSync(db, wiki);

    await (service as any).reconcilePages("page", 0, token, () => {});

    assert.equal(db.store.get("page:A").sync_status, "synced");
    assert.equal(db.store.get("page:B").sync_status, "pending");
    assert.equal(db.store.get("page:A").last_synced_version, "10");
  });

  it("目标页缺失 → pending；无标记页面正文相同 → synced", async () => {
    const db = dbStub();
    const wiki = {
      ...wikiWithTargets({
        C: { title: "C", missing: true },
        D: { title: "D", missing: false, comment: "由：同步坤器人 触发更改" },
      }),
      async getPageContents(_side: string, titles: string[]) {
        return new Map(titles.map((title) => [title, "same"]));
      },
    };
    const service = createSync(db, wiki);

    await (service as any).reconcilePages("page", 0, token, () => {});

    assert.equal(db.store.get("page:C").sync_status, "pending");
    assert.equal(db.store.get("page:D").sync_status, "synced");
    assert.equal(db.store.get("page:D").last_synced_version, "40");
  });

  it("无标记且正文不同 → pending（不再永久信任）", async () => {
    const db = dbStub();
    const wiki = {
      ...wikiWithTargets({
        D: { title: "D", missing: false, comment: "Importing from source" },
      }),
      async getPageContents(side: string, titles: string[]) {
        const content = side === "source" ? "来自源站" : "目标站旧内容";
        return new Map(titles.map((title) => [title, content]));
      },
    };
    const service = createSync(db, wiki);

    await (service as any).reconcilePages("page", 0, token, () => {});

    assert.equal(db.store.get("page:D").sync_status, "pending");
  });

  it("无标记页面每轮最多校验 50 个，其余留到下一轮", async () => {
    const pages = Array.from({ length: 60 }, (_, index) => ({
      title: `P${String(index).padStart(2, "0")}`,
      pageid: index + 1,
      revid: "1",
      length: 10,
    }));
    const wiki = {
      async *iteratePagesWithInfo() {
        yield pages.slice(0, 50);
        yield pages.slice(50);
      },
      async getTargetPagesMeta() {
        return new Map(
          pages.map((page) => [
            page.title,
            { title: page.title, missing: false, comment: "导入", length: 10 },
          ]),
        );
      },
      async getPageContents(_side: string, titles: string[]) {
        return new Map(titles.map((title) => [title, "same"]));
      },
    } as any;
    const db = dbStub();
    const service = createSync(db, wiki);

    await (service as any).reconcilePages("page", 0, token, () => {});
    const verifiedFirst = pages.filter((page) =>
      db.store.has(`page:${page.title}`),
    );
    assert.equal(verifiedFirst.length, 50, "第一轮只校验 50 个");
    assert.equal(db.config.get("page_verify_skip"), "50");

    await (service as any).reconcilePages("page", 0, token, () => {});
    const verifiedAll = pages.filter((page) =>
      db.store.has(`page:${page.title}`),
    );
    assert.equal(verifiedAll.length, 60, "第二轮补齐剩下的 10 个");
    assert.equal(db.config.get("page_verify_skip"), "0", "扫完后轮转归零");
  });

  it("已熔断的条目不会被对账覆盖", async () => {
    const db = dbStub([
      row({ snapshotId: "page:A", title: "A", sync_status: "error", retry_count: 3 }),
    ]);
    const wiki = wikiWithTargets({
      A: { title: "A", missing: false, comment: buildSyncSummary("bot", "10") },
    });
    const service = createSync(db, wiki);

    await (service as any).reconcilePages("page", 0, token, () => {});

    assert.equal(db.store.get("page:A").sync_status, "error");
    assert.equal(db.store.get("page:A").retry_count, 3);
  });
});

describe("对账：图片 sha1 比对", () => {
  function wikiWith(imageSha1: Record<string, any>) {
    return {
      async *iterateImagesWithSha1() {
        yield [
          { title: "File:A.png", sha1: "aa", timestamp: "" },
          { title: "File:B.png", sha1: "bb", timestamp: "" },
        ];
      },
      async getTargetImagesSha1() {
        return new Map(Object.entries(imageSha1));
      },
    } as any;
  }

  it("sha1 相同 → synced，不同 / 缺图 → pending", async () => {
    const store = new Map<string, any>();
    const db = {
      async getSnapshots() {
        return new Map();
      },
      async upsertSnapshots(list: any[]) {
        for (const item of list) store.set(item.snapshotId, item);
      },
    } as any;
    const service = createSync(
      db,
      wikiWith({
        "File:A.png": { sha1: "aa", missing: false },
        "File:B.png": { sha1: "cc", missing: false },
      }),
    );

    await (service as any).reconcileImages(token, () => {});

    assert.equal(store.get("image:File:A.png").sync_status, "synced");
    assert.equal(store.get("image:File:B.png").sync_status, "pending");
    assert.equal(store.get("image:File:A.png").last_synced_version, "aa");
  });

  /** 快照里已有「上次成功上传的源站 sha1」时的对账判定 */
  function dbWith(rows: any[]) {
    const store = new Map(rows.map((item) => [item.snapshotId, item]));
    return {
      store,
      async getSnapshots(ids: string[]) {
        const map = new Map();
        for (const id of ids) {
          const found = store.get(id);
          if (found) map.set(id, found);
        }
        return map;
      },
      async upsertSnapshots(list: any[]) {
        for (const item of list) store.set(item.snapshotId, item);
      },
    } as any;
  }

  it("BWiki 转码导致 sha1 不等，但源站 sha1 与快照一致 → 仍算已同步", async () => {
    // 源站 bb，目标站被压缩成 ccdd（大小也不同），快照记的是源站 bb
    const db = dbWith([
      row({
        snapshotId: "image:File:B.png",
        title: "File:B.png",
        type: "image",
        last_synced_version: "bb",
        sync_status: "synced",
      }),
    ]);
    const service = createSync(
      db,
      wikiWith({ "File:B.png": { sha1: "ccdd", missing: false } }),
    );

    await (service as any).reconcileImages(token, () => {});

    assert.equal(
      db.store.get("image:File:B.png").sync_status,
      "synced",
      "不能因为目标站 sha1 变了就每天重新入队",
    );
  });

  it("源站换了新版本 → pending，且不覆盖快照里的旧版本", async () => {
    const db = dbWith([
      row({
        snapshotId: "image:File:B.png",
        title: "File:B.png",
        type: "image",
        last_synced_version: "old",
        sync_status: "synced",
      }),
    ]);
    const service = createSync(
      db,
      wikiWith({ "File:B.png": { sha1: "ccdd", missing: false } }),
    );

    await (service as any).reconcileImages(token, () => {});

    const saved = db.store.get("image:File:B.png");
    assert.equal(saved.sync_status, "pending");
    assert.equal(
      saved.last_synced_version,
      "old",
      "待同步行必须保留上次真正上传的版本，否则执行时会误判“已是最新”",
    );
  });

  it("目标站整批查不到（请求失败）时不动快照，避免全站重新入队", async () => {
    const db = dbWith([
      row({
        snapshotId: "image:File:A.png",
        title: "File:A.png",
        type: "image",
        last_synced_version: "aa",
        sync_status: "synced",
      }),
    ]);
    const service = createSync(db, wikiWith({}));

    await (service as any).reconcileImages(token, () => {});

    assert.equal(db.store.get("image:File:A.png").sync_status, "synced");
  });

  it("对账时按上限清理存量旧版本，并复用批量查询到的归档名", async () => {
    const db = dbWith([
      row({
        snapshotId: "image:File:A.png",
        title: "File:A.png",
        type: "image",
        last_synced_version: "aa",
        sync_status: "synced",
      }),
    ]);
    const cleaned: Array<{ title: string; archived: string[] }> = [];
    const wiki = {
      async *iterateImagesWithSha1() {
        yield [
          { title: "File:A.png", sha1: "aa", timestamp: "" },
          { title: "File:B.png", sha1: "bb", timestamp: "" },
        ];
      },
      async getTargetImagesSha1() {
        return new Map([
          [
            "File:A.png",
            { sha1: "aa", missing: false, archived: ["old-a"] },
          ],
          [
            "File:B.png",
            { sha1: "bb", missing: false, archived: ["old-b"] },
          ],
        ]);
      },
      async deleteOldImageVersions(title: string, archived: string[]) {
        cleaned.push({ title, archived });
        return { deleted: archived.length, failed: 0 };
      },
    } as any;
    const service = new SyncService(
      ctx,
      { ...config, syncImageVersionCleanupPerRun: 1 } as any,
      db,
      wiki,
    );
    (service as any).pauseBetweenWrites = async () => {};

    await (service as any).reconcileImages(token, () => {});

    assert.deepEqual(
      cleaned,
      [{ title: "File:A.png", archived: ["old-a"] }],
      "本轮上限为 1，剩下的留给后续对账",
    );
  });
});

// ------------------------------------------------------------ 队列执行

describe("同步队列：熔断与成功写回", () => {
  function dbWithPending(rows: any[]) {
    const store = new Map(rows.map((item) => [item.snapshotId, { ...item }]));
    return {
      store,
      patches: [] as any[],
      async loadIgnoreRuleSet() {
        return IgnoreRuleSet.EMPTY;
      },
      async listPendingSnapshots() {
        return [...store.values()]
          .filter((item) => item.sync_status === "pending")
          .sort((a, b) => (a.type === b.type ? 0 : a.type === "page" ? -1 : 1));
      },
      async patchSnapshot(id: string, patch: any) {
        this.patches.push({ id, patch });
        Object.assign(store.get(id), patch);
      },
      async upsertSnapshots(rows: any[]) {
        for (const item of rows) store.set(item.snapshotId, { ...item });
      },
      async appendRunItems() {},
    } as any;
  }

  it("连续失败达到 3 次 → error（熔断）", async () => {
    const db = dbWithPending([
      row({
        snapshotId: "page:E",
        title: "E",
        sync_status: "pending",
        retry_count: 2,
      }),
    ]);
    const wiki = {
      async getPageContentWithRevision() {
        throw new Error("boom");
      },
    } as any;
    const service = createSync(db, wiki);

    const result = await (service as any).drainQueue(token, () => {}, () => {}, {} as any);

    assert.equal(result.failed, 1);
    assert.equal(db.store.get("page:E").sync_status, "error");
    assert.equal(db.store.get("page:E").retry_count, 3);
  });

  it("成功时把源站版本写回快照", async () => {
    const db = dbWithPending([
      row({ snapshotId: "page:P", title: "P", sync_status: "pending" }),
    ]);
    const wiki = {
      async getPageContentWithRevision(side: string) {
        return side === "source"
          ? { content: "new", revid: "777", timestamp: "" }
          : { content: "old", revid: "1", timestamp: "" };
      },
      async savePage() {},
    } as any;
    const service = createSync(db, wiki);

    const result = await (service as any).drainQueue(token, () => {}, () => {}, {} as any);

    assert.equal(result.synced, 1);
    assert.equal(db.store.get("page:P").sync_status, "synced");
    assert.equal(db.store.get("page:P").last_synced_version, "777");
    assert.equal(db.store.get("page:P").retry_count, 0);
  });

  it("内容一致时标记 synced 且不写目标站", async () => {
    const db = dbWithPending([
      row({ snapshotId: "page:S", title: "S", sync_status: "pending" }),
    ]);
    let saves = 0;
    const wiki = {
      async getPageContentWithRevision() {
        return { content: "same", revid: "888", timestamp: "" };
      },
      async savePage() {
        saves++;
      },
    } as any;
    const service = createSync(db, wiki);

    await (service as any).drainQueue(token, () => {}, () => {}, {} as any);

    assert.equal(saves, 0);
    assert.equal(db.store.get("page:S").sync_status, "synced");
    assert.equal(db.store.get("page:S").last_synced_version, "888");
  });

  it("自动队列只请求页面与图片（模块只能手动同步）", async () => {
    const limitsSeen: any[] = [];
    const db = {
      async loadIgnoreRuleSet() {
        return IgnoreRuleSet.EMPTY;
      },
      async listPendingSnapshots(limits: any) {
        limitsSeen.push(limits);
        return [];
      },
    } as any;
    const service = createSync(db, {} as any);

    await (service as any).drainQueue(token, () => {}, () => {}, {} as any);

    assert.deepEqual(Object.keys(limitsSeen[0]).sort(), ["image", "page"]);
  });
});

describe("图片同步：旧版本清理", () => {
  it("目标站已是最新版本时也会顺手清理遗留旧版本", async () => {
    const cleaned: string[] = [];
    const wiki = {
      async getImageInfo() {
        return { url: "", sha1: "same", mime: "image/png" };
      },
      async deleteOldImageVersions(fileName: string) {
        cleaned.push(fileName);
        return { deleted: 2, failed: 0 };
      },
    } as any;
    const service = createSync({} as any, wiki);

    const result = await (service as any).syncImage("File:A.png", "same");

    assert.deepEqual(result, {
      success: true,
      reason: "no_change",
      version: "same",
    });
    assert.deepEqual(cleaned, ["A.png"]);
  });

  it("上传成功后清理旧版本", async () => {
    const cleaned: string[] = [];
    const wiki = {
      async getImageInfo(side: string) {
        return side === "source"
          ? { url: "https://source/A.png", sha1: "new", mime: "image/png" }
          : null;
      },
      async downloadImage() {
        return Buffer.from("x");
      },
      async uploadImage() {},
      async deleteOldImageVersions(fileName: string) {
        cleaned.push(fileName);
        return { deleted: 1, failed: 0 };
      },
    } as any;
    const service = createSync({} as any, wiki);

    const result = await (service as any).syncImage("File:A.png");

    assert.equal(result.reason, "synced");
    assert.deepEqual(cleaned, ["A.png"]);
  });
});

describe("推送队列防溢出", () => {
  it("超过 100 条时丢弃最早的", () => {
    const service = createSync({} as any, {} as any);
    (service as any).notifications.notificationQueue = Array.from({ length: 100 }, (_, index) => ({
      id: String(index),
    }));
    (service as any).notifications.notificationQueue.push(
      ...Array.from({ length: 5 }, (_, index) => ({ id: `new-${index}` })),
    );

    const dropped = (service as any).notifications.trimNotificationQueue();
    const queue = (service as any).notifications.notificationQueue;

    assert.equal(dropped, 5);
    assert.equal(queue.length, 100);
    assert.equal(queue[0].id, "5", "最早的 5 条被丢弃");
    assert.equal(queue[queue.length - 1].id, "new-4");
  });
});

describe("recentchanges 游标翻页", () => {
  it("用 rccontinue 循环翻页，并带上 edit|new|log 与 0|6|10|828", async () => {
    const calls: any[] = [];
    const fakeBot = {
      async request(params: any) {
        calls.push(params);
        if (!params.rccontinue) {
          return {
            query: {
              recentchanges: [
                { rcid: 1, revid: 10, title: "A", type: "edit", ns: 0 },
                {
                  rcid: 2,
                  title: "B",
                  type: "log",
                  ns: 0,
                  logtype: "delete",
                  logaction: "delete",
                },
              ],
            },
            continue: { rccontinue: "cursor-1" },
          };
        }
        return { query: { recentchanges: [{ rcid: 3, revid: 30, title: "C" }] } };
      },
    };

    const wiki = new WikiService({
      main_site: "example.test",
      bwiki_site: "bwiki.test",
      ggUsername: "u",
      ggPassword: "p",
      bwikiusername: "u",
      bwikipassword: "p",
    } as any);
    (wiki as any).ggbot = fakeBot;

    const batches: any[] = [];
    for await (const batch of wiki.iterateRecentChanges("2026-01-01", "2026-01-02")) {
      batches.push(...batch);
    }

    assert.equal(calls.length, 2, "第一页带 continue，第二页应再请求一次");
    assert.equal(calls[0].rctype, "edit|new|log");
    assert.equal(calls[0].rcnamespace, "0|6|10|828");
    assert.equal(calls[1].rccontinue, "cursor-1");
    assert.equal(batches.length, 3);
  });
});

describe("增量对账窗口", () => {
  it("用配置的 syncOverlapSeconds 回看，而不是写死的 10 分钟", async () => {
    const cursor = Date.parse("2026-03-01T10:00:00Z");
    const windows: Array<{ start: string; end: string }> = [];

    const db = {
      getRecentChangesCursor: () => cursor,
      async getSnapshots() {
        return new Map();
      },
      async upsertSnapshots() {},
      async setRecentChangesCursor() {},
      async listPendingSnapshots() {
        return [];
      },
      async loadIgnoreRuleSet() {
        return {};
      },
    } as any;

    const wiki = {
      async *iterateRecentChanges(start: string, end: string) {
        windows.push({ start, end });
        yield [];
      },
    } as any;

    const service = new SyncService(
      ctx,
      { ...config, syncOverlapSeconds: 120 } as any,
      db,
      wiki,
    );
    (service as any).refreshStats = async () => {};
    (service as any).publish = () => {};
    (service as any).drainQueue = async () => ({
      synced: 0,
      skipped: 0,
      failed: 0,
    });

    await (service as any).runDelta(token, () => {}, () => {}, {});

    assert.equal(windows.length, 1);
    assert.equal(
      windows[0].start,
      new Date(cursor - 120_000).toISOString(),
      "起点应回看配置的 120 秒",
    );
  });
});

describe("增量对账：图片上传与删除", () => {
  function deltaDb(rows: any[] = []) {
    const store = new Map(rows.map((item) => [item.snapshotId, { ...item }]));
    return {
      store,
      async getRecentChangesCursor() {
        return Date.now() - 3_600_000;
      },
      async getSnapshots(ids: string[]) {
        const map = new Map();
        for (const id of ids) {
          const found = store.get(id);
          if (found) map.set(id, found);
        }
        return map;
      },
      async upsertSnapshots(list: any[]) {
        for (const item of list) store.set(item.snapshotId, { ...item });
      },
      async setRecentChangesCursor() {},
      async saveChanges() {
        return [];
      },
      async trimChanges() {},
      async deleteSnapshotsByTitle(type: string, title: string) {
        store.delete(`${type}:${title}`);
      },
      async listPendingSnapshots() {
        return [];
      },
      async loadIgnoreRuleSet() {
        return IgnoreRuleSet.EMPTY;
      },
    } as any;
  }

  function deltaService(db: any, wiki: any) {
    const service = new SyncService(ctx, config, db, wiki);
    (service as any).refreshStats = async () => {};
    (service as any).publish = () => {};
    (service as any).drainQueue = async () => ({
      synced: 0,
      skipped: 0,
      failed: 0,
    });
    (service as any).pauseBetweenWrites = async () => {};
    return service;
  }

  it("upload / overwrite 日志会入队，并用源站 sha1 跳过已同步版本", async () => {
    const db = deltaDb([
      row({
        snapshotId: "image:File:Same.png",
        title: "File:Same.png",
        type: "image",
        last_synced_version: "same",
        sync_status: "synced",
      }),
    ]);
    const wiki = {
      async *iterateRecentChanges() {
        yield [
          {
            rcid: 1,
            type: "log",
            ns: 6,
            title: "File:New.png",
            logtype: "upload",
            logaction: "upload",
            timestamp: "2026-12-07T14:16:33Z",
          },
          {
            rcid: 2,
            type: "log",
            ns: 6,
            title: "File:Same.png",
            logtype: "upload",
            logaction: "overwrite",
            timestamp: "2026-12-07T14:04:02Z",
          },
        ];
      },
      async getImageInfos() {
        return new Map([
          ["File:New.png", { title: "File:New.png", sha1: "new" }],
          ["File:Same.png", { title: "File:Same.png", sha1: "same" }],
        ]);
      },
      async deletePage() {
        return true;
      },
    } as any;
    const service = deltaService(db, wiki);

    await (service as any).runDelta(token, () => {}, () => {}, {});

    assert.equal(
      db.store.get("image:File:New.png").sync_status,
      "pending",
      "覆盖 / 新上传只有 log 事件，必须入队",
    );
    assert.equal(
      db.store.get("image:File:Same.png").sync_status,
      "synced",
      "sha1 与快照一致时不应重复入队",
    );
    assert.equal(db.store.get("image:File:Same.png").last_synced_version, "same");
  });

  it("delete 日志会同步删除 BWiki 文件与本地快照", async () => {
    const db = deltaDb([
      row({
        snapshotId: "image:File:Dead.png",
        title: "File:Dead.png",
        type: "image",
        last_synced_version: "dead",
        sync_status: "synced",
      }),
    ]);
    const deleted: Array<{ side: string; title: string }> = [];
    const wiki = {
      async *iterateRecentChanges() {
        yield [
          {
            rcid: 3,
            type: "log",
            ns: 6,
            title: "File:Dead.png",
            logtype: "delete",
            logaction: "delete",
            timestamp: "2026-12-07T14:09:58Z",
          },
        ];
      },
      async deletePage(side: string, title: string) {
        deleted.push({ side, title });
        return true;
      },
    } as any;
    const service = deltaService(db, wiki);

    await (service as any).runDelta(token, () => {}, () => {}, {});

    assert.deepEqual(deleted, [{ side: "target", title: "File:Dead.png" }]);
    assert.equal(db.store.has("image:File:Dead.png"), false);
  });

  it("删除后同一窗口内又被上传时，不应误删目标站文件", async () => {
    const db = deltaDb([]);
    const deleted: string[] = [];
    const wiki = {
      async *iterateRecentChanges() {
        yield [
          {
            rcid: 4,
            type: "log",
            ns: 6,
            title: "File:Again.png",
            logtype: "delete",
            logaction: "delete",
            timestamp: "2026-12-07T14:00:00Z",
          },
          {
            rcid: 5,
            type: "log",
            ns: 6,
            title: "File:Again.png",
            logtype: "upload",
            logaction: "upload",
            timestamp: "2026-12-07T14:05:00Z",
          },
        ];
      },
      async getImageInfos() {
        return new Map([["File:Again.png", { title: "File:Again.png", sha1: "new" }]]);
      },
      async deletePage(_side: string, title: string) {
        deleted.push(title);
        return true;
      },
    } as any;
    const service = deltaService(db, wiki);

    await (service as any).runDelta(token, () => {}, () => {}, {});

    assert.deepEqual(deleted, [], "删除日志之后已有新上传，不能删目标站");
    assert.equal(db.store.get("image:File:Again.png").sync_status, "pending");
  });
});

describe("空参数守卫", () => {
  it("没有 id 时查详情返回 null，而不是退化成「取第一条」", async () => {
    const service = createSync(
      {
        async getChange() {
          throw new Error("不应该查库");
        },
      } as any,
      {} as any,
    );

    assert.equal(await service.getChangeDetail(""), null);
    assert.equal(await service.getChangeDetail(undefined as any), null);
  });

  it("快照操作用空 ID 时直接拒绝", async () => {
    const service = createSync({} as any, {} as any);

    assert.equal((await service.retrySnapshot("")).ok, false);
    assert.equal((await service.syncSnapshotNow("")).ok, false);
    assert.equal((await service.ignoreSnapshot("")).ok, false);
  });
});

describe("全局互斥锁", () => {
  it("任务执行期间持有锁，结束后自动释放", async () => {
    const service = createSync({} as any, {} as any);
    (service as any).ensureReady = async () => ({ ok: true, message: "" });
    (service as any).createRecorder = async () => ({
      log() {},
      item() {},
      finish: async () => {},
    });
    (service as any).refreshStats = async () => {};

    let lockedInside = false;
    const result = await (service as any).startTask(
      "full",
      "test",
      async () => {
        lockedInside = (service as any).isLocked;
        return { synced: 0, skipped: 0, failed: 0, message: "ok" };
      },
      true,
    );

    assert.equal(result.ok, true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(lockedInside, true, "执行期间必须持有锁");
    assert.equal((service as any).isLocked, false, "结束后必须释放");
  });

  it("锁被占用时拒绝启动并提示，释放后可再次启动", async () => {
    const service = createSync({} as any, {} as any);
    (service as any).lockUntil = Date.now() + 60_000;
    (service as any).lockLabel = "增量对账";

    assert.equal((service as any).isLocked, true);
    await assert.rejects(
      () => (service as any).withSyncLock("第二个任务", async () => 1),
      /正在运行/,
    );

    (service as any).lockUntil = 0;
    const value = await (service as any).withSyncLock("任务", async () => 42);
    assert.equal(value, 42);
  });

  it("超过 TTL 的锁会被强制回收", async () => {
    const service = createSync({} as any, {} as any);
    (service as any).lockUntil = Date.now() - 1000;
    (service as any).lockLabel = "卡死任务";

    assert.equal((service as any).isLocked, false);
    const value = await (service as any).withSyncLock("新任务", async () => "ok");
    assert.equal(value, "ok");
  });
});
