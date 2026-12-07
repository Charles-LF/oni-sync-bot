import assert from "node:assert/strict";
import { FeedbackPlugin } from "../src/plugins/feedback.plugin";

interface SessionLike {
  userId: string;
  channelId: string;
  platform: string;
  username?: string;
  author?: { name?: string };
  qq?: any;
  send?: (content: string) => Promise<unknown>;
}

/** 捕获注册的命令 action，便于直接调用 */
function createHarness(
  options: {
    rows?: any[];
    cooldown?: number;
    notifyGroupIds?: string[];
    feedbackNotifyGroupIds?: string[];
    feedbackNotifyUserIds?: string[];
    enqueueThrows?: boolean;
    queueReady?: boolean;
    dailyCron?: string;
    dailyLimit?: number;
  } = {},
) {
  const rows: any[] = options.rows ?? [];
  const actions = new Map<string, (argv: any, ...args: any[]) => Promise<any>>();
  const pushed: any[] = [];
  const direct: any[] = [];
  const cronJobs: Array<{ expression: string; run: () => Promise<unknown>; name: string }> = [];
  let nextId = rows.length + 1;

  const db = {
    async latestFeedbackOf(userId: string) {
      return rows
        .filter((row) => row.userId === userId)
        .sort((a, b) => b.createdAt - a.createdAt)[0];
    },
    async createFeedback(entry: any) {
      const row = {
        id: nextId++,
        userId: entry.userId,
        userName: entry.userName ?? "",
        channelId: entry.channelId,
        platform: entry.platform ?? "",
        content: entry.content,
        status: "pending",
        replyContent: "",
        repliedBy: "",
        createdAt: Date.now(),
        repliedAt: 0,
      };
      rows.push(row);
      return row;
    },
    async getFeedback(id: number) {
      return rows.find((row) => row.id === id);
    },
    async replyFeedback(id: number, replyContent: string, repliedBy: string) {
      const row = rows.find((item) => item.id === id);
      if (!row) throw new Error(`工单 #${id} 不存在`);
      Object.assign(row, {
        status: "replied",
        replyContent,
        repliedBy,
        repliedAt: Date.now(),
      });
      return row;
    },
    async listPendingFeedbacks() {
      return rows.filter((row) => row.status === "pending");
    },
    async pendingFeedbackDigest(since: number, limit = 20) {
      const pending = rows
        .filter((row) => row.status === "pending")
        .sort((a, b) => a.createdAt - b.createdAt);
      return {
        pendingTotal: pending.length,
        recentTotal: pending.filter((row) => row.createdAt >= since).length,
        entries: pending.slice(0, Math.max(1, limit)),
      };
    },
  };

  const sync = {
    pushFeedbackReply(row: any) {
      pushed.push(row);
      return true;
    },
    enqueueDirectMessage(message: any) {
      if (options.enqueueThrows) throw new Error("queue boom");
      if (options.queueReady === false) return false;
      direct.push(message);
      return true;
    },
  };

  const cron = (expression: string, run: () => Promise<unknown>, name: string) => {
    cronJobs.push({ expression, run, name });
    return `job-${cronJobs.length}`;
  };
  const services: Record<string, unknown> = { oniCron: cron };

  const ctx: any = {
    oniDb: db,
    oniSync: sync,
    get(name: string) {
      return services[name];
    },
    command(name: string) {
      const chain: any = {
        alias: () => chain,
        action: (fn: any) => {
          actions.set(name.split(" ")[0], fn);
          return chain;
        },
      };
      return chain;
    },
  };

  const config = {
    feedbackCooldownMinutes: options.cooldown ?? 10,
    notifyBotPlatform: "qq",
    notifyGroupIds: options.notifyGroupIds ?? ["group:admin-group"],
    feedbackNotifyGroupIds: options.feedbackNotifyGroupIds,
    feedbackNotifyUserIds: options.feedbackNotifyUserIds,
    // 不传时保持 undefined，验证「老配置缺这个键也按默认 00:00 走」
    feedbackDailyReportCron: options.dailyCron,
    feedbackDailyReportLimit: options.dailyLimit ?? 20,
  } as any;
  new FeedbackPlugin(ctx, config);

  return { actions, rows, pushed, direct, cronJobs };
}

