import { Context, h } from "koishi";
import type { Config } from "../../config";
import {
  NotificationUnavailableError,
  type OutboundButton,
} from "../../services/sync";
import { logger } from "../../utils/tools";
import { registerCommands } from "./commands";
import {
  createCronScheduler,
  type CronJobInfo,
  type CronScheduler,
  type CronTask,
} from "../../utils/cron-scheduler";

export type { CronJobInfo, CronScheduler, CronTask };

/**
 * 同步插件：`sync.*` 命令、定时任务、以及通知发送器的装配。
 *
 * 通知发送器放在这一层，服务层只拿一个 `(channelId, message) => Promise`，
 * 因此 `SyncService` 里不会出现任何 QQ / session 代码。
 */
export class SyncPlugin {
  static readonly inject = {
    oniSync: { required: true },
    oniWiki: { required: true },
  };

  private deltaJobId = "";
  private fallbackJobId = "";
  private readonly platform: string;
  private readonly cron: CronScheduler;

  constructor(
    private readonly ctx: Context,
    private readonly config: Config,
  ) {
    this.platform = config.notifyBotPlatform || "qq";
    this.cron = createCronScheduler(ctx);
    ctx.set("oniCron", this.cron);
    this.setupNotification(ctx);
    this.registerCronJobs(ctx);
    registerCommands(this, ctx);
  }

  private setupNotification(ctx: Context): void {
    ctx.oniSync.setNotificationSender(async (channelId, payload) => {
      const bots = [...ctx.bots].filter(
        (bot) => bot.platform === this.platform && bot.isActive,
      );
      if (bots.length === 0) {
        throw new NotificationUnavailableError(
          `未找到可用的 ${this.platform} 平台 bot`,
        );
      }

      // QQ 必须走 `qq:markdown` + `button` 元素：适配器才会设置 msg_type=MARKDOWN，
      // 客户端原生代码块折叠与底部按钮才会生效；纯字符串只会发成普通文本。
      // 没有按钮的场景只发 markdown，避免出现空的 button-group。
      //
      // 按钮分两类：
      // - `input`：指令按钮，点击后把 `text` 填进输入框（如 `/回复反馈 12 `）
      // - `link`：跳转按钮（旧的 actions 与反馈页链接都走这里）
      const buttonList: OutboundButton[] = [
        ...(payload.buttons ?? []),
        ...(payload.actions ?? []).map((action) => ({
          label: action.label,
          type: "link" as const,
          href: action.url,
        })),
      ];
      const buttons =
        buttonList.length > 0
          ? [
              h("button-group", {}, [
                ...buttonList.map((button, index) =>
                  h(
                    "button",
                    {
                      id: `oni-sync-${index}`,
                      type: button.type === "input" ? "input" : "link",
                      ...(button.type === "input"
                        ? { text: button.text ?? "" }
                        : { href: button.href ?? "" }),
                      class:
                        button.primary || index === 0 ? "primary" : undefined,
                    },
                    button.label,
                  ),
                ),
              ]),
            ]
          : [];

      const content =
        this.platform === "qq"
          ? [h("qq:markdown", {}, payload.text), ...buttons]
          : [payload.text];

      let lastError: unknown;
      for (const bot of bots) {
        try {
          await bot.sendMessage(channelId, content);
          return;
        } catch (error) {
          lastError = error;
        }
      }
      throw lastError;
    });
  }

  private registerCronJobs(ctx: Context): void {
    const cron = this.cron;
    if (typeof cron !== "function") {
      logger.warn("内置 cron 调度器未就绪，定时同步任务已跳过；手动命令不受影响");
      return;
    }

    this.deltaJobId = cron(
      this.config.syncCron || "15 * * * *",
      async () => {
        const result = await ctx.oniSync.startDelta("cron");
        if (!result.ok) {
          logger.warn(`[同步任务] 定时增量对账被跳过：${result.message}`);
        }
      },
      "增量对账（recentchanges + 快照比对）",
    );

    if (!this.deltaJobId) {
      logger.error(
        `[同步任务] 增量对账的 cron 表达式非法「${this.config.syncCron}」，定时同步已停用`,
      );
    }

    ctx.oniSync.setNextDeltaProvider(
      () =>
        this.cron.list().find((job) => job.id === this.deltaJobId)?.next?.getTime(),
    );

    this.fallbackJobId = cron(
      this.config.syncFallbackCron || "0 4 * * *",
      async () => {
        const result = await ctx.oniSync.startFallback("cron");
        if (!result.ok) {
          logger.warn(`[同步任务] 每日兜底扫描被跳过：${result.message}`);
        }
      },
      "每日兜底扫描（全量元数据对账）",
    );

    if (!this.fallbackJobId) {
      logger.error(
        `[同步任务] 兜底扫描的 cron 表达式非法「${this.config.syncFallbackCron}」，兜底对账已停用`,
      );
    }

    ctx.oniSync.setNextFallbackProvider(
      () =>
        this.cron.list().find((job) => job.id === this.fallbackJobId)?.next?.getTime(),
    );

    cron(
      "0 0 2 * * 0",
      async () => {
        logger.info("⏰ 开始执行每周日贡献者同步任务");
        await ctx.oniSync.syncAllContributors("定时任务");
      },
      "每周日贡献者同步",
    );

    cron(
      this.config.updateCron || "0 2 * * *",
      async () => {
        if (!ctx.oniWiki.isGGBotReady()) {
          logger.warn("定时任务：WIKIGG Bot 未就绪，跳过页面缓存更新");
          return;
        }
        logger.info("定时任务：开始每日自动更新本地页面缓存（主站）");
        try {
          const result = await ctx.oniSync.refreshPageCache();
          logger.info(`定时任务完成：更新 ${result.count} 条页面到本地缓存`);
        } catch (error) {
          logger.error("定时任务失败：自动更新页面缓存", error);
        }
      },
      "每日页面缓存更新",
    );
  }

  async ensureReady(): Promise<boolean> {
    const ready = await this.ctx.oniWiki.ensureReady();
    if (ready.gg && ready.bwiki) return true;

    logger.warn(
      `同步命令跳过：Wiki 机器人仍未就绪 - WIKIGG: ${ready.gg ? "✅" : "❌"}, bwiki: ${ready.bwiki ? "✅" : "❌"}`,
    );
    return false;
  }

  /** 把单条强制同步的结果转成一句回复 */
  describeResult(
    label: string,
    title: string,
    result: { success: boolean; reason?: string; detail?: string },
  ): string {
    if (result.success) {
      return `✅ 已强制同步${label}：${title}`;
    }
    if (result.reason === "busy") {
      return `⚠️ ${result.detail ?? "同步任务正在运行，请稍后再试"}`;
    }
    return `❌ 同步${label}失败：${title}（${result.detail ?? result.reason ?? "未知错误"}）`;
  }

}
