import assert from "node:assert/strict";
import { App } from "koishi";
import * as plugin from "../src";

/**
 * 回归：`sync.page` 这类名字会让 Koishi 自动创建同名父命令 `sync`，
 * 再给命令加 `sync` 别名就会抛 duplicate command names（整插件加载失败）。
 */
describe("命令注册", () => {
  function boot() {
    const app = new App();
    app.plugin({
      name: "dbstub",
      apply(ctx: any) {
        ctx.set("database", {
          get: async () => [],
          set: async () => {},
          upsert: async () => {},
          create: async () => ({}),
          remove: async () => ({ removed: 0 }),
          getChannel: async (platform: string, id: string) => ({
            platform,
            id,
            defaultAuthority: 2,
          }),
          setChannel: async () => ({ matched: 1 }),
          createChannel: async (_platform: string, _id: string, data: any) => data,
        });
      },
    } as any);
    return app;
  }

  it("插件加载不抛错，所有命令都能解析", () => {
    const app = boot();

    try {
      assert.doesNotThrow(() => {
        app.plugin(plugin as any, {
          syncCron: "15 * * * *",
          notifyGroupIds: [],
        } as any);
      });

      for (const key of [
        "sync",
        "sync.page",
        "sync.image",
        "sync.img",
        "sync.module",
        "sync.allmodules",
        "sync.ignore.add",
        "sync.ignore.list",
        "feedback",
        "feedback.reply",
        "feedback.list",
        "反馈列表",
        "feedback.view",
        "反馈详情",
        "feedback.comment",
        "补充反馈",
        "feedback.close",
        "关闭工单",
        "channel.authority",
        "频道权限",
        "channel.authority.set",
        "设置频道权限",
        "channel.authority.clear",
        "清除频道权限",
        "教程编辑",
        "确认登录",
        "登录确认",
        "登录码",
        "查教程",
        "教程",
      ]) {
        assert.ok(app.$commander.get(key), `命令 ${key} 没有注册成功`);
      }

      const channelFields = app.model.tables.channel.fields as Record<string, any>;
      assert.ok(
        "defaultAuthority" in channelFields,
        "channel 表应扩展 defaultAuthority 字段",
      );
    } finally {
      // 未启动的 App 仍会持有监听器，必须释放，否则 mocha 进程不退出
      app.stop();
    }
  });

  it("频道默认权限中间件在真实插件加载后先于命令生效", async () => {
    const app = boot();

    try {
      app.plugin(plugin as any, {
        syncCron: "15 * * * *",
        notifyGroupIds: [],
      } as any);

      const session: any = {
        isDirect: false,
        platform: "qq",
        channelId: "group-1",
        guildId: "group-1",
        userId: "user-1",
        user: { id: 1, flag: 0, authority: 0, permissions: [], locales: [] },
      };

      // 逐个执行已注册的全局中间件，直到权限被提升（真实顺序由框架决定）
      const hooks = (app as any).$processor._hooks as Array<{ callback: Function }>;
      for (const hook of hooks) {
        try {
          await hook.callback(session, async () => undefined);
        } catch {
          // attach 等中间件依赖完整 session，这里只关心权限提升
        }
        if (session.user.authority === 2) break;
      }

      assert.equal(session.user.authority, 2, "频道默认权限应生效");
    } finally {
      app.stop();
    }
  });

  it("每日工单提醒挂到内置 cron 上（默认 00:00）", () => {
    const app = boot();

    try {
      app.plugin(plugin as any, {
        syncCron: "15 * * * *",
        notifyGroupIds: [],
        feedbackDailyReportCron: "0 0 * * *",
      } as any);

      const cron = app.get("oniCron") as any;
      assert.ok(typeof cron === "function", "cron 调度器应已注册到 ctx");
      const job = cron.list().find((item: any) => item.name.includes("每日工单提醒"));
      assert.ok(job, "每日工单提醒没有注册定时任务");
      assert.equal(job.expression, "0 0 * * *");
    } finally {
      app.stop();
    }
  });
});
