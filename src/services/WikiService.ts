import { Mwn } from "mwn";
import type { Config } from "../config";
import {
  cleanPageText,
  getErrorMessage,
  logger,
  normalizeImageTitle,
} from "../utils/tools";
import { extractPlainText } from "../utils/renderText";
import {
  buildMediaWikiDiffUrl,
  formatWikiTime,
  siteUrl,
} from "../utils/format";
import { withRetry } from "../utils/async";
import { USER_AGENT } from "./wiki/constants";
import {
  aliasTitle,
  buildTitleAliases,
  createReloginAwareProxy,
  extractPageText,
  extractUnifiedDiff,
} from "./wiki/helpers";
import {
  deleteOldImageVersions,
  deletePage,
  downloadImage,
  getLatestRevision,
  getMoveTarget,
  getPageContents,
  getPageContentWithRevision,
  getTargetImagesSha1,
  getTargetPagesMeta,
  iterateImagesWithSha1,
  iteratePagesWithInfo,
  uploadImage,
} from "./wiki/content";
import { simpleLineDiff } from "../utils/diff";

export * from "./wiki/types";
import type {
  BatchImageInfo,
  ImageInfo,
  PageContributor,
  PageTitle,
  RecentChangeItem,
  SiteConfig,
  WikiSide,
  WikiSite,
} from "./wiki/types";

const MAX_LOGIN_RETRIES = 3;
const LOGIN_RETRY_DELAY = 5000;
const IMAGE_INFO_BATCH = 50;

/**
 * Wiki 客户端封装：登录、页面读写、Diff、图片与 recentchanges。
 *
 * 这一层只和 MediaWiki 打交道，不判断“该不该同步”，也不发 QQ 消息。
 */
export class WikiService {
  private ggbot: Mwn | null = null;
  private bwikibot: Mwn | null = null;
  private readonly proxies: Record<WikiSide, Mwn | null> = {
    source: null,
    target: null,
  };

  constructor(private readonly config: Config) {}

  // ------------------------------------------------------------ 登录 / 生命周期

  async start(): Promise<void> {
    try {
      const ggOk = await this.loginSite("gg");
      const bwikiOk = await this.loginSite("bwiki");
      if (!ggOk && !bwikiOk) {
        logger.error("❌ WikiService 初始化失败，两个 Wiki 均无法登录");
      }
    } catch (error) {
      logger.error("❌ WikiService 初始化异常:", getErrorMessage(error));
    }
  }

  stop(): void {
    this.ggbot = null;
    this.bwikibot = null;
    this.proxies.source = null;
    this.proxies.target = null;
  }

  isGGBotReady(): boolean {
    return this.ggbot !== null;
  }

  isBWikiBotReady(): boolean {
    return this.bwikibot !== null;
  }

  async relogin(): Promise<{ gg: boolean; bwiki: boolean }> {
    const gg = await this.loginSite("gg", true);
    const bwiki = await this.loginSite("bwiki", true);
    return { gg, bwiki };
  }

  async ensureReady(): Promise<{ gg: boolean; bwiki: boolean }> {
    if (!this.isGGBotReady() || !this.isBWikiBotReady()) {
      logger.warn("检测到部分机器人未就绪，尝试重新登录...");
      try {
        await this.relogin();
      } catch (error) {
        logger.error("重新登录失败:", getErrorMessage(error));
      }
    }
    return { gg: this.isGGBotReady(), bwiki: this.isBWikiBotReady() };
  }

  private async loginSite(site: WikiSite, isRelogin = false): Promise<boolean> {
    const label = site === "gg" ? "WIKIGG" : "bwiki";
    try {
      this.setBot(site, await this.loginWithRetry(this.siteConfigOf(site)));
      logger.info(`✅ ${label} ${isRelogin ? "重新" : ""}登录成功`);
      return true;
    } catch (error) {
      this.setBot(site, null);
      return false;
    }
  }

  private async reloginSite(site: WikiSite): Promise<void> {
    const label = site === "gg" ? "WIKIGG" : "bwiki";
    try {
      this.setBot(site, await this.loginWithRetry(this.siteConfigOf(site)));
      logger.info(`✅ ${label} 自动重新登录成功`);
    } catch (error) {
      this.setBot(site, null);
      throw error;
    }
  }

  private async loginWithRetry(siteConfig: SiteConfig): Promise<Mwn> {
    try {
      return await withRetry(() => this.login(siteConfig), {
        attempts: MAX_LOGIN_RETRIES,
        delayMs: LOGIN_RETRY_DELAY,
        onRetry: (error, attempt, attempts) =>
          logger.debug(
            `${siteConfig.name} 登录失败，重试中 (${attempt}/${attempts}): ${getErrorMessage(error)}`,
          ),
      });
    } catch (error) {
      logger.error(`❌ ${siteConfig.name} 登录失败`, getErrorMessage(error));
      throw error;
    }
  }

