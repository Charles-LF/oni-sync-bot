import assert from "node:assert/strict";
import { clipDiff, formatPageChangeCard } from "../src/utils/format";
import { SyncService } from "../src/services/SyncService";
import { extractUnifiedDiff } from "../src/services/WikiService";
import { simpleLineDiff } from "../src/utils/diff";
import type { ChangeItem } from "../src/services/DatabaseService";

const ctx = {
  setTimeout: (_fn: () => void, _ms: number) => () => {},
  on: () => () => {},
} as any;

function createService(options: {
  channels?: string[];
  preview?: string;
  diff?: string;
  sender?: (
    channelId: string,
    payload: { text: string; actions: Array<{ label: string; url: string }> },
  ) => Promise<unknown>;
}) {
  const config = {
    syncCron: "15 * * * *",
    notifyGroupIds: options.channels ?? [],
    syncTaskLogLimit: 500,
    syncRunKeep: 20,
  } as any;

  const db = {} as any;
  const wiki = {
    getPagePreview: async () => options.preview ?? "",
    getPageDiff: async () => options.diff ?? "",
    buildDiffUrl: (title: string, parentid: string, revid: string) =>
      `https://example.test/index.php?title=${encodeURIComponent(title)}&diff=${revid}&oldid=${parentid}`,
  } as any;

  const service = new SyncService(ctx, config, db, wiki);
  if (options.sender) service.setNotificationSender(options.sender);
  return service;
}

function change(overrides: Partial<ChangeItem> = {}): ChangeItem {
  return {
    id: "1",
    title: "电解器",
    user: "YVVT",
    timestamp: "2024-05-01T10:00:00Z",
    comment: "改耗电",
    sizeDiff: 12,
    revid: "100",
    parentid: "99",
    ns: 0,
    type: "edit",
    ...overrides,
  };
}

describe("GitHub 风格卡片文本", () => {
  it("包含规定的全部字段与 diff 代码块", () => {
    const text = formatPageChangeCard({
      title: "电解器",
      user: "YVVT",
      time: "2024-05-01 18:00",
      sizeDiff: 12,
      comment: "改耗电",
      diffText: "@@ -1 +1 @@\n-旧内容\n+新内容",
      diffUrl: "https://example.test/diff",
    });

    assert.ok(text.startsWith("🐙 缺氧 BWiki | 页面变动"));
    assert.ok(text.includes("🏷️ 页面：电解器"));
    assert.ok(text.includes("👤 用户：YVVT"));
    assert.ok(text.includes("⏱️ 时间：2024-05-01 18:00 | 变更：+12 字节"));
    assert.ok(text.includes("📝 提交摘要：\n改耗电"));
    assert.ok(text.includes("📄 变更详情：\n```diff\n@@ -1 +1 @@"));
    assert.ok(text.includes("\n-旧内容\n+新内容"));
    assert.ok(text.includes("```\n🔗 点击查看对比：https://example.test/diff"));
  });

  it("没有摘要时填「无」，负数字节带 - 号", () => {
    const text = formatPageChangeCard({
      title: "电解器",
      user: "YVVT",
      time: "2024-05-01 18:00",
      sizeDiff: -5,
      comment: "",
      diffText: "-old\n+new",
      diffUrl: "https://example.test/diff",
    });

    assert.ok(text.includes("📝 提交摘要：\n无"));
    assert.ok(text.includes("变更：-5 字节"));
  });

  it("超过 40 行时截断并追加提示", () => {
    const lines = Array.from({ length: 80 }, (_, index) => `+line-${index}`);
    const clipped = clipDiff(lines.join("\n"), 1500, 40);

    assert.equal(clipped.length, 41);
    assert.equal(clipped[clipped.length - 1], "... (内容过长，已达显示上限)");
  });

  it("超过 1500 字符时截断并追加提示", () => {
    const clipped = clipDiff("+".repeat(3000), 1500, 40);

    assert.equal(clipped.length, 2);
    assert.ok(clipped[0].length <= 1500);
    assert.equal(clipped[1], "... (内容过长，已达显示上限)");
  });
});