function session(userId = "10001"): SessionLike {
  return { userId, channelId: "group:abc", platform: "qq" };
}

describe("feedback 命令：防刷屏冷却", () => {
  it("冷却期内同一用户第二次提交被拦住，且不写库", async () => {
    const { actions, rows } = createHarness({ cooldown: 10 });
    const submit = actions.get("feedback")!;

    const first = await submit({ session: session() }, "第一个问题");
    assert.ok(String(first).includes("工单号：#1"));

    const second = await submit({ session: session() }, "刷屏内容");
    assert.ok(String(second).includes("⏳"), "应提示冷却中");
    assert.ok(String(second).includes("工单 #1"));
    assert.ok(String(second).includes("分钟后再试"));
    assert.equal(rows.length, 1, "冷却期内不应再写库");
  });

  it("不同用户互不影响", async () => {
    const { actions, rows } = createHarness({ cooldown: 10 });
    const submit = actions.get("feedback")!;

    await submit({ session: session("u-a") }, "A 的反馈");
    await submit({ session: session("u-b") }, "B 的反馈");

    assert.equal(rows.length, 2);
  });

  it("冷却时间已过时允许再次提交", async () => {
    const old = Date.now() - 11 * 60_000;
    const { actions, rows } = createHarness({
      cooldown: 10,
      rows: [
        {
          id: 1,
          userId: "10001",
          channelId: "group:abc",
          platform: "qq",
          content: "旧反馈",
          status: "pending",
          replyContent: "",
          repliedBy: "",
          createdAt: old,
          repliedAt: 0,
        },
      ],
    });
    const submit = actions.get("feedback")!;

    await submit({ session: session() }, "新反馈");
    assert.equal(rows.length, 2);
  });

  it("冷却设为 0 时不做限制", async () => {
    const { actions, rows } = createHarness({ cooldown: 0 });
    const submit = actions.get("feedback")!;

    await submit({ session: session() }, "一");
    await submit({ session: session() }, "二");
    assert.equal(rows.length, 2);
  });

  it("内容为空时只回用法，不写库", async () => {
    const { actions, rows } = createHarness();
    const submit = actions.get("feedback")!;

    const reply = await submit({ session: session() }, "   ");
    assert.ok(String(reply).includes("用法"));
    assert.equal(rows.length, 0);
  });
});

describe("feedback 命令：提交者昵称", () => {
  it("优先使用 QQ 群名片", async () => {
    const { actions, rows } = createHarness();
    const submit = actions.get("feedback")!;

    await submit(
      {
        session: {
          ...session(),
          author: { name: "通用名" },
          qq: { d: { author: { member_nickname: "群名片" } } },
        },
      },
      "内容",
    );

    assert.equal(rows[0].userName, "群名片");
  });

  it("没有群名片时回落到用户名", async () => {
    const { actions, rows } = createHarness();
    const submit = actions.get("feedback")!;

    await submit({ session: { ...session(), author: { name: "通用名" } } }, "内容");

    assert.equal(rows[0].userName, "通用名");
  });

  it("两个都拿不到时固定 Charles，提醒卡片展示昵称而不是 openid", async () => {
    const { actions, rows, direct } = createHarness();

    await actions.get("feedback")!({ session: session() }, "内容");

    assert.equal(rows[0].userName, "Charles");
    assert.ok(direct[0].text.includes("**👤 提交者：** Charles"));
  });
});

