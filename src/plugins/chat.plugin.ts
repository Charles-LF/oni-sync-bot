import { Context, Session } from "koishi";
import type { Config } from "../config";
import { generatePinyinInfo, logger } from "../utils/tools";
import { askOnce, textOf, usageNotice } from "./shared/usage";
import { findFuzzyMatches, type MatchResult } from "../utils/matcher";
import type { WikiPages } from "../services/DatabaseService";

export interface LinkButton {
  id: string;
  render_data: {
    label: string;
    visited_label: string;
    style: number;
  };
  action: {
    type: number;
    permission: { type: number };
    data: string;
  };
}

export interface Keyboard {
  content: {
    rows: Array<{ buttons: LinkButton[] }>;
  };
}

export interface RenderablePage {
  id: number;
  title: string;
  contributor?: string;
  change_time?: string;
}

interface QQSession {
  messageId: string;
  channelId: string;
  bot: {
    internal: {
      sendMessage(channelId: string, payload: unknown): Promise<unknown>;
    };
  };
}

const QQ_STYLE_ROW_SEPARATOR = "---\n";

/**
 * 把回复内容按平台渲染并发送。
 *
 * QQ 走 markdown + 按钮键盘；其它平台返回纯文本交给 Koishi 发送。
 */
export class MessageRenderer {
  /** 归一化后的短链域名：去掉可能误填的协议与尾斜杠，下面统一拼 `https://` */
  private readonly domain: string;

  constructor(
    private readonly ctx: Context,
    domain: string,
  ) {
    this.domain = String(domain ?? "")
      .trim()
      .replace(/^https?:\/\//i, "")
      .replace(/\/+$/, "");
  }

  isQQ(session?: Session): boolean {
    return session?.platform === "qq";
  }

  /** 归一化后的短链域名（`https://` 前缀由调用方自己拼） */
  get siteDomain(): string {
    return this.domain;
  }

  async send(
    session: Session | undefined,
    content: string,
    keyboard?: Keyboard,
  ): Promise<string | undefined> {
    if (!this.isQQ(session)) return content;

    try {
      const qq = session as unknown as QQSession;
      const payload: Record<string, unknown> = {
        msg_id: qq.messageId,
        msg_type: 2,
        markdown: { content },
      };
      if (keyboard) payload.keyboard = keyboard;
      await qq.bot.internal.sendMessage(qq.channelId, payload);
      return undefined;
    } catch (error) {
      this.ctx
        .logger("oni-sync-bot")
        .warn("QQ Markdown 发送失败，降级为纯文本:", error);
      return content;
    }
  }

  async usageMessage(session?: Session): Promise<string | undefined> {
    const example = `用法：\`x 电解器\`（或 \`/查wiki 电解器\`）—— 也支持全拼 / 首字母，如 \`x dianjieqi\`、\`x djq\``;
    if (this.isQQ(session)) {
      const markdown =
        "**以下是使用说明：**\n" +
        `> ${example}\n` +
        `> GG原站点: [https://${this.domain}/gg/88888888](https://${this.domain}/gg/88888888)\n` +
        `\n> bwiki: [https://${this.domain}/bw/88888888](https://${this.domain}/bw/88888888)\n`;
      return this.send(session, markdown);
    }
    return (
      `${example}\n以下是使用说明：\nGG原站点: https://${this.domain}/gg/88888888\n` +
      `\nbwiki: https://${this.domain}/bw/88888888`
    );
  }

  async resultMessage(
    session: Session | undefined,
    page: RenderablePage,
    prefix?: string,
  ): Promise<string | undefined> {
    const hasMeta = Boolean(page.contributor || page.change_time);

    if (this.isQQ(session)) {
      let markdown = "";
      if (prefix) markdown += `**${prefix}**\n`;
      markdown += `**📖 ${page.title}**\n\n`;

      if (hasMeta) {
        markdown += QQ_STYLE_ROW_SEPARATOR;
        if (page.contributor) {
          markdown += `> **👤 最后贡献者：** ${page.contributor}\n`;
        }
        if (page.change_time) {
          markdown += `> **🕐 最后修改：** ${page.change_time}\n`;
        }
        markdown += `惟知是信  至诚若天\n${QQ_STYLE_ROW_SEPARATOR}`;
      }

      return this.send(session, markdown, this.pageKeyboard(page));
    }

    let message = "";
    if (prefix) message += `${prefix}\n`;
    message += `📖 ${page.title}\n`;

    if (hasMeta) {
      message += "--------\n";
      if (page.contributor) message += `👤 最后贡献者：${page.contributor}\n`;
      if (page.change_time) message += `🕐 最后修改：${page.change_time}\n`;
    }
    message += "惟知是信  至诚若天\n";
    message += "--------\n";
    message += `🔗 GG原站点: \`https://${this.domain}/gg/${page.id}\`\n`;
    message += `📚 bwiki: \`https://${this.domain}/bw/${page.id}\``;
    return message;
  }

  matchListKeyboard(matches: MatchResult[]): Keyboard {
    const rows: Array<{ buttons: LinkButton[] }> = [];
    for (let i = 0; i < matches.length; i += 2) {
      const buttons = matches.slice(i, i + 2).map((item) => {
        const label =
          item.title.length > 10 ? item.title.slice(0, 10) : item.title;
        return this.linkButton(
          `${item.id}`,
          label,
          `https://${this.domain}/bw/${item.id}`,
        );
      });
      rows.push({ buttons });
    }
    return { content: { rows } };
  }

  pageKeyboard(page: RenderablePage): Keyboard {
    return {
      content: {
        rows: [
          {
            buttons: [
              this.linkButton(
                `gg-${page.id}`,
                "GG 原站",
                `https://${this.domain}/gg/${page.id}`,
              ),
            ],
          },
          {
            buttons: [
              this.linkButton(
                `bw-${page.id}`,
                "Bwiki 镜像",
                `https://${this.domain}/bw/${page.id}`,
              ),
            ],
          },
          {
            buttons: [
              this.linkButton(
                `wiki-${page.id}`,
                "GG直链",
                `https://oxygennotincluded.wiki.gg/zh/${encodeURIComponent(page.title)}`,
              ),
            ],
          },
        ],
      },
    };
  }

  private linkButton(idSuffix: string, label: string, url: string): LinkButton {
    return {
      id: `btn-${idSuffix}`,
      render_data: { label, visited_label: "已打开", style: 1 },
      action: { type: 0, permission: { type: 2 }, data: url },
    };
  }
}

const SPECIAL_CASES = new Map<string, (domain: string) => string>([
  [
    "火箭计算器",
    (domain) =>
      `请前往以下站点使用火箭计算器工具：\n\nhttps://${domain}/calculator\n\n（注：该工具正在测试阶段，数据可能不够准确，仅供参考）`,
  ],
]);

const PAGE_CACHE_TTL = 60_000;
const SELECTION_TIMEOUT = 15_000;

interface PreciseLookup {
  page?: WikiPages & { prefix?: string };
  candidates?: MatchResult[];
}

/**
 * 聊天层：`x` 查询 + 页面缓存 / 重定向 / 重新登录等命令。
 * 只负责“接命令、调服务、发消息”，不直接访问 MediaWiki 或数据库表。
 */
export class ChatPlugin {
  static readonly inject = {
    oniDb: { required: true },
    oniWiki: { required: true },
    oniSync: { required: true },
  };