  private async login(siteConfig: SiteConfig): Promise<Mwn> {
    const bot = new Mwn({
      apiUrl: siteConfig.api,
      username: siteConfig.username,
      password: siteConfig.password,
      userAgent: siteConfig.userAgent,
      defaultParams: { assert: "user" },
      maxRetries: 0,
      retryPause: 0,
    });

    if (siteConfig.name === "bwiki") {
      const cookieString =
        "SESSDATA=666; Domain=wiki.biligame.com; Path=/oni; HttpOnly; Secure;";
      bot.cookieJar.setCookie(cookieString, bot.options.apiUrl!, (err) => {
        if (err) logger.warn("bwiki Cookie 注入失败:", err);
      });
      bot.setRequestOptions({
        headers: {
          referer: "https://wiki.biligame.com/oni/",
          "User-Agent": siteConfig.userAgent,
        },
      });
    }

    await bot.login();
    return bot;
  }

  private siteConfigOf(site: WikiSite): SiteConfig {
    const gg = {
      name: "WIKIGG",
      api: `${siteUrl(this.config.main_site)}/api.php`,
      username: this.config.ggUsername,
      password: this.config.ggPassword,
      userAgent: USER_AGENT,
    };
    const bwiki = {
      name: "bwiki",
      api: `${siteUrl(this.config.bwiki_site)}/api.php`,
      username: this.config.bwikiusername,
      password: this.config.bwikipassword,
      userAgent: USER_AGENT,
    };
    return site === "gg" ? gg : bwiki;
  }

  private botOf(site: WikiSite): Mwn | null {
    return site === "gg" ? this.ggbot : this.bwikibot;
  }

  private setBot(site: WikiSite, bot: Mwn | null): void {
    if (site === "gg") this.ggbot = bot;
    else this.bwikibot = bot;
  }

  private sideToSite(side: WikiSide): WikiSite {
    return side === "source" ? "gg" : "bwiki";
  }

  getBot(side: WikiSide): Mwn {
    const site = this.sideToSite(side);
    if (!this.botOf(site)) {
      const label = site === "gg" ? "WIKIGG" : "bwiki";
      throw new Error(`${label} bot 尚未就绪，请检查登录配置或查看日志`);
    }

    let proxy = this.proxies[side];
    if (!proxy) {
      const label = site === "gg" ? "WIKIGG" : "bwiki";
      proxy = createReloginAwareProxy({
        getBot: () => {
          const bot = this.botOf(site);
          if (!bot) {
            throw new Error(`${label} bot 尚未就绪，请检查登录配置或查看日志`);
          }
          return bot;
        },
        relogin: () => this.reloginSite(site),
        label,
      });
      this.proxies[side] = proxy;
    }
    return proxy;
  }

  // ------------------------------------------------------------ 页面读写 / Diff

  /** 读取并清洗页面文本（移除跨站链接、Dev: → Module:Dev/） */
  async getPageContent(side: WikiSide, pageTitle: string): Promise<string> {
    const site = this.getBot(side);
    try {
      let raw = "";
      try {
        const res: any = await site.read(pageTitle, { redirects: false });
        raw = extractPageText(res);
      } catch (readError) {
        const queryRes: any = await site.query({
          action: "query",
          titles: pageTitle,
          prop: "revisions",
          rvprop: "content",
          rvlimit: 1,
        });
        raw = extractPageText(queryRes);
        if (!raw) throw readError;
      }

      return cleanPageText(raw).trimEnd();
    } catch (error) {
      const message = getErrorMessage(error);
      logger.error(`[Wiki] [${pageTitle}] 内容获取失败:`, message);
      throw new Error(`[${pageTitle}] 内容获取失败: ${message}`);
    }
  }

  async savePage(
    side: WikiSide,
    title: string,
    content: string,
    summary: string,
  ): Promise<void> {
    await this.getBot(side).save(title, content, summary);
  }

  async createPage(
    side: WikiSide,
    title: string,
    content: string,
    summary: string,
  ): Promise<void> {
    await this.getBot(side).create(title, content, summary);
  }

