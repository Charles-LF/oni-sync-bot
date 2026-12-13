import { Mwn } from "mwn";
import fetch from "node-fetch";
import FormData from "form-data";
import { load } from "cheerio";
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
import { simpleLineDiff } from "../utils/diff";

export * from "./wiki/types";
import type {
  BatchImageInfo,
  ImageInfo,
  ImageMeta,
  PageContributor,
  PageMeta,
  PageTitle,
  RecentChangeItem,
  SiteConfig,
  TargetImageInfo,
  TargetPageMeta,
  WikiSide,
  WikiSite,
} from "./wiki/types";

const USER_AGENT = "OniSyncBot/1.0 (https://klei.vip; Charles@klei.vip)";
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

  private getBot(side: WikiSide): Mwn {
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

  // ------------------------------------------------------------ 元数据（对账用）

  /**
   * 流式列出一个命名空间的页面元数据（pageid / 最新 revid / 字节数）。
   *
   * 用 `generator=allpages + prop=info` 一次拿齐，**不读取正文**；
   * 每批 `batchSize` 条，调用方边处理边释放，内存占用与页面总数无关。
   */
  async *iteratePagesWithInfo(
    side: WikiSide,
    namespace: number,
    batchSize = 50,
  ): AsyncGenerator<PageMeta[]> {
    const queryGen = this.getBot(side).continuedQueryGen({
      action: "query",
      generator: "allpages",
      gapnamespace: namespace,
      gaplimit: batchSize,
      gapdir: "ascending",
      prop: "info",
    });

    for await (const res of queryGen) {
      const pages = normalizePages((res as any).query?.pages);
      const batch: PageMeta[] = [];
      for (const page of pages) {
        if (!page?.title) continue;
        batch.push({
          title: String(page.title),
          pageid: Number(page.pageid) || 0,
          revid: String(page.lastrevid ?? ""),
          length: Number(page.length) || 0,
        });
      }
      if (batch.length > 0) yield batch;
    }
  }

  /** 目标站页面元数据（含最新编辑摘要，用于解析同步标记） */
  async getTargetPagesMeta(titles: string[]): Promise<Map<string, TargetPageMeta>> {
    const result = new Map<string, TargetPageMeta>();
    const unique = [...new Set(titles.filter(Boolean))];

    for (let i = 0; i < unique.length; i += 50) {
      const chunk = unique.slice(i, i + 50);
      try {
        const res: any = await this.getBot("target").request({
          action: "query",
          format: "json",
          formatversion: "2",
          prop: "revisions",
          titles: chunk.join("|"),
          rvprop: "ids|comment",
          rvslots: "main",
        });
        const aliases = buildTitleAliases(res);
        for (const page of normalizePages(res?.query?.pages)) {
          if (!page?.title) continue;
          const raw = String(page.title);
          const key = aliasTitle(aliases, raw);
          const revision = page.revisions?.[0];
          const meta: TargetPageMeta = {
            title: key,
            missing: Boolean(page.missing),
            revid: String(revision?.revid ?? ""),
            length: Number(page.length) || 0,
            comment: String(revision?.comment ?? ""),
          };
          result.set(key, meta);
          if (key !== raw) result.set(raw, meta);
        }
      } catch (error) {
        logger.debug(`[Wiki] 批量查询目标站页面元数据失败：${getErrorMessage(error)}`);
      }
    }
    return result;
  }

  /** 流式列出源站图片元数据（标题 / sha1 / 时间戳） */
  async *iterateImagesWithSha1(batchSize = 50): AsyncGenerator<ImageMeta[]> {
    const queryGen = this.getBot("source").continuedQueryGen({
      action: "query",
      list: "allimages",
      ailimit: batchSize,
      aidir: "ascending",
      aiprop: "sha1|timestamp|url",
    });

    for await (const res of queryGen) {
      const batch = ((res as any).query?.allimages ?? []) as any[];
      const images: ImageMeta[] = batch
        .filter((image) => image?.title)
        .map((image) => ({
          title: String(image.title),
          sha1: String(image.sha1 ?? ""),
          timestamp: String(image.timestamp ?? ""),
        }));
      if (images.length > 0) yield images;
    }
  }

  /**
   * 目标站图片信息：当前版本 sha1 + 归档版本名。
   *
   * 同一次请求里带上 `archivename` 与 `iilimit=max`，对账时就能顺便发现
   * 历史遗留的多余版本（旧版本清理只在“上传后”执行会漏掉升级前的存量）。
   */
  async getTargetImagesSha1(
    titles: string[],
  ): Promise<Map<string, TargetImageInfo>> {
    const result = new Map<string, TargetImageInfo>();
    const unique = [...new Set(titles.filter(Boolean))];

    for (let i = 0; i < unique.length; i += 50) {
      const chunk = unique.slice(i, i + 50);
      try {
        const res: any = await this.getBot("target").request({
          action: "query",
          format: "json",
          formatversion: "2",
          prop: "imageinfo",
          titles: chunk.join("|"),
          iiprop: "sha1|archivename",
          iilimit: "max",
        });
        if (!res?.query) {
          // 请求本身失败（限流 / 网关错误）时要能区分出「查询失败」，
          // 否则整批图会被误判为「目标站缺图」而全部重新入队
          logger.warn(
            `[Wiki] 目标站图片 sha1 查询无结果（${chunk.length} 个标题），本轮跳过`,
          );
          continue;
        }
        const aliases = buildTitleAliases(res);
        for (const page of normalizePages(res?.query?.pages)) {
          if (!page?.title) continue;
          const raw = String(page.title);
          const key = aliasTitle(aliases, raw);
          const versions = Array.isArray(page.imageinfo) ? page.imageinfo : [];
          const info = versions[0];
          const archived = versions
            .map((version: any) => String(version?.archivename ?? ""))
            .filter(Boolean);
          const entry: TargetImageInfo = {
            sha1: String(info?.sha1 ?? ""),
            missing: Boolean(page.missing) || !info,
            archived,
          };
          result.set(key, entry);
          if (key !== raw) result.set(raw, entry);
        }
      } catch (error) {
        logger.debug(`[Wiki] 批量查询目标站图片 sha1 失败：${getErrorMessage(error)}`);
      }
    }
    return result;
  }

  /** 读取页面正文 + 源站最新 revid（一次请求，省一次往返） */
  async getPageContentWithRevision(
    side: WikiSide,
    title: string,
  ): Promise<{ content: string; revid: string; timestamp: string }> {
    const res: any = await this.getBot(side).request({
      action: "query",
      format: "json",
      formatversion: "2",
      prop: "revisions",
      titles: title,
      rvprop: "content|ids|timestamp",
      rvslots: "main",
    });
    const page = normalizePages(res?.query?.pages)[0];
    if (!page || page.missing) {
      return { content: "", revid: "", timestamp: "" };
    }
    const revision = page.revisions?.[0];
    const content =
      revision?.slots?.main?.content ??
      revision?.slots?.main?.["*"] ??
      revision?.content ??
      revision?.["*"] ??
      "";
    return {
      content: cleanPageText(String(content)).trimEnd(),
      revid: String(revision?.revid ?? ""),
      timestamp: String(revision?.timestamp ?? ""),
    };
  }

  /**
   * 批量读取页面正文（清洗后、去掉尾部空白），用于「没有 rev 标记」页面的
   * 内容级比对。每 50 个标题只发一次请求，避免逐页读取把 API 打爆。
   */
  async getPageContents(
    side: WikiSide,
    titles: string[],
  ): Promise<Map<string, string>> {
    const result = new Map<string, string>();
    const unique = [...new Set(titles.filter(Boolean))];

    for (let i = 0; i < unique.length; i += 50) {
      const chunk = unique.slice(i, i + 50);
      try {
        const res: any = await this.getBot(side).request({
          action: "query",
          format: "json",
          formatversion: "2",
          prop: "revisions",
          titles: chunk.join("|"),
          rvprop: "content",
          rvslots: "main",
        });
        if (!res?.query) {
          logger.warn(
            `[Wiki] 批量读取正文无结果（${chunk.length} 个标题），本轮跳过`,
          );
          continue;
        }
        const aliases = buildTitleAliases(res);
        for (const page of normalizePages(res.query.pages)) {
          if (!page?.title) continue;
          const raw = String(page.title);
          const revision = page.revisions?.[0];
          const content = page.missing
            ? ""
            : cleanPageText(
                String(
                  revision?.slots?.main?.content ??
                    revision?.slots?.main?.["*"] ??
                    "",
                ),
              ).trimEnd();
          const key = aliasTitle(aliases, raw);
          result.set(key, content);
          if (key !== raw) result.set(raw, content);
        }
      } catch (error) {
        logger.debug(
          `[Wiki] 批量读取页面正文失败：${getErrorMessage(error)}`,
        );
      }
    }
    return result;
  }

  /** 源站页面的最新 revid（强制同步后写回快照用） */
  async getLatestRevision(title: string): Promise<string> {
    try {
      const res: any = await this.getBot("source").request({
        action: "query",
        format: "json",
        formatversion: "2",
        prop: "revisions",
        titles: title,
        rvprop: "ids",
      });
      const page = normalizePages(res?.query?.pages)[0];
      return String(page?.revisions?.[0]?.revid ?? "");
    } catch {
      return "";
    }
  }

  /** 删除目标站页面（已不存在视为成功） */
  async deletePage(side: WikiSide, title: string, reason: string): Promise<boolean> {
    try {
      await this.getBot(side).delete(title, reason);
      return true;
    } catch (error) {
      const message = getErrorMessage(error);
      if (/missingtitle|does not exist|nosuchpage/i.test(message)) return true;
      logger.debug(`[Wiki] 删除 ${title} 失败：${message}`);
      return false;
    }
  }

  /** 查移动日志的目标标题（recentchanges 不含 rcparams，单独查一次） */
  async getMoveTarget(oldTitle: string): Promise<string> {
    try {
      const res: any = await this.getBot("source").request({
        action: "query",
        format: "json",
        formatversion: "2",
        list: "logevents",
        letype: "move",
        letitle: oldTitle,
        leprop: "details|title",
        lelimit: 1,
        ledir: "older",
      });
      const event = res?.query?.logevents?.[0];
      const target =
        event?.params?.target_title ??
        event?.params?.target ??
        (Array.isArray(event?.params) ? event.params[4] : "");
      return String(target ?? "");
    } catch (error) {
      logger.debug(`[Wiki] 查询 ${oldTitle} 的移动目标失败：${getErrorMessage(error)}`);
      return "";
    }
  }

  async downloadImage(url: string): Promise<Buffer> {
    const response = await fetch(url, {
      headers: { "User-Agent": USER_AGENT },
    });
    if (!response.ok) {
      throw new Error(`图片下载失败，HTTP状态码: ${response.status}`);
    }
    return Buffer.from(await response.arrayBuffer());
  }

  async uploadImage(
    fileName: string,
    buffer: Buffer,
    contentType = "application/octet-stream",
  ): Promise<void> {
    const bot = this.getBot("target");
    const token = await bot.getCsrfToken();
    const form = new FormData();

    form.append("action", "upload");
    form.append("filename", fileName);
    form.append(
      "text",
      "== 授权说明 ==\n本文件从 WikiGG 转存，遵循原站点授权协议。",
    );
    form.append("comment", "从 WikiGG 自动同步转存");
    form.append("token", token);
    // 必须忽略「同名文件已存在」这类告警，否则源站图片一旦更新，
    // 目标站只会回 Warning 而永远不覆盖，等于镜像停在第一版。
    form.append("ignorewarnings", "1");
    form.append("format", "json");
    form.append("file", buffer, { filename: fileName, contentType });

    const rawResponse: any = await bot.rawRequest({
      method: "POST",
      url: bot.options.apiUrl as string,
      data: form,
      headers: { ...form.getHeaders() },
    });

    const data = rawResponse?.data ?? {};
    const upload = data.upload;

    if (upload?.result === "Success") return;
    if (data.error) {
      throw new Error(`${data.error.code}: ${data.error.info}`);
    }
    if (upload?.result === "Warning") {
      const codes = Object.keys(upload.warnings ?? {});
      // 内容完全一致：交给调用方按「已是最新」跳过，不要算失败
      if (codes.some((code) => /fileexists-no-change|duplicate/i.test(code))) {
        throw new Error(`fileexists-no-change: ${codes.join(" / ")}`);
      }
      throw new Error(
        `上传返回告警（${codes.join(" / ") || "未知"}）：${JSON.stringify(upload.warnings ?? {})}`,
      );
    }
    throw new Error(`未知响应: ${JSON.stringify(data)}`);
  }

  /**
   * 只保留最新版本，清理历史版本。
   *
   * 文件的“版本”在 `prop=imageinfo` 的 `archivename` 里（当前版本没有这个字段），
   * 而 `prop=revisions` 拿到的是**文件描述页**的编辑历史——拿它当版本列表去删，
   * 删的是描述页历史，跟图片版本无关。删除旧版本要用 `action=delete&oldimage=`。
   *
   * `knownArchived` 用于对账时复用批量查询结果，避免每张图再查一次。
   * 返回值让调用方能把“删除失败”暴露到日志/任务结果里，而不是静默吞掉。
   */
  async deleteOldImageVersions(
    fileName: string,
    knownArchived?: string[],
  ): Promise<{ deleted: number; failed: number }> {
    const bot = this.getBot("target");
    const title = normalizeImageTitle(fileName);
    let archived = (knownArchived ?? []).map(String).filter(Boolean);

    if (!knownArchived) {
      try {
        const response: any = await bot.query({
          action: "query",
          titles: title,
          prop: "imageinfo",
          iiprop: "archivename|timestamp",
          iilimit: "max",
        });

        const pages = (response.query?.pages || {}) as Record<string, any>;
        const page = Object.values(pages)[0];
        const versions = (page?.imageinfo ?? []) as any[];
        archived = versions
          .map((version) => String(version?.archivename ?? ""))
          .filter(Boolean);
      } catch (error) {
        logger.warn(`[Wiki] 获取 ${title} 版本信息失败: ${getErrorMessage(error)}`);
        return { deleted: 0, failed: 0 };
      }
    }

    if (archived.length === 0) return { deleted: 0, failed: 0 };

    let deleted = 0;
    let failed = 0;
    for (const archivename of archived) {
      try {
        await bot.delete(title, "自动清理旧版本，只保留最新同步版本", {
          oldimage: archivename,
        });
        deleted++;
        logger.debug(`[Wiki] 🗑️ 删除旧版本 ${archivename} 成功`);
      } catch (error) {
        failed++;
        logger.warn(
          `[Wiki] ❌ 删除旧版本 ${archivename} 失败: ${getErrorMessage(error)}`,
        );
      }
    }
    return { deleted, failed };
  }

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

/** 写入 BWiki 的编辑摘要里带上源站版本，基线对账时可直接比对 */
export function buildSyncSummary(user: string, revid?: string): string {
  const base = `由：${user} 触发更改，此时同步`;
  return revid ? `${base}（oni-sync rev ${revid}）` : base;
}

const REVISION_MARKER_RE = /oni-sync rev (\d+)/;

/** 从编辑摘要里解析源站 revid（老数据没有标记时返回空串） */
export function parseRevisionMarker(comment: string | undefined): string {
  const match = REVISION_MARKER_RE.exec(comment ?? "");
  return match ? match[1] : "";
}

// ------------------------------------------------------------ 纯辅助

/** formatversion=2 返回数组，旧版返回以 pageid 为键的对象；统一成数组 */
function normalizePages(pages: unknown): any[] {
  if (!pages) return [];
  if (Array.isArray(pages)) return pages;
  return Object.values(pages as Record<string, any>);
}

/**
 * 目标站返回标题 → 调用方原始标题的反查表。
 *
 * BWiki 会把 `File:xxx.png` 规范化成 `文件:xxx.png`、把下划线换成空格，
 * 返回结果里的 `title` 就是规范化后的写法。批量查询如果直接拿 `page.title`
 * 当 key，调用方再用原始标题 `File:xxx.png` 去 `get()` 就永远是 undefined，
 * 会被误判成「目标站缺图」→ 每次对账都把整站图片重新排队。
 */
function buildTitleAliases(res: unknown): Map<string, string> {
  const aliases = new Map<string, string>();
  const query = (res as { query?: Record<string, any> })?.query;
  if (!query) return aliases;

  for (const item of (query.normalized ?? []) as any[]) {
    if (item?.from && item?.to) aliases.set(String(item.to), String(item.from));
  }
  for (const item of (query.redirects ?? []) as any[]) {
    if (item?.from && item?.to) {
      const to = String(item.to);
      aliases.set(to, aliases.get(String(item.from)) ?? String(item.from));
    }
  }
  return aliases;
}

/** 用反查表把返回标题还原成原始标题（查不到就原样返回） */
function aliasTitle(aliases: Map<string, string>, title: string): string {
  return aliases.get(title) ?? title;
}

/**
 * 取出正文。
 *
 * MediaWiki 的返回有四种形态，全都要兜住：
 * - `formatversion=2 + rvslots=main` → `revisions[0].slots.main.content`
 * - `formatversion=2` 无 rvslots（legacy）→ `revisions[0].content`
 * - 旧版 formatversion=1 → `revisions[0]["*"]`
 * - mwn 的 `read()` → 直接是字符串
 */
function extractPageText(res: any): string {
  if (!res) return "";
  if (typeof res === "string") return res;
  if (res.content) return res.content;
  if (res.wikitext) return res.wikitext;

  const fromRevision = (revision: any): string => {
    if (!revision) return "";
    const slot = revision.slots?.main;
    return (
      slot?.content ??
      slot?.["*"] ??
      revision.content ??
      revision["*"] ??
      ""
    );
  };

  if (res.revisions?.length > 0) {
    const text = fromRevision(res.revisions[0]);
    if (text) return text;
  }

  if (res.query?.pages) {
    const pages = res.query.pages as Record<string, any>;
    const first = Object.values(pages)[0] as any;
    if (first?.revisions?.length > 0) return fromRevision(first.revisions[0]);
  }
  return "";
}

/** 从 `action=compare` 的 body 中取出 `<pre>` 文本并解码实体 */
export function extractUnifiedDiff(body: string): string {
  if (!body) return "";
  const preMatch = /<pre[^>]*>([\s\S]*?)<\/pre>/i.exec(body);
  const raw = preMatch ? preMatch[1] : body;
  let text = raw;

  if (/[<&]/.test(raw)) {
    const $ = load(`<div>${raw}</div>`, null, false);
    text = $.root().text();
  }

  return text
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+$/gm, "")
    .replace(/^\n+|\n+$/g, "");
}

