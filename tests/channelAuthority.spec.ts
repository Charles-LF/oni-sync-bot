import assert from "node:assert/strict";
import {
  ChannelAuthorityPlugin,
  createElevatedUser,
  resolveChannelAuthority,
} from "../src/plugins/channel-authority.plugin";

interface HarnessOptions {
  rows?: Array<{ platform: string; id: string; defaultAuthority?: number; assignee?: string }>;
  getChannelThrows?: boolean;
}

/** 只实现频道默认权限用到的 ctx / database 能力 */
function createHarness(options: HarnessOptions = {}) {
  const store = new Map<string, any>();
  for (const row of options.rows ?? []) {
    store.set(`${row.platform}:${row.id}`, { ...row });
  }

  let queries = 0;
  const database = {
    async getChannel(platform: string, id: string, fields?: string[]) {
      queries++;
      if (options.getChannelThrows) throw new Error("db down");
      const row = store.get(`${platform}:${id}`);
      if (!row) return undefined;
      if (!fields) return { ...row };
      return Object.fromEntries(fields.map((field) => [field, row[field]]));
    },
    async setChannel(platform: string, id: string, patch: any) {
      const key = `${platform}:${id}`;
      const row = store.get(key);
      if (!row) return { matched: 0 };
      Object.assign(row, patch);
      return { matched: 1 };
    },
    async createChannel(platform: string, id: string, data: any) {
      const row = { platform, id, ...data };
      store.set(`${platform}:${id}`, row);
      return row;
    },
  };

  const middlewares: Array<{ fn: Function; prepend: boolean }> = [];
  const actions = new Map<string, Function>();
  const events = new Map<string, Function[]>();

  const ctx: any = {
    database,
    model: { extend: () => undefined },
    on(name: string, callback: Function) {
      const list = events.get(name) ?? [];
      list.push(callback);
      events.set(name, list);
      return () => undefined;
    },
    middleware(fn: Function, prepend: boolean) {
      middlewares.push({ fn, prepend });
      return () => undefined;
    },
    command(name: string) {
      const commandName = name.split(" ")[0];
      const chain: any = {
        alias: () => chain,
        action: (fn: Function) => {
          actions.set(commandName, fn);
          return chain;
        },
      };
      return chain;
    },
  };

  new ChannelAuthorityPlugin(ctx, {} as any);

  return {
    ctx,
    store,
    database,
    middlewares,
    actions,
    events,
    queries: () => queries,
  };
}

/** 执行插件注册的第一个中间件，返回是否调用了 next */
async function runMiddleware(
  harness: ReturnType<typeof createHarness>,
  session: any,
): Promise<boolean> {
  const mw = harness.middlewares[0];
  let called = false;
  await mw.fn(session, async () => {
    called = true;
  });
  return called;
}

function session(overrides: Record<string, any> = {}): any {
  return {
    isDirect: false,
    platform: "qq",
    channelId: "group-1",
    guildId: "group-1",
    selfId: "bot",
    userId: "user-1",
    user: { id: 1, flag: 0, authority: 1, permissions: [], locales: [] },
    ...overrides,
  };
}

describe("频道默认权限：纯逻辑", () => {
  it("取用户与频道权限的较大值", () => {
    assert.equal(resolveChannelAuthority(1, 3), 3);
    assert.equal(resolveChannelAuthority(3, 2), 3);
    assert.equal(resolveChannelAuthority(0, 0), 0);
    assert.equal(resolveChannelAuthority(undefined, 2), 2);
    assert.equal(resolveChannelAuthority(2, undefined), 2);
    assert.equal(resolveChannelAuthority(undefined, undefined), 0);
  });

  it("负数按 0 处理，不会降级", () => {
    assert.equal(resolveChannelAuthority(4, -1), 4);
    assert.equal(resolveChannelAuthority(-5, 0), 0);
  });

  it("提升视图只覆盖 authority，写入不会回写原用户", () => {
    const original = {
      id: 1,
      flag: 0,
      authority: 1,
      permissions: ["a"],
      locales: ["zh"],
    };
    const elevated = createElevatedUser(original, 3);

    assert.equal(elevated.authority, 3);
    assert.deepEqual(elevated.permissions, ["a"]);
    assert.notEqual(elevated, original);

    // 模拟会话结束时 Koishi 的落库动作：视图必须提供空实现的 $update
    elevated.authority = 4;
    elevated.$update();
    assert.equal(original.authority, 1, "原用户对象不能被修改");

    elevated.$merge({ authority: 2 });
    assert.equal(elevated.authority, 2, "$merge 只更新视图");
    assert.equal(original.authority, 1);
  });
});

