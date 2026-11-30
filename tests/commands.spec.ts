import assert from "node:assert/strict";
import { App } from "koishi";
import * as plugin from "../src/index";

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
        "feedback.view",
      ]) {
        assert.ok(app.$commander.get(key), `命令 ${key} 没有注册成功`);
      }
    } finally {
      // 未启动的 App 仍会持有监听器，必须释放，否则 mocha 进程不退出
      app.stop();
    }
  });
});
