import assert from "node:assert/strict";
import { DatabaseService } from "../src/services/DatabaseService";
import { SyncService } from "../src/services/SyncService";
import { TtlCache } from "../src/utils/cache";
import {
  formatFeedbackClosed,
  formatFeedbackReply,
  formatFeedbackTicket,
} from "../src/utils/format";

const ctx = { setTimeout: () => () => {}, on: () => () => {} } as any;

/** 只实现排行榜用到的能力：create（自增 id）、get（等值 / $gt 过滤 + 字段裁剪）、remove */
class FakeStatsDb {
  private nextId = 1;
  constructor(
    private readonly tables: Record<string, any[]> = {},
  ) {}

  async create(table: string, data: any): Promise<any> {
    const row = { id: this.nextId++, ...data };
    (this.tables[table] ||= []).push(row);
    return { ...row };
  }

  async get(table: string, query: any = {}, cursor?: any): Promise<any[]> {
    let rows = [...(this.tables[table] ?? [])];
    for (const [key, value] of Object.entries(query)) {
      rows = rows.filter((row) => {
        if (value && typeof value === "object" && "$gt" in (value as any)) {
          return row[key] > (value as any).$gt;
        }
        return row[key] === value;
      });
    }
    if (Array.isArray(cursor)) {
      return rows.map((row) =>
        Object.fromEntries(cursor.map((field: string) => [field, row[field]])),
      );
    }
    return rows.map((row) => ({ ...row }));
  }

  async remove(table: string, query: any = {}): Promise<{ removed: number }> {
    const rows = this.tables[table] ?? [];
    const keep = rows.filter((row) => {
      const target = query.id;
      if (target && typeof target === "object" && "$in" in target) {
        return !(target.$in as number[]).includes(row.id);
      }
      return true;
    });
    const removed = rows.length - keep.length;
    this.tables[table] = keep;
    return { removed };
  }

  rows(table: string): any[] {
    return (this.tables[table] ||= []);
  }
}

const DAY = 24 * 3600 * 1000;

describe("Wiki 数据看板：关键字排行", () => {
  it("按归一化关键字聚合、降序排列，并忽略窗口外的旧记录", async () => {
    const db = new FakeStatsDb();
    const service = new DatabaseService({ database: db } as any);
    const now = Date.now();

    await service.logQuery({ keyword: "电解器", userId: "u1", platform: "qq" });
    await service.logQuery({ keyword: "电解器", userId: "u2", platform: "qq" });
    await service.logQuery({ keyword: "氧气" });
    await service.logQuery({ keyword: "  " }); // 空关键字不记录

    // 塞一条 60 天前的旧记录
    db.rows("query_logs").push({
      id: 999,
      keyword: "旧词",
      normalized: "旧词",
      userId: "",
      platform: "",
      createdAt: now - 60 * DAY,
    });

    const rank = await service.keywordRank({ days: 30, limit: 10 });

    assert.equal(rank.length, 2);
    assert.deepEqual(rank[0], { keyword: "电解器", count: 2 });
    assert.deepEqual(rank[1], { keyword: "氧气", count: 1 });
    assert.equal(db.rows("query_logs").length, 4, "关键字为空时不应写库");
  });

  it("limit 与 days 会被夹紧，避免前端传奇怪的值", async () => {
    const db = new FakeStatsDb();
    const service = new DatabaseService({ database: db } as any);
    for (let i = 0; i < 3; i++) {
      await service.logQuery({ keyword: `词${i}` });
    }

    const limited = await service.keywordRank({ days: -5, limit: 0 });
    assert.equal(limited.length, 3, "limit 非法时回落到 50");

    const huge = await service.keywordRank({ days: 9999, limit: 9999 });
    assert.equal(huge.length, 3);
  });
});

describe("Wiki 数据看板：编辑排行", () => {
  function logRow(user: string, sizeDiff: number, daysAgo: number, revid = "1") {
    return {
      id: `${user}-${daysAgo}-${revid}-${sizeDiff}`,
      title: "T",
      user,
      timestamp: new Date(Date.now() - daysAgo * DAY).toISOString(),
      comment: "",
      sizeDiff,
      diffHtml: "",
      revid,
      parentid: "0",
      ns: 0,
    };
  }

  it("按用户统计次数与字节，跳过 log 事件与过期记录", async () => {
    const db = new FakeStatsDb({
      sync_logs: [
        logRow("Alice", 100, 1),
        logRow("Alice", -20, 2),
        logRow("Bob", 30, 3),
        logRow("Bob", 0, 40), // 超窗口
        logRow("Bob", 999, 1, ""), // log 事件：无 revid
      ],
    });
    const service = new DatabaseService({ database: db } as any);

    const rank = await service.editorRank({ days: 30, limit: 10 });

    assert.equal(rank.length, 2);
    assert.deepEqual(rank[0], { user: "Alice", edits: 2, bytes: 80 });
    assert.deepEqual(rank[1], { user: "Bob", edits: 1, bytes: 30 });
  });

  it("次数相同时按累计字节降序", async () => {
    const db = new FakeStatsDb({
      sync_logs: [logRow("A", 10, 1), logRow("B", 500, 1)],
    });
    const service = new DatabaseService({ database: db } as any);

    const rank = await service.editorRank({ days: 30, limit: 10 });
    assert.deepEqual(
      rank.map((row) => row.user),
      ["B", "A"],
    );
  });
});