// ------------------------------------------------------------ 登录态代理

function isAssertUserFailed(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === "assertuserfailed"
  );
}

const METHODS_TO_SKIP = new Set(["cookieJar", "setRequestOptions"]);

function memberOf(bot: Mwn, prop: string | symbol): unknown {
  return (bot as unknown as Record<string | symbol, unknown>)[prop];
}

/**
 * 生成「登录态永远有效」的 mwn 代理：assert=user 失败时自动重登并重放。
 * 转发必须保留 `this`（一律 apply 到 bot），否则 mwn 内部会崩在 this.request。
 */
export function createReloginAwareProxy(options: {
  getBot: () => Mwn;
  relogin: () => Promise<void>;
  label: string;
}): Mwn {
  const { getBot, relogin, label } = options;

  const invokeWithRelogin = async <T>(
    invoke: (bot: Mwn) => Promise<T>,
  ): Promise<T> => {
    try {
      return await invoke(getBot());
    } catch (error) {
      if (!isAssertUserFailed(error)) throw error;
      await relogin();
      return await invoke(getBot());
    }
  };

  return new Proxy({} as Mwn, {
    get: (_target, prop) => {
      const value = memberOf(getBot(), prop);
      if (typeof value !== "function") return value;

      if (typeof prop === "string" && METHODS_TO_SKIP.has(prop)) {
        return value.bind(getBot());
      }

      if (prop === "continuedQueryGen") {
        return (...args: unknown[]) => {
          const createIterator = (callArgs: unknown[]) => {
            const bot = getBot();
            const generate = memberOf(bot, "continuedQueryGen") as (
              ...a: unknown[]
            ) => AsyncGenerator<unknown>;
            return generate.apply(bot, callArgs)[Symbol.asyncIterator]();
          };

          let iterator = createIterator(args);

          return {
            [Symbol.asyncIterator]() {
              return this;
            },
            async next(): Promise<IteratorResult<unknown>> {
              try {
                return await iterator.next();
              } catch (error) {
                if (!isAssertUserFailed(error)) throw error;
                await relogin();
                iterator = createIterator(args);
                return await iterator.next();
              }
            },
          };
        };
      }

      return (...args: unknown[]) =>
        invokeWithRelogin((bot) => {
          const method = memberOf(bot, prop);
          if (typeof method !== "function") {
            throw new Error(`${label} bot 缺少方法 ${String(prop)}`);
          }
          const call = method as (...a: unknown[]) => Promise<unknown>;
          return call.apply(bot, args);
        });
    },
  });
}
