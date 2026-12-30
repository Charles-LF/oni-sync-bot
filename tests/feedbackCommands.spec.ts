import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FeedbackPlugin } from "../src/plugins/feedback";

interface SessionLike {
  userId: string;
  channelId: string;
  guildId?: string;
  platform: string;
  username?: string;
  author?: { name?: string };
  user?: { authority?: number };
  qq?: any;
  elements?: any[];
  content?: string;
  send?: (content: string) => Promise<unknown>;
  observeUser?: (fields: string[]) => Promise<{ authority?: number }>;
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
    allowProactive?: boolean;
    botStateThrows?: boolean;
    closeAuthority?: number;
    tutorialDir?: string;
  } = {},
) {
  const rows: any[] = options.rows ?? [];
  const comments: any[] = [];
  const actions = new Map<string, (argv: any, ...args: any[]) => Promise<any>>();
  const authorities = new Map<string, number | undefined>();
  const pushed: any[] = [];
  const closedPushed: any[] = [];
  const direct: any[] = [];
  const cronJobs: Array<{ expression: string; run: () => Promise<unknown>; name: string }> = [];
  let nextId = rows.length + 1;

  const findRow = (id: number) => rows.find((row) => row.id === id);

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
        closedBy: "",
        closedAt: 0,
        closeReason: "",
        images: entry.images ?? [],
      };
      rows.push(row);
      return row;
    },
    async getFeedback(id: number) {
      return findRow(id);
    },
    async addFeedbackComment(id: number, entry: any) {
      const row = findRow(id);
      if (!row) throw new Error(`工单 #${id} 不存在`);
      if (row.status === "closed") throw new Error(`工单 #${id} 已关闭，无法继续讨论`);
      const comment = {
        id: comments.length + 1,
        feedbackId: id,
        userId: entry.userId ?? "",
        userName: entry.userName ?? "",
        role: entry.role,
        content: entry.content,
        createdAt: Date.now(),
        images: entry.images ?? [],
      };
      comments.push(comment);
      if (entry.role === "admin") {
        Object.assign(row, {
          status: "replied",
          replyContent: entry.content,
          repliedBy: entry.userName ?? "",
          repliedAt: comment.createdAt,
        });
      }
      return comment;
    },
    async replyFeedback(
      id: number,
      replyContent: string,
      repliedBy: string,
      _userId = "",
      images?: any[],
    ) {
      await db.addFeedbackComment(id, {
        role: "admin",
        userName: repliedBy,
        content: replyContent,
        images,
      });
      return findRow(id);
    },
    async closeFeedback(id: number, closedBy: string, reason = "") {
      const row = findRow(id);
      if (!row) throw new Error(`工单 #${id} 不存在`);
      if (row.status === "closed") throw new Error(`工单 #${id} 已经关闭`);
      const reasonText = String(reason ?? "").trim();
      if (!reasonText) {
        throw new Error("关单理由不能为空（例如：已修复 / 重复反馈）");
      }
      Object.assign(row, {
        status: "closed",
        closedBy,
        closedAt: Date.now(),
        closeReason: reasonText,
      });
      return row;
    },
    async listFeedbackComments(id: number) {
      return comments.filter((item) => item.feedbackId === id);
    },
    async listOpenFeedbacks(limit = 10) {
      return rows
        .filter((row) => row.status !== "closed")
        .sort((a, b) => a.createdAt - b.createdAt)
        .slice(0, limit);
    },
    async feedbackDigest(since: number, limit = 20) {
      const open = rows
        .filter((row) => row.status !== "closed")
        .sort((a, b) => a.createdAt - b.createdAt);
      return {
        openTotal: open.length,
        pendingTotal: open.filter((row) => row.status === "pending").length,
        recentTotal: open.filter((row) => row.createdAt >= since).length,
        entries: open.slice(0, Math.max(1, limit)),
      };
    },
  };

  const sync = {
    pushFeedbackReply(row: any) {
      pushed.push(row);
      return true;
    },
    pushFeedbackClosed(row: any) {
      closedPushed.push(row);
      return true;
    },
    feedbackPageUrl() {
      return "https://klei.vip/feedback";
    },
    enqueueDirectMessage(message: any) {
      if (options.enqueueThrows) throw new Error("queue boom");
      if (options.queueReady === false) return false;
      direct.push(message);
      return true;
    },
    // 模块 / 模板检测相关（工单插件构造时会注册回调、关单时会确认）
    setWatchedChangeReporter() {},
    watchedTicketState() {
      return { reported: {} };
    },
    async saveWatchedTicketState() {},
    async acknowledgeClosedTicket() {
      return 0;
    },
  };

  const bots: any[] = [
    {
      platform: "qq",
      isActive: true,
      internal: {
        async getGuildBotState() {
          if (options.botStateThrows) throw new Error("api boom");
          return { allow_proactive_msg: options.allowProactive ?? true };
        },
      },
    },
  ];

  const cron = (expression: string, run: () => Promise<unknown>, name: string) => {
    cronJobs.push({ expression, run, name });
    return `job-${cronJobs.length}`;
  };
  const services: Record<string, unknown> = { oniCron: cron };

  const ctx: any = {
    oniDb: db,
    oniSync: sync,
    bots,
    get(name: string) {
      return services[name];
    },
    command(name: string, _desc?: string, opts?: any) {
      const commandName = name.split(" ")[0];
      authorities.set(commandName, opts?.authority);
      const chain: any = {
        alias: () => chain,
        action: (fn: any) => {
          actions.set(commandName, fn);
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
    feedbackCloseAuthority: options.closeAuthority ?? 3,
    tutorialDir: options.tutorialDir,
  } as any;
  new FeedbackPlugin(ctx, config);

  return {
    actions,
    authorities,
    rows,
    comments,
    pushed,
    closedPushed,
    direct,
    cronJobs,
  };
}

/** 把命令返回的元素树拼回纯文本，便于断言 markdown 内容 */
function elementsText(value: any): string {
  if (typeof value === "string") return value;
  const list = Array.isArray(value) ? value : [value];
  return list
    .map((part) => {
      if (!part || typeof part !== "object") return String(part ?? "");
      if (part.type === "text") return part.attrs?.content ?? "";
      return (part.children ?? []).map(elementsText).join("");
    })
    .join("");
}

/** 深度查找元素（返回第一个匹配项） */
function findElement(value: any, type: string): any {
  const list = Array.isArray(value) ? value : [value];
  for (const part of list) {
    if (!part || typeof part !== "object") continue;
    if (part.type === type) return part;
    const found = findElement(part.children ?? [], type);
    if (found) return found;
  }
  return undefined;
}

function session(userId = "10001"): SessionLike {
  return { userId, channelId: "group:abc", platform: "qq" };
}

/** 一条常见工单（已回复、未关闭） */
function ticketRow(overrides: any = {}) {
  return {
    id: 1,
    userId: "10001",
    userName: "缺氧老玩家",
    channelId: "group:abc",
    platform: "qq",
    content: "页面数据不对",
    status: "replied",
    replyContent: "已经修正",
    repliedBy: "Charles",
    createdAt: Date.now() - 2 * 3600_000,
    repliedAt: Date.now() - 3600_000,
    closedBy: "",
    closedAt: 0,
    closeReason: "",
    ...overrides,
  };
}

describe("feedback 命令：防刷屏冷却", () => {
  it("冷却期内同一用户第二次提交被拦住，且不写库", async () => {
    const { actions, rows } = createHarness({ cooldown: 10 });
    const submit = actions.get("feedback")!;

    const first = await submit({ session: session() }, "第一个问题");
    assert.ok(elementsText(first).includes("反馈已提交"));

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

    assert.ok(elementsText(reply).includes("反馈已提交") && elementsText(reply).includes("#1"), "用户侧仍拿到成功回执");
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

    assert.ok(elementsText(reply).includes("反馈已提交") && elementsText(reply).includes("#1"));
    assert.equal(rows.length, 1);
    assert.equal(direct.length, 0);
  });

  it("QQ 下把底部的处理提示换成两个指令按钮", async () => {
    const { actions, direct } = createHarness();

    await actions.get("feedback")!({ session: session() }, "内容");

    assert.deepEqual(direct[0].buttons, [
      {
        label: "💬 回复反馈",
        type: "input",
        text: "/回复反馈 1 ",
        primary: true,
      },
      { label: "📋 反馈列表", type: "input", text: "/反馈列表" },
    ]);
  });

  it("推送队列不可用时仍返回成功（提醒失败不阻断提交）", async () => {
    const { actions, direct } = createHarness({ queueReady: false });

    const reply = await actions.get("feedback")!({ session: session() }, "内容");

    assert.ok(elementsText(reply).includes("反馈已提交"));
    assert.equal(direct.length, 0);
  });

  it("入队抛异常也被吞掉，不影响提交", async () => {
    const { actions, rows } = createHarness({ enqueueThrows: true });

    const reply = await actions.get("feedback")!({ session: session() }, "内容");

    assert.ok(elementsText(reply).includes("反馈已提交"));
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

  it("推送未关闭数量、工单号 / 时间 / 昵称，并提示简短别名", async () => {
    const { cronJobs, direct } = createHarness({
      rows: [
        pendingRow({ id: 1 }),
        pendingRow({
          id: 2,
          userName: "液冷大师",
          createdAt: Date.now() - 30 * 3600_000,
        }),
        pendingRow({ id: 3, status: "replied" }),
        pendingRow({ id: 4, status: "closed" }),
      ],
    });

    await cronJobs[0].run();

    assert.equal(direct.length, 1, "只推到配置的管理员群");
    assert.equal(direct[0].channelId, "admin-group");
    const text = direct[0].text;
    assert.ok(text.includes("**📮 缺氧 BWiki | 每日工单提醒**"));
    assert.ok(text.includes("未关闭：3 条（待回复 2 条 · 近 24 小时新增 2 条）"));
    assert.ok(text.includes("#1 ·"));
    assert.ok(text.includes("缺氧老玩家"));
    assert.ok(text.includes("#2 ·"));
    assert.ok(text.includes("液冷大师"));
    assert.ok(text.includes("#3 ·"), "已回复但未关闭的工单仍要提醒");
    assert.ok(!text.includes("#4 ·"), "已关闭的工单不再提醒");
    assert.ok(text.includes("`反馈列表`"), "提示用短别名");
    assert.ok(text.includes("`反馈详情 <工单号>`"));
    assert.ok(text.includes("🌐 网页处理：https://klei.vip/feedback"));
    assert.deepEqual(
      direct[0].buttons?.map((button: any) => button.label),
      ["📋 反馈列表", "🌐 网页处理"],
      "QQ 下附带「反馈列表」与「网页处理」按钮",
    );
    assert.equal(direct[0].buttons?.[1]?.type, "link");
    assert.equal(direct[0].buttons?.[1]?.href, "https://klei.vip/feedback");
  });

  it("没有未关闭工单时仍推送一条汇总", async () => {
    const { cronJobs, direct } = createHarness({ rows: [] });

    await cronJobs[0].run();

    assert.equal(direct.length, 1);
    assert.ok(direct[0].text.includes("未关闭：0 条"));
    assert.ok(direct[0].text.includes("目前没有未关闭工单"));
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

describe("feedback 命令：主动消息权限提示", () => {
  it("未开启主动消息时，被动回复带警告与反馈页按钮", async () => {
    const { actions } = createHarness({ allowProactive: false });

    const reply = await actions.get("feedback")!(
      { session: { ...session(), guildId: "group-openid" } },
      "内容",
    );

    assert.ok(Array.isArray(reply), "QQ 下应返回 markdown 元素");
    const text = elementsText(reply);
    assert.ok(text.includes("未开启「主动消息」权限"));
    assert.ok(text.includes("收不到通知"));
    assert.ok(text.includes("群设置 → 机器人 → 允许主动消息"));

    const button = findElement(reply, "button");
    assert.ok(button, "应附带反馈页链接按钮");
    assert.equal(button.attrs.type, "link");
    assert.equal(button.attrs.href, "https://klei.vip/feedback");
  });

  it("已开启主动消息时回普通卡片（无警告，带查看进度按钮）", async () => {
    const { actions } = createHarness({ allowProactive: true });

    const reply = await actions.get("feedback")!(
      { session: { ...session(), guildId: "group-openid" } },
      "内容",
    );

    assert.ok(Array.isArray(reply));
    const text = elementsText(reply);
    assert.ok(text.includes("反馈已提交"));
    assert.ok(!text.includes("主动消息"), "已开启时不应出现警告");
    const group = findElement(reply, "button-group");
    assert.deepEqual(
      group.children.map((button: any) => button.attrs.text),
      ["/反馈详情 1", undefined],
    );
    assert.equal(group.children[1].attrs.type, "link");
    assert.equal(group.children[1].attrs.href, "https://klei.vip/feedback/t/1");
    assert.ok(text.includes("网页查看"), "应提醒可以去工单网页查看");
  });

  it("权限查询失败时按可用处理（不误报）", async () => {
    const { actions } = createHarness({ botStateThrows: true });

    const reply = await actions.get("feedback")!(
      { session: { ...session(), guildId: "group-openid" } },
      "内容",
    );

    assert.ok(Array.isArray(reply));
    assert.ok(!elementsText(reply).includes("主动消息"));
  });
});

describe("feedback 命令：讨论（补充反馈）", () => {
  it("提交者补充内容会写讨论区并提醒管理员群（带按钮）", async () => {
    const { actions, comments, direct } = createHarness({ rows: [ticketRow()] });

    const result = await actions.get("feedback.comment")!(
      { session: session("10001") },
      1,
      "补充一张截图",
    );

    assert.ok(String(result).includes("管理员会收到提醒"));
    assert.equal(comments.length, 1);
    assert.equal(comments[0].role, "user");
    assert.equal(direct.length, 1);
    assert.ok(direct[0].text.includes("工单 #1 有新补充"));
    assert.ok(direct[0].text.includes("> 补充一张截图"));
    assert.deepEqual(
      direct[0].buttons.map((button: any) => button.text),
      ["/回复反馈 1 ", "/反馈详情 1"],
    );
  });

  it("其他普通成员不能补充别人的工单", async () => {
    const { actions, comments } = createHarness({ rows: [ticketRow()] });

    const result = await actions.get("feedback.comment")!(
      { session: session("other-user") },
      1,
      "路过",
    );

    assert.ok(String(result).includes("只有提交者或管理员"));
    assert.equal(comments.length, 0);
  });

  it("管理员补充按回复处理，回推提交者所在群", async () => {
    const { actions, pushed } = createHarness({ rows: [ticketRow()] });

    const result = await actions.get("feedback.comment")!(
      { session: { ...session("admin"), user: { authority: 2 } } },
      1,
      "已经定位到问题",
    );

    assert.ok(String(result).includes("已回复"));
    assert.equal(pushed.length, 1);
    assert.equal(pushed[0].replyContent, "已经定位到问题");
  });

  it("已关闭工单拒绝补充", async () => {
    const { actions, comments } = createHarness({
      rows: [ticketRow({ status: "closed" })],
    });

    const result = await actions.get("feedback.comment")!(
      { session: session("10001") },
      1,
      "再补一句",
    );

    assert.ok(String(result).includes("已关闭"));
    assert.equal(comments.length, 0);
  });

  it("内容为空时只回用法", async () => {
    const { actions, comments } = createHarness({ rows: [ticketRow()] });

    const result = await actions.get("feedback.comment")!(
      { session: session("10001") },
      1,
      "   ",
    );

    assert.ok(String(result).includes("用法"));
    assert.equal(comments.length, 0);
  });
});

describe("feedback 命令：关单", () => {
  it("关单命令使用配置的权限等级", () => {
    const { authorities } = createHarness({ closeAuthority: 3 });
    assert.equal(authorities.get("feedback.close"), 3);
  });

  it("关闭后写库并通知提交者", async () => {
    const { actions, rows, closedPushed } = createHarness({ rows: [ticketRow()] });

    const result = await actions.get("feedback.close")!(
      { session: { ...session("admin"), user: { authority: 3 } } },
      1,
      "已解决",
    );

    assert.ok(String(result).includes("已关闭"));
    assert.equal(rows[0].status, "closed");
    assert.equal(rows[0].closeReason, "已解决");
    assert.equal(closedPushed.length, 1);
    // 推送拿到的是整行工单：关单通知靠其中的 userId @ 提交者
    assert.equal(closedPushed[0].userId, "10001");
  });

  it("不存在 / 已关闭的工单给出提示", async () => {
    const { actions } = createHarness({
      rows: [ticketRow({ status: "closed" })],
    });

    const missing = await actions.get("feedback.close")!(
      { session: session("admin") },
      99,
    );
    assert.ok(String(missing).includes("不存在"));

    const again = await actions.get("feedback.close")!(
      { session: session("admin") },
      1,
    );
    assert.ok(String(again).includes("已经关闭"));
  });

  it("缺理由时给出可直接复制的示例，且不关单", async () => {
    const { actions, rows } = createHarness({ rows: [ticketRow()] });

    const result = String(
      await actions.get("feedback.close")!({ session: session("admin") }, 1),
    );

    assert.ok(result.includes("理由不能为空"));
    assert.ok(result.includes("直接发送：关闭工单 1 已修复"));
    assert.equal(rows[0].status, "replied", "缺理由不应关单");
  });

  it("工单号写错时明确指出并给出示例", async () => {
    const { actions } = createHarness({ rows: [ticketRow()] });

    const result = String(
      await actions.get("feedback.close")!(
        { session: session("admin") },
        "abc",
      ),
    );

    assert.ok(result.includes("不是有效的工单号"));
    assert.ok(result.includes("直接发送：关闭工单 22 已修复"));
  });
});

describe("feedback 命令：列表与详情", () => {
  it("反馈列表只列未关闭工单，并给前 5 条详情按钮", async () => {
    const { actions } = createHarness({
      rows: [
        ticketRow({ id: 1 }),
        ticketRow({ id: 2, status: "pending" }),
        ticketRow({ id: 3, status: "closed" }),
      ],
    });

    const reply = await actions.get("feedback.list")!({
      session: { ...session("admin"), user: { authority: 2 } },
    });

    const text = elementsText(reply);
    assert.ok(text.includes("未关闭工单（2）"));
    assert.ok(text.includes("#1 ·"));
    assert.ok(text.includes("#2 ·"));
    assert.ok(!text.includes("#3 ·"), "已关闭工单不出现在列表里");

    const group = findElement(reply, "button-group");
    assert.ok(group, "QQ 下应附详情按钮");
    assert.deepEqual(
      group.children.map((button: any) => button.attrs.text),
      ["/反馈详情 1", "/反馈详情 2", undefined],
      "详情按钮 + 网页处理跳转按钮",
    );
    assert.equal(group.children[2].attrs.type, "link");
    assert.equal(group.children[2].attrs.href, "https://klei.vip/feedback");
    assert.ok(text.includes("🌐 网页处理：https://klei.vip/feedback"));
  });

  it("提交者可以查看自己的工单（MD + 补充按钮）", async () => {
    const { actions, comments } = createHarness({ rows: [ticketRow()] });
    comments.push({
      id: 1,
      feedbackId: 1,
      userId: "10001",
      userName: "缺氧老玩家",
      role: "user",
      content: "补充说明",
      createdAt: Date.now(),
    });

    const reply = await actions.get("feedback.view")!(
      { session: session("10001") },
      1,
    );

    const text = elementsText(reply);
    assert.ok(text.includes("工单 #1（已回复）"));
    assert.ok(text.includes("> 补充说明"));
    const group = findElement(reply, "button-group");
    assert.deepEqual(
      group.children.map((button: any) => button.attrs.text),
      ["/补充反馈 1 "],
      "普通提交者看不到关单按钮",
    );
  });

  it("普通成员不能查看别人的工单", async () => {
    const { actions } = createHarness({ rows: [ticketRow()] });

    const reply = await actions.get("feedback.view")!(
      { session: session("other-user") },
      1,
    );

    assert.equal(typeof reply, "string");
    assert.ok(reply.includes("没有权限"));
  });

  it("有权限的管理员能看到关单按钮", async () => {
    const { actions } = createHarness({ rows: [ticketRow()], closeAuthority: 3 });

    const reply = await actions.get("feedback.view")!(
      { session: { ...session("admin"), user: { authority: 3 } } },
      1,
    );

    const group = findElement(reply, "button-group");
    assert.deepEqual(
      group.children.map((button: any) => button.attrs.text),
      ["/补充反馈 1 ", "/关闭工单 1 "],
    );
  });

  it("已关闭工单详情不再给操作按钮", async () => {
    const { actions } = createHarness({
      rows: [ticketRow({ status: "closed", closedBy: "Charles", closeReason: "重复" })],
    });

    const reply = await actions.get("feedback.view")!(
      { session: { ...session("admin"), user: { authority: 3 } } },
      1,
    );

    const text = elementsText(reply);
    assert.ok(text.includes("已关闭"));
    assert.ok(text.includes("重复"));
    assert.equal(findElement(reply, "button-group"), undefined);
  });
});

describe("feedback 命令：图片", () => {
  const PNG_1X1 =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nXQAAAAASUVORK5CYII=";

  it("提交反馈时保存消息里的图片，QQ 卡片和详情命令带图片 markdown", async () => {
    const dir = await fs.mkdtemp(join(tmpdir(), "oni-feedback-img-cmd-"));
    try {
      const { actions, rows, direct } = createHarness({
        cooldown: 0,
        tutorialDir: join(dir, "tutorials"),
      });

      const reply = await actions.get("feedback")!(
        {
          session: {
            ...session(),
            elements: [{ type: "img", attrs: { src: PNG_1X1 } }],
          },
        },
        '页面有问题 <img src="https://example.com/a.png"/>',
      );
      assert.ok(elementsText(reply).includes("反馈已提交"));
      assert.equal(rows.length, 1);
      assert.equal(rows[0].content, "页面有问题", "应清理文本参数里的图片标记");
      assert.equal(rows[0].images.length, 1);
      const image = rows[0].images[0];
      assert.ok(image.file.endsWith(".png"));
      assert.equal(image.width, 1);
      assert.equal(image.height, 1);

      const imageDir = join(dir, "feedback-images");
      const files = await fs.readdir(imageDir);
      assert.ok(files.includes(image.file), "图片应落盘到 feedback-images");

      assert.equal(direct.length, 1);
      assert.ok(
        direct[0].text.includes(
          `![图片1 #1px #1px](http://127.0.0.1:5140/feedback/image/${image.file})`,
        ),
        `新工单提醒应包含 QQ 图片语法：${direct[0].text}`,
      );

      const detail = await actions.get("feedback.view")!(
        { session: session("10001") },
        1,
      );
      assert.ok(
        elementsText(detail).includes(
          `![图片1 #1px #1px](http://127.0.0.1:5140/feedback/image/${image.file})`,
        ),
      );
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("只有图片没有文字也可以提交反馈", async () => {
    const dir = await fs.mkdtemp(join(tmpdir(), "oni-feedback-img-only-"));
    try {
      const { actions, rows } = createHarness({
        cooldown: 0,
        tutorialDir: join(dir, "tutorials"),
      });
      const reply = await actions.get("feedback")!(
        {
          session: {
            ...session(),
            elements: [{ type: "img", attrs: { src: PNG_1X1 } }],
          },
        },
        "",
      );
      assert.ok(elementsText(reply).includes("反馈已提交"));
      assert.equal(rows.length, 1);
      assert.equal(rows[0].content, "");
      assert.equal(rows[0].images.length, 1);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("补充反馈时也会保存图片并提醒管理员群", async () => {
    const dir = await fs.mkdtemp(join(tmpdir(), "oni-feedback-img-comment-"));
    try {
      const { actions, comments, direct } = createHarness({
        rows: [ticketRow({ id: 1, userId: "10001", status: "pending" })],
        tutorialDir: join(dir, "tutorials"),
      });
      const result = await actions.get("feedback.comment")!(
        {
          session: {
            ...session("10001"),
            elements: [{ type: "img", attrs: { src: PNG_1X1 } }],
          },
        },
        1,
        "",
      );
      assert.ok(String(result).includes("管理员会收到提醒"));
      assert.equal(comments.length, 1);
      assert.equal(comments[0].images.length, 1);
      const image = comments[0].images[0];
      assert.ok(
        direct[0].text.includes(
          `![图片1 #1px #1px](http://127.0.0.1:5140/feedback/image/${image.file})`,
        ),
      );
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("非法图片内容会被忽略，不影响反馈提交", async () => {
    const dir = await fs.mkdtemp(join(tmpdir(), "oni-feedback-img-bad-"));
    try {
      const { actions, rows } = createHarness({
        cooldown: 0,
        tutorialDir: join(dir, "tutorials"),
      });
      const reply = await actions.get("feedback")!(
        {
          session: {
            ...session(),
            elements: [
              {
                type: "img",
                attrs: { src: "data:image/png;base64,aGVsbG8=" },
              },
            ],
          },
        },
        "只有坏图",
      );
      assert.ok(elementsText(reply).includes("反馈已提交"));
      assert.equal(rows.length, 1);
      assert.equal(rows[0].images.length, 0);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("只有图片且图片保存失败时提示错误而不是创建空工单", async () => {
    const dir = await fs.mkdtemp(join(tmpdir(), "oni-feedback-img-only-bad-"));
    try {
      const { actions, rows } = createHarness({
        cooldown: 0,
        tutorialDir: join(dir, "tutorials"),
      });
      const result = await actions.get("feedback")!(
        {
          session: {
            ...session(),
            elements: [
              {
                type: "img",
                attrs: { src: "data:image/png;base64,aGVsbG8=" },
              },
            ],
          },
        },
        "",
      );
      assert.ok(String(result).includes("图片保存失败"));
      assert.equal(rows.length, 0);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("残留的 img 标记会从反馈正文 / 补充内容 / 关单理由中清理", async () => {
    const { actions, rows, comments } = createHarness({ cooldown: 0 });
    const img = '<img width="10" height="20" src="https://multimedia.nt.qq.com.cn/a.png"/>';
    await actions.get("feedback")!(
      { session: session() },
      `查佬的知识库 ${img}`,
    );
    assert.equal(rows[0].content, "查佬的知识库");

    await actions.get("feedback.comment")!(
      { session: session("10001") },
      1,
      `补充说明 ${img}`,
    );
    assert.equal(comments[0].content, "补充说明");

    await actions.get("feedback.close")!(
      { session: { ...session("admin"), user: { authority: 3 } } },
      1,
      `已修复 ${img}`,
    );
    assert.equal(rows[0].closeReason, "已修复");
  });
});
