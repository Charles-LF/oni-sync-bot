import { Context, Session } from "koishi";
import { resolve } from "node:path";
import type { Config } from "../../config";
import { MessageRenderer } from "../chat/renderer";
import { askOnce, textOf, usageNotice } from "../../utils/usage";
import { TutorialAuth } from "./auth";
import { registerTutorialRoutes, resolveTutorialBaseUrl } from "./router";
import { TutorialCatalog } from "./search";
import {
  extractSummary,
  isValidSlug,
  TutorialStorage,
} from "./storage";

interface TutorialResult {
  slug: string;
  title: string;
  url: string;
}

/** 从 Koishi session 里尽量拿一个可读昵称，用于公开页作者展示 */
function resolveDisplayName(session?: Session): string {
  const candidates = [
    (session as any)?.qq?.d?.author?.member_nickname,
    (session as any)?.qq?.d?.author?.username,
    (session as any)?.author?.name,
    (session as any)?.username,
    (session as any)?.user?.name,
  ];
  for (const value of candidates) {
    const name = typeof value === "string" ? value.trim() : "";
    if (name) return name;
  }
  return "";
}

/**
 * 教程插件：
 * - `教程编辑`：返回设备码登录页地址；
 * - `确认登录 <登录码>`：按发送者 QQ userId 确认设备登录码；
 * - `查教程 <关键词>`：复用 查wiki 的拼音归一化 + findFuzzyMatches 排序；
 * - 公开博客、编辑页、API 路由挂在 ctx.router（即 Koishi server）。
 */
export class TutorialPlugin {
  readonly storage: TutorialStorage;
  readonly auth: TutorialAuth;
  readonly catalog: TutorialCatalog;
  private readonly renderer: MessageRenderer;

  constructor(
    private readonly ctx: Context,
    private readonly config: Config,
  ) {
    const dir = resolve(
      process.cwd(),
      config.tutorialDir || "data/tutorials",
    );
    this.storage = new TutorialStorage(
      dir,
      config.tutorialMaxFileSize,
      config.tutorialMaxImageSize,
    );
    const sharedAuth =
      typeof (ctx as any).get === "function"
        ? ((ctx as any).get("oniTutorialAuth") as TutorialAuth | undefined)
        : undefined;
    this.auth = sharedAuth ?? new TutorialAuth(resolve(dir, ".auth.json"));
    if (!sharedAuth) {
      // 教程 / 工单网页共用同一套设备码登录与 session
      if (typeof (ctx as any).set === "function") {
        (ctx as any).set("oniTutorialAuth", this.auth);
      }
      this.auth.startCleanup(ctx);
    }
    this.storage.startTrashCleanup(ctx);
    void this.storage.purgeExpiredTrash().catch(() => undefined);
    this.catalog = new TutorialCatalog(this.storage);
    this.renderer = new MessageRenderer(ctx, config.domain);

    this.registerCommands(ctx);

    ctx.inject(["server"], (inner) => {
      registerTutorialRoutes(inner, config, {
        storage: this.storage,
        auth: this.auth,
        catalog: this.catalog,
      });
    });
  }

