import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FeedbackPlugin } from "../src/plugins/feedback";
import { FeedbackImageStore } from "../src/plugins/feedback/images";
import { TutorialAuth } from "../src/plugins/tutorial/auth";
import {
  registerFeedbackRoutes,
  type FeedbackWebDb,
} from "../src/plugins/feedback/web";
import type {
  FeedbackCommentRow,
  FeedbackRow,
} from "../src/services/database";
import type { RouteContext, RouterLike } from "../src/plugins/tutorial/router";

interface ResponseLike {
  status: number;
  headers: Record<string, string>;
  body: unknown;
  redirectTo?: string;
  set(name: string, value: string): void;
  redirect(url: string): void;
}

interface CallOptions {
  query?: Record<string, unknown>;
  params?: Record<string, string>;
  body?: unknown;
  cookie?: string;
  headers?: Record<string, string>;
}

function feedbackRow(overrides: Partial<FeedbackRow> = {}): FeedbackRow {
  const now = Date.now();
  return {
    id: 1,
    userId: "user-1",
    userName: "缺氧老玩家",
    channelId: "normal-group",
    platform: "qq",
    content: "页面数据不对",
    status: "pending",
    replyContent: "",
    repliedBy: "",
    createdAt: now - 3600_000,
    repliedAt: 0,
    closedBy: "",
    closedAt: 0,
    closeReason: "",
    ...overrides,
  };
}

interface HarnessOptions {
  adminIds?: string[];
  allowProactive?: boolean;
  sendStatus?: "sent" | "failed" | "unavailable" | "timeout";
  sendError?: string;
  userIds?: string[];
}

const tempDirs: string[] = [];
const PNG_1X1_BUFFER = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nXQAAAAASUVORK5CYII=",
  "base64",
);

