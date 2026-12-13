import assert from "node:assert/strict";
import {
  clipDiff,
  formatBurstSummary,
  formatPageChangeCard,
  padDiffGutter,
} from "../src/utils/format";
import { SyncService } from "../src/services/SyncService";
import { extractUnifiedDiff } from "../src/services/WikiService";
import { simpleLineDiff } from "../src/utils/diff";
import { classifySyncResult, IgnoreRuleSet } from "../src/utils/ignore";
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
    });

    assert.ok(text.startsWith("🐙 缺氧 BWiki | 页面变动"));
    assert.ok(text.includes("🏷️ 页面：电解器"));
    assert.ok(text.includes("👤 用户：YVVT"));
    assert.ok(text.includes("⏱️ 时间：2024-05-01 18:00 | 变更：+12 字节"));
    assert.ok(text.includes("📝 提交摘要：\n改耗电"));
    assert.ok(text.includes("📄 变更详情：\n```diff\n@@ -1 +1 @@"));
    // 行首标记与正文之间补一个空格，QQ 代码块里更好读
    assert.ok(text.includes("\n- 旧内容\n+ 新内容"));
    // 卡片正文不再带裸链接，对比地址只通过底部按钮给出
    assert.ok(text.trimEnd().endsWith("```"));
    assert.ok(!text.includes("🔗"));
    assert.ok(!text.includes("http"));
  });

  it("没有摘要时填「无」，负数字节带 - 号", () => {
    const text = formatPageChangeCard({
      title: "电解器",
      user: "YVVT",
      time: "2024-05-01 18:00",
      sizeDiff: -5,
      comment: "",
      diffText: "-old\n+new",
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

  it("行首标记与正文之间补一个空格，已有空格的不重复补", () => {
    assert.deepEqual(padDiffGutter(["+新增", "-旧内容", " 上下文", "@@ -1 +1 @@"]), [
      "+ 新增",
      "- 旧内容",
      // 上下文行的标记本身就是空格，补成「标记 + 分隔空格」后与 +/- 行对齐
      "  上下文",
      "@@ -1 +1 @@",
    ]);
  });

  it("批量汇总只列前几条并给出剩余数量", () => {
    const text = formatBurstSummary({
      total: 42,
      time: "2026-11-30 21:50",
      shown: [
        { title: "电解器", sizeDiff: 12, user: "YVVT" },
        { title: "氧气", sizeDiff: -3, user: "Abc" },
      ],
      remaining: 40,
    });

    assert.ok(text.includes("批量页面变动"));
    assert.ok(text.includes("本轮共 42 条更改"));
    assert.ok(text.includes("电解器 +12 字节 @YVVT"));
    assert.ok(text.includes("氧气 -3 字节 @Abc"));
    assert.ok(text.includes("其余 40 条已完成入库"));
    assert.ok(text.includes("同步记录"));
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

  it("普通编辑使用 unified diff，链接只出现在按钮里", async () => {
    const service = createService({ diff: "@@ -1 +1 @@\n-old\n+new" });
    const text = await service.buildGitHubStyleMessage(change());

    assert.ok(text.includes("- old\n+ new"), "行首应留出间距");
    assert.ok(!text.includes("http"), "正文里不应再出现裸链接");
    assert.ok(!text.includes("🔗"));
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

describe("大爆发降级与日限额", function () {
  // 每条消息之间固定 sleep(1500)，多条断言需要放宽超时
  this.timeout(20_000);

  function createBurstService(options: {
    channels?: string[];
    config?: Record<string, unknown>;
    sender: (channelId: string, payload: any) => Promise<unknown>;
  }) {
    const config = {
      syncCron: "15 * * * *",
      notifyGroupIds: options.channels ?? ["group:1"],
      syncTaskLogLimit: 500,
      syncRunKeep: 20,
      ...options.config,
    } as any;
    const wiki = {
      getPagePreview: async () => "",
      getPageDiff: async () => "-old\n+new",
      buildDiffUrl: () => "https://example.test/diff",
    } as any;
    const service = new SyncService(ctx, config, {} as any, wiki);
    service.setNotificationSender(options.sender);
    return service;
  }

  function many(count: number): ChangeItem[] {
    return Array.from({ length: count }, (_, index) =>
      change({ id: String(index), title: `页面${index + 1}` }),
    );
  }

  it("队列超过阈值只发一条汇总，并清空队列", async () => {
    const sent: any[] = [];
    const service = createBurstService({
      config: { notifyBurstThreshold: 10 },
      sender: async (channelId, payload) => {
        sent.push({ channelId, payload });
      },
    });

    await service.processNotificationQueue(many(30));

    assert.equal(sent.length, 1, "大爆发只允许发一条汇总");
    const text: string = sent[0].payload.text;
    assert.ok(text.includes("批量页面变动"));
    assert.ok(text.includes("本轮共 30 条更改"));
    assert.ok(text.includes("页面1"));
    assert.ok(!text.includes("页面6"), "摘要只展示前 5 条");
    assert.ok(text.includes("其余 25 条已完成入库"));
    assert.deepEqual(
      sent[0].payload.actions.map((action: any) => action.label),
      ["同步记录"],
    );
    assert.equal((service as any).notifications.notificationQueue.length, 0, "汇总后必须清空队列");
  });

  it("队列不超过阈值时仍然逐条发送", async () => {
    const sent: any[] = [];
    const service = createBurstService({
      config: { notifyBurstThreshold: 10 },
      sender: async (channelId, payload) => {
        sent.push({ channelId, payload });
      },
    });

    await service.processNotificationQueue(many(2));

    assert.equal(sent.length, 2);
    assert.ok(sent[0].payload.text.includes("🏷️ 页面：页面1"));
  });

  it("日限额熔断后不再发送，跨天自动恢复", async () => {
    const sent: any[] = [];
    const service = createBurstService({
      config: { notifyDailyLimit: 2 },
      sender: async (channelId, payload) => {
        sent.push({ channelId, payload });
      },
    });

    await service.processNotificationQueue(many(2));
    assert.equal(sent.length, 2);

    // 同一天继续推送 → 被日限额挡住
    await service.processNotificationQueue(many(1));
    assert.equal(sent.length, 2, "超出日限额后必须停止发送");

    // 把计数挪到昨天，等价于次日 0 点重置
    const usage = (service as any).notifications.notifyDailyUsage as Map<string, any>;
    for (const [key, value] of usage) usage.set(key, { ...value, day: "2000-01-01" });

    await service.processNotificationQueue(many(1));
    assert.equal(sent.length, 3, "跨天后配额应重置");
  });
});

describe("限流退避", () => {
  it("429 类错误按 15s → 45s 指数退避，其他错误 5s", () => {
    const service = new SyncService(ctx, { notifyGroupIds: [] } as any, {} as any, {} as any);
    const notifier = (service as any).notifications;
    const delayFor = notifier.retryDelayFor.bind(notifier);

    assert.equal(delayFor(new Error("429 Too Many Requests"), 0), 15_000);
    assert.equal(delayFor(new Error("429 Too Many Requests"), 1), 45_000);
    assert.equal(delayFor(new Error("429 Too Many Requests"), 9), 45_000);
    assert.equal(delayFor(new Error("socket hang up"), 0), 5_000);
  });
});

describe("图片重复上传视为跳过", () => {
  function createImageService(error: unknown) {
    const upserts: any[] = [];
    const db = {
      async getSnapshot() {
        return undefined;
      },
      async upsertSnapshots(rows: any[]) {
        upserts.push(...rows);
      },
      async loadIgnoreRuleSet() {
        return IgnoreRuleSet.EMPTY;
      },
      async listChanges() {
        return { entries: [], total: 0, totalAll: 0 };
      },
      async snapshotStats() {
        return { total: 0, synced: 0, pending: 0, error: 0 };
      },
      async listIgnoreRules() {
        return [];
      },
    } as any;
    const wiki = {
      getImageInfo: async (side: string) =>
        side === "source"
          ? { sha1: "abc", url: "https://example.test/a.png", mime: "image/png" }
          : null,
      downloadImage: async () => Buffer.from("x"),
      uploadImage: async () => {
        throw error;
      },
      deleteOldImageVersions: async () => ({ deleted: 0, failed: 0 }),
    } as any;
    return { service: new SyncService(ctx, {} as any, db, wiki), upserts };
  }

  it("fileexists-no-change 不算失败，写回 sha1 且不增加 retry_count", async () => {
    const { service, upserts } = createImageService(
      new Error("fileexists-no-change: The upload is an exact duplicate of the current file."),
    );

    const result = await (service as any).syncImage("File:A.png");
    assert.equal(result.success, true);
    assert.equal(result.reason, "image_exists");
    assert.equal(result.version, "abc");

    const outcome = classifySyncResult(result);
    assert.equal(outcome.action, "skipped", "必须算跳过而不是失败");
    assert.equal(outcome.message, "图片已是最新，跳过上传");
    assert.equal(upserts.length, 0, "syncImage 本身不写库");
  });

  it("其他上传错误仍然抛给上层按失败处理", async () => {
    const { service } = createImageService(new Error("internal_api_error: DB down"));
    await assert.rejects(() => (service as any).syncImage("File:A.png"), /DB down/);
  });
});