describe("feedback 命令：新工单提醒管理员群", () => {
  it("默认推到 notifyGroupIds，卡片带工单号与内容", async () => {
    const { actions, direct } = createHarness({
      notifyGroupIds: ["group:5461C68C7B2D4A0D"],
    });

    const reply = await actions.get("feedback")!(
      { session: session() },
      "页面数据不对",
    );

    assert.ok(String(reply).includes("工单号：#1"), "用户侧仍拿到成功回执");
    assert.equal(direct.length, 1);
    assert.equal(direct[0].channelId, "5461C68C7B2D4A0D", "群号需去掉 group: 前缀");
    assert.ok(direct[0].text.includes("**📩 缺氧 BWiki | 新反馈工单 #1**"));
    assert.ok(direct[0].text.includes("> 页面数据不对"));
    assert.ok(direct[0].label.includes("#1"));
  });

  it("配置 feedbackNotifyGroupIds 时只推这些群（去重）", async () => {
    const { actions, direct } = createHarness({
      notifyGroupIds: ["group:default-group"],
      feedbackNotifyGroupIds: ["group:admins", "channel:admins"],
    });

    await actions.get("feedback")!({ session: session() }, "内容");

    assert.deepEqual(
      direct.map((item) => item.channelId),
      ["admins"],
      "channel:/group: 同一群只推一次",
    );
  });

  it("配置 feedbackNotifyUserIds 时卡片开头 @ 管理员", async () => {
    const { actions, direct } = createHarness({
      feedbackNotifyUserIds: ["8E4750F6566694F4AB8D10D126C0012D"],
    });

    await actions.get("feedback")!({ session: session() }, "内容");

    assert.ok(
      direct[0].text.startsWith(
        '<qqbot-at-user id="8E4750F6566694F4AB8D10D126C0012D" />',
      ),
      "QQ 下用官方 at 标签，且在最前面",
    );
    assert.ok(direct[0].text.includes("**📩 缺氧 BWiki | 新反馈工单 #1**"));
  });

  it("没有任何群配置时不推送，也不影响提交", async () => {
    const { actions, direct, rows } = createHarness({ notifyGroupIds: [] });

    const reply = await actions.get("feedback")!({ session: session() }, "内容");

    assert.ok(String(reply).includes("工单号：#1"));
    assert.equal(rows.length, 1);
    assert.equal(direct.length, 0);
  });

  it("推送队列不可用时仍返回成功（提醒失败不阻断提交）", async () => {
    const { actions, direct } = createHarness({ queueReady: false });

    const reply = await actions.get("feedback")!({ session: session() }, "内容");

    assert.ok(String(reply).includes("✅ 反馈已提交"));
    assert.equal(direct.length, 0);
  });

  it("入队抛异常也被吞掉，不影响提交", async () => {
    const { actions, rows } = createHarness({ enqueueThrows: true });

    const reply = await actions.get("feedback")!({ session: session() }, "内容");

    assert.ok(String(reply).includes("✅ 反馈已提交"));
    assert.equal(rows.length, 1);
  });
});

describe("feedback 命令：回复回推", () => {
  it("回复后落库并把整条工单交给安全队列", async () => {
    const { actions, rows, pushed } = createHarness({
      rows: [
        {
          id: 1,
          userId: "10001",
          channelId: "group:abc",
          platform: "qq",
          content: "页面数据不对",
          status: "pending",
          replyContent: "",
          repliedBy: "",
          createdAt: Date.now() - 60_000,
          repliedAt: 0,
        },
      ],
    });
    const reply = actions.get("feedback.reply")!;
    const sent: string[] = [];

    const result = await reply(
      {
        session: {
          ...session("admin"),
          username: "Charles",
          send: async (c: string) => sent.push(c),
        },
      },
      1,
      "已经修正",
    );

    assert.ok(String(result).includes("✅"));
    assert.equal(rows[0].status, "replied");
    assert.equal(rows[0].replyContent, "已经修正");
    assert.equal(rows[0].repliedBy, "Charles", "回复人记为管理员昵称");
    assert.equal(pushed.length, 1);
    assert.equal(pushed[0].channelId, "group:abc");
    assert.equal(sent.length, 0, "不再额外发「已排队推送」回执");
  });

  it("工单号非法时只回用法", async () => {
    const { actions, pushed } = createHarness();
    const reply = actions.get("feedback.reply")!;

    const result = await reply({ session: session("admin") }, 0, "x");
    assert.ok(String(result).includes("用法"));
    assert.equal(pushed.length, 0);
  });
});