describe("频道默认权限：全局中间件", () => {
  it("以 prepend 方式注册，先于命令解析执行", () => {
    const harness = createHarness();
    assert.equal(harness.middlewares.length, 1);
    assert.equal(harness.middlewares[0].prepend, true);
  });

  it("把 defaultAuthority 加入 attach 阶段的频道字段收集", () => {
    const harness = createHarness();
    const listeners = harness.events.get("before-attach-channel") ?? [];
    assert.equal(listeners.length, 1);

    const fields = new Set<string>();
    listeners[0](session(), fields);
    assert.ok(fields.has("defaultAuthority"));
  });

  it("频道配置高于用户权限时临时提升", async () => {
    const harness = createHarness({
      rows: [{ platform: "qq", id: "group-1", defaultAuthority: 3 }],
    });
    const s = session();
    const originalUser = s.user;

    assert.equal(await runMiddleware(harness, s), true);
    assert.equal(s.user.authority, 3);
    assert.notEqual(s.user, originalUser);
    assert.equal(originalUser.authority, 1, "原用户权限不受影响");
  });

  it("用户权限更高时保持原值（不降级）", async () => {
    const harness = createHarness({
      rows: [{ platform: "qq", id: "group-1", defaultAuthority: 2 }],
    });
    const s = session({ user: { id: 1, authority: 4 } });

    await runMiddleware(harness, s);
    assert.equal(s.user.authority, 4);
  });

  it("频道未配置默认权限时完全不干预", async () => {
    const harness = createHarness();
    const s = session();
    const originalUser = s.user;

    await runMiddleware(harness, s);
    assert.equal(s.user, originalUser);
  });

  it("私聊没有频道信息，直接跳过（也不查库）", async () => {
    const harness = createHarness({
      rows: [{ platform: "qq", id: "group-1", defaultAuthority: 3 }],
    });
    const s = session({ isDirect: true });
    const originalUser = s.user;

    await runMiddleware(harness, s);
    assert.equal(s.user, originalUser);
    assert.equal(harness.queries(), 0);
  });

  it("session.user 尚未 attach 时主动读取一次", async () => {
    const harness = createHarness({
      rows: [{ platform: "qq", id: "group-1", defaultAuthority: 2 }],
    });
    let observed = 0;
    const s = session({
      user: undefined,
      observeUser: async () => {
        observed++;
        return { id: 1, flag: 0, authority: 0, permissions: [], locales: [] };
      },
    });

    await runMiddleware(harness, s);
    assert.equal(observed, 1);
    assert.equal(s.user.authority, 2);
  });

  it("读库异常时不抛错，正常放行消息", async () => {
    const harness = createHarness({ getChannelThrows: true });
    const s = session();
    const originalUser = s.user;

    assert.equal(await runMiddleware(harness, s), true);
    assert.equal(s.user, originalUser);
  });

  it("同一频道在缓存期内只查一次库", async () => {
    const harness = createHarness({
      rows: [{ platform: "qq", id: "group-1", defaultAuthority: 2 }],
    });

    await runMiddleware(harness, session());
    await runMiddleware(harness, session());
    assert.equal(harness.queries(), 1);
  });
});

describe("频道默认权限：管理命令", () => {
  it("查看命令展示频道默认权限与实际生效等级", async () => {
    const harness = createHarness({
      rows: [{ platform: "qq", id: "group-1", defaultAuthority: 2 }],
    });
    const s = session({ user: { id: 1, authority: 1 } });

    const reply = await harness.actions.get("channel.authority")!({ session: s });

    assert.ok(String(reply).includes("默认权限：2"));
    assert.ok(String(reply).includes("你的自身权限：1"));
    assert.ok(String(reply).includes("本频道实际生效：2"));
  });

  it("设置命令写入频道记录并使缓存失效", async () => {
    const harness = createHarness({
      rows: [{ platform: "qq", id: "group-1", defaultAuthority: 0, assignee: "bot" }],
    });

    // 先读一次，把 0 写进缓存
    await runMiddleware(harness, session());
    assert.equal(harness.store.get("qq:group-1").defaultAuthority, 0);

    const reply = await harness.actions.get("channel.authority.set")!(
      { session: session() },
      3,
    );
    assert.ok(String(reply).includes("设为 3"));
    assert.equal(harness.store.get("qq:group-1").defaultAuthority, 3);

    // 缓存已失效：下一条消息能立即看到新等级
    const s = session();
    await runMiddleware(harness, s);
    assert.equal(s.user.authority, 3);
  });

  it("频道还没有记录时创建，并把 assignee 设为当前 bot", async () => {
    const harness = createHarness();

    const reply = await harness.actions.get("channel.authority.set")!(
      { session: session() },
      1,
    );

    assert.ok(String(reply).includes("设为 1"));
    const row = harness.store.get("qq:group-1");
    assert.equal(row.defaultAuthority, 1);
    assert.equal(row.assignee, "bot");
    assert.equal(row.guildId, "group-1");
  });

  it("非法等级只回提示，不写库", async () => {
    const harness = createHarness();

    const reply = await harness.actions.get("channel.authority.set")!(
      { session: session() },
      9,
    );

    assert.ok(String(reply).includes("0-4"));
    assert.equal(harness.store.size, 0);
  });

  it("清除命令把默认权限归零", async () => {
    const harness = createHarness({
      rows: [{ platform: "qq", id: "group-1", defaultAuthority: 3 }],
    });

    const reply = await harness.actions.get("channel.authority.clear")!({
      session: session(),
    });

    assert.ok(String(reply).includes("已清除"));
    assert.equal(harness.store.get("qq:group-1").defaultAuthority, 0);
  });

  it("私聊调用管理命令只给提示", async () => {
    const harness = createHarness();

    const setReply = await harness.actions.get("channel.authority.set")!(
      { session: session({ isDirect: true }) },
      2,
    );
    assert.ok(String(setReply).includes("私聊"));

    const clearReply = await harness.actions.get("channel.authority.clear")!({
      session: session({ isDirect: true }),
    });
    assert.ok(String(clearReply).includes("私聊"));
  });
});
