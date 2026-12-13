import assert from "node:assert/strict";
import {
  NamespaceWatch,
  MODULE_WATCH,
  TEMPLATE_WATCH,
  collectWatchedCandidate,
} from "../src/services/sync/namespace-watch";
import { DatabaseService, SYNC_CONFIG_KEYS } from "../src/services/DatabaseService";
import { formatWatchedChangeTicket } from "../src/utils/format";
import { IgnoreRuleSet } from "../src/utils/ignore";

/**
 * 模块 / 模板检测的核心约束（按需求固定下来）：
 * - 首次基线只入库，绝不推送
 * - 基线没完成前不检测
 * - 基线之后只有版本变化才提醒
 * - 关单 = 双方已同步：推进版本并清空工单状态
 * - 模块与模板各自独立记账，互不影响
 */

interface FakeSnapshot {
  snapshotId: string;
  title: string;
  type: string;
  last_synced_version: string;
  retry_count: number;
  sync_status: string;
  updatedAt: number;
}

function createDb() {
  const snapshots = new Map<string, FakeSnapshot>();
  const config = new Map<string, string>();
  return {
    snapshots,
    config,
    async getSnapshots(ids: string[]) {
      const result = new Map<string, FakeSnapshot>();
      for (const id of ids) {
        const row = snapshots.get(id);
        if (row) result.set(id, row);
      }
      return result;
    },
    async upsertSnapshots(rows: FakeSnapshot[]) {
      for (const row of rows) snapshots.set(row.snapshotId, { ...row });
    },
    async listSnapshotsByType(type: string) {
      return [...snapshots.values()].filter((row) => row.type === type);
    },
    getConfig(key: string, fallback = "") {
      return config.get(key) ?? fallback;
    },
    async setConfig(key: string, value: string) {
      config.set(key, value);
    },
  };
}

function createWiki(input: {
  pages?: Array<{ title: string; revid: string }>;
  fail?: boolean;
}) {
  return {
    async *iteratePagesWithInfo() {
      if (input.fail) throw new Error("network down");
      const pages = input.pages ?? [];
      if (pages.length > 0) {
        yield pages.map((page) => ({
          title: page.title,
          pageid: 0,
          revid: page.revid,
          length: 0,
        }));
      }
    },
  };
}

function setup(input: {
  pages?: Array<{ title: string; revid: string }>;
  fail?: boolean;
  snapshots?: FakeSnapshot[];
  config?: Record<string, string>;
  spec?: typeof MODULE_WATCH | typeof TEMPLATE_WATCH;
}) {
  const db = createDb();
  for (const row of input.snapshots ?? []) db.snapshots.set(row.snapshotId, { ...row });
  for (const [key, value] of Object.entries(input.config ?? {})) {
    db.config.set(key, value);
  }
  const wiki = createWiki(input);
  const watch = new NamespaceWatch(db as any, wiki as any, input.spec ?? MODULE_WATCH);
  const reported: any[] = [];
  watch.setReporter((changes) => {
    reported.push(changes);
  });
  return { db, watch, reported };
}

const MODULE_ID = (title: string) =>
  DatabaseService.snapshotIdOf("module", title);
const TEMPLATE_ID = (title: string) => `template:${title}`;

function candidate(
  id: string,
  revid: string,
  extra: Record<string, unknown> = {},
) {
  return new Map([[id, { revid, ...extra }]]);
}

