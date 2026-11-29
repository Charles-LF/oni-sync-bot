import { Context, h } from "koishi";
import type { Config } from "../config";
import { NotificationUnavailableError } from "../services/SyncService";
import { getErrorMessage, logger } from "../utils/tools";
import { nextCronTime, parseCron, type CronSchedule } from "../utils/cron";

/** 定时任务回调：抛错只记日志，不影响后续调度 */
export type CronTask = () => unknown | Promise<unknown>;

export interface CronJobInfo {
  id: string;
  name: string;
  expression: string;
  next?: Date;
}

export interface CronScheduler {
  (expression: string, task: CronTask, name?: string): string;
  cancel(id: string): void;
  list(): CronJobInfo[];
}

declare module "koishi" {
  interface Context {
    /** 插件内置 cron 调度器（不依赖 koishi-plugin-cron） */
    oniCron: CronScheduler;
  }
}

const MAX_DELAY = 2 ** 31 - 1;

interface JobState {
  info: CronJobInfo;
  schedule: CronSchedule;
  task: CronTask;
  timer?: () => void;
  running: boolean;
  cancelled: boolean;
}

/**
 * 用 `ctx.setTimeout` 排期的极简 cron。
 * 同一任务串行执行（上次未结束则本次跳过），异常只记日志。
 */
