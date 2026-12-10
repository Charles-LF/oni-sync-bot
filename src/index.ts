import { Context } from "koishi";
import { resolve } from "path";
import { Config } from "./config";
import { DatabaseService } from "./services/DatabaseService";
import { WikiService } from "./services/WikiService";
import { SyncService } from "./services/SyncService";
import { ChatPlugin } from "./plugins/chat.plugin";
import { SyncPlugin } from "./plugins/sync.plugin";
import { FeedbackPlugin } from "./plugins/feedback.plugin";
import { ChannelAuthorityPlugin } from "./plugins/channel-authority.plugin";
import { ConsolePlugin } from "./plugins/console.plugin";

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
  }
}

/**
 * 极简组合根：创建三个服务 -> 挂到 ctx -> 加载三个插件。
 *
 * 依赖顺序固定为：数据库 -> Wiki 客户端 -> 同步服务。
 * 插件只拿 ctx 上的服务，不自己 new 同步器。
 */
export function apply(ctx: Context, config: Config) {
  const db = new DatabaseService(ctx);
  const wiki = new WikiService(ctx, config);
  const sync = new SyncService(ctx, config, db, wiki);

  ctx.set("oniDb", db);
  ctx.set("oniWiki", wiki);
  ctx.set("oniSync", sync);

  // 频道默认权限要在命令插件之前注册，保证中间件先于命令解析生效
  ctx.plugin(ChannelAuthorityPlugin, config);
  ctx.plugin(ChatPlugin, config);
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
