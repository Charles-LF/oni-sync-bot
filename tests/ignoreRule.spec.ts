import assert from "node:assert/strict";
import {
  classifySyncResult,
  decideIgnore,
  DuplicateIgnoreRuleError,
  EmptyIgnoreNameError,
  IgnoreRuleNotFoundError,
  IgnoreRuleSet,
  InvalidIgnoreTypeError,
} from "../src/utils/ignore";
import { DatabaseService } from "../src/services/DatabaseService";

/** 只实现忽略规则用到的能力：等值查询、create、remove */
class FakeIgnoreDb {
  rows: any[] = [];
  private nextId = 1;

  async get(table: string, query: any = {}, cursor?: any): Promise<any[]> {
    if (table !== "sync_ignore") return [];
    let rows = this.rows.filter((row) =>
      Object.entries(query).every(([key, value]) => row[key] === value),
    );
    if (cursor?.sort?.createdAt === "desc") {
      rows = [...rows].sort((a, b) => b.createdAt - a.createdAt);
    }
    return rows.map((row) => ({ ...row }));
  }

  async create(_table: string, data: any): Promise<any> {
    const row = { id: this.nextId++, ...data };
    this.rows.push(row);
    return { ...row };
  }

  async upsert(): Promise<unknown> {
    return {};
  }

  async remove(_table: string, query: any = {}): Promise<{ removed: number }> {
    const before = this.rows.length;
    this.rows = this.rows.filter(
      (row) =>
        !Object.entries(query).every(([key, value]) => row[key] === value),
    );
    return { removed: before - this.rows.length };
  }
}

function createService(): { service: DatabaseService; db: FakeIgnoreDb } {
  const db = new FakeIgnoreDb();
  const service = new DatabaseService({ database: db } as any);
  return { service, db };
}

describe("utils/ignore 匹配规则", () => {
  it("大小写、下划线、首尾空白都不影响命中", () => {
    const rules = new IgnoreRuleSet([
      { type: "page", name: "  MediaWiki:Common_CSS " },
    ]);
    assert.ok(rules.match("page", "mediawiki:common css"));
    assert.ok(rules.match("page", "MediaWiki:Common_CSS"));
    assert.equal(rules.match("page", "MediaWiki:Common.js"), undefined);
  });

  it("图片规则忽略 File: / 文件: 前缀", () => {
    const rules = new IgnoreRuleSet([{ type: "image", name: "File:Foo.png" }]);
    assert.ok(rules.match("image", "Foo.png"));
    assert.ok(rules.match("image", "文件:Foo.png"));
    assert.equal(rules.match("image", "Bar.png"), undefined);
  });

  it("模块规则忽略 Module: 前缀", () => {
    const rules = new IgnoreRuleSet([{ type: "module", name: "Module:Mod:Foo" }]);
    assert.ok(rules.match("module", "Mod:Foo"));
  });

  it("支持 * 通配，且不跨类型误伤", () => {
    const rules = new IgnoreRuleSet([
      { type: "image", name: "File:Icon_*", reason: "图标批量忽略" },
      { type: "page", name: "沙盒*" },
    ]);
    assert.ok(rules.match("image", "File:Icon Building.png"));
    assert.equal(rules.match("image", "Logo.png"), undefined);
    assert.ok(rules.match("page", "沙盒/测试"));
    assert.equal(rules.match("module", "沙盒/测试"), undefined);
  });

  it("返回原始规则（便于展示原因与原始写法）", () => {
    const rules = new IgnoreRuleSet([
      { type: "page", name: "教程", reason: "原站教程页不同步" },
    ]);
    const hit = rules.match("page", "教程");
    assert.equal(hit?.name, "教程");
    assert.equal(hit?.reason, "原站教程页不同步");
  });
});

describe("utils/ignore 判定语义", () => {
  it("成功 + no_change / ignored 归为跳过，失败归为 failed", () => {
    assert.equal(
      classifySyncResult({ success: true, reason: "synced" }).action,
      "synced",
    );
    assert.equal(
      classifySyncResult({ success: true, reason: "no_change" }).action,
      "skipped",
    );
    assert.equal(
      classifySyncResult({ success: true, reason: "ignored" }).action,
      "skipped",
    );
    const failed = classifySyncResult({ success: false, reason: "boom" });
    assert.equal(failed.action, "failed");
    assert.equal(failed.message, "boom");
  });

  it("数据库规则优先，内置名单兜底", () => {
    const rules = new IgnoreRuleSet([{ type: "page", name: "教程" }]);
    assert.equal(decideIgnore(rules, "page", "教程", true).rule?.name, "教程");
    assert.ok(
      decideIgnore(rules, "page", "首页", true).message.includes("内置"),
    );
    assert.equal(decideIgnore(rules, "page", "电解器", false).ignored, false);
  });
});

describe("DatabaseService 忽略规则 CRUD", () => {
  it("添加后归一化查重：File:Foo.png 与 Foo.png 视为同一条", async () => {
    const { service } = createService();
    await service.addIgnoreRule({
      type: "image",
      name: "File:Foo.png",
      reason: "占位图",
    });

    await assert.rejects(
      () => service.addIgnoreRule({ type: "image", name: "foo.PNG" }),
      DuplicateIgnoreRuleError,
    );
    assert.equal((await service.listIgnoreRules()).length, 1);
  });

  it("非法类型与空名称都会被拒绝", async () => {
    const { service } = createService();
    await assert.rejects(
      () => service.addIgnoreRule({ type: "unknown", name: "x" }),
      InvalidIgnoreTypeError,
    );
    await assert.rejects(
      () => service.addIgnoreRule({ type: "page", name: "   " }),
      EmptyIgnoreNameError,
    );
  });

  it("删除不存在的规则会报错，删除命中后列表为空", async () => {
    const { service } = createService();
    await service.addIgnoreRule({ type: "page", name: "教程" });

    await service.removeIgnoreRule({ type: "page", name: "教程" });
    assert.equal((await service.listIgnoreRules()).length, 0);
    await assert.rejects(
      () => service.removeIgnoreRule({ type: "page", name: "教程" }),
      IgnoreRuleNotFoundError,
    );
  });
});