function createCronScheduler(ctx: Context): CronScheduler {
  const jobs = new Map<string, JobState>();
  let seq = 0;

  const scheduleNext = (id: string): void => {
    const job = jobs.get(id);
    if (!job || job.cancelled) return;

    const next = nextCronTime(job.schedule, new Date());
    if (!next) {
      logger.warn(
        `定时任务「${job.info.name}」的表达式 ${job.info.expression} 未来 4 年内不会触发，已停用`,
      );
      return;
    }
    job.info.next = next;

    const delay = Math.max(0, next.getTime() - Date.now());
    job.timer = ctx.setTimeout(
      () => {
        if (delay > MAX_DELAY) {
          scheduleNext(id);
          return;
        }
        void fire(id);
      },
      Math.min(delay, MAX_DELAY),
    );
  };

  const fire = async (id: string): Promise<void> => {
    const job = jobs.get(id);
    if (!job || job.cancelled) return;

    job.timer = undefined;
    if (job.running) {
      logger.warn(`定时任务「${job.info.name}」上一次还没跑完，本次跳过`);
    } else {
      job.running = true;
      try {
        await job.task();
      } catch (error) {
        logger.error(
          `定时任务「${job.info.name}」执行失败：${getErrorMessage(error)}`,
        );
      } finally {
        job.running = false;
      }
    }
    scheduleNext(id);
  };

  const register = ((
    expression: string,
    task: CronTask,
    name?: string,
  ): string => {
    let schedule: CronSchedule;
    try {
      schedule = parseCron(expression);
    } catch (error) {
      logger.error(
        `定时任务表达式无效「${expression}」：${getErrorMessage(error)}，已跳过`,
      );
      return "";
    }

    const id = `oni-cron-${++seq}`;
    jobs.set(id, {
      info: { id, name: name ?? expression, expression: schedule.expression },
      schedule,
      task,
      running: false,
      cancelled: false,
    });
    logger.debug(`已注册定时任务「${name ?? expression}」（${expression}）`);
    scheduleNext(id);
    return id;
  }) as CronScheduler;

  register.cancel = (id: string) => {
    const job = jobs.get(id);
    if (!job) return;
    job.cancelled = true;
    job.timer?.();
    jobs.delete(id);
  };

  register.list = () => [...jobs.values()].map((job) => ({ ...job.info }));

  return register;
}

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
    this.registerCommands(ctx);
  }

  private setupNotification(ctx: Context): void {
    ctx.oniSync.setNotificationSender(async (channelId, message) => {
      const bots = [...ctx.bots].filter(
        (bot) => bot.platform === this.platform && bot.isActive,
      );
      if (bots.length === 0) {
        throw new NotificationUnavailableError(
          `未找到可用的 ${this.platform} 平台 bot`,
        );
      }

      // QQ 必须走 `qq:markdown` 元素，适配器才会设置 msg_type=MARKDOWN，
      // 客户端的原生代码块折叠才会生效；纯字符串只会发成普通文本。
      const content =
        this.platform === "qq" ? h("qq:markdown", {}, message) : message;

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
          logger.warn(`[同步任务] 定时增量同步被跳过：${result.message}`);
        }
      },
      "增量同步（页面 + 图片）",
    );

    if (!this.deltaJobId) {
      logger.error(
        `[同步任务] 增量同步的 cron 表达式非法「${this.config.syncCron}」，定时同步已停用`,
      );
    }

    ctx.oniSync.setNextDeltaProvider(
      () =>
        this.cron.list().find((job) => job.id === this.deltaJobId)?.next?.getTime(),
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

  private async ensureReady(): Promise<boolean> {
    const ready = await this.ctx.oniWiki.ensureReady();
    if (ready.gg && ready.bwiki) return true;

    logger.warn(
      `同步命令跳过：Wiki 机器人仍未就绪 - WIKIGG: ${ready.gg ? "✅" : "❌"}, bwiki: ${ready.bwiki ? "✅" : "❌"}`,
    );
    return false;
  }

  private registerCommands(ctx: Context): void {
    ctx
      .command("sync <pageTitle:string>", "同步指定页面", { authority: 4 })
      .action(async (_argv, pageTitle) => {
        if (!(await this.ensureReady())) {
          return "❌ Wiki 机器人未就绪，请检查登录配置或查看日志";
        }
        try {
          const result = await ctx.oniSync.syncSinglePage(pageTitle, "sync-bot");
          return result.success
            ? `✅ 已尝试同步页面：${pageTitle}`
            : `❌ 同步页面失败：${pageTitle}（${result.reason ?? "未知错误"}）`;
        } catch (error) {
          logger.error(`同步页面 ${pageTitle} 失败，错误信息：${error}`);
          return `❌ 同步页面失败：${pageTitle}`;
        }
      });

    ctx
      .command("sync.incrementalUpdate", "按水位同步最近的编辑与图片", {
        authority: 1,
      })
      .alias("增量更新")
      .action(async () => {
        const result = await ctx.oniSync.startDelta("command");
        return result.ok
          ? `✅ ${result.message}，详见控制台「同步运维」`
          : `⚠️ ${result.message}`;
      });

    ctx
      .command("sync.status", "查看同步任务状态", { authority: 1 })
      .action(async () => {
        const status = ctx.oniSync.status();
        const stateText: Record<string, string> = {
          idle: "空闲",
          running: "运行中",
          paused: "已暂停",
          stopped: "已停止",
        };
        const nextRun = status.nextDeltaAt
          ? new Date(status.nextDeltaAt).toLocaleString()
          : "未排期";

        const lines = [
          `📊 下次增量同步：${nextRun}（${status.deltaCron}）`,
          status.lastSyncTime ? `水位：${status.lastSyncTime}` : "水位：未设置",
        ];
        for (const task of status.tasks) {
          const progress = task.progress;
          lines.push(
            `${task.label}：${stateText[task.state] ?? task.state}` +
              (task.state === "running" || task.state === "paused"
                ? ` ${progress.phase} ${progress.current}/${progress.total || "?"}`
                : task.lastSummary
                  ? `（${task.lastSummary}）`
                  : ""),
          );
        }
        return lines.join("\n");
      });

    ctx
      .command("sync.allpages", "同步所有页面", { authority: 4 })
      .action(async () => {
        const result = await ctx.oniSync.control({
          taskId: "pages",
          action: "start",
        });
        return result.ok
          ? `✅ ${result.message}，详见控制台「同步运维」`
          : `⚠️ ${result.message}`;
      });

    ctx
      .command("sync.module <moduleTitle:string>", "同步指定模块", {
        authority: 4,
      })
      .action(async (_argv, moduleTitle) => {
        if (!(await this.ensureReady())) {
          return "❌ Wiki 机器人未就绪，请检查登录配置或查看日志";
        }
        try {
          const result = await ctx.oniSync.syncSingleModule(
            moduleTitle,
            "sync-bot",
          );
          return result.success
            ? `✅ 已尝试同步模块：${moduleTitle}`
            : `❌ 同步模块失败：${moduleTitle}（${result.reason ?? "未知错误"}）`;
        } catch (error) {
          logger.error(`同步模块 ${moduleTitle} 失败，错误信息：${error}`);
          return `❌ 同步模块失败：${moduleTitle}`;
        }
      });

    ctx
      .command("sync.allmodules", "同步所有模块", { authority: 4 })
      .action(async () => {
        const result = await ctx.oniSync.control({
          taskId: "modules",
          action: "start",
        });
        return result.ok
          ? `✅ ${result.message}，详见控制台「同步运维」`
          : `⚠️ ${result.message}`;
      });

    ctx
      .command("sync.img <imgTitle:string>", "同步指定图片", { authority: 4 })
      .action(async (_argv, imgTitle) => {
        if (!(await this.ensureReady())) {
          return "❌ Wiki 机器人未就绪，请检查登录配置或查看日志";
        }
        try {
          const result = await ctx.oniSync.syncSingleImage(imgTitle);
          return result.success
            ? `✅ 已尝试同步图片：${imgTitle}`
            : `❌ 同步图片失败：${imgTitle}（${result.reason ?? "未知错误"}）`;
        } catch (error) {
          logger.error(`同步图片 ${imgTitle} 失败，错误信息：${error}`);
          return `❌ 同步图片失败：${imgTitle}`;
        }
      });

    ctx
      .command("sync.allimgs", "同步所有图片", { authority: 4 })
      .action(async () => {
        const result = await ctx.oniSync.control({
          taskId: "images",
          action: "start",
        });
        return result.ok
          ? `✅ ${result.message}，详见控制台「同步运维」`
          : `⚠️ ${result.message}`;
      });

    ctx
      .command("sync.contributor <title:text>", "同步页面的贡献者", {
        authority: 4,
      })
      .action(async (_argv, title) => {
        return ctx.oniSync.syncContributor(title);
      });

    ctx
      .command("sync.allcontributors", "同步所有页面的贡献者", { authority: 4 })
      .action(async () => {
        return ctx.oniSync.syncAllContributors("手动命令");
      });

    this.registerIgnoreCommands(ctx);
  }

  private registerIgnoreCommands(ctx: Context): void {
    ctx
      .command(
        "sync.ignore.add <type:string> <name:string> [reason:text]",
        "添加忽略规则：不再同步指定的页面 / 图片 / 模块",
        { authority: 4 },
      )
      .alias("忽略添加")
      .action(async (_argv, type, name, reason) => {
        if (!type || !name) {
          return "📖 用法：sync.ignore.add <page|image|module> <名称> [原因]";
        }
        const result = await ctx.oniSync.addIgnoreRule({ type, name, reason });
        return result.ok ? `✅ ${result.message}` : `❌ ${result.message}`;
      });

    ctx
      .command(
        "sync.ignore.remove <type:string> <name:string>",
        "移除忽略规则",
        { authority: 4 },
      )
      .alias("忽略移除")
      .action(async (_argv, type, name) => {
        if (!type || !name) {
          return "📖 用法：sync.ignore.remove <page|image|module> <名称>";
        }
        const result = await ctx.oniSync.removeIgnoreRule({ type, name });
        return result.ok ? `✅ ${result.message}` : `❌ ${result.message}`;
      });

    ctx
      .command("sync.ignore.list [type:string]", "查看忽略规则", {
        authority: 4,
      })
      .alias("忽略列表")
      .action(async (_argv, type) => {
        try {
          const rules = await ctx.oniSync.listIgnoreRules(type);
          const filtered = type
            ? rules.filter((rule) => rule.type === type.trim().toLowerCase())
            : rules;
          if (filtered.length === 0) {
            return type ? `📭 没有 ${type} 类型的忽略规则` : "📭 忽略列表为空";
          }
          const lines = filtered.map(
            (rule) =>
              `• [${rule.type}] ${rule.name}` +
              (rule.reason ? ` —— ${rule.reason}` : ""),
          );
          return [`📋 忽略规则（${filtered.length} 条）`, ...lines].join("\n");
        } catch (error) {
          return `❌ 读取忽略规则失败：${getErrorMessage(error)}`;
        }
      });
  }
}