describe("命名空间检测：首次基线", () => {
  it("只入库、不推送，完成后才写 baseline 标记", async () => {
    const { db, watch, reported } = setup({
      pages: [
        { title: "Module:A", revid: "1" },
        { title: "Module:B", revid: "2" },
      ],
    });

    const result = await watch.ensureBaseline();

    assert.equal(result.ok, true);
    assert.equal(result.seeded, 2);
    assert.equal(reported.length, 0, "首次基线绝不能推工单");
    assert.equal(db.snapshots.size, 2);
    assert.equal(
      db.snapshots.get(MODULE_ID("Module:A"))!.last_synced_version,
      "1",
    );
    assert.ok(db.config.get(SYNC_CONFIG_KEYS.moduleBaselineAt), "必须写入基线完成标记");
  });

  it("已有快照保留原版本（历史记录更可信）", async () => {
    const { db, watch } = setup({
      pages: [{ title: "Module:A", revid: "999" }],
      snapshots: [
        {
          snapshotId: MODULE_ID("Module:A"),
          title: "Module:A",
          type: "module",
          last_synced_version: "100",
          retry_count: 0,
          sync_status: "synced",
          updatedAt: 1,
        },
      ],
    });

    const result = await watch.ensureBaseline();

    assert.equal(result.seeded, 0);
    assert.equal(
      db.snapshots.get(MODULE_ID("Module:A"))!.last_synced_version,
      "100",
      "不能覆盖已有基线",
    );
  });

  it("扫描失败时不写标记，下次可重试", async () => {
    const { db, watch, reported } = setup({ fail: true });

    const result = await watch.ensureBaseline();

    assert.equal(result.ok, false);
    assert.equal(db.config.get(SYNC_CONFIG_KEYS.moduleBaselineAt), undefined);
    assert.equal(reported.length, 0);
  });
});

describe("命名空间检测：基线完成前的检测", () => {
  it("增量与全量都不产生提醒", async () => {
    const { watch, reported } = setup({
      pages: [{ title: "Module:A", revid: "1" }],
    });

    assert.equal(await watch.detect(candidate(MODULE_ID("Module:A"), "2")), 0);
    assert.equal(await watch.detectFull(), 0);
    assert.equal(reported.length, 0, "基线未完成时不允许提醒");
  });
});

describe("命名空间检测：增量比对", () => {
  const ready = { [SYNC_CONFIG_KEYS.moduleBaselineAt]: "2026-12-13T00:00:00Z" };
  const baselineRow = (title: string, version: string): FakeSnapshot => ({
    snapshotId: MODULE_ID(title),
    title,
    type: "module",
    last_synced_version: version,
    retry_count: 0,
    sync_status: "synced",
    updatedAt: 1,
  });

  it("版本变化 → 报一次，待处理行保留旧版本", async () => {
    const { db, watch, reported } = setup({
      config: ready,
      snapshots: [baselineRow("Module:A", "1")],
    });

    const count = await watch.detect(
      candidate(MODULE_ID("Module:A"), "2", {
        user: "Alice",
        comment: "修正",
        timestamp: "2026-12-13T10:20:00Z",
      }),
    );

    assert.equal(count, 1);
    assert.equal(reported.length, 1);
    assert.equal(reported[0][0].kind, "edit");
    assert.equal(reported[0][0].version, "2");
    assert.equal(reported[0][0].previous, "1");

    const row = db.snapshots.get(MODULE_ID("Module:A"))!;
    assert.equal(row.sync_status, "pending");
    assert.equal(row.last_synced_version, "1", "待处理行要保留上次确认版本");
  });

  it("版本相同 → 不报", async () => {
    const { watch, reported } = setup({
      config: ready,
      snapshots: [baselineRow("Module:A", "1")],
    });

    assert.equal(await watch.detect(candidate(MODULE_ID("Module:A"), "1")), 0);
    assert.equal(reported.length, 0);
  });

  it("基线之后新增的条目 → 只补基线，不报", async () => {
    const { db, watch, reported } = setup({ config: ready });

    assert.equal(await watch.detect(candidate(MODULE_ID("Module:New"), "5")), 0);
    assert.equal(reported.length, 0);
    assert.equal(db.snapshots.get(MODULE_ID("Module:New"))!.sync_status, "synced");
  });

  it("删除事件 → 报 deleted，且不重复报", async () => {
    const { db, watch, reported } = setup({
      config: ready,
      snapshots: [baselineRow("Module:A", "1")],
    });

    await watch.detect(candidate(MODULE_ID("Module:A"), "", { deleted: true }));
    assert.equal(reported.length, 1);
    assert.equal(reported[0][0].kind, "deleted");
    assert.equal(db.snapshots.get(MODULE_ID("Module:A"))!.sync_status, "pending");

    await watch.detect(candidate(MODULE_ID("Module:A"), "", { deleted: true }));
    assert.equal(reported.length, 1, "同一删除事件不应反复推送");
  });
});