describe("查询日志裁剪", () => {
  it("超出保留量时只裁掉最旧的记录", async () => {
    const db = new FakeStatsDb();
    const service = new DatabaseService({ database: db } as any);
    const base = Date.now() - 10 * DAY;
    for (let i = 0; i < 10; i++) {
      db.rows("query_logs").push({
        id: i + 1,
        keyword: `词${i}`,
        normalized: `词${i}`,
        userId: "",
        platform: "",
        createdAt: base + i * 1000,
      });
    }

    const removed = await service.trimQueryLogs(4);
    assert.equal(removed, 6);
    assert.deepEqual(
      db.rows("query_logs").map((row) => row.keyword),
      ["词6", "词7", "词8", "词9"],
    );
    assert.equal(await service.countQueryLogs(), 4);
  });
});

describe("工单回复直发队列", () => {
  function createService(sender: (channelId: string, payload: any) => Promise<unknown>) {
    const service = new SyncService(
      ctx,
      { syncCron: "15 * * * *", notifyGroupIds: ["group:1"] } as any,
      {} as any,
      {} as any,
    );
    service.setNotificationSender(sender);
    return service;
  }

  it("回复走安全队列，文案是 markdown 且用官方 at 标签", async () => {
    const sent: any[] = [];
    const service = createService(async (channelId, payload) => {
      sent.push({ channelId, payload });
    });

    const queued = service.pushFeedbackReply({
      id: 12,
      userId: "10001",
      channelId: "group:abc",
      platform: "qq",
      content: "页面数据不对",
      replyContent: "已经修正",
      repliedBy: "admin",
      repliedAt: Date.now(),
    });
    assert.equal(queued, true);

    await (service as any).notifications.notificationDrain;
    assert.equal(sent.length, 1);
    const text: string = sent[0].payload.text;
    assert.ok(text.startsWith('<qqbot-at-user id="10001" />'), "必须用官方 at 标签才会提醒到人");
    assert.ok(text.includes("**📮 缺氧 BWiki | 反馈回复**"));
    assert.ok(text.includes("**🎫 工单号：** #12"));
    assert.ok(text.includes("> **💬 原反馈**"));
    assert.ok(text.includes("> **📝 管理员回复**"));
    assert.ok(text.includes("已经修正"));
    assert.ok(text.includes("> **👤 回复人：** admin"));
    assert.deepEqual(sent[0].payload.actions, [], "没有按钮时不要构造空 button-group");
    assert.deepEqual(
      sent[0].payload.buttons.map((button: any) => button.text),
      ["/补充反馈 12 ", "/反馈详情 12"],
      "QQ 下附带补充 / 详情指令按钮",
    );
  });

  it("关单通知走同一个安全队列", async () => {
    const sent: any[] = [];
    const service = createService(async (channelId, payload) => {
      sent.push({ channelId, payload });
    });

    const queued = service.pushFeedbackClosed({
      id: 12,
      userId: "10001",
      channelId: "group:abc",
      platform: "qq",
      closedBy: "Charles",
      closeReason: "已修复",
      closedAt: Date.now(),
    });
    assert.equal(queued, true);
    await (service as any).notifications.notificationDrain;

    assert.equal(sent.length, 1);
    assert.equal(sent[0].channelId, "group:abc");
    const text: string = sent[0].payload.text;
    assert.ok(
      text.startsWith('<qqbot-at-user id="10001" />'),
      "关单通知同样要先 @ 提交者，否则对方收不到提醒",
    );
    assert.ok(text.includes("工单 #12 已关闭"));
    assert.ok(text.includes("已修复"));
  });

  it("工单没有提交者 ID 时，关单通知照常发出且不 @ 人", async () => {
    const sent: any[] = [];
    const service = createService(async (channelId, payload) => {
      sent.push({ channelId, payload });
    });

    const queued = service.pushFeedbackClosed({
      id: 13,
      channelId: "group:abc",
      platform: "qq",
      closedAt: Date.now(),
    });
    assert.equal(queued, true);
    await (service as any).notifications.notificationDrain;

    assert.equal(sent.length, 1);
    assert.ok(sent[0].payload.text.startsWith("**🔒"), "没有提交者时卡片直接从标题开始");
    assert.ok(!sent[0].payload.text.includes("qqbot-at-user"));
  });

  it("未配置推送 bot 时返回 false（调用方负责提示）", () => {
    const service = new SyncService(ctx, {} as any, {} as any, {} as any);
    assert.equal(
      service.pushFeedbackReply({
        id: 1,
        userId: "u",
        channelId: "c",
        content: "a",
        replyContent: "b",
      }),
      false,
    );
  });

  it("月额度用尽后拒绝入队（避免撞 QQ 主动消息上限）", async () => {
    const sent: any[] = [];
    const service = new SyncService(
      ctx,
      { notifyGroupIds: ["group:1"], notifyMonthlyLimit: 1 } as any,
      {} as any,
      {} as any,
    );
    service.setNotificationSender(async (channelId, payload) => {
      sent.push(payload.text.slice(0, 10));
    });

    const message = {
      channelId: "group:abc",
      text: "第一条",
      label: "工单 #1 回复",
    };
    assert.equal(service.enqueueDirectMessage(message), true);
    await (service as any).notifications.notificationDrain;

    assert.equal(
      service.enqueueDirectMessage({ ...message, label: "工单 #2 回复" }),
      false,
      "超出月额度应拒绝入队",
    );
    assert.equal(sent.length, 1);

    // 跨月后额度自动恢复
    const usage = (service as any).notifications.notifyMonthlyUsage as Map<string, any>;
    for (const [key, value] of usage) usage.set(key, { ...value, month: "2000-01" });
    assert.equal(service.enqueueDirectMessage(message), true);
  });
});

