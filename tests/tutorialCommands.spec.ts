import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TutorialPlugin } from "../src/plugins/tutorial";

interface Captured {
  payloads: any[];
}

const dirs: string[] = [];
const disposers: Array<() => void> = [];

async function createPlugin() {
  const dir = await fs.mkdtemp(join(tmpdir(), "oni-tutorial-cmd-"));
  dirs.push(dir);
  const actions = new Map<string, (argv: any, ...args: any[]) => any>();
  const aliases = new Map<string, string[]>();
  const captured: Captured = { payloads: [] };

  const ctx: any = {
    command(name: string, _description?: string) {
      const baseName = name.split(/\s+/)[0];
      const chain: any = {
        alias(value: string) {
          const list = aliases.get(baseName) ?? [];
          list.push(value);
          aliases.set(baseName, list);
          return chain;
        },
        action(fn: any) {
          actions.set(baseName, fn);
          return chain;
        },
      };
      return chain;
    },
    inject(_deps: string[], _callback: (ctx: any) => void) {
      return () => {};
    },
    on(event: string, callback: () => void) {
      if (event === "dispose") disposers.push(callback);
      return () => {};
    },
    get() {
      return undefined;
    },
    logger() {
      return { warn() {}, info() {}, error() {}, debug() {} };
    },
  };

  const config = {
    domain: "klei.test",
    tutorialBaseUrl: "https://tutorial.test",
    tutorialDir: dir,
    tutorialMaxFileSize: 2 * 1024 * 1024,
  };
  const plugin = new TutorialPlugin(ctx, config as any);

  const qqSession = {
    platform: "qq",
    userId: "10001",
    channelId: "user:10001",
    messageId: "m1",
    isDirect: true,
    bot: {
      internal: {
        async sendMessage(_channelId: string, payload: any) {
          captured.payloads.push(payload);
          return { id: "sent" };
        },
      },
    },
  };
  const qqGroupSession = {
    platform: "qq",
    userId: "10001",
    channelId: "group:1",
    guildId: "group:1",
    messageId: "m2",
    isDirect: false,
    bot: qqSession.bot,
  };
  const textSession = {
    platform: "satori",
    userId: "10002",
    channelId: "c1",
  };

  return {
    dir,
    plugin,
    actions,
    aliases,
    captured,
    qqSession,
    qqGroupSession,
    textSession,
    async seed(slug: string, title: string, tags: string[], body: string, published = true, author = "u1") {
      await plugin.storage.save({ slug, author, title, tags, body });
      if (published) await plugin.storage.setPublished(slug, author, true);
    },
  };
}

afterEach(async () => {
  while (disposers.length) {
    try {
      disposers.pop()!();
    } catch {
      // ignore
    }
  }
  while (dirs.length) {
    await fs.rm(dirs.pop()!, { recursive: true, force: true });
  }
});

describe("tutorial/commands 教程编辑", () => {
  it("QQ 返回登录页地址与按钮，不携带任何登录 token", async () => {
    const h = await createPlugin();
    const action = h.actions.get("教程编辑");
    assert.ok(action, "应注册 教程编辑 命令");

    await action!({ session: h.qqSession }, "");
    assert.equal(h.captured.payloads.length, 1);
    const payload = h.captured.payloads[0];
    const markdown = String(payload.markdown.content);
    assert.ok(markdown.includes("https://tutorial.test/tutorial/login"));
    assert.ok(!markdown.includes("?token="), "登录页地址不应携带 token");
    assert.ok(markdown.includes("确认登录"));
    assert.ok(markdown.includes("打开登录页"));

    const button = payload.keyboard.content.rows[0].buttons[0];
    assert.equal(button.action.type, 0);
    assert.equal(button.action.data, "https://tutorial.test/tutorial/login");
  });

  it("确认登录 命令按发送者 userId 绑定登录码，重复确认被拒绝", async () => {
    const h = await createPlugin();
    const confirmAction = h.actions.get("确认登录");
    assert.ok(confirmAction, "应注册 确认登录 命令");
    assert.ok(h.aliases.get("确认登录")?.includes("登录确认"));
    assert.ok(h.aliases.get("确认登录")?.includes("登录码"));

    const missing = await confirmAction!({ session: h.textSession }, "");
    assert.ok(String(missing).includes("确认登录 ABCD-EFGH"));

    const invalid = await confirmAction!({ session: h.textSession }, "BADCODE");
    assert.ok(String(invalid).includes("登录码无效"));

    const browserA = "a".repeat(32);
    const createdA = h.plugin.auth.createLoginCode(browserA);
    await confirmAction!({ session: h.qqGroupSession }, createdA.displayCode);
    const replyA = String(
      h.captured.payloads[h.captured.payloads.length - 1].markdown.content,
    );
    assert.ok(replyA.includes("已确认登录"));

    // 同一个登录码不能被第二个人再次确认
    const used = await confirmAction!({ session: h.textSession }, createdA.displayCode);
    assert.ok(String(used).includes("已经被确认过"));

    const claimedA = h.plugin.auth.claimLoginCode(createdA.code, browserA);
    assert.equal(claimedA.status, "confirmed");
    if (claimedA.status === "confirmed") {
      assert.equal(claimedA.record.userId, "10001");
    }

    // 另一个浏览器/另一个 QQ 用户得到自己的 login 身份
    const browserB = "b".repeat(32);
    const createdB = h.plugin.auth.createLoginCode(browserB);
    const replyB = await confirmAction!({ session: h.textSession }, createdB.displayCode);
    assert.ok(String(replyB).includes("已确认登录"));
    const claimedB = h.plugin.auth.claimLoginCode(createdB.code, browserB);
    assert.equal(claimedB.status, "confirmed");
    if (claimedB.status === "confirmed") {
      assert.equal(claimedB.record.userId, "10002");
    }
  });

  it("确认登录 缺少 userId 时给出错误提示", async () => {
    const h = await createPlugin();
    const action = h.actions.get("确认登录")!;
    const result = await action({ session: { platform: "satori" } }, "ABCD-EFGH");
    assert.ok(String(result).includes("无法获取你的用户信息"));
  });

  it("非 QQ 平台返回纯文本登录页说明", async () => {
    const h = await createPlugin();
    const action = h.actions.get("教程编辑")!;
    const result = await action({ session: h.textSession }, "");
    assert.equal(typeof result, "string");
    assert.ok(result.includes("https://tutorial.test/tutorial/login"));
    assert.ok(result.includes("确认登录"));
  });
});

