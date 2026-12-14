import type { Context } from "koishi";
import type { SyncPlugin } from "../sync.plugin";
import { getErrorMessage } from "../../utils/tools";
import { askOnce, textOf, usageNotice } from "../shared/usage";

/**
 * `sync.*` / 忽略规则命令的注册逻辑。
 *
 * 从 SyncPlugin 拆出，插件类只保留生命周期与装配；命令里需要的
 * ensureReady / describeResult 通过 host 调用。
 */

export function registerCommands(host: SyncPlugin, ctx: Context): void {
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
        if (!(await host.ensureReady())) {
          return "❌ Wiki 机器人未就绪，请检查登录配置或查看日志";
        }
        const result = await ctx.oniSync.syncSinglePage(pageTitle, "sync-bot");
        return host.describeResult("页面", pageTitle, result);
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
        if (!(await host.ensureReady())) {
          return "❌ Wiki 机器人未就绪，请检查登录配置或查看日志";
        }
        const result = await ctx.oniSync.syncSingleImage(imgTitle);
        return host.describeResult("图片", imgTitle, result);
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
        if (!(await host.ensureReady())) {
          return "❌ Wiki 机器人未就绪，请检查登录配置或查看日志";
        }
        const result = await ctx.oniSync.syncSingleModule(moduleTitle, "sync-bot");
        return host.describeResult("模块", moduleTitle, result);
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
        if (!(await host.ensureReady())) {
          return "❌ Wiki 机器人未就绪，请检查登录配置或查看日志";
        }
        const result = await ctx.oniSync.syncSingleTemplate(
          templateTitle,
          "sync-bot",
        );
        return host.describeResult("模板", templateTitle, result);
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

    registerIgnoreCommands(host, ctx);
  }

export function registerIgnoreCommands(
  _host: SyncPlugin,
  ctx: Context,
): void {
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