describe("命名空间检测：全量兜底", () => {
  const ready = { [SYNC_CONFIG_KEYS.moduleBaselineAt]: "2026-12-13T00:00:00Z" };

  it("发现源站已没有的条目", async () => {
    const { db, watch, reported } = setup({
      config: ready,
      pages: [{ title: "Module:A", revid: "1" }],
      snapshots: [
        {
          snapshotId: MODULE_ID("Module:A"),
          title: "Module:A",
          type: "module",
          last_synced_version: "1",
          retry_count: 0,
          sync_status: "synced",
          updatedAt: 1,
        },
        {
          snapshotId: MODULE_ID("Module:Gone"),
          title: "Module:Gone",
          type: "module",
          last_synced_version: "7",
          retry_count: 0,
          sync_status: "synced",
          updatedAt: 1,
        },
      ],
    });

    const count = await watch.detectFull();

    assert.equal(count, 1);
    assert.equal(reported[0][0].title, "Module:Gone");
    assert.equal(reported[0][0].kind, "deleted");
    assert.equal(db.snapshots.get(MODULE_ID("Module:Gone"))!.sync_status, "pending");
  });
});

describe("命名空间检测：模板与模块互不干扰", () => {
  it("模板用自己的基线键、快照前缀与工单状态", async () => {
    const { db, watch, reported } = setup({
      spec: TEMPLATE_WATCH,
      config: {
        [SYNC_CONFIG_KEYS.templateBaselineAt]: "2026-12-13T00:00:00Z",
      },
      snapshots: [
        {
          snapshotId: TEMPLATE_ID("Template:Infobox"),
          title: "Template:Infobox",
          type: "template",
          last_synced_version: "10",
          retry_count: 0,
          sync_status: "synced",
          updatedAt: 1,
        },
      ],
    });

    // 模块的基线键不应让模板被视为已就绪
    assert.equal(watch.isBaselineReady(), true);

    const count = await watch.detect(
      candidate(TEMPLATE_ID("Template:Infobox"), "11"),
    );
    assert.equal(count, 1);
    assert.equal(reported[0][0].title, "Template:Infobox");
    assert.equal(
      db.snapshots.get(TEMPLATE_ID("Template:Infobox"))!.sync_status,
      "pending",
    );

    await watch.saveTicketState({
      ticketId: 7,
      reported: { "Template:Infobox": "11" },
    });
    assert.equal(db.config.get(SYNC_CONFIG_KEYS.templateTicketId), "7");
    assert.equal(
      db.config.get(SYNC_CONFIG_KEYS.moduleTicketId),
      undefined,
      "模板工单不能写到模块的键上",
    );
  });

  it("收集候选时会带正确的类型前缀", () => {
    const moduleMap = new Map<string, any>();
    const templateMap = new Map<string, any>();
    collectWatchedCandidate(
      moduleMap,
      { title: "Module:A", type: "edit", revid: 3 },
      "module",
    );
    collectWatchedCandidate(
      templateMap,
      { title: "Template:A", type: "edit", revid: 4 },
      "template",
    );

    assert.deepEqual([...moduleMap.keys()], ["module:Module:A"]);
    assert.deepEqual([...templateMap.keys()], ["template:Template:A"]);
  });
});

describe("命名空间检测：忽略规则", () => {
  const ready = { [SYNC_CONFIG_KEYS.moduleBaselineAt]: "2026-12-13T00:00:00Z" };
  const baselineRow = (title: string, version: string): FakeSnapshot => ({
    snapshotId: MODULE_ID(title),
    title,
    type: "module",
    last_synced_version: version,
    retry_count: 0,
    sync_status: "synced",
    updatedAt: 1,
  });

  it("被忽略的条目变更不提醒，版本直接推进", async () => {
    const { db, watch, reported } = setup({
      config: ready,
      snapshots: [baselineRow("Module:A", "1")],
    });
    (db as any).loadIgnoreRuleSet = async () =>
      new IgnoreRuleSet([{ type: "module", name: "Module:A" }]);

    const count = await watch.detect(candidate(MODULE_ID("Module:A"), "2"));

    assert.equal(count, 0);
    assert.equal(reported.length, 0, "命中忽略规则后不应再提醒");
    const row = db.snapshots.get(MODULE_ID("Module:A"))!;
    assert.equal(row.sync_status, "synced");
    assert.equal(row.last_synced_version, "2", "版本直接记为已确认");
  });

  it("忽略规则按类型生效：模板规则不影响模块", async () => {
    const { db, watch, reported } = setup({
      config: ready,
      snapshots: [baselineRow("Module:A", "1")],
    });
    (db as any).loadIgnoreRuleSet = async () =>
      new IgnoreRuleSet([{ type: "template", name: "Module:A" }]);

    const count = await watch.detect(candidate(MODULE_ID("Module:A"), "2"));

    assert.equal(count, 1);
    assert.equal(reported.length, 1);
  });
});