  private readonly renderer: MessageRenderer;
  private pageCache?: { at: number; task: Promise<WikiPages[]> };

  constructor(ctx: Context, config: Config) {
    this.renderer = new MessageRenderer(ctx, config.domain);
    this.registerCommands(ctx);
  }

  private registerCommands(ctx: Context): void {
    ctx
      .command("x [itemName:text]", "查询缺氧中文wiki，精准匹配+拼音模糊匹配")
      .alias("/查wiki")
      .action(async ({ session }, itemName = "") => {
        let rawKey = itemName.trim();
        if (!rawKey) {
          rawKey = await askOnce(
            session,
            "请发送要查询的词条（例如 电解器，也支持 dianjieqi / djq）：",
          );
        }
        const queryKey = rawKey.toLowerCase();

        if (!rawKey) return this.renderer.usageMessage(session);

        // 数据看板统计：查词必须先入库，写失败也只记 debug，不影响查词
        void ctx.oniDb.logQuery({
          keyword: rawKey,
          userId: session?.userId,
          platform: session?.platform,
        });

        const specialCase = SPECIAL_CASES.get(queryKey);
        if (specialCase) {
          return this.renderer.send(
            session,
            specialCase(this.renderer.siteDomain),
          );
        }

        const { pinyin_full: queryPinyinFull, pinyin_first: queryPinyinFirst } =
          generatePinyinInfo(queryKey);

        const precise = await this.findPreciseMatch(ctx, rawKey, queryKey);
        if (precise.page) {
          return this.renderer.resultMessage(
            session,
            precise.page,
            precise.page.prefix,
          );
        }
        if (precise.candidates) {
          return this.handleSelection(ctx, session, precise.candidates);
        }

        const allPages = await this.loadPages(ctx);
        if (allPages.length === 0) {
          return this.renderer.send(
            session,
            "❌ 本地缓存为空，请联系管理员执行【update】指令更新缓存！",
          );
        }

        const fuzzyMatches = findFuzzyMatches(
          allPages,
          queryKey,
          queryPinyinFull,
          queryPinyinFirst,
        );
        if (fuzzyMatches.length === 0) {
          return this.renderer.send(
            session,
            `❌ 未找到【${rawKey}】相关内容，请按游戏内标准名称重新查询！\n` +
              `（若确认该页面存在，可能还没同步，请管理员执行 update 更新缓存）`,
          );
        }

        return this.handleSelection(ctx, session, fuzzyMatches);
      });

    this.registerUpdateCommands(ctx);
  }

