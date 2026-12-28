import { Context } from "koishi";
import { resolve } from "path";
import { Config } from "./config";
import { DatabaseService } from "./services/database";
import { WikiService } from "./services/wiki";
import { SyncService } from "./services/sync";
import { ChatPlugin } from "./plugins/chat";
import { TutorialPlugin } from "./plugins/tutorial";
import type { TutorialAuth } from "./plugins/tutorial/auth";
import { SyncPlugin } from "./plugins/sync";
import { FeedbackPlugin } from "./plugins/feedback";
import { ChannelAuthorityPlugin } from "./plugins/channel-authority";
import { ConsolePlugin } from "./plugins/console";

export { Config };

export const name = "oni-sync-bot";

export const inject = {
  database: { required: true },
};

declare module "koishi" {
  interface Context {
    oniDb: DatabaseService;
    oniWiki: WikiService;
    oniSync: SyncService;
    /** 教程 / 工单网页共用的设备码登录服务（由 TutorialPlugin 注册） */
    oniTutorialAuth: TutorialAuth;
  }
}

/**
 * 极简组合根：创建三个服务 -> 挂到 ctx -> 加载各插件。
 *
 * 依赖顺序固定为：数据库 -> Wiki 客户端 -> 同步服务。
 * 插件只拿 ctx 上的服务，不自己 new 同步器。
 */
export function apply(ctx: Context, config: Config) {
  const db = new DatabaseService(ctx);
  const wiki = new WikiService(config);
  const sync = new SyncService(ctx, config, db, wiki);

  ctx.set("oniDb", db);
  ctx.set("oniWiki", wiki);
  ctx.set("oniSync", sync);

  // 频道默认权限要在命令插件之前注册，保证中间件先于命令解析生效
  ctx.plugin(ChannelAuthorityPlugin);
  ctx.plugin(ChatPlugin, config);
  ctx.plugin(TutorialPlugin, config);
  ctx.plugin(SyncPlugin, config);
  ctx.plugin(FeedbackPlugin, config);

  ctx.inject(["console", "server"], (ctx) => {
    ctx.plugin(ConsolePlugin, config);
  });

  ctx.on("ready", async () => {
    await wiki.start();
    await sync.start();
  });

  ctx.inject(["console"], (ctx) => {
    ctx.console.addEntry({
      dev: resolve(__dirname, "../client/index.ts"),
      prod: resolve(__dirname, "../dist"),
    });
  });
}