describe("tutorial/commands 查教程", () => {
  it("注册 查教程 并带 教程 别名", async () => {
    const h = await createPlugin();
    assert.ok(h.actions.has("查教程"));
    assert.ok(h.aliases.get("查教程")?.includes("教程"));
  });

  it("中文标题 / 全拼 / 标签 / 正文摘要都能模糊命中，并返回标题 + 公开链接", async () => {
    const h = await createPlugin();
    await h.seed("power-basics", "电力系统入门", ["新手", "电力"], "介绍电线、电池与发电机");
    await h.seed("automation", "自动化入门", ["自动化"], "使用逻辑门与传感器");

    const action = h.actions.get("查教程")!;
    for (const keyword of ["电力", "dianli", "dlxtrm", "dianlixitongrumen", "电池", "dianchi"]) {
      const result = await action({ session: h.textSession }, keyword);
      assert.equal(typeof result, "string", keyword);
      assert.ok(result.includes("电力系统入门"), `${keyword} 应命中电力系统入门`);
      assert.ok(
        result.includes("https://tutorial.test/tutorials/power-basics"),
        `${keyword} 应返回公开链接`,
      );
    }

    const auto = await action({ session: h.textSession }, "zidonghua");
    assert.ok(auto.includes("自动化入门"));
    assert.ok(auto.includes("https://tutorial.test/tutorials/automation"));

    const bodyMatch = await action({ session: h.textSession }, "逻辑门");
    assert.ok(bodyMatch.includes("自动化入门"));
  });

  it("排序与 查wiki 一致：同分时标题短的优先", async () => {
    const h = await createPlugin();
    await h.seed("power-long", "电力系统入门", [], "长标题");
    await h.seed("power-short", "电力进阶", [], "短标题");

    const matches = await h.plugin.findTutorialMatches("电力");
    assert.deepEqual(matches.map((m) => m.slug), ["power-short", "power-long"]);
  });

  it("精准匹配支持标题、全拼与首字母（与 查wiki 一致）", async () => {
    const h = await createPlugin();
    await h.seed("power", "电力系统入门", [], "内容");

    assert.deepEqual(
      (await h.plugin.findTutorialMatches("电力系统入门")).map((m) => m.slug),
      ["power"],
    );
    assert.deepEqual(
      (await h.plugin.findTutorialMatches("dianlixitongrumen")).map((m) => m.slug),
      ["power"],
    );
    assert.deepEqual(
      (await h.plugin.findTutorialMatches("dlxtrm")).map((m) => m.slug),
      ["power"],
    );
  });

  it("未发布的草稿不参与搜索；未命中提示与 查wiki 风格一致", async () => {
    const h = await createPlugin();
    await h.seed("pub", "已发布", [], "内容", true);
    await h.seed("draft", "草稿教程", [], "内容", false);

    const action = h.actions.get("查教程")!;
    const draftResult = await action({ session: h.textSession }, "草稿");
    assert.ok(draftResult.includes("未找到"));
    assert.ok(draftResult.includes("可能尚未发布"));

    const miss = await action({ session: h.textSession }, "完全不存在");
    assert.ok(miss.includes("未找到"));
    assert.ok(miss.includes("完全不存在"));
  });

  it("没有已发布教程时给出空列表提示；空关键词给用法", async () => {
    const h = await createPlugin();
    const action = h.actions.get("查教程")!;
    const empty = await action({ session: h.textSession }, "电力");
    assert.ok(empty.includes("暂无已发布教程"));

    const usage = await action({ session: h.textSession }, "   ");
    assert.ok(usage.includes("用法"));
  });

  it("QQ 平台返回 markdown + 链接按钮", async () => {
    const h = await createPlugin();
    await h.seed("power-basics", "电力系统入门", ["新手"], "内容");

    const action = h.actions.get("查教程")!;
    await action({ session: h.qqSession }, "电力");
    assert.equal(h.captured.payloads.length, 1);
    const payload = h.captured.payloads[0];
    assert.ok(String(payload.markdown.content).includes("电力系统入门"));
    assert.ok(
      String(payload.markdown.content).includes(
        "https://tutorial.test/tutorials/power-basics",
      ),
    );
    const button = payload.keyboard.content.rows[0].buttons[0];
    assert.equal(
      button.action.data,
      "https://tutorial.test/tutorials/power-basics",
    );
  });
});