describe("工单确认（关单）", () => {
  it("推进到上报版本并清空工单状态", async () => {
    const title = "Module:A";
    const { db, watch } = setup({
      config: {
        [SYNC_CONFIG_KEYS.moduleBaselineAt]: "2026-12-13T00:00:00Z",
        [SYNC_CONFIG_KEYS.moduleTicketId]: "42",
        [SYNC_CONFIG_KEYS.moduleReportedChanges]: JSON.stringify({ [title]: "2" }),
      },
      snapshots: [
        {
          snapshotId: MODULE_ID(title),
          title,
          type: "module",
          last_synced_version: "1",
          retry_count: 0,
          sync_status: "pending",
          updatedAt: 1,
        },
      ],
    });

    const count = await watch.acknowledge(42);

    assert.equal(count, 1);
    const row = db.snapshots.get(MODULE_ID(title))!;
    assert.equal(row.last_synced_version, "2");
    assert.equal(row.sync_status, "synced");
    assert.equal(db.config.get(SYNC_CONFIG_KEYS.moduleTicketId), "");
    assert.equal(db.config.get(SYNC_CONFIG_KEYS.moduleReportedChanges), "");
  });

  it("不是本类工单的关单不做任何事", async () => {
    const { db, watch } = setup({
      config: {
        [SYNC_CONFIG_KEYS.moduleTicketId]: "42",
        [SYNC_CONFIG_KEYS.moduleReportedChanges]: JSON.stringify({ "Module:A": "2" }),
      },
    });

    assert.equal(await watch.acknowledge(7), 0);
    assert.equal(db.config.get(SYNC_CONFIG_KEYS.moduleTicketId), "42");
  });
});

describe("变更文案", () => {
  const change = (overrides: Record<string, unknown> = {}) => ({
    title: "Module:Foo",
    version: "12345",
    previous: "12222",
    kind: "edit" as const,
    ...overrides,
  });

  it("包含版本对比、处理方式和关单口径", () => {
    const text = formatWatchedChangeTicket({
      label: "模块",
      changes: [
        change({ user: "Alice", comment: "修正排序", timestamp: "2026-12-13T02:20:00Z" }),
      ],
    });

    assert.ok(text.includes("源站有 1 个模块发生变化"));
    assert.ok(text.includes("1. Module:Foo"));
    assert.ok(text.includes("版本 12345（上次 12222）"));
    assert.ok(text.includes("编辑：Alice"));
    assert.ok(text.includes("摘要：修正排序"));
    assert.ok(text.includes("sync.module <模块名>"));
    assert.ok(text.includes("关单即视为源站与镜像站已经同步"));
  });

  it("模板文案使用 sync.template", () => {
    const text = formatWatchedChangeTicket({
      label: "模板",
      changes: [change({ title: "Template:Foo" })],
    });

    assert.ok(text.includes("源站有 1 个模板发生变化"));
    assert.ok(text.includes("sync.template <模板名>"));
    assert.ok(!text.includes("sync.module"));
  });

  it("超出上限时折叠并显示剩余数量", () => {
    const changes = Array.from({ length: 5 }, (_, i) =>
      change({ title: `Module:M${i}` }),
    );
    const text = formatWatchedChangeTicket({ label: "模块", changes, limit: 2 });

    assert.ok(text.includes("1. Module:M0"));
    assert.ok(text.includes("2. Module:M1"));
    assert.ok(!text.includes("3. Module:M2"));
    assert.ok(text.includes("另有 3 个模块未列出"));
  });

  it("删除条目给出单独说明", () => {
    const text = formatWatchedChangeTicket({
      label: "模块",
      changes: [change({ title: "Module:Gone", version: "", kind: "deleted" })],
    });
    assert.ok(text.includes("已从源站删除"));
    assert.ok(!text.includes("版本 （上次"));
  });
});
