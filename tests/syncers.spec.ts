import assert from "node:assert/strict";
import { SyncService } from "../src/services/SyncService";
import { DatabaseService } from "../src/services/DatabaseService";
import { IgnoreRuleSet } from "../src/utils/ignore";
import { describeFullSync } from "../src/utils/format";

const config = {
  syncCron: "15 * * * *",
  notifyGroupIds: [],
  syncTaskLogLimit: 500,
  syncRunKeep: 20,
} as any;

const ctx = {
  setTimeout: (_fn: () => void, _ms: number) => () => {},
  on: () => () => {},
} as any;

function createSync(ignoreRules: IgnoreRuleSet) {
  const db = {
    loadIgnoreRuleSet: async () => ignoreRules,
    getSnapshot: async () => undefined,
    upsertSnapshots: async () => {},
  } as any;

  const wiki = {
    getPageContent: async () => {
      throw new Error("不应发起网络请求");
    },
    getPagePreview: async () => "",
    getPageDiff: async () => "",
    buildDiffUrl: () => "https://example.test/diff",
    getImageInfo: async () => {
      throw new Error("不应发起网络请求");
    },
  } as any;

  return new SyncService(ctx, config, db, wiki);
}

describe("SyncService 单条同步的忽略分支", () => {
  it("内置名单包含「教程」，不发起任何请求", async () => {
    const sync = createSync(IgnoreRuleSet.EMPTY);
    const result = await sync.syncSinglePage("教程", "tester");

    assert.equal(result.success, true);
    assert.equal(result.reason, "ignored");
    assert.ok(result.detail?.includes("内置忽略名单"));
  });

  it("数据库规则命中的页面不发起请求", async () => {
    const sync = createSync(
      new IgnoreRuleSet([{ type: "page", name: "自定义*", reason: "长期不同步" }]),
    );
    const result = await sync.syncSinglePage("自定义页面", "tester");

    assert.equal(result.reason, "ignored");
    assert.ok(result.detail?.includes("自定义*"));
  });

  it("图片规则含 File: 前缀也能命中", async () => {
    const sync = createSync(
      new IgnoreRuleSet([{ type: "image", name: "File:Foo.png", reason: "占位图" }]),
    );
    const result = await sync.syncSingleImage("Foo.png");

    assert.equal(result.reason, "ignored");
    assert.ok(result.detail?.includes("占位图"));
  });

  it("模块规则命中时不发起请求", async () => {
    const sync = createSync(
      new IgnoreRuleSet([{ type: "module", name: "Mod:Anything" }]),
    );
    const result = await sync.syncSingleModule("Mod:Anything");

    assert.equal(result.reason, "ignored");
  });

  it("未被忽略的页面会真正去读内容（假 client 抛错 → 失败）", async () => {
    const sync = createSync(IgnoreRuleSet.EMPTY);
    const result = await sync.syncSinglePage("电解器", "tester");

    assert.equal(result.success, false);
  });
});

describe("DatabaseService.ensurePage", () => {
  function createDb(database: any) {
    return new DatabaseService({ database } as any);
  }

  it("pageid 已被别的标题占用时，create 失败后按主键覆盖", async () => {
    const writes: string[] = [];
    const database = {
      async get() {
        return [];
      },
      async create() {
        writes.push("create");
        throw new Error("UNIQUE constraint failed: wikipages.id");
      },
      async set() {
        writes.push("set");
        return {};
      },
      async upsert() {
        writes.push("upsert");
        return {};
      },
    };

    await createDb(database).ensurePage(4872, "网孔砖");
    assert.deepEqual(writes, ["create", "set"]);
  });

  it("页面已在库里时不写入", async () => {
    const writes: string[] = [];
    const database = {
      async get() {
        return [{ id: 1, title: "已有页面" }];
      },
      async create() {
        writes.push("create");
      },
      async set() {
        writes.push("set");
      },
      async upsert() {
        writes.push("upsert");
      },
    };

    await createDb(database).ensurePage(1, "已有页面");
    assert.deepEqual(writes, []);
  });

  it("按标题查不到、按 pageid 查得到时只改标题", async () => {
    const writes: string[] = [];
    const database = {
      async get(_table: string, query: any) {
        return query.id === 4872 ? [{ id: 4872, title: "旧标题" }] : [];
      },
      async create() {
        writes.push("create");
      },
      async set() {
        writes.push("set");
        return {};
      },
      async upsert() {
        writes.push("upsert");
        return {};
      },
    };

    await createDb(database).ensurePage(4872, "网孔砖");
    assert.deepEqual(writes, ["set"]);
  });
});

describe("全量同步摘要", () => {
  it("三种任务的结束摘要保持原有文案", () => {
    const stats = { total: 10, synced: 8, skipped: 1, failed: 1 };
    assert.equal(
      describeFullSync("pages", stats),
      "页面 10 个：同步 8、跳过 1、失败 1",
    );
    assert.equal(
      describeFullSync("images", stats),
      "图片 10 张：转存 8、跳过 1、失败 1",
    );
    assert.equal(
      describeFullSync("modules", stats),
      "模块 10 个：同步 8、跳过 1、失败 1",
    );
  });
});
