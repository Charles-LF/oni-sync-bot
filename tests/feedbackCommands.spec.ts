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
  } = {},
) {
  const rows: any[] = options.rows ?? [];
  const actions = new Map<string, (argv: any, ...args: any[]) => Promise<any>>();
  const pushed: any[] = [];
  const direct: any[] = [];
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

  const ctx: any = {
    oniDb: db,
    oniSync: sync,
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
  } as any;
  new FeedbackPlugin(ctx, config);

  return { actions, rows, pushed, direct };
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
