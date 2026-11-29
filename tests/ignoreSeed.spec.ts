import assert from "node:assert/strict";
import {
  DEFAULT_IGNORE_RULES,
  IGNORE_SEED_VERSION,
} from "../src/utils/ignore";
import { DatabaseService } from "../src/services/DatabaseService";

/** 只实现补种用到的能力：等值查询、create、upsert、remove */
class FakeSeedDb {
  readonly tables = new Map<string, any[]>();
  private nextId = 1;

  private rows(table: string): any[] {
    if (!this.tables.has(table)) this.tables.set(table, []);
    return this.tables.get(table)!;
  }

  async get(table: string, query: any = {}): Promise<any[]> {
    return this.rows(table)
      .filter((row) =>
        Object.entries(query).every(([key, value]) => row[key] === value),
      )
      .map((row) => ({ ...row }));
  }

  async create(table: string, data: any): Promise<any> {
    const row = { id: this.nextId++, ...data };
    this.rows(table).push(row);
    return { ...row };
  }

  async upsert(table: string, data: any): Promise<unknown> {
    const key = table === "sync_config" ? "key" : "id";
    for (const row of Array.isArray(data) ? data : [data]) {
      const rows = this.rows(table);
      const index = rows.findIndex((item) => item[key] === row[key]);
      if (index >= 0) rows[index] = { ...rows[index], ...row };
      else rows.push({ ...row });
    }
    return { inserted: 1 };
  }

  async remove(table: string, query: any = {}): Promise<{ removed: number }> {
    const rows = this.rows(table);
    const kept = rows.filter(
      (row) =>
        !Object.entries(query).every(([key, value]) => row[key] === value),
    );
    const removed = rows.length - kept.length;
    this.tables.set(table, kept);
    return { removed };
  }
}

function createService() {
  const db = new FakeSeedDb();
  const service = new DatabaseService({ database: db } as any);
  return { db, service };
}

describe("DatabaseService 内置忽略规则补种", () => {
  it("首次补种写入全部内置规则并记录版本", async () => {
    const { db, service } = createService();
    const inserted = await service.seedIgnoreDefaults();

    assert.equal(inserted, DEFAULT_IGNORE_RULES.length);
    assert.equal((await service.listIgnoreRules()).length, DEFAULT_IGNORE_RULES.length);
    assert.equal(
      (db.tables.get("sync_config") ?? [])[0]?.value,
      IGNORE_SEED_VERSION,
    );
  });

  it("同版本重启不重复补种", async () => {
    const { service } = createService();
    await service.seedIgnoreDefaults();
    const second = await service.seedIgnoreDefaults();

    assert.equal(second, 0);
    assert.equal((await service.listIgnoreRules()).length, DEFAULT_IGNORE_RULES.length);
  });

  it("管理员删掉的规则不会被同版本启动硬塞回来", async () => {
    const { service } = createService();
    await service.seedIgnoreDefaults();
    await service.removeIgnoreRule({ type: "image", name: "Favicon.ico" });

    const again = await service.seedIgnoreDefaults();
    assert.equal(again, 0);
    assert.equal(
      (await service.listIgnoreRules()).some((rule) => rule.name === "Favicon.ico"),
      false,
    );
  });

  it("版本变化时补齐缺失规则，但不会重复插入已有规则", async () => {
    const { service } = createService();
    await service.seedIgnoreDefaults("old-version", [DEFAULT_IGNORE_RULES[0]]);

    const inserted = await service.seedIgnoreDefaults("new-version");
    assert.equal(inserted, DEFAULT_IGNORE_RULES.length - 1);
    assert.equal((await service.listIgnoreRules()).length, DEFAULT_IGNORE_RULES.length);
  });
});