describe("feedback 每日工单提醒", () => {
  const pendingRow = (overrides: any = {}) => ({
    id: 1,
    userId: "10001",
    userName: "缺氧老玩家",
    channelId: "group:abc",
    platform: "qq",
    content: "页面数据不对",
    status: "pending",
    replyContent: "",
    repliedBy: "",
    createdAt: Date.now() - 2 * 3600_000,
    repliedAt: 0,
    ...overrides,
  });

  it("配置缺省时也按默认每天 00:00 注册一个定时任务", () => {
    const { cronJobs } = createHarness();

    assert.equal(cronJobs.length, 1);
    assert.equal(cronJobs[0].expression, "0 0 * * *");
    assert.ok(cronJobs[0].name.includes("每日工单提醒"));
  });

  it("自定义 cron 生效", () => {
    const { cronJobs } = createHarness({ dailyCron: "30 21 * * *" });
    assert.equal(cronJobs[0].expression, "30 21 * * *");
  });

  it("推送待处理数量、工单号 / 时间 / 昵称，并提示简短别名", async () => {
    const { cronJobs, direct } = createHarness({
      rows: [
        pendingRow({ id: 1 }),
        pendingRow({
          id: 2,
          userName: "液冷大师",
          createdAt: Date.now() - 30 * 3600_000,
        }),
        pendingRow({ id: 3, status: "replied" }),
      ],
    });

    await cronJobs[0].run();

    assert.equal(direct.length, 1, "只推到配置的管理员群");
    assert.equal(direct[0].channelId, "admin-group");
    const text = direct[0].text;
    assert.ok(text.includes("**📮 缺氧 BWiki | 每日工单提醒**"));
    assert.ok(text.includes("待处理：2 条（近 24 小时新增 1 条）"));
    assert.ok(text.includes("#1 ·"));
    assert.ok(text.includes("缺氧老玩家"));
    assert.ok(text.includes("#2 ·"));
    assert.ok(text.includes("液冷大师"));
    assert.ok(!text.includes("#3 ·"), "已回复的工单不该出现在待处理里");
    assert.ok(text.includes("`反馈列表`"), "提示用短别名");
    assert.ok(text.includes("`反馈详情 <工单号>`"));
  });

  it("没有待处理工单时仍推送一条汇总", async () => {
    const { cronJobs, direct } = createHarness({ rows: [] });

    await cronJobs[0].run();

    assert.equal(direct.length, 1);
    assert.ok(direct[0].text.includes("待处理：0 条"));
    assert.ok(direct[0].text.includes("目前没有待处理工单"));
  });

  it("列表按上限截断并提示剩余条数，同时推送到所有管理员群", async () => {
    // 越早提交的工单越先列出（id 1 最早）
    const rows = Array.from({ length: 3 }, (_, index) =>
      pendingRow({ id: index + 1, createdAt: Date.now() - (3 - index) * 60_000 }),
    );
    const { cronJobs, direct } = createHarness({
      rows,
      dailyLimit: 2,
      feedbackNotifyGroupIds: ["group:admins", "channel:admins"],
    });

    await cronJobs[0].run();

    assert.equal(direct.length, 1, "同一群只推一次");
    assert.ok(direct[0].text.includes("#2 ·"));
    assert.ok(!direct[0].text.includes("#3 ·"));
    assert.ok(direct[0].text.includes("…还有 1 条未列出"));
  });

  it("cron 置空时不做每日提醒", () => {
    const { cronJobs } = createHarness({ dailyCron: "" });
    assert.equal(cronJobs.length, 0);
  });
});
