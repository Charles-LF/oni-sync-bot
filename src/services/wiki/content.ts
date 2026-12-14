import fetch from "node-fetch";
import FormData from "form-data";
import type { WikiService } from "../WikiService";
import type {
  ImageMeta,
  PageMeta,
  TargetImageInfo,
  TargetPageMeta,
  WikiSide,
} from "./types";
import {
  aliasTitle,
  buildTitleAliases,
  normalizePages,
} from "./helpers";
import {
  cleanPageText,
  getErrorMessage,
  logger,
  normalizeImageTitle,
} from "../../utils/tools";
import { USER_AGENT } from "./constants";

/**
 * Wiki 内容读写：页面正文 / 元数据 / 图片上传与旧版本清理。
 *
 * 通过 host.getBot(side) 取对应站点的客户端；WikiService 保留同名方法转发。
 */

  // ------------------------------------------------------------ 元数据（对账用）

  /**
   * 流式列出一个命名空间的页面元数据（pageid / 最新 revid / 字节数）。
   *
   * 用 `generator=allpages + prop=info` 一次拿齐，**不读取正文**；
   * 每批 `batchSize` 条，调用方边处理边释放，内存占用与页面总数无关。
   */
export async function* iteratePagesWithInfo(
  host: WikiService,
  side: WikiSide,
    namespace: number,
    batchSize = 50,
  ): AsyncGenerator<PageMeta[]> {
    const queryGen = host.getBot(side).continuedQueryGen({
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
export async function getTargetPagesMeta(
  host: WikiService,
  titles: string[],
): Promise<Map<string, TargetPageMeta>> {
    const result = new Map<string, TargetPageMeta>();
    const unique = [...new Set(titles.filter(Boolean))];

    for (let i = 0; i < unique.length; i += 50) {
      const chunk = unique.slice(i, i + 50);
      try {
        const res: any = await host.getBot("target").request({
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
export async function* iterateImagesWithSha1(
  host: WikiService,
  batchSize = 50,
): AsyncGenerator<ImageMeta[]> {
    const queryGen = host.getBot("source").continuedQueryGen({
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
export async function getTargetImagesSha1(
  host: WikiService,
    titles: string[],
  ): Promise<Map<string, TargetImageInfo>> {
    const result = new Map<string, TargetImageInfo>();
    const unique = [...new Set(titles.filter(Boolean))];

    for (let i = 0; i < unique.length; i += 50) {
      const chunk = unique.slice(i, i + 50);
      try {
        const res: any = await host.getBot("target").request({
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
export async function getPageContentWithRevision(
  host: WikiService,
    side: WikiSide,
    title: string,
  ): Promise<{ content: string; revid: string; timestamp: string }> {
    const res: any = await host.getBot(side).request({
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
export async function getPageContents(
  host: WikiService,
    side: WikiSide,
    titles: string[],
  ): Promise<Map<string, string>> {
    const result = new Map<string, string>();
    const unique = [...new Set(titles.filter(Boolean))];

    for (let i = 0; i < unique.length; i += 50) {
      const chunk = unique.slice(i, i + 50);
      try {
        const res: any = await host.getBot(side).request({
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
export async function getLatestRevision(
  host: WikiService,
  title: string,
): Promise<string> {
    try {
      const res: any = await host.getBot("source").request({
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
export async function deletePage(
  host: WikiService,
  side: WikiSide,
  title: string,
  reason: string,
): Promise<boolean> {
    try {
      await host.getBot(side).delete(title, reason);
      return true;
    } catch (error) {
      const message = getErrorMessage(error);
      if (/missingtitle|does not exist|nosuchpage/i.test(message)) return true;
      logger.debug(`[Wiki] 删除 ${title} 失败：${message}`);
      return false;
    }
  }

  /** 查移动日志的目标标题（recentchanges 不含 rcparams，单独查一次） */
export async function getMoveTarget(
  host: WikiService,
  oldTitle: string,
): Promise<string> {
    try {
      const res: any = await host.getBot("source").request({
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

export async function downloadImage(
  _host: WikiService,
  url: string,
): Promise<Buffer> {
    const response = await fetch(url, {
      headers: { "User-Agent": USER_AGENT },
    });
    if (!response.ok) {
      throw new Error(`图片下载失败，HTTP状态码: ${response.status}`);
    }
    return Buffer.from(await response.arrayBuffer());
  }

export async function uploadImage(
  host: WikiService,
    fileName: string,
    buffer: Buffer,
    contentType = "application/octet-stream",
  ): Promise<void> {
    const bot = host.getBot("target");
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
export async function deleteOldImageVersions(
  host: WikiService,
    fileName: string,
    knownArchived?: string[],
  ): Promise<{ deleted: number; failed: number }> {
    const bot = host.getBot("target");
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