describe("MediaWiki unified diff 提取", () => {
  it("从 compare 的 <pre> 中取出 + / - 行并解码 HTML 实体", () => {
    const body =
      '<tr><td colspan="4"><pre>@@ -18,4 +18,7 @@\n' +
      " {{History|version=RP-381414|增加减少压力的效果。}}\n" +
      " {{History|version=EU-279457|引入游戏。}}\n" +
      "-旧版本\n" +
      "+\n+== 注释 ==\n+&lt;references /&gt;\n" +
      " \n {{建筑导航}}\n" +
      "</pre></td></tr>";

    const diff = extractUnifiedDiff(body);
    assert.ok(diff.includes("@@ -18,4 +18,7 @@"));
    assert.ok(diff.includes("-旧版本"));
    assert.ok(diff.includes("+== 注释 =="));
    assert.ok(diff.includes("+<references />"), "HTML 实体应被解码");
  });
});

describe("compare 失败时的行级兜底", () => {
  it("单点替换同时给出 - 与 + 行", () => {
    const diff = simpleLineDiff("a\nb\nc", "a\nB\nc");
    assert.ok(diff.includes("-b"));
    assert.ok(diff.includes("+B"));
    assert.ok(diff.startsWith("@@"));
  });

  it("纯新增 / 纯删除都带正确标记", () => {
    assert.ok(simpleLineDiff("a\nb", "a\nb\nc").includes("+c"));
    assert.ok(simpleLineDiff("a\nb\nc", "a\nb").includes("-c"));
  });

  it("内容相同返回空串", () => {
    assert.equal(simpleLineDiff("a\nb", "a\nb"), "");
  });
});

describe("SyncService.buildGitHubStyleMessage", () => {
  it("新建页面显示前 500 字摘要，不请求 diff", async () => {
    const service = createService({ preview: "这是新建页面的正文" });
    const text = await service.buildGitHubStyleMessage(
      change({ type: "new", parentid: "", sizeDiff: 300 }),
    );

    assert.ok(text.includes("🆕 这是一个新建页面。摘要：这是新建页面的正文..."));
    assert.ok(text.includes("```diff"));
  });

  it("普通编辑使用 unified diff 并附带 MediaWiki 对比链接", async () => {
    const service = createService({ diff: "@@ -1 +1 @@\n-old\n+new" });
    const text = await service.buildGitHubStyleMessage(change());

    assert.ok(text.includes("-old\n+new"));
    assert.ok(
      text.includes(
        "https://example.test/index.php?title=%E7%94%B5%E8%A7%A3%E5%99%A8&diff=100&oldid=99",
      ),
    );
  });
});

describe("SyncService.processNotificationQueue", () => {
  it("逐条发送到规范化后的频道，附带两个按钮，并等待限流间隔", async () => {
    const sent: Array<{
      channelId: string;
      payload: { text: string; actions: Array<{ label: string; url: string }> };
    }> = [];
    const service = createService({
      channels: ["group:123"],
      diff: "-old\n+new",
      sender: async (channelId, payload) => {
        sent.push({ channelId, payload });
      },
    });

    const startedAt = Date.now();
    await service.processNotificationQueue([change()]);
    const elapsed = Date.now() - startedAt;

    assert.equal(sent.length, 1);
    assert.equal(sent[0].channelId, "123", "group: 前缀应被去掉");
    assert.ok(sent[0].payload.text.includes("🏷️ 页面：电解器"));
    assert.deepEqual(
      sent[0].payload.actions.map((action) => action.label),
      ["查看对比", "同步记录"],
    );
    assert.ok(elapsed >= 1400, `应等待约 1.5s，实际 ${elapsed}ms`);
  });

  it("未配置群号时直接跳过，不调用发送器", async () => {
    let called = 0;
    const service = createService({
      channels: [],
      sender: async () => {
        called++;
      },
    });

    await service.processNotificationQueue([change()]);
    assert.equal(called, 0);
  });
});