  private async loadPages(ctx: Context): Promise<WikiPages[]> {
    const now = Date.now();
    if (this.pageCache && now - this.pageCache.at < PAGE_CACHE_TTL) {
      return this.pageCache.task;
    }

    const task = ctx.oniDb.getPages({});
    this.pageCache = { at: now, task };
    try {
      return await task;
    } catch (error) {
      this.pageCache = undefined;
      throw error;
    }
  }

  private async findPreciseMatch(
    ctx: Context,
    rawKey: string,
    queryKey: string,
  ): Promise<PreciseLookup> {
    const byTitle = await ctx.oniDb.getPages({ title: rawKey });
    if (byTitle.length > 0) {
      return { page: { ...byTitle[0], prefix: "✅ 精准匹配成功" } };
    }

    const pinyinChecks: Array<{
      field: "pinyin_full" | "pinyin_first";
      makePrefix: (title: string) => string;
    }> = [
      {
        field: "pinyin_full",
        makePrefix: (title) => `✅ 拼音精准匹配成功（${rawKey} → ${title}）`,
      },
      {
        field: "pinyin_first",
        makePrefix: (title) => `✅ 首字母精准匹配成功（${rawKey} → ${title}）`,
      },
    ];

    for (const check of pinyinChecks) {
      const rows = await ctx.oniDb.getPages({
        [check.field]: queryKey,
      } as Partial<WikiPages>);
      if (rows.length === 0) continue;

      const sorted = [...rows].sort((a, b) => a.title.localeCompare(b.title));
      if (sorted.length === 1) {
        return {
          page: { ...sorted[0], prefix: check.makePrefix(sorted[0].title) },
        };
      }
      return {
        candidates: sorted.map((row) => ({
          id: row.id,
          title: row.title,
          score: 0,
        })),
      };
    }

    const pages = await this.loadPages(ctx);
    const hit = pages.find((page) => page.title.toLowerCase() === queryKey);
    if (hit) return { page: { ...hit, prefix: "✅ 精准匹配成功" } };

    return {};
  }

  private async handleSelection(
    ctx: Context,
    session: Session | undefined,
    matches: MatchResult[],
  ): Promise<string | undefined> {
    const resultCount = matches.length;

    if (this.renderer.isQQ(session)) {
      let markdown = `**🔍 为你找到【 ${resultCount} 】个相似结果，请点击下方按钮查看详情：**\n`;
      matches.forEach((item, index) => {
        markdown += `\n> \`${index + 1}\`. **${item.title}**\n`;
      });
      return this.renderer.send(
        session,
        markdown,
        this.renderer.matchListKeyboard(matches),
      );
    }

    const seconds = Math.round(SELECTION_TIMEOUT / 1000);
    let replyMsg = `🔍 未找到精准匹配，为你找到【 ${resultCount} 】个相似结果，请输入序号选择（${seconds} 秒内有效）：\n`;
    matches.forEach((item, index) => {
      replyMsg += `${index + 1}. ${item.title}\n`;
    });
    replyMsg += `\n❗️ 提示：超时将静默结束，无任何回应`;

    await this.renderer.send(session, replyMsg);
    if (!session) return;

    const userInput = await this.waitForUserInput(ctx, session, SELECTION_TIMEOUT);
    if (userInput === undefined) return;

    const text = userInput.trim();
    const selectNum = /^\d+$/.test(text) ? Number(text) : NaN;
    if (!Number.isInteger(selectNum) || selectNum < 1 || selectNum > resultCount) {
      return this.renderer.send(
        session,
        `❌ 输入无效！请输入 1-${resultCount} 之间的数字序号`,
      );
    }

    const selected = matches[selectNum - 1];
    return this.renderer.resultMessage(session, selected, "✅ 选择成功");
  }

