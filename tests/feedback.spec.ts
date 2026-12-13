import assert from "node:assert/strict";
import { DatabaseService } from "../src/services/DatabaseService";

/** 只实现工单用到的能力：create / get / set / 排序分页（支持 feedbacks 与 discussion） */
class FakeFeedbackDb {
  private readonly seq = new Map<string, number>();
  readonly tables = new Map<string, any[]>([
    ["feedbacks", []],
    ["feedback_comments", []],
  ]);

  private rowsOf(table: string): any[] {
    if (!this.tables.has(table)) this.tables.set(table, []);
    return this.tables.get(table)!;
  }

  async create(table: string, data: any): Promise<any> {
    const rows = this.rowsOf(table);
    const next = (this.seq.get(table) ?? 0) + 1;
    this.seq.set(table, next);
    const row = { id: next, ...data };
    rows.push(row);
    return { ...row };
  }

  async get(table: string, query: any = {}, cursor?: any): Promise<any[]> {
    let rows = this.rowsOf(table).filter((row) =>
      Object.entries(query ?? {}).every(([key, value]) => row[key] === value),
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
    for (const row of this.rowsOf(table)) {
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

const feedbackRows = (db: FakeFeedbackDb) => db.tables.get("feedbacks")!;
const commentRows = (db: FakeFeedbackDb) =>
  db.tables.get("feedback_comments")!;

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
    assert.equal(second.userName, "", "未传昵称时写空串，展示层再回落");
    assert.equal(first.content, "页面数据不对", "首尾空白应被裁掉");
    assert.equal(first.status, "pending");
    assert.equal(first.repliedAt, 0);
    assert.equal(first.closedAt, 0);
    assert.ok(first.createdAt > 0);
  });

  it("内容为空时拒绝写入", async () => {
    const { service } = createService();
    await assert.rejects(
      () => service.createFeedback({ userId: "u", channelId: "c", content: "   " }),
      /不能为空/,
    );
  });

  it("按状态筛选并给出三侧总数", async () => {
    const { service } = createService();
    await service.createFeedback({ userId: "u1", channelId: "c1", content: "A" });
    const second = await service.createFeedback({ userId: "u2", channelId: "c2", content: "B" });
    const third = await service.createFeedback({ userId: "u3", channelId: "c3", content: "C" });
    await service.replyFeedback(second.id, "已修好", "admin");
    await service.closeFeedback(third.id, "admin", "重复反馈");

    const pending = await service.listFeedbacks({ status: "pending" });
    assert.equal(pending.total, 1);
    assert.equal(pending.pendingTotal, 1);
    assert.equal(pending.repliedTotal, 1);
    assert.equal(pending.closedTotal, 1);
    assert.deepEqual(pending.entries.map((row) => row.content), ["A"]);

    const replied = await service.listFeedbacks({ status: "replied" });
    assert.equal(replied.entries[0].replyContent, "已修好");

    const closed = await service.listFeedbacks({ status: "closed" });
    assert.equal(closed.entries[0].content, "C");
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

  it("回复写入讨论区，可多次回复；关单后拒绝继续回复", async () => {
    const { service, db } = createService();
    const row = await service.createFeedback({ userId: "u", channelId: "c", content: "问题" });

    const replied = await service.replyFeedback(row.id, " 已经修了 ", "admin-1");
    assert.equal(replied.status, "replied");
    assert.equal(replied.replyContent, "已经修了");
    assert.equal(replied.repliedBy, "admin-1");
    assert.ok(replied.repliedAt > 0);

    const again = await service.replyFeedback(row.id, "补充说明", "admin-2");
    assert.equal(again.replyContent, "补充说明", "最新回复覆盖 replyContent");

    const comments = await service.listFeedbackComments(row.id);
    assert.deepEqual(
      comments.map((item) => [item.role, item.content]),
      [
        ["admin", "已经修了"],
        ["admin", "补充说明"],
      ],
      "讨论区保留全部回复，工单仍是未关闭状态",
    );

    await service.closeFeedback(row.id, "admin-1", "已解决");
    await assert.rejects(() => service.replyFeedback(row.id, "再来一次", "admin-1"), /已关闭/);
    assert.equal(commentRows(db).length, 3, "关单会写一条系统记录");
  });

  it("提交者可以补充内容，关单后拒绝", async () => {
    const { service } = createService();
    const row = await service.createFeedback({ userId: "u1", channelId: "c", content: "问题" });

    const comment = await service.addFeedbackComment(row.id, {
      userId: "u1",
      userName: "缺氧老玩家",
      role: "user",
      content: "再补一张图",
    });
    assert.equal(comment.role, "user");
    assert.equal((await service.getFeedback(row.id))!.status, "pending", "用户补充不改状态");

    await service.closeFeedback(row.id, "admin", "已处理");
    await assert.rejects(
      () =>
        service.addFeedbackComment(row.id, {
          userId: "u1",
          role: "user",
          content: "还有问题",
        }),
      /已关闭/,
    );
  });

  it("关单记录关单人 / 时间 / 理由，重复关单被拒绝", async () => {
    const { service } = createService();
    const row = await service.createFeedback({ userId: "u", channelId: "c", content: "问题" });

    const closed = await service.closeFeedback(row.id, "Charles", "  已解决  ");
    assert.equal(closed.status, "closed");
    assert.equal(closed.closedBy, "Charles");
    assert.equal(closed.closeReason, "已解决");
    assert.ok(closed.closedAt > 0);

    await assert.rejects(() => service.closeFeedback(row.id, "Charles", "再关一次"), /已经关闭/);
    await assert.rejects(() => service.closeFeedback(999, "Charles"), /不存在/);
  });

  it("关单理由必填：空理由会被拒绝且不改变工单状态", async () => {
    const { service } = createService();
    const row = await service.createFeedback({ userId: "u", channelId: "c", content: "问题" });

    await assert.rejects(() => service.closeFeedback(row.id, "admin", "   "), /理由不能为空/);
    const still = await service.getFeedback(row.id);
    assert.equal(still?.status, "pending", "关单失败时不得落库");
  });

  it("未关闭列表按提交时间正序，且排除已关闭工单", async () => {
    const { service, db } = createService();
    await service.createFeedback({ userId: "u1", channelId: "c", content: "A" });
    await service.createFeedback({ userId: "u2", channelId: "c", content: "B" });
    const closedRow = await service.createFeedback({ userId: "u3", channelId: "c", content: "C" });
    // 打乱时间，验证按时间排序而不是插入顺序
    feedbackRows(db)[0].createdAt = 3000;
    feedbackRows(db)[1].createdAt = 1000;
    feedbackRows(db)[2].createdAt = 2000;
    await service.closeFeedback(closedRow.id, "admin", "已处理");

    const list = await service.listOpenFeedbacks(10);
    assert.deepEqual(list.map((row) => row.content), ["B", "A"]);
    assert.ok(list.every((row) => row.status !== "closed"));
  });

  it("每日摘要统计未关闭 / 待回复 / 近 24 小时新增，并排除已关闭工单", async () => {
    const { service, db } = createService();
    const old = await service.createFeedback({ userId: "u1", channelId: "c", content: "旧" });
    const fresh = await service.createFeedback({ userId: "u2", channelId: "c", content: "新" });
    const replied = await service.createFeedback({ userId: "u3", channelId: "c", content: "已回" });
    const closed = await service.createFeedback({ userId: "u4", channelId: "c", content: "关掉" });
    await service.replyFeedback(replied.id, "收到", "admin");
    await service.closeFeedback(closed.id, "admin", "已处理");

    const now = Date.now();
    feedbackRows(db).find((row) => row.id === old.id)!.createdAt = now - 48 * 3600_000;
    feedbackRows(db).find((row) => row.id === fresh.id)!.createdAt = now - 3600_000;
    feedbackRows(db).find((row) => row.id === replied.id)!.createdAt = now - 7200_000;

    const digest = await service.feedbackDigest(now - 24 * 3600_000, 20);
    assert.equal(digest.openTotal, 3);
    assert.equal(digest.pendingTotal, 2);
    assert.equal(digest.recentTotal, 2);
    assert.deepEqual(
      digest.entries.map((row) => row.content),
      ["旧", "已回", "新"],
      "按提交时间正序且不含已关闭",
    );
  });
});
