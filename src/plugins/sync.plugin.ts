import { Context, h } from "koishi";
import type { Config } from "../config";
import {
  NotificationUnavailableError,
  type OutboundButton,
} from "../services/SyncService";
import { getErrorMessage, logger } from "../utils/tools";
import { askOnce, textOf, usageNotice } from "./shared/usage";
import {
  createCronScheduler,
  type CronJobInfo,
  type CronScheduler,
  type CronTask,
} from "./shared/cron-scheduler";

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
    this.registerCommands(ctx);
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

  private async ensureReady(): Promise<boolean> {
    const ready = await this.ctx.oniWiki.ensureReady();
    if (ready.gg && ready.bwiki) return true;

    logger.warn(
      `同步命令跳过：Wiki 机器人仍未就绪 - WIKIGG: ${ready.gg ? "✅" : "❌"}, bwiki: ${ready.bwiki ? "✅" : "❌"}`,
    );
    return false;
  }

  /** 把单条强制同步的结果转成一句回复 */
  private describeResult(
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

  private registerCommands(ctx: Context): void {
    ctx
      // 命令名直接用 `sync`：Koishi 会为 `sync.page` 之类的名字自动建一个同名父命令，
      // 再给 `sync.page` 加 `sync` 别名就会撞车（duplicate command names: "sync"）。
      .command("sync [pageTitle:text]", "强制同步指定页面（忽略快照）", {
        authority: 4,
      })
      .alias("sync.page")
      .action(async ({ session }, rawTitle) => {
        let pageTitle = textOf(rawTitle);
        if (!pageTitle) {
          pageTitle = await askOnce(
            session,
            "请发送要同步的页面标题（例如 电解器）：",
          );
        }
        if (!pageTitle) {
          return usageNotice("同步页面 <页面标题>", [
            "标题：与 Wiki 页面标题一致，不含链接；子页面用 / 分隔",
            "会忽略快照，直接用源站内容覆盖镜像站",
          ], "sync 电解器");
        }
        if (!(await this.ensureReady())) {
          return "❌ Wiki 机器人未就绪，请检查登录配置或查看日志";
        }
        const result = await ctx.oniSync.syncSinglePage(pageTitle, "sync-bot");
        return this.describeResult("页面", pageTitle, result);
      });

    ctx
      .command("sync.image [imgTitle:text]", "强制同步指定图片（忽略快照）", {
        authority: 4,
      })
      .alias("sync.img")
      .action(async ({ session }, rawTitle) => {
        let imgTitle = textOf(rawTitle);
        if (!imgTitle) {
          imgTitle = await askOnce(
            session,
            "请发送要同步的图片文件名（例如 电解器.png）：",
          );
        }
        if (!imgTitle) {
          return usageNotice("同步图片 <文件名>", [
            "文件名：xxx.png 即可；带 File: / 文件: 前缀也能识别",
            "会重新上传源站图片并清理历史版本",
          ], "sync.image 电解器.png");
        }
        if (!(await this.ensureReady())) {
          return "❌ Wiki 机器人未就绪，请检查登录配置或查看日志";
        }
        const result = await ctx.oniSync.syncSingleImage(imgTitle);
        return this.describeResult("图片", imgTitle, result);
      });

    ctx
      .command("sync.module [moduleTitle:text]", "强制同步指定模块（忽略快照）", {
        authority: 2,
      })
      .action(async ({ session }, rawTitle) => {
        let moduleTitle = textOf(rawTitle);
        if (!moduleTitle) {
          moduleTitle = await askOnce(
            session,
            "请发送模块标题（例如 Module:Infobox）：",
          );
        }
        if (!moduleTitle) {
          return usageNotice("同步模块 <模块标题>", [
            "标题：以 Module: 开头，例如 Module:Infobox",
            "模块不会自动同步，这里手动写入镜像站",
          ], "sync.module Module:Infobox");
        }
        if (!(await this.ensureReady())) {
          return "❌ Wiki 机器人未就绪，请检查登录配置或查看日志";
        }
        const result = await ctx.oniSync.syncSingleModule(moduleTitle, "sync-bot");
        return this.describeResult("模块", moduleTitle, result);
      });

    ctx
      .command("sync.incrementalUpdate", "按 recentchanges 对账并入队", {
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
      .command("sync.reconcile [scope:string]", "全量对账（默认 all）", {
        authority: 4,
      })
      .alias("对账")
      .action(async (_argv, scope = "all") => {
        const normalized = scope.trim().toLowerCase();
        const allowed = ["all", "page", "image", "module", "template"];
        if (!allowed.includes(normalized)) {
          return usageNotice("对账 [范围]", [
            "all（默认）：页面 + 图片 + 模块/模板检测",
            "page / image：只对账对应类型，差异自动入队",
            "module / template：只检测变更并生成工单，不写镜像站",
          ], "对账 all");
        }
        const result = await ctx.oniSync.startReconcile(
          normalized as "all" | "page" | "image" | "module" | "template",
          "command",
        );
        const hint =
          normalized === "module" || normalized === "template"
            ? "（只检测源站变更并生成工单，不会自动写镜像站）"
            : "";
        return result.ok
          ? `✅ ${result.message}${hint}，详见控制台「同步运维」`
          : `⚠️ ${result.message}`;
      });

    ctx
      .command("sync.status", "查看同步任务与快照状态", { authority: 1 })
      .action(async () => {
        const status = ctx.oniSync.status();
        const stateText: Record<string, string> = {
          idle: "空闲",
          reconciling: "比对中",
          syncing: "同步中",
          paused: "已暂停",
          stopped: "已停止",
        };
        const nextDelta = status.nextDeltaAt
          ? new Date(status.nextDeltaAt).toLocaleString()
          : "未排期";
        const nextFallback = status.nextFallbackAt
          ? new Date(status.nextFallbackAt).toLocaleString()
          : "未排期";

        const lines = [
          `📊 快照：${status.snapshotCount} 条（待同步 ${status.pendingCount} / 已熔断 ${status.errorCount}）`,
          `📊 下次增量：${nextDelta}（${status.deltaCron}）`,
          `📊 下次兜底：${nextFallback}（${status.fallbackCron}）`,
          status.locked
            ? `🔒 正在执行：${status.lockLabel ?? "同步任务"}`
            : "🔓 当前无同步任务",
        ];

        if (status.lastReconcileAt) {
          lines.push(`上次对账：${status.lastReconcileAt}`);
        }

        for (const task of status.tasks) {
          const progress = task.progress;
          lines.push(
            `${task.label}：${stateText[task.state] ?? task.state}` +
              (task.state === "reconciling" ||
              task.state === "syncing" ||
              task.state === "paused"
                ? ` ${progress.phase} 比对 ${progress.compared} / 差异 ${progress.diffs} / 成功 ${progress.synced}`
                : task.lastSummary
                  ? `（${task.lastSummary}）`
                  : ""),
          );
        }
        return lines.join("\n");
      });

    ctx
      .command("sync.allpages", "全量对账页面并按差异入队", { authority: 4 })
      .action(async () => {
        const result = await ctx.oniSync.startReconcile("page", "command");
        return result.ok
          ? `✅ ${result.message}，详见控制台「同步运维」`
          : `⚠️ ${result.message}`;
      });

    ctx
      .command("sync.allimages", "全量对账图片并按差异入队", { authority: 4 })
      .alias("sync.allimgs")
      .action(async () => {
        const result = await ctx.oniSync.startReconcile("image", "command");
        return result.ok
          ? `✅ ${result.message}，详见控制台「同步运维」`
          : `⚠️ ${result.message}`;
      });

    ctx
      .command("sync.allmodules", "检测模块变更并生成工单（不自动写镜像站）", {
        authority: 2,
      })
      .action(async () => {
        const result = await ctx.oniSync.startReconcile("module", "command");
        return result.ok
          ? `✅ ${result.message}（需要手动执行 sync.module 逐个同步）`
          : `⚠️ ${result.message}`;
      });

    ctx
      .command(
        "sync.template [templateTitle:text]",
        "强制同步指定模板（模板不自动同步）",
        { authority: 2 },
      )
      .alias("sync.tpl")
      .action(async ({ session }, rawTitle) => {
        let templateTitle = textOf(rawTitle);
        if (!templateTitle) {
          templateTitle = await askOnce(
            session,
            "请发送模板标题（例如 Template:Infobox）：",
          );
        }
        if (!templateTitle) {
          return usageNotice("同步模板 <模板标题>", [
            "标题：以 Template: 开头，例如 Template:Infobox",
            "模板不会自动同步，这里手动写入镜像站",
          ], "sync.template Template:Infobox");
        }
        if (!(await this.ensureReady())) {
          return "❌ Wiki 机器人未就绪，请检查登录配置或查看日志";
        }
        const result = await ctx.oniSync.syncSingleTemplate(
          templateTitle,
          "sync-bot",
        );
        return this.describeResult("模板", templateTitle, result);
      });

    ctx
      .command("sync.alltemplates", "检测模板变更并生成工单（不自动写镜像站）", {
        authority: 2,
      })
      .action(async () => {
        const result = await ctx.oniSync.startReconcile("template", "command");
        return result.ok
          ? `✅ ${result.message}（需要手动执行 sync.template 逐个同步）`
          : `⚠️ ${result.message}`;
      });

    ctx
      .command("sync.retryAlerts", "重试全部已熔断条目", { authority: 4 })
      .action(async () => {
        const result = await ctx.oniSync.retryAllSnapshots();
        return result.ok ? `✅ ${result.message}` : `⚠️ ${result.message}`;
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
        { authority: 2 },
      )
      .alias("忽略添加")
      .action(async ({ session }, rawType, rawName, reason) => {
        let type = textOf(rawType);
        let name = textOf(rawName);
        if (!type) {
          type = await askOnce(
            session,
            "请发送要忽略的类型（page / image / module / template）：",
          );
        }
        if (!name) {
          name = await askOnce(
            session,
            "请发送要忽略的名称（页面 / 文件 / 模块 / 模板标题）：",
          );
        }
        if (!type || !name) {
          return usageNotice("忽略添加 <类型> <名称> [原因]", [
            "类型：page / image / module / template",
            "名称：标题即可，File: / Module: / Template: 前缀可写可不写",
            "添加后该条目不再自动同步，也不再提醒",
          ], "忽略添加 page 教程");
        }
        const result = await ctx.oniSync.addIgnoreRule({ type, name, reason });
        if (result.ok) return `✅ ${result.message}`;
        return [
          `❌ ${result.message}`,
          "",
          "可选类型：page / image / module / template",
          `直接发送：忽略添加 page ${name}`,
        ].join("\n");
      });

    ctx
      .command(
        "sync.ignore.remove <type:string> <name:string>",
        "移除忽略规则",
        { authority: 2 },
      )
      .alias("忽略移除")
      .action(async ({ session }, rawType, rawName) => {
        let type = textOf(rawType);
        let name = textOf(rawName);
        if (!type) {
          type = await askOnce(
            session,
            "请发送要移除的类型（page / image / module / template）：",
          );
        }
        if (!name) {
          name = await askOnce(session, "请发送要移除的名称：");
        }
        if (!type || !name) {
          return usageNotice("忽略移除 <类型> <名称>", [
            "类型：page / image / module / template",
            "名称：与添加时一致即可",
          ], "忽略移除 page 教程");
        }
        const result = await ctx.oniSync.removeIgnoreRule({ type, name });
        if (result.ok) return `✅ ${result.message}`;
        return [
          `❌ ${result.message}`,
          "",
          `直接发送：忽略移除 page ${name}`,
        ].join("\n");
      });

    ctx
      .command("sync.ignore.list [type:string]", "查看忽略规则", {
        authority: 2,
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