  private waitForUserInput(
    ctx: Context,
    session: Session,
    timeout: number,
  ): Promise<string | undefined> {
    const self = session;
    return new Promise((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let dispose: () => void = () => {};

      const finish = (value?: string) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        dispose();
        resolve(value);
      };

      dispose = ctx.middleware((next, next2) => {
        const fromSelf =
          next.userId === self.userId && next.channelId === self.channelId;
        if (!fromSelf) return next2();
        finish((next.content ?? "").trim());
        return undefined;
      });

      timer = setTimeout(() => finish(undefined), timeout);
    });
  }

  private registerUpdateCommands(ctx: Context): void {
    ctx
      .command("update", "更新本地页面缓存（主站）", { authority: 2 })
      .action(async ({ session }) => {
        await session?.execute("update.status");
        try {
          const result = await ctx.oniSync.refreshPageCache();
          session?.send(`✅ 检索到 ${result.count} 个页面，已更新至数据库`);
        } catch (error) {
          logger.error("主站缓存更新失败", error);
          session?.send("❌ 主站缓存更新失败，请联系管理员查看日志");
        }
      });

    ctx
      .command("update.delete", "删除本地页面缓存", { authority: 4 })
      .action(async ({ session }) => {
        try {
          const removed = await ctx.oniDb.removeAllPages();
          session?.send(`✅ 已删除 ${removed} 条本地缓存`);
          logger.info(`已删除 ${removed} 条本地缓存`);
        } catch (error) {
          logger.error("删除缓存失败", error);
          session?.send("❌ 删除缓存失败，请联系管理员查看日志");
        }
      });

    ctx
      .command("update.status", "查询本地缓存数量", { authority: 1 })
      .action(async ({ session }) => {
        try {
          const count = await ctx.oniDb.countPages();
          session?.send(`📊 数据库中缓存了 ${count} 条页面`);
          logger.info(`数据库中缓存了 ${count} 条页面`);
        } catch (error) {
          logger.error("查询缓存状态失败", error);
          session?.send("❌ 查询缓存状态失败，请联系管理员查看日志");
        }
      });

    ctx
      .command(
        "redirect [pageName:string] [targetPageName:string]",
        "添加原站点重定向",
        { authority: 2 },
      )
      .alias("重定向")
      .action(async ({ session }, rawPage, rawTarget) => {
        let pageName = textOf(rawPage);
        let targetPageName = textOf(rawTarget);
        if (!pageName) {
          pageName = await askOnce(
            session,
            "请发送原页面名（要创建的重定向页，例如 电解器旧名）：",
          );
        }
        if (!targetPageName) {
          targetPageName = await askOnce(
            session,
            "请发送目标页面名（重定向到哪个页面，例如 电解器）：",
          );
        }
        if (!pageName || !targetPageName) {
          return usageNotice("添加重定向 <原页面名> <目标页面名>", [
            "原页面名：要创建的重定向页，例如 电解器旧名",
            "目标页面名：重定向指向的页面，例如 电解器",
          ], "重定向 电解器旧名 电解器");
        }
        try {
          await ctx.oniWiki.createPage(
            "source",
            pageName,
            `#REDIRECT [[${targetPageName}]]`,
            "来自qq机器人的添加重定向页面请求",
          );
          logger.info(`已为 ${pageName} 添加重定向至 ${targetPageName}`);
          session?.send(`✅ 已尝试添加重定向 ${pageName} -> ${targetPageName}`);
          await session?.execute(`update`);
        } catch (error) {
          logger.error(`添加重定向 ${pageName} -> ${targetPageName} 失败`, error);
          session?.send(`❌ 添加重定向失败，请联系管理员查看日志`);
        }
      });

    ctx
      .command("relogin", "手动重新登录 Wiki 机器人", { authority: 2 })
      .alias("重新登录")
      .action(async ({ session }) => {
        session?.send("🚀 开始重新登录 Wiki 机器人...");
        try {
          const result = await ctx.oniWiki.relogin();

          let message = "📋 重新登录结果：\n";
          message += result.gg ? "✅ WIKIGG 登录成功\n" : "❌ WIKIGG 登录失败\n";
          message += result.bwiki
            ? "✅ bwiki 登录成功\n"
            : "❌ bwiki 登录失败\n";

          if (result.gg && result.bwiki) {
            message += "\n🎉 两个 Wiki 机器人都已成功登录！";
          } else if (result.gg || result.bwiki) {
            message += "\n⚠️  部分 Wiki 机器人已登录";
          } else {
            message += "\n💥 所有 Wiki 机器人登录都失败了，请检查配置";
          }

          session?.send(message);
        } catch (error) {
          logger.error("重新登录失败", error);
          session?.send("❌ 重新登录过程中发生错误，请查看日志");
        }
      });
  }
}
