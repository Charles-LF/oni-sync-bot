import assert from "node:assert/strict";
import { DatabaseService } from "../src/services/DatabaseService";

/** 只实现工单用到的能力：create / get / set / 排序分页 */
class FakeFeedbackDb {
  private nextId = 1;
  rows: any[] = [];

  async create(table: string, data: any): Promise<any> {
    assert.equal(table, "feedbacks");
    const row = { id: this.nextId++, ...data };
    this.rows.push(row);
    return { ...row };
  }

  async get(table: string, query: any = {}, cursor?: any): Promise<any[]> {
    assert.equal(table, "feedbacks");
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
        rows = [...rows].sort((a, b) => (a[sortKey] - b[sortKey]) * dir);
      }
      const offset = cursor.offset ?? 0;
      const limit = cursor.limit ?? rows.length;
      rows = rows.slice(offset, offset + limit);
    }
    return rows.map((row) => ({ ...row }));
  }

  async set(table: string, query: any, patch: any): Promise<void> {
    assert.equal(table, "feedbacks");
    for (const row of this.rows) {
      if (Object.entries(query).every(([key, value]) => row[key] === value)) {
        Object.assign(row, patch);
      }
    }
  }
}

function createService() {
  const db = new FakeFeedbackDb();
  return { db, service: new DatabaseService({ database: db } as any) };
}

describe("反馈工单：数据库层", () => {
  it("新建工单自动分配自增号，状态为 pending", async () => {
    const { service } = createService();

    const first = await service.createFeedback({
      userId: "10001",
      userName: "缺氧老玩家",
      channelId: "group:abc",
      platform: "qq",
      content: "  页面数据不对  ",
    });
    const second = await service.createFeedback({
      userId: "10002",
      channelId: "group:def",
      content: "希望能加个功能",
    });

    assert.equal(first.id, 1);
    assert.equal(second.id, 2);
    assert.equal(first.userName, "缺氧老玩家");
    assert.equal(second.userName, "", "未传昵称时写空串，展示层再回落到 userId");
    assert.equal(first.content, "页面数据不对", "首尾空白应被裁掉");
    assert.equal(first.status, "pending");
    assert.equal(first.repliedAt, 0);
    assert.ok(first.createdAt > 0);
  });

  it("内容为空时拒绝写入", async () => {
    const { service } = createService();
    await assert.rejects(() => service.createFeedback({ userId: "u", channelId: "c", content: "   " }), /不能为空/);
  });

  it("按状态筛选并给出两侧总数", async () => {
    const { service } = createService();
    await service.createFeedback({ userId: "u1", channelId: "c1", content: "A" });
    const second = await service.createFeedback({ userId: "u2", channelId: "c2", content: "B" });
    await service.replyFeedback(second.id, "已修好", "admin");

    const pending = await service.listFeedbacks({ status: "pending" });
    assert.equal(pending.total, 1);
    assert.equal(pending.pendingTotal, 1);
    assert.equal(pending.repliedTotal, 1);
    assert.deepEqual(pending.entries.map((row) => row.content), ["A"]);

    const replied = await service.listFeedbacks({ status: "replied" });
    assert.equal(replied.entries[0].replyContent, "已修好");
  });

  it("关键词可搜内容 / 昵称 / QQ / 群号（不区分大小写）", async () => {
    const { service } = createService();
    await service.createFeedback({ userId: "10001", userName: "液冷大师", channelId: "group:ABC", content: "液冷机耗电" });
    await service.createFeedback({ userId: "20002", channelId: "group:x", content: "oxygen" });

    assert.equal((await service.listFeedbacks({ keyword: "液冷" })).total, 1);
    assert.equal((await service.listFeedbacks({ keyword: "液冷大师" })).total, 1);
    assert.equal((await service.listFeedbacks({ keyword: "abc" })).total, 1);
    assert.equal((await service.listFeedbacks({ keyword: "oxygen" })).total, 1);
  });

  it("回复后状态变 replied，重复回复会被拒绝（防重复推送）", async () => {
    const { service } = createService();
    const row = await service.createFeedback({ userId: "u", channelId: "c", content: "问题" });

    const replied = await service.replyFeedback(row.id, " 已经修了 ", "admin-1");
    assert.equal(replied.status, "replied");
    assert.equal(replied.replyContent, "已经修了");
    assert.equal(replied.repliedBy, "admin-1");
    assert.ok(replied.repliedAt > 0);

    await assert.rejects(() => service.replyFeedback(row.id, "再来一次", "admin-1"), /已经回复/);
    await assert.rejects(() => service.replyFeedback(999, "不存在的工单", "admin"), /不存在/);
  });

  it("待处理列表只返回 pending，且按提交时间正序", async () => {
    const { service, db } = createService();
    const a = await service.createFeedback({ userId: "u1", channelId: "c", content: "A" });
    const b = await service.createFeedback({ userId: "u2", channelId: "c", content: "B" });
    const c = await service.createFeedback({ userId: "u3", channelId: "c", content: "C" });
    // 打乱时间，验证按时间排序而不是插入顺序
    db.rows[0].createdAt = 3000;
    db.rows[1].createdAt = 1000;
    db.rows[2].createdAt = 2000;

    const list = await service.listPendingFeedbacks(10);
    assert.deepEqual(list.map((row) => row.content), ["B", "C", "A"]);
    assert.ok(list.every((row) => row.status === "pending"));
    assert.deepEqual([a.id, b.id, c.id], [1, 2, 3]);
  });
});