describe("工单回复文案", () => {
  it("QQ 走卡片样式：官方 at 标签 + 分隔线 + 引用块", () => {
    const text = formatFeedbackReply({
      id: 7,
      userId: "OPENID123",
      platform: "qq",
      content: "  页面数据   不对  ",
      replyContent: "已经修正\n下个版本生效",
      repliedBy: "Charles",
      repliedAt: Date.parse("2026-11-30T15:00:00Z"),
    });

    assert.ok(text.startsWith('<qqbot-at-user id="OPENID123" />'));
    assert.ok(text.includes("**📮 缺氧 BWiki | 反馈回复**"));
    assert.ok(text.includes("**🎫 工单号：** #7"));
    assert.ok(text.includes("> **💬 原反馈**\n> 页面数据 不对"), "多余空白应压成单个空格");
    assert.ok(text.includes("> **📝 管理员回复**\n> 已经修正\n> 下个版本生效"), "多行回复逐行引用");
    assert.ok(text.includes("> **⏱️ 回复时间：** 2026-11-30 23:00"));
    assert.ok(text.includes("> **👤 回复人：** Charles"));
    assert.equal(text.split("---").length - 1, 3, "三段之间用 --- 分隔");
    assert.ok(!text.includes("@OPENID123"), "QQ 下不应残留裸 @id");
  });

  it("其它平台退化成纯文本（无星号 / 引用符 / 分隔线）", () => {
    const text = formatFeedbackReply({
      id: 8,
      userId: "u-1",
      platform: "discord",
      content: "a",
      replyContent: "b",
    });

    assert.ok(text.startsWith("@u-1\n"), "非 QQ 保留纯文本 @");
    assert.ok(text.includes("📮 工单 #8 已回复"));
    assert.ok(!text.includes("**"), "纯文本场景不应出现 markdown 星号");
    assert.ok(!text.includes("---"));
    assert.ok(!text.includes("qqbot-at-user"));
  });
});