  /** 新建页面通知用：取渲染后的前 N 字纯文本 */
  async getPagePreview(title: string, limit = 500): Promise<string> {
    try {
      const html: string = await this.getBot("source").parseTitle(title, {
        prop: "text",
        redirects: true,
        disableeditsection: true,
        disabletoc: true,
        disablelimitreport: true,
      });
      const text = extractPlainText(html, { tableMode: "flatten", maxLength: limit });
      if (text) return text;
    } catch (error) {
      logger.debug(`[Wiki] 获取「${title}」预览失败，退回 wikitext：${getErrorMessage(error)}`);
    }

    try {
      const raw = await this.getPageContent("source", title);
      return raw
        .replace(/\[\[(?:[^\]|]*\|)?([^\]]*)\]\]/g, "$1")
        .replace(/'''?/g, "")
        .replace(/\{\{[^}]*\}\}/g, "")
        .replace(/<[^>]+>/g, "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, limit);
    } catch {
      return "";
    }
  }

  /** 取 compare 的原始 body（控制台 diff 抽屉沿用 `<pre>` 渲染） */
  async getPageDiffHtml(parentid: string, revid: string): Promise<string> {
    if (!revid) return "";
    try {
      const res: any = await this.getBot("source").request({
        action: "compare",
        format: "json",
        formatversion: "2",
        fromrev: parentid || "prev",
        torev: revid,
        prop: "diff",
        difftype: "unified",
      });
      return (
        res?.compare?.body || res?.compare?.["*"] || res?.compare?.diff || ""
      );
    } catch (error) {
      logger.debug(`[Wiki] 获取修订 ${revid} 的 diff 失败：${getErrorMessage(error)}`);
      return "";
    }
  }

  /** 取 unified diff 正文（+ / - 行），compare 失败时退回行级兜底 */
  async getPageDiff(parentid: string, revid: string): Promise<string> {
    if (!revid) return "";
    const body = await this.getPageDiffHtml(parentid, revid);
    const diff = extractUnifiedDiff(body);
    if (diff) return diff;

    // compare 失败 / 为空时，拉两个修订的原始内容做一次行级兜底
    try {
      const res: any = await this.getBot("source").request({
        action: "query",
        format: "json",
        formatversion: "2",
        prop: "revisions",
        revids: [parentid, revid].filter(Boolean).join("|"),
        rvprop: "content|ids",
        rvslots: "main",
      });
      const contents = new Map<string, string>();
      for (const page of res?.query?.pages ?? []) {
        for (const revision of page.revisions ?? []) {
          contents.set(
            String(revision.revid),
            revision.slots?.main?.content ??
              revision.slots?.main?.["*"] ??
              revision.content ??
              "",
          );
        }
      }
      const oldText = contents.get(String(parentid)) ?? "";
      const newText = contents.get(String(revid)) ?? "";
      if (oldText || newText) return simpleLineDiff(oldText, newText);
    } catch (error) {
      logger.debug(`[Wiki] 兜底行级 diff 也失败：${getErrorMessage(error)}`);
    }

    return "";
  }

  buildDiffUrl(title: string, parentid: string, revid: string): string {
    return buildMediaWikiDiffUrl(
      this.config.main_site,
      title,
      revid,
      parentid || undefined,
    );
  }

  // ------------------------------------------------------------ 列表 / 图片

  async listAllPages(namespace: number): Promise<PageTitle[]> {
    const pages: PageTitle[] = [];
    const queryGen = this.getBot("source").continuedQueryGen({
      action: "query",
      list: "allpages",
      apnamespace: namespace,
      aplimit: "max",
      apdir: "ascending",
    });

    for await (const res of queryGen) {
      const batch = (res as any).query?.allpages ?? [];
      for (const page of batch) {
        pages.push({ pageid: Number(page.pageid) || 0, title: String(page.title) });
      }
    }
    return pages;
  }

  async getImageInfo(side: WikiSide, fileName: string): Promise<ImageInfo | null> {
    try {
      const title = normalizeImageTitle(fileName);
      const response: any = await this.getBot(side).query({
        action: "query",
        titles: title,
        prop: "imageinfo",
        iiprop: "url|sha1|size|timestamp|mime",
      });

      const pages = (response.query?.pages || {}) as Record<string, any>;
      const page = Object.values(pages)[0];
      const info = page?.imageinfo?.[0];
      if (!page || page.missing || !info) return null;
      return {
        url: info.url,
        sha1: info.sha1,
        size: info.size,
        timestamp: info.timestamp,
        mime: info.mime,
      };
    } catch (error) {
      logger.debug(`[Wiki] 获取 ${fileName} 信息失败: ${getErrorMessage(error)}`);
      return null;
    }
  }

  /** 批量查询图片信息（每批最多 50 个标题） */
  async getImageInfos(fileNames: string[]): Promise<Map<string, BatchImageInfo>> {
    const result = new Map<string, BatchImageInfo>();
    const titles = [...new Set(fileNames.map(normalizeImageTitle))];

    for (let i = 0; i < titles.length; i += IMAGE_INFO_BATCH) {
      const chunk = titles.slice(i, i + IMAGE_INFO_BATCH);
      try {
        const response: any = await this.getBot("source").query({
          action: "query",
          titles: chunk.join("|"),
          prop: "imageinfo",
          iiprop: "url|sha1|size|timestamp|mime",
        });
        const pages = (response.query?.pages || {}) as Record<string, any>;
        const aliases = buildTitleAliases(response);
        for (const page of Object.values(pages)) {
          const info = page?.imageinfo?.[0];
          if (!page || page.missing || !info) continue;
          const raw = String(page.title);
          const key = aliasTitle(aliases, raw);
          const entry = {
            title: key,
            url: info.url,
            sha1: info.sha1,
            size: info.size,
            timestamp: info.timestamp,
            mime: info.mime,
          };
          result.set(key, entry);
          if (key !== raw) result.set(raw, entry);
        }
      } catch (error) {
        logger.debug(`[Wiki] 批量查询图片信息失败：${getErrorMessage(error)}`);
      }
    }
    return result;
  }

  // ------------------------------------------------------------ 元数据（实现见 ./wiki/content.ts）

  iteratePagesWithInfo(
    side: WikiSide,
    namespace: number,
    batchSize?: number,
  ) {
    return iteratePagesWithInfo(this, side, namespace, batchSize);
  }

  iterateImagesWithSha1(batchSize?: number) {
    return iterateImagesWithSha1(this, batchSize);
  }

  getTargetImagesSha1(titles: string[]) {
    return getTargetImagesSha1(this, titles);
  }

  async getTargetPagesMeta(titles: string[]) { return getTargetPagesMeta(this, titles); }

  getPageContentWithRevision(side: WikiSide, title: string) { return getPageContentWithRevision(this, side, title); }

  getPageContents(side: WikiSide, titles: string[]) { return getPageContents(this, side, titles); }

  getLatestRevision(title: string) { return getLatestRevision(this, title); }

  deletePage(side: WikiSide, title: string, reason: string) { return deletePage(this, side, title, reason); }

  getMoveTarget(oldTitle: string) { return getMoveTarget(this, oldTitle); }

  downloadImage(url: string) { return downloadImage(this, url); }

  uploadImage(fileName: string, buffer: Buffer, contentType = "application/octet-stream") { return uploadImage(this, fileName, buffer, contentType); }

  deleteOldImageVersions(fileName: string, knownArchived?: string[]) { return deleteOldImageVersions(this, fileName, knownArchived); }

  // ------------------------------------------------------------ recentchanges / 贡献者

  /**
   * 按 `rccontinue` 游标翻页拉取最近更改（显式 while 循环，不依赖 continuedQueryGen）。
   *
   * 类型包含 `edit|new|log`：删除 / 移动都是 log 事件，必须单独处理；
   * 命名空间包含 `0|6|828`：主命名空间页面、文件、模块。
   */
  async *iterateRecentChanges(
    startIso: string,
    endIso: string,
  ): AsyncGenerator<RecentChangeItem[]> {
    let rccontinue: string | undefined;
    let guard = 0;

    while (guard++ < 200) {
      const params: Record<string, any> = {
        action: "query",
        format: "json",
        formatversion: "2",
        list: "recentchanges",
        rcstart: startIso,
        rcend: endIso,
        rcdir: "newer",
        rctype: "edit|new|log",
        // 0 = 主命名空间，6 = 文件，10 = 模板，828 = 模块
        rcnamespace: "0|6|10|828",
        rclimit: "max",
        rcprop: "title|user|comment|timestamp|ids|sizes|loginfo",
      };
      if (rccontinue) params.rccontinue = rccontinue;

      const res: any = await this.getBot("source").request(params);

      const batch = (res?.query?.recentchanges ?? []) as RecentChangeItem[];
      if (batch.length > 0) yield batch;

      const next = res?.continue?.rccontinue;
      if (!next) return;
      rccontinue = String(next);
    }
  }

  async getPageContributor(title: string): Promise<PageContributor | null> {
    try {
      const res: any = await this.getBot("source").request({
        action: "query",
        format: "json",
        prop: "revisions",
        titles: title,
        formatversion: "2",
        rvprop: "timestamp|user",
      });
      const page = res.query?.pages?.[0];
      if (!page || page.missing) return null;
      const revision = page.revisions?.[0];
      if (!revision) return null;
      return {
        contributor: revision.user,
        timestamp: revision.timestamp,
        changeTime: formatWikiTime(revision.timestamp),
      };
    } catch (error) {
      logger.error(`[Wiki] 获取 ${title} 的贡献者失败: ${getErrorMessage(error)}`);
      return null;
    }
  }
}

export * from "./wiki/helpers";