afterEach(async () => {
  while (tempDirs.length) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function readStream(body: any): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of body) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

async function createHarness(options: HarnessOptions = {}) {
  const auth = new TutorialAuth();
  const imageDir = await fs.mkdtemp(join(tmpdir(), "oni-feedback-web-img-"));
  tempDirs.push(imageDir);
  const imageStore = new FeedbackImageStore(imageDir);
  const rows: FeedbackRow[] = [];
  const comments: FeedbackCommentRow[] = [];
  let nextCommentId = 1;
  const pushedReplies: any[] = [];
  const pushedClosed: any[] = [];
  const directMessages: any[] = [];

  const db: FeedbackWebDb & {
    rows: FeedbackRow[];
    comments: FeedbackCommentRow[];
    replyFeedback: any;
    closeFeedback: any;
  } = {
    rows,
    comments,
    async getFeedback(id: number) {
      return rows.find((row) => row.id === id);
    },
    async listOpenFeedbacksPage(query: any) {
      const pendingTotal = rows.filter((r) => r.status === "pending").length;
      const repliedTotal = rows.filter((r) => r.status === "replied").length;
      const closedTotal = rows.filter((r) => r.status === "closed").length;
      let open = rows
        .filter((r) => r.status !== "closed")
        .sort((a, b) => b.createdAt - a.createdAt);
      if (query.status === "pending" || query.status === "replied") {
        open = open.filter((r) => r.status === query.status);
      }
      const keyword = String(query.keyword ?? "").toLowerCase();
      if (keyword) {
        open = open.filter(
          (r) =>
            r.content.toLowerCase().includes(keyword) ||
            r.userName.toLowerCase().includes(keyword) ||
            r.userId.toLowerCase().includes(keyword) ||
            r.channelId.toLowerCase().includes(keyword),
        );
      }
      const offset = query.offset ?? 0;
      const limit = query.limit ?? 10;
      return {
        entries: open.slice(offset, offset + limit),
        total: open.length,
        pendingTotal,
        repliedTotal,
        closedTotal,
      };
    },
    async listFeedbacks(query: any) {
      const pendingTotal = rows.filter((r) => r.status === "pending").length;
      const repliedTotal = rows.filter((r) => r.status === "replied").length;
      const closedTotal = rows.filter((r) => r.status === "closed").length;
      let list = rows
        .slice()
        .sort((a, b) => b.createdAt - a.createdAt);
      if (query.status) list = list.filter((r) => r.status === query.status);
      const keyword = String(query.keyword ?? "").toLowerCase();
      if (keyword) {
        list = list.filter(
          (r) =>
            r.content.toLowerCase().includes(keyword) ||
            r.userName.toLowerCase().includes(keyword) ||
            r.channelId.toLowerCase().includes(keyword),
        );
      }
      const offset = query.offset ?? 0;
      const limit = query.limit ?? 10;
      return {
        entries: list.slice(offset, offset + limit),
        total: list.length,
        pendingTotal,
        repliedTotal,
        closedTotal,
      };
    },
    async listFeedbackComments(feedbackId: number) {
      return comments
        .filter((item) => item.feedbackId === feedbackId)
        .sort((a, b) => a.createdAt - b.createdAt);
    },
    async addFeedbackComment(feedbackId: number, entry: any) {
      const row = rows.find((item) => item.id === feedbackId);
      if (!row) throw new Error(`工单 #${feedbackId} 不存在`);
      if (row.status === "closed") {
        throw new Error(`工单 #${feedbackId} 已关闭，无法继续讨论`);
      }
      const comment: FeedbackCommentRow = {
        id: nextCommentId++,
        feedbackId,
        userId: String(entry.userId ?? ""),
        userName: String(entry.userName ?? ""),
        role: entry.role,
        content: String(entry.content ?? ""),
        createdAt: Date.now(),
      };
      comments.push(comment);
      if (entry.role === "admin") {
        row.status = "replied";
        row.replyContent = comment.content;
        row.repliedBy = comment.userName;
        row.repliedAt = comment.createdAt;
      }
      return comment;
    },
    async replyFeedback(
      id: number,
      content: string,
      repliedBy: string,
      userId = "",
    ) {
      await db.addFeedbackComment(id, {
        role: "admin",
        userId,
        userName: repliedBy,
        content,
      });
      return rows.find((row) => row.id === id)!;
    },
    async closeFeedback(id: number, closedBy: string, reason = "") {
      const row = rows.find((item) => item.id === id);
      if (!row) throw new Error(`工单 #${id} 不存在`);
      if (row.status === "closed") throw new Error(`工单 #${id} 已经关闭`);
      if (!String(reason ?? "").trim()) {
        throw new Error("关单理由不能为空（例如：已修复 / 重复反馈）");
      }
      row.status = "closed";
      row.closedBy = closedBy;
      row.closedAt = Date.now();
      row.closeReason = String(reason).trim();
      comments.push({
        id: nextCommentId++,
        feedbackId: id,
        userId: "",
        userName: closedBy,
        role: "system",
        content: `关闭了工单：${row.closeReason}`,
        createdAt: row.closedAt,
      });
      return row;
    },
  };

  const bindings = [
    { aid: 10, bid: 10, pid: "user-1", platform: "qq" },
    { aid: 11, bid: 11, pid: "wiki-user", platform: "qq" },
    { aid: 12, bid: 12, pid: "admin-user", platform: "qq" },
    { aid: 13, bid: 13, pid: "authority-2-user", platform: "qq" },
  ];
  const users = [
    { id: 10, authority: 1 },
    { id: 11, authority: 1 },
    { id: 12, authority: 0 },
    { id: 13, authority: 2 },
  ];
  const channels = [
    { id: "wiki-group", platform: "qq", defaultAuthority: 2 },
    { id: "normal-group", platform: "qq", defaultAuthority: 0 },
  ];
  const koishiDb = {
    async get(table: string, query: any = {}, fields?: string[]) {
      let source: any[] = [];
      if (table === "binding") source = bindings;
      else if (table === "user") source = users;
      else if (table === "channel") source = channels;
      else if (table === "feedbacks") source = rows;
      const filtered = source.filter((row) =>
        Object.entries(query ?? {}).every(
          ([key, value]) => (row as any)[key] === value,
        ),
      );
      if (Array.isArray(fields)) {
        return filtered.map((row) =>
          Object.fromEntries(fields.map((field) => [field, (row as any)[field]])),
        );
      }
      return filtered.map((row) => ({ ...row }));
    },
  };

  const memberChecks: Array<{ groupId: string; userId: string }> = [];
  const bots = [
    {
      platform: "qq",
      isActive: true,
      internal: {
        async getGuildMember(groupId: string, userId: string) {
          memberChecks.push({ groupId, userId });
          if (groupId === "wiki-group" && userId === "wiki-user") {
            return { user: { id: userId } };
          }
          throw new Error("not a member");
        },
        async getGuildBotState(groupId: string) {
          return { allow_proactive_msg: options.allowProactive ?? true };
        },
      },
    },
  ];

  const sync: any = {
    setWatchedChangeReporter() {},
    watchedTicketState() {
      return { reported: {} };
    },
    async saveWatchedTicketState() {},
    async acknowledgeClosedTicket() {
      return 0;
    },
    feedbackPageUrl() {
      return "https://klei.test/feedback";
    },
    enqueueDirectMessage(message: any) {
      directMessages.push(message);
      return true;
    },
    async pushFeedbackReplyAwait(row: any) {
      pushedReplies.push(row);
      return {
        queued: true,
        status: options.sendStatus ?? "sent",
        ...(options.sendError ? { error: options.sendError } : {}),
      };
    },
    async pushFeedbackClosedAwait(row: any) {
      pushedClosed.push(row);
      return {
        queued: true,
        status: options.sendStatus ?? "sent",
        ...(options.sendError ? { error: options.sendError } : {}),
      };
    },
  };

  const actions = new Map<string, any>();
  const ctx: any = {
    oniDb: db,
    oniSync: sync,
    bots,
    database: koishiDb,
    get() {
      return undefined;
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
  const config: any = {
    domain: "klei.test",
    tutorialBaseUrl: "https://feedback.test",
    tutorialAdminIds: options.adminIds ?? ["admin-user"],
    feedbackCloseAuthority: 2,
    feedbackNotifyGroupIds: ["admin-group"],
    notifyGroupIds: ["normal-group"],
    notifyBotPlatform: "qq",
  };
  const host = new FeedbackPlugin(ctx, config);

  const routes = new Map<string, (c: RouteContext) => unknown>();
  const router: RouterLike = {
    get(path, handler) {
      routes.set(`GET ${path}`, handler);
    },
    post(path, handler) {
      routes.set(`POST ${path}`, handler);
    },
  };
  registerFeedbackRoutes({ router } as any, config, {
    auth,
    db,
    sync,
    host,
    ctx,
    database: koishiDb,
    bots,
    imageStore,
    config,
    memberCacheTtlMs: 0,
  });

  async function call(
    method: "GET" | "POST",
    path: string,
    callOptions: CallOptions = {},
  ): Promise<ResponseLike> {
    const handler = routes.get(`${method} ${path}`);
    assert.ok(handler, `未注册路由 ${method} ${path}`);
    const response: ResponseLike = {
      status: 200,
      headers: {},
      body: undefined,
      set(name, value) {
        this.headers[name.toLowerCase()] = value;
      },
      redirect(url) {
        this.redirectTo = url;
        this.status = 302;
      },
    };
    const headers: Record<string, string> = { ...(callOptions.headers ?? {}) };
    if (callOptions.cookie) headers.cookie = callOptions.cookie;
    const context = {
      params: callOptions.params ?? {},
      query: callOptions.query ?? {},
      headers,
      request: { body: callOptions.body },
      method,
      set: response.set.bind(response),
      redirect: response.redirect.bind(response),
    };
    Object.defineProperty(context, "status", {
      get: () => response.status,
      set: (value: number) => {
        response.status = value;
      },
    });
    Object.defineProperty(context, "body", {
      get: () => response.body,
      set: (value: unknown) => {
        response.body = value;
      },
    });
    await handler(context as RouteContext);
    return response;
  }

  function cookiePair(setCookie: string): string {
    return setCookie.split(";")[0];
  }

  async function login(
    userId: string,
    displayName?: string,
    confirmChannelId?: string,
  ): Promise<string> {
    const page = await call("GET", "/feedback/login");
    assert.equal(page.status, 200);
    const match = String(page.body).match(
      /确认登录 ([A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4})/,
    );
    assert.ok(match, "登录页应显示确认登录指令");
    const code = match![1].replace("-", "");
    const browserCookie = cookiePair(page.headers["set-cookie"] || "");
    assert.ok(browserCookie.includes("oni_tutorial_login="));
    assert.equal(
      auth.approveLoginCode(code, userId, displayName, {
        channelId: confirmChannelId,
        platform: "qq",
        isDirect: !confirmChannelId,
      }),
      "ok",
    );
    const done = await call("GET", "/feedback/login/status", {
      query: { code },
      cookie: browserCookie,
    });
    assert.equal(done.status, 200);
    const data = JSON.parse(String(done.body));
    assert.equal(data.confirmed, true);
    const sessionSetCookie = done.headers["set-cookie"];
    assert.ok(sessionSetCookie && sessionSetCookie.includes("oni_tutorial_session="));
    return cookiePair(sessionSetCookie!);
  }

  return {
    auth,
    db,
    rows,
    comments,
    sync,
    ctx,
    config,
    host,
    actions,
    bots,
    koishiDb,
    imageStore,
    pushedReplies,
    pushedClosed,
    directMessages,
    memberChecks,
    call,
    login,
    cookiePair,
  };
}

describe("工单网页：列表与页面", () => {
  it("首页只展示未关闭工单卡片，包含回复 / 关单按钮与讨论", async () => {
    const h = await createHarness();
    h.rows.push(
      feedbackRow({ id: 1, content: "第一条反馈", status: "pending", createdAt: Date.now() - 3000 }),
      feedbackRow({
        id: 2,
        userId: "user-2",
        userName: "托德君",
        content: "Quote模板的显示有问题",
        status: "replied",
        replyContent: "已经修正",
        repliedBy: "Charles",
        createdAt: Date.now() - 2000,
      }),
      feedbackRow({ id: 3, content: "已关闭的历史工单", status: "closed", closedBy: "Charles", closedAt: Date.now(), closeReason: "重复反馈", createdAt: Date.now() - 1000 }),
    );
    h.comments.push(
      {
        id: 1,
        feedbackId: 2,
        userId: "admin-user",
        userName: "Charles",
        role: "admin",
        content: "已经修正，等待确认",
        createdAt: Date.now() - 500,
      },
      {
        id: 2,
        feedbackId: 3,
        userId: "admin-user",
        userName: "Charles",
        role: "admin",
        content: "已关闭工单里的讨论",
        createdAt: Date.now() - 400,
      },
    );

    const home = await h.call("GET", "/feedback");
    assert.equal(home.status, 200);
    const html = String(home.body);
    assert.ok(html.includes("缺氧<span>工单</span>"));
    assert.ok(html.includes("工单 #1"));
    assert.ok(html.includes("工单 #2"));
    assert.ok(!html.includes("工单 #3"), "首页不应展示已关闭工单");
    assert.ok(html.includes("data-action=\"reply\""));
    assert.ok(html.includes("data-action=\"close\""));
    assert.ok(html.includes("已回复"));
    assert.ok(html.includes("待回复"));
    assert.ok(html.includes("已经修正，等待确认"));
    assert.ok(html.includes("讨论（1 条）"));
    assert.ok(html.includes('details class="ticket-discussion"'), "首页讨论应折叠");
    assert.ok(html.includes('details class="ticket-discussion">') && !html.includes('<details class="ticket-discussion" open'), "折叠讨论默认不展开");
    assert.ok(!html.includes("/tutorial/license"), "工单页脚不显示授权协议");
    assert.ok(html.includes("ticket-card"));
    assert.ok(html.includes("没有权限关闭工单"), "弹窗脚本应含无权限提示");
    assert.ok(html.includes("/api/feedback/reply"));
    assert.ok(html.includes("/api/feedback/close"));

    const closed = await h.call("GET", "/feedback/closed");
    assert.equal(closed.status, 200);
    const closedHtml = String(closed.body);
    assert.ok(closedHtml.includes("已关闭工单"));
    assert.ok(closedHtml.includes("工单 #3"));
    assert.ok(!closedHtml.includes("工单 #1"));
    assert.ok(closedHtml.includes("重复反馈"));
    assert.ok(closedHtml.includes("已关闭工单里的讨论"));
    assert.ok(closedHtml.includes('details class="ticket-discussion"'), "已关闭工单讨论同样折叠");
    assert.ok(!closedHtml.includes("data-action=\"close\""), "已关闭工单不再显示操作按钮");

    const detail = await h.call("GET", "/feedback/t/:id", { params: { id: "2" } });
    assert.equal(detail.status, 200);
    assert.ok(String(detail.body).includes("Quote模板的显示有问题"));

    const missing = await h.call("GET", "/feedback/t/:id", { params: { id: "99" } });
    assert.equal(missing.status, 404);
  });
});

describe("工单网页：设备码登录与角色权限", () => {
  it("登录页使用设备码，登录后普通用户可以补充自己的工单、不能回复他人工单或关单", async () => {
    const h = await createHarness();
    h.rows.push(
      feedbackRow({ id: 1, userId: "user-1", content: "我的工单" }),
      feedbackRow({ id: 2, userId: "user-2", content: "别人的工单" }),
    );

    const longName = "缺氧老玩家超长昵称测试用户123";
    const cookie = await h.login("user-1", longName, "normal-group");

    const home = await h.call("GET", "/feedback", { cookie });
    const html = String(home.body);
    assert.ok(html.includes("普通用户"));
    assert.ok(!html.includes("role-badge wiki"));
    assert.ok(!html.includes("role-badge admin"));
    assert.ok(
      html.includes(">缺氧老玩家超长昵称测试用户12…<"),
      "过长昵称只显示前 15 个字符",
    );
    assert.ok(html.includes(`title="${longName}"`), "悬停 title 保留完整昵称");

    const own = await h.call("POST", "/api/feedback/reply", {
      cookie,
      body: { id: 1, content: "我补充一下截图" },
    });
    assert.equal(own.status, 200);
    const ownData = JSON.parse(String(own.body));
    assert.equal(ownData.ok, true);
    const ownComment = h.comments.find((item) => item.feedbackId === 1);
    assert.equal(ownComment?.role, "user");
    assert.equal(ownComment?.userId, "user-1");
    assert.equal(ownComment?.content, "我补充一下截图");
    assert.equal(h.pushedReplies.length, 0, "提交者补充不走管理员回推");
    const afterOwn = await h.call("GET", "/feedback", { cookie });
    assert.ok(
      String(afterOwn.body).includes(">缺氧老玩家超长昵称测试用户12…</strong>"),
      "评论里的过长昵称同样只显示前 15 个字符",
    );

    const other = await h.call("POST", "/api/feedback/reply", {
      cookie,
      body: { id: 2, content: "路过插一句" },
    });
    assert.equal(other.status, 403);
    assert.ok(String(JSON.parse(String(other.body)).error).includes("没有权限"));

    const close = await h.call("POST", "/api/feedback/close", {
      cookie,
      body: { id: 2, reason: "已修复" },
    });
    assert.equal(close.status, 403);
    assert.ok(
      String(JSON.parse(String(close.body)).error).includes("没有权限关闭工单"),
    );
    assert.equal(h.rows.find((r) => r.id === 2)?.status, "pending");

    // 未登录时操作接口返回 401
    const guest = await h.call("POST", "/api/feedback/reply", {
      body: { id: 1, content: "游客" },
    });
    assert.equal(guest.status, 401);
  });

  it("wiki 组（channel-authority 二级群成员）可以回复与关闭他人工单，标识与管理员区分", async () => {
    const h = await createHarness();
    h.rows.push(feedbackRow({ id: 1, userId: "user-1", content: "需要处理" }));

    const cookie = await h.login("wiki-user", "Wiki编辑");
    const home = await h.call("GET", "/feedback", { cookie });
    assert.ok(
      h.memberChecks.some(
        (item) => item.groupId === "wiki-group" && item.userId === "wiki-user",
      ),
      "应查询 QQ 群成员接口",
    );
    const html = String(home.body);
    assert.ok(html.includes("role-badge wiki\">wiki组"), "wiki 组使用独立标识");
    assert.ok(!html.includes("role-badge admin\">管理员"));

    const reply = await h.call("POST", "/api/feedback/reply", {
      cookie,
      body: { id: 1, content: "已定位问题" },
    });
    assert.equal(reply.status, 200);
    const replyData = JSON.parse(String(reply.body));
    assert.equal(replyData.ok, true);
    assert.equal(replyData.notified, true);
    assert.equal(replyData.warning, undefined);
    assert.equal(h.pushedReplies.length, 1);
    assert.equal(h.pushedReplies[0].channelId, "normal-group");
    const adminComment = h.comments.find((item) => item.role === "admin");
    assert.equal(adminComment?.userId, "wiki-user");
    assert.equal(h.rows[0].status, "replied");

    const close = await h.call("POST", "/api/feedback/close", {
      cookie,
      body: { id: 1, reason: "已修复" },
    });
    assert.equal(close.status, 200);
    const closeData = JSON.parse(String(close.body));
    assert.equal(closeData.ok, true);
    assert.equal(closeData.notified, true);
    assert.equal(h.pushedClosed.length, 1);
    assert.equal(h.rows[0].status, "closed");
    assert.ok(h.comments.some((item) => item.role === "system"));
  });

  it("教程管理员可以回复和关闭工单，显示管理员标识", async () => {
    const h = await createHarness();
    h.rows.push(feedbackRow({ id: 1, userId: "user-1" }));
    const cookie = await h.login("admin-user", "管理员", "normal-group");
    const home = await h.call("GET", "/feedback", { cookie });
    assert.ok(String(home.body).includes("role-badge admin\">管理员"));

    const reply = await h.call("POST", "/api/feedback/reply", {
      cookie,
      body: { id: 1, content: "管理员回复" },
    });
    assert.equal(reply.status, 200);
    const close = await h.call("POST", "/api/feedback/close", {
      cookie,
      body: { id: 1, reason: "已处理" },
    });
    assert.equal(close.status, 200);
  });

  it("只认群成员：个人拥有二级 Koishi 权限但不在二级群里，仍不是 wiki 组", async () => {
    const h = await createHarness();
    h.rows.push(feedbackRow({ id: 1, userId: "user-1" }));
    const cookie = await h.login("authority-2-user", "二级用户");
    const home = await h.call("GET", "/feedback", { cookie });
    const html = String(home.body);
    assert.ok(html.includes("普通用户"));
    assert.ok(!html.includes("role-badge wiki"));

    const close = await h.call("POST", "/api/feedback/close", {
      cookie,
      body: { id: 1, reason: "已处理" },
    });
    assert.equal(close.status, 403);
    assert.equal(h.rows[0].status, "pending");
  });

  it("退出登录后旧 session 失效", async () => {
    const h = await createHarness();
    const cookie = await h.login("wiki-user", "Wiki编辑", "wiki-group");
    const logout = await h.call("POST", "/feedback/logout", { cookie });
    assert.equal(logout.status, 302);
    assert.equal(logout.redirectTo, "/feedback");
    assert.ok(String(logout.headers["set-cookie"]).includes("Max-Age=0"));

    const after = await h.call("GET", "/feedback", { cookie });
    assert.ok(!String(after.body).includes("wiki组"));
    const api = await h.call("POST", "/api/feedback/close", {
      cookie,
      body: { id: 1, reason: "x" },
    });
    assert.equal(api.status, 401);
  });
});

describe("工单网页：主动消息发送检测", () => {
  it("群未开启主动消息时回复 / 关单仍落库，但接口返回机器人没有权限的警告", async () => {
    const h = await createHarness({ allowProactive: false });
    h.rows.push(feedbackRow({ id: 1, userId: "user-1" }));
    const cookie = await h.login("wiki-user", "Wiki编辑", "wiki-group");

    const reply = await h.call("POST", "/api/feedback/reply", {
      cookie,
      body: { id: 1, content: "回复内容" },
    });
    assert.equal(reply.status, 200);
    const replyData = JSON.parse(String(reply.body));
    assert.equal(replyData.ok, true);
    assert.equal(replyData.notified, false);
    assert.ok(
      replyData.warning.includes("机器人没有权限") &&
        replyData.warning.includes("主动消息"),
      `应提示机器人没有主动消息权限：${replyData.warning}`,
    );
    assert.equal(h.pushedReplies.length, 0, "明确无权限时不再入队");
    assert.equal(h.rows[0].status, "replied", "回复内容仍应落库");

    const close = await h.call("POST", "/api/feedback/close", {
      cookie,
      body: { id: 1, reason: "已修复" },
    });
    assert.equal(close.status, 200);
    const closeData = JSON.parse(String(close.body));
    assert.equal(closeData.ok, true);
    assert.equal(closeData.notified, false);
    assert.ok(closeData.warning.includes("机器人没有权限"));
    assert.equal(h.pushedClosed.length, 0);
    assert.equal(h.rows[0].status, "closed", "关单仍应落库");
  });

  it("实际发送失败（平台拒绝 / 403）时网页接口返回通知未发出原因", async () => {
    const h = await createHarness({
      allowProactive: true,
      sendStatus: "failed",
      sendError: "403 forbidden: proactive message not allowed",
    });
    h.rows.push(feedbackRow({ id: 1, userId: "user-1" }));
    const cookie = await h.login("wiki-user", "Wiki编辑", "wiki-group");

    const reply = await h.call("POST", "/api/feedback/reply", {
      cookie,
      body: { id: 1, content: "回复内容" },
    });
    const data = JSON.parse(String(reply.body));
    assert.equal(data.ok, true);
    assert.equal(data.notified, false);
    assert.ok(data.warning.includes("机器人没有权限"), data.warning);

    const close = await h.call("POST", "/api/feedback/close", {
      cookie,
      body: { id: 1, reason: "已修复" },
    });
    const closeData = JSON.parse(String(close.body));
    assert.equal(closeData.ok, true);
    assert.equal(closeData.notified, false);
    assert.ok(closeData.warning.includes("机器人没有权限"), closeData.warning);
  });

  it("提交者补充内容时管理员群没有主动消息权限也会给出警告", async () => {
    const h = await createHarness({ allowProactive: false });
    h.rows.push(feedbackRow({ id: 1, userId: "user-1" }));
    const cookie = await h.login("user-1", "缺氧老玩家", "normal-group");
    const reply = await h.call("POST", "/api/feedback/reply", {
      cookie,
      body: { id: 1, content: "补充一句" },
    });
    const data = JSON.parse(String(reply.body));
    assert.equal(data.ok, true);
    assert.equal(data.notified, false);
    assert.ok(String(data.warning).includes("管理员群"));
  });
});

describe("工单网页：图片", () => {
  it("卡片展示图片，图片路由返回原图并拒绝非法文件名", async () => {
    const h = await createHarness();
    const image = await h.imageStore.saveBytes(PNG_1X1_BUFFER);
    h.rows.push(feedbackRow({ id: 1, content: "", images: [image] }));

    const home = await h.call("GET", "/feedback");
    const html = String(home.body);
    assert.ok(html.includes(`src="/feedback/image/${image.file}"`));
    assert.ok(html.includes("（见图片）"));

    const res = await h.call("GET", "/feedback/image/:filename", {
      params: { filename: image.file },
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers["content-type"], "image/png");
    assert.equal(res.headers["cache-control"], "public, max-age=31536000, immutable");
    const bytes = await readStream(res.body);
    assert.equal(bytes.length, PNG_1X1_BUFFER.length);
    assert.deepEqual(bytes, PNG_1X1_BUFFER);

    const bad = await h.call("GET", "/feedback/image/:filename", {
      params: { filename: "../secret.png" },
    });
    assert.equal(bad.status, 404);
  });

  it("评论里的图片也会渲染在讨论区", async () => {
    const h = await createHarness();
    const image = await h.imageStore.saveBytes(PNG_1X1_BUFFER);
    h.rows.push(feedbackRow({ id: 1, content: "问题" }));
    h.comments.push({
      id: 1,
      feedbackId: 1,
      userId: "user-1",
      userName: "缺氧老玩家",
      role: "user",
      content: "",
      createdAt: Date.now(),
      images: [image],
    });
    const detail = await h.call("GET", "/feedback/t/:id", {
      params: { id: "1" },
    });
    const html = String(detail.body);
    assert.ok(html.includes(`src="/feedback/image/${image.file}"`));
    assert.ok(html.includes("（见图片）"));
  });
});

describe("工单图片存储", () => {
  it("解析 data URI 图片尺寸并拒绝伪造图片/非法扩展名", async () => {
    const dir = await fs.mkdtemp(join(tmpdir(), "oni-feedback-img-store-"));
    tempDirs.push(dir);
    const store = new FeedbackImageStore(dir);
    const saved = await store.saveSource(
      {},
      {
        src: `data:image/png;base64,${PNG_1X1_BUFFER.toString("base64")}`,
      },
    );
    assert.ok(saved.file.endsWith(".png"));
    assert.equal(saved.width, 1);
    assert.equal(saved.height, 1);
    const info = await store.getImage(saved.file);
    assert.ok(info);
    assert.equal(info!.contentType, "image/png");

    await assert.rejects(
      () =>
        store.saveSource(
          {},
          { src: "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=" },
        ),
      /只支持 png/,
    );
    await assert.rejects(
      () =>
        store.saveSource(
          {},
          { src: "data:image/png;base64,aGVsbG8=" },
        ),
      /只支持 png/,
    );
    assert.equal(await store.getImage("../secret.png"), null);
  });
});