describe("关单通知文案", () => {
  const closedAt = Date.parse("2026-11-30T15:00:00Z");

  it("QQ 走卡片样式，开头用官方 at 标签 @ 提交者", () => {
    const text = formatFeedbackClosed({
      id: 22,
      userId: "OPENID123",
      platform: "qq",
      closedBy: "Axolotl",
      reason: "已解决",
      closedAt,
    });

    assert.ok(text.startsWith('<qqbot-at-user id="OPENID123" />\n'), "先 @ 提交者再接卡片");
    assert.ok(text.includes("**🔒 缺氧 BWiki | 工单 #22 已关闭**"));
    assert.ok(text.includes("> **👤 关单人：** Axolotl"));
    assert.ok(text.includes("> **⏱️ 时间：** 2026-11-30 23:00"));
    assert.ok(text.includes("> **📝 理由：** 已解决"));
    assert.ok(text.includes("不再接受补充"));
    assert.ok(!text.includes("@OPENID123"), "QQ 下不应残留裸 @id");
  });

  it("没有提交者 ID 或理由时省略对应内容", () => {
    const text = formatFeedbackClosed({ id: 23, platform: "qq", closedAt });

    assert.ok(text.startsWith("**🔒 缺氧 BWiki | 工单 #23 已关闭**"), "不 @ 时开头不留空行");
    assert.ok(text.includes("> **👤 关单人：** 管理员"), "关单人缺省显示管理员");
    assert.ok(!text.includes("理由"));
  });

  it("其它平台退化成纯文本 @", () => {
    const text = formatFeedbackClosed({
      id: 24,
      userId: "u-1",
      platform: "discord",
      closedBy: "Axolotl",
      reason: "已解决",
      closedAt,
    });

    assert.ok(text.startsWith("@u-1\n"));
    assert.ok(text.includes("🔒 工单 #24 已关闭"));
    assert.ok(text.includes("📝 理由：已解决"));
    assert.ok(!text.includes("**"));
    assert.ok(!text.includes("qqbot-at-user"));
  });
});

describe("新工单提醒文案", () => {
  it("QQ 走卡片样式：内容优先，工单信息放到下方引用块", () => {
    const text = formatFeedbackTicket({
      id: 12,
      userName: "缺氧老玩家",
      platform: "qq",
      content: "页面 XX 的耗电数据不对\n请核对",
      createdAt: Date.parse("2026-11-30T15:00:00Z"),
    });

    assert.ok(text.startsWith("**📩 缺氧 BWiki | 新反馈工单 #12**"));
    const contentIndex = text.indexOf("> **📝 反馈内容**");
    const metaIndex = text.indexOf("> **👤 提交者：**");
    assert.ok(contentIndex > -1 && metaIndex > contentIndex, "反馈内容应排在提交者之前");
    assert.ok(
      text.includes("> **📝 反馈内容**\n> 页面 XX 的耗电数据不对\n> 请核对"),
      "多行内容逐行引用",
    );
    assert.ok(
      text.includes("> **👤 提交者：** 缺氧老玩家"),
      "优先展示昵称，且不暴露 openid",
    );
    assert.ok(!text.includes("OPENIDABC"), "卡片里不应出现提交者 openid");
    assert.ok(!text.includes("来源群"), "卡片不再展示来源群");
    assert.ok(text.includes("> **⏱️ 提交时间：** 2026-11-30 23:00"));
    assert.ok(
      !text.includes("feedback.reply"),
      "QQ 下的处理引导交给卡片按钮，正文不再写命令",
    );
    assert.ok(text.split("---").length - 1 === 1, "只有分割内容与工单信息的一条分隔线");
    assert.ok(!text.includes("@"), "提醒卡片不需要 at 人");
  });

  it("没有昵称时提交者显示「未知」，不暴露 openid", () => {
    const text = formatFeedbackTicket({
      id: 14,
      platform: "qq",
      content: "x",
    });

    assert.ok(text.includes("> **👤 提交者：** 未知"));
    assert.ok(!text.includes("OPENIDABC"));
  });

  it("其它平台退化成纯文本", () => {
    const text = formatFeedbackTicket({
      id: 13,
      content: "x",
      platform: "discord",
    });

    assert.ok(text.startsWith("📩 新反馈工单 #13"));
    assert.ok(!text.includes("**"), "纯文本场景不应出现 markdown 星号");
    assert.ok(!text.includes("---"));
  });
});

describe("TtlCache", () => {
  it("TTL 内复用结果，过期后重新加载", async () => {
    let now = 1000;
    let calls = 0;
    const cache = new TtlCache<number>(500, () => now);
    const loader = async () => ++calls;

    assert.equal(await cache.get("k", loader), 1);
    assert.equal(await cache.get("k", loader), 1, "未过期应复用缓存");

    now += 600;
    assert.equal(await cache.get("k", loader), 2, "过期后应重新加载");
    assert.equal(calls, 2);
  });

  it("并发请求共用同一次 loader（防击穿）", async () => {
    let calls = 0;
    const cache = new TtlCache<string>(5000);
    const loader = async () => {
      calls++;
      await new Promise((resolve) => setTimeout(resolve, 5));
      return "value";
    };

    const [a, b] = await Promise.all([cache.get("k", loader), cache.get("k", loader)]);
    assert.equal(a, "value");
    assert.equal(b, "value");
    assert.equal(calls, 1);
  });
});