  private registerCommands(ctx: Context): void {
    ctx
      .command("教程编辑", "获取教程编辑器的登录页地址")
      .action(async ({ session }) => {
        const baseUrl = resolveTutorialBaseUrl(ctx, this.config);
        const url = `${baseUrl}/tutorial/login`;

        if (this.renderer.isQQ(session)) {
          const markdown = [
            "**📝 教程编辑器登录**",
            "",
            "> 1. 点击下方按钮打开登录页（电脑或手机浏览器都可以）",
            "> 2. 复制页面上的「确认登录 XXXX-XXXX」指令",
            "> 3. 把指令发送到 QQ 群或私聊，网页会自动登录",
            "> （登录身份 = 发送确认指令的 QQ 账号）",
            "",
            `[打开登录页](${url})`,
            "",
            url,
          ].join("\n");
          return this.renderer.send(
            session,
            markdown,
            this.renderer.linkListKeyboard([
              { id: "tutorial-login", label: "打开登录页", url },
            ]),
          );
        }

        return this.renderer.send(
          session,
          [
            "📝 教程编辑器登录：",
            `1. 打开登录页：${url}`,
            "2. 复制页面上的「确认登录 XXXX-XXXX」指令",
            "3. 把指令发送到 QQ 群或私聊，网页会自动登录（登录身份 = 发送指令的 QQ 账号）",
          ].join("\n"),
        );
      });

    ctx
      .command("确认登录 [code:text]", "用登录页上的确认指令登录教程编辑器")
      .alias("登录确认")
      .alias("登录码")
      .action(async ({ session }, code = "") => {
        const userId = String(session?.userId ?? "").trim();
        if (!userId) {
          return this.renderer.send(
            session,
            "❌ 无法获取你的用户信息，请在 QQ 私聊或群内重试",
          );
        }
        const rawCode = textOf(code);
        if (!rawCode) {
          return this.renderer.send(
            session,
            "请在登录页复制完整的确认指令，例如：确认登录 ABCD-EFGH",
          );
        }
        const result = this.auth.approveLoginCode(
          rawCode,
          userId,
          resolveDisplayName(session),
          {
            channelId: String(
              (session as any)?.guildId || session?.channelId || "",
            ),
            platform: session?.platform,
            isDirect: Boolean((session as any)?.isDirect),
          },
        );
        if (result === "ok") {
          return this.renderer.send(
            session,
            "✅ 已确认登录，请回到刚才打开的登录网页，页面会自动跳转。",
          );
        }
        if (result === "used") {
          return this.renderer.send(
            session,
            "❌ 这个登录码已经被确认过了，请在登录页刷新获取新的登录码。",
          );
        }
        if (result === "expired") {
          return this.renderer.send(
            session,
            "❌ 登录码已过期，请在登录页刷新获取新的登录码。",
          );
        }
        return this.renderer.send(
          session,
          "❌ 登录码无效，请复制登录页上的完整确认指令重试（例如：确认登录 ABCD-EFGH）。",
        );
      });

    ctx
      .command("查教程 [keyword:text]", "查询社区教程，支持拼音模糊匹配")
      .alias("教程")
      .action(async ({ session }, keyword = "") => {
        let rawKey = textOf(keyword);
        if (!rawKey) {
          rawKey = await askOnce(
            session,
            "请发送要查询的教程关键词（例如 电力，也支持 dianli / dl）：",
          );
        }
        if (!rawKey) {
          return usageNotice(
            "查询教程",
            [
              "keyword：教程标题 / 标签 / 正文关键词",
              "支持中文、全拼与首字母，例如 电力 / dianli / dl",
            ],
            "查教程 电力",
          );
        }

        const all = await this.catalog.all();
        if (all.length === 0) {
          return this.renderer.send(session, "❌ 暂无已发布教程，敬请期待！");
        }

        // 与 查wiki 使用同一套精准匹配 + 模糊打分排序（由 TutorialCatalog 封装）
        const matched = await this.catalog.search(rawKey);
        if (matched.length === 0) {
          return this.renderer.send(
            session,
            `❌ 未找到【${rawKey}】相关教程，请换一个关键词重试！\n` +
              `（若确认该教程存在，可能尚未发布）`,
          );
        }

        const baseUrl = resolveTutorialBaseUrl(ctx, this.config);
        const results: TutorialResult[] = matched.map((tutorial) => ({
          slug: tutorial.slug,
          title: tutorial.title,
          url: `${baseUrl}/tutorials/${encodeURIComponent(tutorial.slug)}`,
        }));

        if (this.renderer.isQQ(session)) {
          if (results.length === 1) {
            const item = results[0];
            const markdown = [
              "**📖 教程推荐**",
              "",
              `**${item.title}**`,
              "",
              `🔗 ${item.url}`,
            ].join("\n");
            return this.renderer.send(
              session,
              markdown,
              this.renderer.linkListKeyboard([
                { id: `tutorial-${item.slug}`, label: "打开教程", url: item.url },
              ]),
            );
          }

          let markdown = `**🔍 为你找到【 ${results.length} 】个相关教程，请点击下方按钮或链接查看：**\n`;
          results.forEach((item, index) => {
            markdown += `\n> \`${index + 1}\`. **${item.title}**\n> 🔗 ${item.url}\n`;
          });
          return this.renderer.send(
            session,
            markdown,
            this.renderer.linkListKeyboard(
              results.map((item) => ({
                id: `tutorial-${item.slug}`,
                label: item.title,
                url: item.url,
              })),
            ),
          );
        }

        let message = `🔍 为你找到【 ${results.length} 】个相关教程：\n`;
        results.forEach((item, index) => {
          message += `${index + 1}. ${item.title}\n   ${item.url}\n`;
        });
        return this.renderer.send(session, message);
      });
  }

  /** 供测试直接检查某个关键词的命中顺序（与实际命令走同一逻辑） */
  async findTutorialMatches(keyword: string): Promise<TutorialResult[]> {
    const rawKey = textOf(keyword);
    if (!rawKey) return [];
    const matched = await this.catalog.search(rawKey);
    const baseUrl = resolveTutorialBaseUrl(this.ctx, this.config);
    return matched.map((tutorial) => ({
      slug: tutorial.slug,
      title: tutorial.title,
      url: `${baseUrl}/tutorials/${encodeURIComponent(tutorial.slug)}`,
    }));
  }
}

export { extractSummary, isValidSlug, TutorialStorage };
