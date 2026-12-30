import type { Context } from "koishi";
import { createReadStream } from "node:fs";
import { rm } from "node:fs/promises";
import { gzipSync } from "node:zlib";
import type { Config } from "../../config";
import { logger } from "../../utils/tools";
import { siteUrl } from "../../utils/format";
import { createTutorialMarkdown } from "./markdown";
import {
  buildClearSessionCookie,
  buildLoginBrowserCookie,
  buildSessionCookie,
  LOGIN_BROWSER_COOKIE,
  parseCookie,
  SESSION_COOKIE,
  SESSION_TTL_MS,
  type SessionRecord,
  type TutorialAuth,
} from "./auth";
import { renderEditorPage } from "./editor";
import {
  renderAdminPage,
  renderArticlePage,
  renderBannedPage,
  renderDeviceLoginPage,
  renderKbPage,
  renderKbPlazaPage,
  renderLicensePage,
  renderListPage,
  renderLoginGuidePage,
  renderMessagePage,
  renderMessagesPage,
  renderProfilePage,
  renderTermsPage,
  renderTrashPage,
  renderYuqueImportPage,
  type AdminArticleItem,
  type AdminUserItem,
  type LibraryPlazaItem,
  type TocItem,
  type YuqueLibraryTarget,
} from "./render";
import {
  filterPublicToc,
  flattenTocDocs,
  isValidLibraryId,
  type KnowledgeBase,
  type LibraryTocNode,
} from "./libraries";
import { TutorialCatalog } from "./search";
import {
  buildAvatarUrl,
  isValidAssetName,
  isValidSlug,
  toMeta,
  TRASH_RETENTION_DAYS,
  TutorialError,
  type TutorialStorage,
} from "./storage";
import {
  extractYuqueDocs,
  fetchYuqueAuthorName,
  fetchYuqueBook,
  fetchYuqueDocMarkdown,
} from "./yuque";

/** 与 Koa Router 实际上下文结构兼容的最小类型（便于单测注入假对象） */
export interface RouteContext {
  params?: Record<string, string>;
  query?: Record<string, unknown>;
  headers?: Record<string, string | string[] | undefined>;
  request?: {
    body?: unknown;
    files?: Record<string, unknown>;
  };
  method?: string;
  protocol?: string;
  secure?: boolean;
  status?: number;
  body?: unknown;
  set(name: string, value: string): void;
  redirect(url: string): void;
}

export interface RouterLike {
  get(path: string, handler: (ctx: RouteContext) => unknown): unknown;
  post(path: string, handler: (ctx: RouteContext) => unknown): unknown;
  use?(handler: (ctx: any, next: () => Promise<unknown>) => unknown): unknown;
}

export interface TutorialRouterDeps {
  storage: TutorialStorage;
  auth: TutorialAuth;
  catalog: TutorialCatalog;
}

interface UploadedFileLike {
  filepath?: string;
  path?: string;
  originalFilename?: string;
  name?: string;
  mimetype?: string;
  type?: string;
  size?: number;
}

/** 中文路径 / 单数路径入口：`/教程`、`/tutorial` 统一跳到教程广场 */
function tutorialEntryTarget(rawPath: string): string | null {
  let path = rawPath;
  try {
    path = decodeURIComponent(rawPath);
  } catch {
    return null;
  }
  path = path.replace(/\/+$/, "") || "/";
  if (path === "/教程" || path === "/tutorial") return "/tutorials";
  return null;
}

/**
 * 取路由实例。
 *
 * Koishi 的 `server` 服务本身就是 KoaRouter，并通过 `ctx.alias('server', ['router'])`
 * 暴露了 `ctx.router` 别名；这里优先读已声明的 `server`（避免 cordis 对未 inject
 * 属性告警），同时兼容测试 / 旧环境里直接挂 `ctx.router` 的情况。
 */
export function getRouter(ctx: Context): RouterLike | undefined {
  const anyCtx = ctx as any;
  const candidate =
    anyCtx.server ??
    (typeof anyCtx.get === "function" ? anyCtx.get("server") : undefined) ??
    anyCtx.router;
  if (!candidate || typeof candidate.get !== "function") return undefined;
  return candidate as RouterLike;
}

/** 教程系统对外 baseUrl：配置优先，其次沿用短链域名，最后退回 server.selfUrl */
export function resolveTutorialBaseUrl(ctx: Context, config: Config): string {
  const configured = String(config.tutorialBaseUrl ?? "").trim();
  if (configured) return siteUrl(configured);

  const domain = String(config.domain ?? "")
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/\/+$/, "");
  if (domain) return `https://${domain}`;

  const anyCtx = ctx as any;
  const server =
    anyCtx.server ??
    (typeof anyCtx.get === "function" ? anyCtx.get("server") : undefined) ??
    anyCtx.router;
  if (server?.selfUrl) return String(server.selfUrl).replace(/\/+$/, "");
  return "http://127.0.0.1:5140";
}

function headerValue(
  headers: RouteContext["headers"],
  name: string,
): string | undefined {
  if (!headers) return undefined;
  const lower = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() !== lower) continue;
    const value = headers[key];
    return Array.isArray(value) ? value.join("; ") : value;
  }
  return undefined;
}

function queryString(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value) && typeof value[0] === "string") return value[0];
  return "";
}

/**
 * 1Mbps 小带宽下对 HTML / JSON 做 gzip 压缩（页面内联 CSS/JS 较多，压缩后约 1/4）。
 * 仅在客户端声明支持 gzip 且正文超过 1KB 时压缩；图片流走独立路由不受影响。
 */
function compressText(
  c: RouteContext,
  text: string,
): { payload: string | Buffer; compressed: boolean } {
  if (text.length < 1024) return { payload: text, compressed: false };
  const accept = headerValue(c.headers, "accept-encoding") || "";
  if (!/\bgzip\b/i.test(accept)) return { payload: text, compressed: false };
  try {
    const buffer = gzipSync(Buffer.from(text, "utf8"), { level: 6 });
    if (buffer.length >= Buffer.byteLength(text, "utf8")) {
      return { payload: text, compressed: false };
    }
    return { payload: buffer, compressed: true };
  } catch {
    return { payload: text, compressed: false };
  }
}

function sendTextResponse(
  c: RouteContext,
  status: number,
  payload: string,
  contentType: string,
  cacheControl: string,
): void {
  const { payload: body, compressed } = compressText(c, payload);
  c.status = status;
  c.set("X-Content-Type-Options", "nosniff");
  c.set("Cache-Control", cacheControl);
  c.set("Vary", "Accept-Encoding");
  if (compressed) c.set("Content-Encoding", "gzip");
  c.body = body;
  c.set("Content-Type", contentType);
  c.set(
    "Content-Length",
    String(
      Buffer.isBuffer(body) ? body.length : Buffer.byteLength(body, "utf8"),
    ),
  );
}

function sendHtml(
  c: RouteContext,
  status: number,
  html: string,
  cacheControl = "no-cache",
): void {
  sendTextResponse(
    c,
    status,
    html,
    "text/html; charset=utf-8",
    cacheControl,
  );
}

function sendJson(c: RouteContext, status: number, payload: unknown): void {
  sendTextResponse(
    c,
    status,
    JSON.stringify(payload),
    "application/json; charset=utf-8",
    "no-store",
  );
}

function sendAssetNotFound(c: RouteContext): void {
  c.status = 404;
  c.set("Content-Type", "text/plain; charset=utf-8");
  c.set("Cache-Control", "no-store");
  c.set("X-Content-Type-Options", "nosniff");
  c.body = "Not Found";
}

function errorStatus(error: TutorialError): number {
  switch (error.code) {
    case "invalid-slug":
    case "invalid-input":
      return 400;
    case "forbidden":
    case "banned":
      return 403;
    case "not-found":
      return 404;
    case "too-large":
      return 413;
    default:
      return 400;
  }
}

function parseBody(
  c: RouteContext,
  allowEmpty = false,
): Record<string, unknown> | null {
  let body = c.request?.body;
  if (typeof body === "string") {
    if (!body.trim() && allowEmpty) return {};
    try {
      body = JSON.parse(body);
    } catch {
      return null;
    }
  }
  if (body === undefined || body === null) return allowEmpty ? {} : null;
  if (typeof body !== "object" || Array.isArray(body)) return null;
  return body as Record<string, unknown>;
}

function pickUploadedFile(c: RouteContext): UploadedFileLike | null {
  const files = c.request?.files;
  if (!files || typeof files !== "object") return null;
  const record = files as Record<string, unknown>;
  const candidates: unknown[] = [
    record.file,
    record["file[]"],
    ...Object.values(record),
  ];
  for (const candidate of candidates) {
    const value = Array.isArray(candidate) ? candidate[0] : candidate;
    if (value && typeof value === "object") {
      return value as UploadedFileLike;
    }
  }
  return null;
}

interface MarkdownLike {
  parse(source: string, env: Record<string, unknown>): any[];
  renderer: {
    render(
      tokens: any[],
      options: unknown,
      env: Record<string, unknown>,
    ): string;
  };
  options: unknown;
}

function headingText(token: any): string {
  const inline = token?.children;
  if (!Array.isArray(inline)) return String(token?.content ?? "");
  let text = "";
  for (const child of inline) {
    if (child.type === "text" || child.type === "code_inline") {
      text += child.content;
    } else if (child.type === "softbreak" || child.type === "hardbreak") {
      text += " ";
    }
  }
  return text.trim();
}

function collectGroupTargets(
  nodes: LibraryTocNode[],
  prefix = "",
  out: Array<{ id: string; title: string; path: string }> = [],
): Array<{ id: string; title: string; path: string }> {
  for (const node of nodes || []) {
    if (node.type !== "group") continue;
    const path = prefix ? `${prefix} / ${node.title}` : node.title;
    out.push({ id: node.id, title: node.title, path });
    collectGroupTargets(node.children || [], path, out);
  }
  return out;
}

function findTocGroupById(
  nodes: LibraryTocNode[],
  id: string,
  depth = 1,
): { group: Extract<LibraryTocNode, { type: "group" }>; depth: number } | null {
  for (const node of nodes || []) {
    if (node.type !== "group") continue;
    if (node.id === id) return { group: node, depth };
    const found = findTocGroupById(node.children || [], id, depth + 1);
    if (found) return found;
  }
  return null;
}

/** 公开知识库目录：只保留已发布文档，并兜底补入未挂到目录树的文档 */
function publicTocFor(
  library: KnowledgeBase,
  publishedCards: Array<{ slug: string }>,
): LibraryTocNode[] {
  const available = new Set(publishedCards.map((card) => card.slug));
  const toc = filterPublicToc(library.toc, available);
  const included = new Set(flattenTocDocs(toc).map((node) => node.slug));
  const extras: LibraryTocNode[] = publishedCards
    .filter((card) => !included.has(card.slug))
    .map((card) => ({
      id: `extra-${card.slug}`,
      type: "doc" as const,
      slug: card.slug,
    }));
  return extras.length > 0 ? [...toc, ...extras] : toc;
}

/** markdown-it 渲染 + 收集 h2-h4 目录（给标题加稳定 id） */
function renderMarkdownWithToc(
  md: MarkdownLike,
  source: string,
): { html: string; toc: TocItem[] } {
  const env: Record<string, unknown> = {};
  const tokens = md.parse(source ?? "", env);
  const toc: TocItem[] = [];
  let index = 0;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.type !== "heading_open") continue;
    const level = Number(token.tag.slice(1)) || 1;
    if (level < 2 || level > 4) continue;
    const inline = tokens[i + 1];
    const rawText =
      inline && inline.type === "inline"
        ? headingText(inline)
        : token.content || "";
    const text = rawText.trim() || `章节 ${index + 1}`;
    index++;
    const id = `sec-${index}`;
    token.attrSet("id", id);
    toc.push({ level, id, text });
  }
  const html = md.renderer.render(tokens, md.options, env);
  return { html, toc };
}

export function registerTutorialRoutes(
  ctx: Context,
  config: Config,
  deps: TutorialRouterDeps,
): void {
  const { storage, auth, catalog } = deps;
  const router = getRouter(ctx);
  if (!router) {
    logger.warn("[教程] 未找到 server/router 服务，教程页面路由未注册");
    return;
  }

  // 教程文章页 Markdown：安全 HTML 白名单 + 任务清单 + 轻量代码高亮
  const markdown = createTutorialMarkdown();

  const redirectToTutorialList = (c: RouteContext): void => {
    c.status = 302;
    c.set("Location", "/tutorials");
    c.redirect("/tutorials");
  };

  // 兼容 `域名/教程`、`域名/tutorial`，跳到教程广场（保留查询参数）
  for (const path of ["/教程", "/tutorial", "/%E6%95%99%E7%A8%8B"]) {
    router.get(path, redirectToTutorialList);
  }

  if (typeof router.use === "function") {
    const entryRedirect: any = async (c: any, next: () => Promise<unknown>) => {
      const method = String(c.method ?? "GET").toUpperCase();
      if (method !== "GET" && method !== "HEAD") return next();
      const rawPath = typeof c.path === "string" ? c.path : "";
      const target = rawPath ? tutorialEntryTarget(rawPath) : null;
      if (!target) return next();
      let location = target;
      if (typeof c.originalUrl === "string") {
        const queryIndex = c.originalUrl.indexOf("?");
        if (queryIndex >= 0) location += c.originalUrl.slice(queryIndex);
      }
      c.status = 302;
      c.set("Location", location);
      c.redirect(location);
    };
    entryRedirect[Symbol.for("noParseBody")] = true;
    router.use(entryRedirect);
  }

  // 上传接口前置拦截超大请求（Content-Length 明显超出图片上限时直接 413，
  // 不让 koa-body / formidable 先把超大文件落临时盘）。
  // noParseBody 标记让 Koishi server 跳过给这个中间件挂 body 解析器。
  if (typeof router.use === "function") {
    const maxPayload = storage.maxImageBytes + 512 * 1024;
    const guard: any = async (c: any, next: () => Promise<unknown>) => {
      const path = String(c.path ?? "");
      if (path === "/api/tutorial/assets" || path === "/api/tutorial/avatar") {
        const header =
          c.headers?.["content-length"] ?? c.headers?.["Content-Length"];
        const length = Number(Array.isArray(header) ? header[0] : header);
        if (Number.isFinite(length) && length > maxPayload) {
          c.status = 413;
          c.set("Content-Type", "application/json; charset=utf-8");
          c.set("Cache-Control", "no-store");
          c.body = JSON.stringify({
            ok: false,
            error: "图片超过大小限制",
          });
          return;
        }
      }
      return next();
    };
    guard[Symbol.for("noParseBody")] = true;
    router.use(guard);
  }

  const isSecureRequest = (c: RouteContext): boolean => {
    if (c.secure === true || c.protocol === "https") return true;
    const proto = headerValue(c.headers, "x-forwarded-proto");
    if (proto && proto.split(",")[0].trim().toLowerCase() === "https") {
      return true;
    }
    return /^https:\/\//i.test(resolveTutorialBaseUrl(ctx, config));
  };

  const currentSession = (c: RouteContext): SessionRecord | null => {
    const token = parseCookie(headerValue(c.headers, "cookie"), SESSION_COOKIE);
    return auth.getSession(token);
  };

  const requireApiSession = (c: RouteContext): SessionRecord | null => {
    const session = currentSession(c);
    if (!session) {
      sendJson(c, 401, {
        ok: false,
        error: "未登录或登录已过期，请在 QQ 发送「教程编辑」重新获取链接",
      });
      return null;
    }
    return session;
  };

  const adminIds = new Set(
    (config.tutorialAdminIds ?? [])
      .map((id) => String(id ?? "").trim())
      .filter(Boolean),
  );
  const adminIdList = [...adminIds];
  const isAdminUser = (userId?: string): boolean => {
    const id = String(userId ?? "").trim();
    return Boolean(id && adminIds.has(id));
  };
  const viewerIsAdmin = (c: RouteContext): boolean =>
    isAdminUser(currentSession(c)?.userId);

  const unreadFor = async (c: RouteContext): Promise<number> => {
    const session = currentSession(c);
    if (!session) return 0;
    return storage.getUnreadMessageCount(session.userId).catch(() => 0);
  };

  const sendSiteMessage = async (
    userId: string,
    input: {
      type: "comment" | "reply" | "ban" | "unban" | "takedown" | "system";
      title: string;
      content: string;
      link?: string;
    },
  ): Promise<void> => {
    try {
      await storage.addMessage(userId, input);
    } catch (error) {
      logger.warn(
        `[教程] 写入站内信失败（${userId}）：${(error as Error).message}`,
      );
    }
  };

  const requireAdminApi = (c: RouteContext): SessionRecord | null => {
    const session = currentSession(c);
    if (!session) {
      sendJson(c, 401, {
        ok: false,
        error: "未登录或登录已过期，请在 QQ 发送「教程编辑」重新获取链接",
      });
      return null;
    }
    if (!isAdminUser(session.userId)) {
      sendJson(c, 403, { ok: false, error: "需要教程管理员权限" });
      return null;
    }
    return session;
  };

  const requireAdminPage = (c: RouteContext): SessionRecord | null => {
    const session = currentSession(c);
    if (!session) {
      sendHtml(
        c,
        401,
        renderLoginGuidePage({ message: "需要先登录后访问管理后台" }),
        "no-store",
      );
      return null;
    }
    if (!isAdminUser(session.userId)) {
      sendHtml(
        c,
        403,
        renderMessagePage("无权访问", "需要教程管理员权限才能访问管理后台。"),
      );
      return null;
    }
    return session;
  };

  /** 建立登录 session 并写 cookie（登录成功 / 群聊确认成功后共用） */
  const establishSession = (
    c: RouteContext,
    record: { userId: string; displayName?: string; channelId?: string; platform?: string },
  ): void => {
    const oldCookie = parseCookie(
      headerValue(c.headers, "cookie"),
      SESSION_COOKIE,
    );
    if (oldCookie) auth.destroySession(oldCookie);
    const session = auth.createSession(
      record.userId,
      record.displayName,
      record.channelId || record.platform
        ? { channelId: record.channelId, platform: record.platform }
        : undefined,
    );
    c.set(
      "Set-Cookie",
      buildSessionCookie(session.token, {
        secure: isSecureRequest(c),
        maxAgeMs: SESSION_TTL_MS,
      }),
    );
  };

  const wrapApi =
    (handler: (c: RouteContext) => Promise<void>) =>
    async (c: RouteContext): Promise<void> => {
      try {
        await handler(c);
      } catch (error) {
        if (error instanceof TutorialError) {
          sendJson(c, errorStatus(error), {
            ok: false,
            error: error.message,
            code: error.code,
          });
          return;
        }
        logger.error(
          `[教程] API 处理失败：${(error as Error)?.message ?? String(error)}`,
        );
        sendJson(c, 500, { ok: false, error: "服务器内部错误，请稍后重试" });
      }
    };

  const wrapHtml =
    (handler: (c: RouteContext) => Promise<void>) =>
    async (c: RouteContext): Promise<void> => {
      try {
        await handler(c);
      } catch (error) {
        logger.error(
          `[教程] 页面渲染失败：${(error as Error)?.message ?? String(error)}`,
        );
        sendHtml(
          c,
          500,
          renderMessagePage("服务器错误", "页面加载失败，请稍后重试。"),
        );
      }
    };

  // ------------------------------------------------------------ 公开博客

  const pageSizeFor = (): number => {
    const pageSizeRaw = Number(config.tutorialPageSize);
    return Number.isFinite(pageSizeRaw) && pageSizeRaw > 0
      ? Math.min(Math.floor(pageSizeRaw), 50)
      : 8;
  };
  const pageFor = (c: RouteContext): number => {
    const pageRaw = Number(queryString(c.query?.page));
    return Number.isFinite(pageRaw) && pageRaw > 0 ? Math.floor(pageRaw) : 1;
  };

  // 知识库广场
  router.get(
    "/tutorial/kbs",
    wrapHtml(async (c) => {
      const q = queryString(c.query?.q).trim().slice(0, 100);
      const rawSort = queryString(c.query?.sort) || "updated";
      const sort = ["updated", "created", "name"].includes(rawSort)
        ? rawSort
        : "updated";
      const order = queryString(c.query?.order) === "asc" ? "asc" : "desc";
      const page = pageFor(c);
      const pageSize = pageSizeFor();
      const [libraries, cards, profiles] = await Promise.all([
        storage.listLibraries(),
        catalog.all(),
        storage.listAuthorProfiles().catch(() => []),
      ]);
      const avatarByAuthor = new Map<string, string>();
      for (const profile of profiles) {
        avatarByAuthor.set(profile.userId, buildAvatarUrl(profile));
      }
      const countByLib = new Map<string, number>();
      const latestByLib = new Map<string, string>();
      for (const card of cards) {
        if (!card.library) continue;
        countByLib.set(card.library, (countByLib.get(card.library) ?? 0) + 1);
        const previous = latestByLib.get(card.library) || "";
        if (!previous || (Date.parse(card.updated) || 0) > (Date.parse(previous) || 0)) {
          latestByLib.set(card.library, card.updated);
        }
      }
      let items: LibraryPlazaItem[] = libraries
        .map((library) => {
          const docCount = countByLib.get(library.id) ?? 0;
          const latest = latestByLib.get(library.id) || "";
          const updatedAt =
            latest && (Date.parse(latest) || 0) > (Date.parse(library.updatedAt) || 0)
              ? latest
              : library.updatedAt;
          return {
            id: library.id,
            name: library.name,
            description: library.description,
            owner: library.owner,
            ownerName: library.ownerName,
            avatarUrl: avatarByAuthor.get(library.owner) ?? "",
            docCount,
            updatedAt,
          };
        })
        .filter((item) => item.docCount > 0);
      if (q) {
        const keyword = q.toLowerCase();
        items = items.filter((item) =>
          [item.name, item.description, item.ownerName, item.owner]
            .join(" ")
            .toLowerCase()
            .includes(keyword),
        );
      }
      const compareText = (a: string, b: string) =>
        a.localeCompare(b, "zh-Hans-CN");
      items.sort((a, b) => {
        let result = 0;
        if (sort === "name") result = compareText(a.name, b.name);
        else if (sort === "created") {
          const libA = libraries.find((lib) => lib.id === a.id);
          const libB = libraries.find((lib) => lib.id === b.id);
          result =
            (Date.parse(libA?.createdAt || "") || 0) -
            (Date.parse(libB?.createdAt || "") || 0);
        } else {
          result =
            (Date.parse(a.updatedAt) || 0) - (Date.parse(b.updatedAt) || 0);
        }
        return order === "asc" ? result : -result;
      });
      const total = items.length;
      const totalPages = Math.max(1, Math.ceil(total / pageSize));
      const currentPage = Math.min(page, totalPages);
      const paged = items.slice(
        (currentPage - 1) * pageSize,
        currentPage * pageSize,
      );
      sendHtml(
        c,
        200,
        renderKbPlazaPage({
          q,
          sort,
          order,
          page: currentPage,
          pageSize,
          total,
          totalPages,
          items: paged,
          isAdmin: viewerIsAdmin(c),
          adminIds: adminIdList,
          unreadMessages: await unreadFor(c),
          loggedIn: Boolean(currentSession(c)),
        }),
      );
    }),
  );

  // 文章首页 `/tutorials`（并把旧路径 `/tutorial/articles` 保留为兼容别名）
  const articleListHandler = wrapHtml(async (c) => {
    const q = queryString(c.query?.q);
    const sort = queryString(c.query?.sort);
    const order = queryString(c.query?.order);
    const tag = queryString(c.query?.tag);
    const author = queryString(c.query?.author);
    const result = await catalog.list({
      q,
      sort,
      order,
      tag,
      author,
      page: pageFor(c),
      pageSize: pageSizeFor(),
    });
    sendHtml(
      c,
      200,
      renderListPage(result, {
        isAdmin: viewerIsAdmin(c),
        adminIds: adminIdList,
        unreadMessages: await unreadFor(c),
        loggedIn: Boolean(currentSession(c)),
      }),
    );
  });
  router.get("/tutorials", articleListHandler);
  router.get("/tutorial/articles", articleListHandler);

  // 知识库公开页：目录树 + 公开文档
  router.get(
    "/tutorial/kb/:id",
    wrapHtml(async (c) => {
      const id = String(c.params?.id ?? "");
      if (!isValidLibraryId(id)) {
        sendHtml(
          c,
          404,
          renderMessagePage("知识库不存在", "这个知识库不存在，或者链接有误。"),
        );
        return;
      }
      const library = await storage.getLibrary(id);
      if (!library) {
        sendHtml(
          c,
          404,
          renderMessagePage("知识库不存在", "这个知识库不存在，或者链接有误。"),
        );
        return;
      }
      const cards = await catalog.all();
      const publishedCards = cards.filter((card) => card.library === library.id);
      const publishedSlugs = new Set(publishedCards.map((card) => card.slug));
      const toc = publicTocFor(library, publishedCards);
      const ownerProfile = await storage
        .getProfileByUser(library.owner)
        .catch(() => null);
      const session = currentSession(c);
      sendHtml(
        c,
        200,
        renderKbPage({
          library,
          toc,
          cards: publishedCards,
          ownerAvatarUrl: buildAvatarUrl(ownerProfile),
          isOwner: session?.userId === library.owner,
          isAdmin: isAdminUser(session?.userId),
          adminIds: adminIdList,
          unreadMessages: session
            ? await storage
                .getUnreadMessageCount(session.userId)
                .catch(() => 0)
            : 0,
          loggedIn: Boolean(session),
        }),
      );
    }),
  );

  // 全站协议页（用户协议 / 授权协议）
  router.get(
    "/tutorial/terms",
    wrapHtml(async (c) => {
      sendHtml(c, 200, renderTermsPage());
    }),
  );

  router.get(
    "/tutorial/license",
    wrapHtml(async (c) => {
      sendHtml(c, 200, renderLicensePage());
    }),
  );

  // 图片/资源：已发布公开可读；草稿仅作者本人（cookie）可预览
  router.get("/tutorials/:slug/assets/:filename", async (c) => {
    try {
      const slug = String(c.params?.slug ?? "");
      const filename = String(c.params?.filename ?? "");
      if (!isValidSlug(slug) || !isValidAssetName(filename)) {
        sendAssetNotFound(c);
        return;
      }
      const publishedCard = (await catalog.all()).find(
        (card) => card.slug === slug,
      );
      let published = Boolean(publishedCard);
      if (!published) {
        // 草稿：只有作者本人登录后可预览图片
        const tutorial = await storage.readBySlug(slug);
        if (!tutorial) {
          sendAssetNotFound(c);
          return;
        }
        const session = currentSession(c);
        if (!session || session.userId !== tutorial.author) {
          sendAssetNotFound(c);
          return;
        }
      }
      const asset = await storage.getAsset(slug, filename);
      if (!asset) {
        sendAssetNotFound(c);
        return;
      }
      c.status = 200;
      c.set("Content-Type", asset.contentType);
      c.set("Content-Length", String(asset.size));
      c.set("X-Content-Type-Options", "nosniff");
      c.set(
        "Cache-Control",
        published
          ? "public, max-age=31536000, immutable"
          : "private, no-store",
      );
      const assetStream = createReadStream(asset.path);
      assetStream.on("error", (error) => {
        logger.warn(
          `[教程] 图片流读取失败：${(error as Error)?.message ?? String(error)}`,
        );
      });
      c.body = assetStream;
    } catch (error) {
      logger.error(
        `[教程] 读取图片失败：${(error as Error)?.message ?? String(error)}`,
      );
      sendAssetNotFound(c);
    }
  });

  router.get(
    "/tutorials/:slug",
    wrapHtml(async (c) => {
      const slug = String(c.params?.slug ?? "");
      if (!isValidSlug(slug)) {
        sendHtml(
          c,
          404,
          renderMessagePage("教程不存在", "这篇教程不存在，或者链接有误。"),
        );
        return;
      }
      const tutorial = await storage.getPublishedBySlug(slug);
      if (!tutorial) {
        sendHtml(
          c,
          404,
          renderMessagePage("教程不存在", "这篇教程不存在或尚未发布。"),
        );
        return;
      }
      const { html, toc } = renderMarkdownWithToc(
        markdown,
        tutorial.body ?? "",
      );
      const cards = await catalog.all();
      const currentCard = cards.find((card) => card.slug === slug);
      const library = tutorial.library
        ? await storage.getLibrary(tutorial.library)
        : null;
      const libraryCards = library
        ? cards.filter((card) => card.library === library.id)
        : [];
      const libraryToc = library
        ? publicTocFor(library, libraryCards)
        : [];
      const index = cards.findIndex((card) => card.slug === slug);
      let prev = index > 0 ? cards[index - 1] : null;
      let next =
        index >= 0 && index < cards.length - 1 ? cards[index + 1] : null;
      if (library && libraryToc.length > 0) {
        const orderedSlugs = flattenTocDocs(libraryToc).map(
          (node) => node.slug,
        );
        const libIndex = orderedSlugs.indexOf(slug);
        if (libIndex >= 0) {
          const bySlug = new Map(libraryCards.map((card) => [card.slug, card]));
          prev =
            libIndex > 0
              ? bySlug.get(orderedSlugs[libIndex - 1]) ?? null
              : null;
          next =
            libIndex < orderedSlugs.length - 1
              ? bySlug.get(orderedSlugs[libIndex + 1]) ?? null
              : null;
        }
      }
      const tagSet = new Set(tutorial.tags.map((tag) => tag.toLowerCase()));
      const related = cards
        .filter((card) => card.slug !== slug)
        .map((card) => ({
          card,
          shared: card.tags.filter((tag) => tagSet.has(tag.toLowerCase()))
            .length,
        }))
        .filter((item) => item.shared > 0)
        .sort(
          (a, b) =>
            b.shared - a.shared ||
            (Date.parse(b.card.updated) || 0) -
              (Date.parse(a.card.updated) || 0),
        )
        .slice(0, 3)
        .map((item) => item.card);
      const session = currentSession(c);
      const [comments, ban, profile] = await Promise.all([
        storage.listComments(slug),
        session ? storage.getBan(session.userId) : Promise.resolve(null),
        session
          ? storage.getProfileByUser(session.userId).catch(() => null)
          : Promise.resolve(null),
      ]);
      const viewer = session
        ? {
            loggedIn: true,
            userId: session.userId,
            displayName:
              profile?.authorName ||
              session.displayName ||
              session.userId,
            bannedReason: ban?.reason || "",
          }
        : { loggedIn: false };
      sendHtml(
        c,
        200,
        renderArticlePage(tutorial, html, {
          toc,
          prev,
          next,
          related,
          avatarUrl: currentCard?.avatarUrl || "",
          library,
          libraryToc,
          libraryCards,
          comments,
          viewer,
          isAdmin: isAdminUser(session?.userId),
          adminIds: adminIdList,
          unreadMessages: session
            ? await storage
                .getUnreadMessageCount(session.userId)
                .catch(() => 0)
            : 0,
        }),
      );
    }),
  );

  // ------------------------------------------------------------ 登录与编辑页

  router.get(
    "/tutorial/login",
    wrapHtml(async (c) => {
      // 已登录且 session 未过期时，点「写教程」直接进编辑器，不再显示登录页
      if (currentSession(c)) {
        c.set("Cache-Control", "no-store");
        c.redirect("/tutorial/edit");
        return;
      }
      const existingBrowser = parseCookie(
        headerValue(c.headers, "cookie"),
        LOGIN_BROWSER_COOKIE,
      );
      const created = auth.createLoginCode(existingBrowser);
      c.set(
        "Set-Cookie",
        buildLoginBrowserCookie(created.browserId, {
          secure: isSecureRequest(c),
        }),
      );
      sendHtml(
        c,
        200,
        renderDeviceLoginPage({ code: created.code }),
        "no-store",
      );
    }),
  );

  // 退出登录：销毁服务端 session 并立即过期 cookie
  const logoutHandler = async (c: RouteContext): Promise<void> => {
    const token = parseCookie(
      headerValue(c.headers, "cookie"),
      SESSION_COOKIE,
    );
    if (token) auth.destroySession(token);
    c.set(
      "Set-Cookie",
      buildClearSessionCookie({ secure: isSecureRequest(c) }),
    );
    c.set("Cache-Control", "no-store");
    c.redirect("/tutorials");
  };
  router.post("/tutorial/logout", wrapHtml(logoutHandler));
  router.get("/tutorial/logout", wrapHtml(logoutHandler));

  // 设备码页面轮询：确认成功后在这里签发 session（必须是生成登录码的同一浏览器）
  router.get(
    "/tutorial/login/status",
    wrapApi(async (c) => {
      const code = queryString(c.query?.code);
      if (!code) {
        sendJson(c, 400, { ok: false, error: "缺少登录码" });
        return;
      }
      const browserId =
        parseCookie(
          headerValue(c.headers, "cookie"),
          LOGIN_BROWSER_COOKIE,
        ) || "";
      const result = auth.claimLoginCode(code, browserId);
      if (result.status === "pending") {
        sendJson(c, 200, { ok: true, pending: true, confirmed: false });
        return;
      }
      if (result.status === "wrong-browser") {
        sendJson(c, 403, {
          ok: false,
          error: "请在生成登录码的浏览器中继续确认",
        });
        return;
      }
      if (result.status === "expired" || result.status === "not-found") {
        sendJson(c, 200, { ok: false, expired: true });
        return;
      }
      establishSession(c, {
        userId: result.record.userId!,
        displayName: result.record.displayName,
        channelId: result.record.channelId,
        platform: result.record.platform,
      });
      sendJson(c, 200, {
        ok: true,
        confirmed: true,
        redirect: "/tutorial/edit",
      });
    }),
  );

  router.get(
    "/tutorial/edit",
    wrapHtml(async (c) => {
      const session = currentSession(c);
      if (!session) {
        sendHtml(
          c,
          401,
          renderLoginGuidePage({ message: "需要先登录教程编辑器" }),
          "no-store",
        );
        return;
      }
      const [profile, ban, unread] = await Promise.all([
        storage.getProfileByUser(session.userId),
        storage.getBan(session.userId),
        storage.getUnreadMessageCount(session.userId).catch(() => 0),
      ]);
      sendHtml(
        c,
        200,
        renderEditorPage({
          userId: session.userId,
          displayName:
            profile?.authorName || session.displayName || session.userId,
          avatarUrl: buildAvatarUrl(profile),
          maxImageSize: storage.maxImageBytes,
          isAdmin: isAdminUser(session.userId),
          ban,
          unreadMessages: unread,
        }),
        "no-store",
      );
    }),
  );

  router.get(
    "/tutorial/me",
    wrapHtml(async (c) => {
      const session = currentSession(c);
      if (!session) {
        sendHtml(
          c,
          401,
          renderLoginGuidePage({ message: "需要先登录后查看个人中心" }),
          "no-store",
        );
        return;
      }
      const [profile, unread] = await Promise.all([
        storage.getProfileByUser(session.userId),
        storage.getUnreadMessageCount(session.userId).catch(() => 0),
      ]);
      sendHtml(
        c,
        200,
        renderProfilePage({
          userId: session.userId,
          displayName:
            profile?.authorName || session.displayName || session.userId,
          avatarUrl: buildAvatarUrl(profile),
          maxImageSize: storage.maxImageBytes,
          isAdmin: isAdminUser(session.userId),
          unreadMessages: unread,
        }),
        "no-store",
      );
    }),
  );

  router.get(
    "/tutorial/trash",
    wrapHtml(async (c) => {
      const session = currentSession(c);
      if (!session) {
        sendHtml(
          c,
          401,
          renderLoginGuidePage({ message: "需要先登录后查看个人回收站" }),
          "no-store",
        );
        return;
      }
      const [profile, items, unread] = await Promise.all([
        storage.getProfileByUser(session.userId),
        storage.listTrash(session.userId),
        storage.getUnreadMessageCount(session.userId).catch(() => 0),
      ]);
      sendHtml(
        c,
        200,
        renderTrashPage({
          userId: session.userId,
          displayName:
            profile?.authorName || session.displayName || session.userId,
          avatarUrl: buildAvatarUrl(profile),
          items,
          retentionDays: TRASH_RETENTION_DAYS,
          unreadMessages: unread,
        }),
        "no-store",
      );
    }),
  );

  // ------------------------------------------------------------ 站内信

  router.get(
    "/tutorial/messages",
    wrapHtml(async (c) => {
      const session = currentSession(c);
      if (!session) {
        sendHtml(
          c,
          401,
          renderLoginGuidePage({ message: "需要先登录后查看站内信" }),
          "no-store",
        );
        return;
      }
      const [profile, data] = await Promise.all([
        storage.getProfileByUser(session.userId).catch(() => null),
        storage.listMessages(session.userId),
      ]);
      sendHtml(
        c,
        200,
        renderMessagesPage({
          userId: session.userId,
          displayName:
            profile?.authorName || session.displayName || session.userId,
          messages: data.items,
          unread: data.unread,
          isAdmin: isAdminUser(session.userId),
          adminIds: adminIdList,
        }),
        "no-store",
      );
    }),
  );

  // 点击站内信标记已读并跳转到对应页面；?all=1 全部标为已读
  router.get(
    "/tutorial/messages/read",
    wrapHtml(async (c) => {
      const session = currentSession(c);
      if (!session) {
        c.set("Cache-Control", "no-store");
        c.redirect("/tutorial/login");
        return;
      }
      let link = "/tutorial/messages";
      if (queryString(c.query?.all) === "1") {
        await storage.markAllMessagesRead(session.userId);
      } else {
        const id = queryString(c.query?.id);
        const message = await storage.markMessageRead(session.userId, id);
        if (
          message?.link &&
          message.link.startsWith("/") &&
          !message.link.startsWith("//")
        ) {
          link = message.link;
        }
      }
      c.set("Cache-Control", "no-store");
      c.redirect(link);
    }),
  );

  // ------------------------------------------------------------ 管理后台

  const parseCookiesInput = (value: unknown): string => {
    if (typeof value !== "string") return "";
    const text = value.trim();
    if (!text) return "";
    if (text.length > 20_000) {
      throw new TutorialError("invalid-input", "Cookie 内容过长");
    }
    return text;
  };

  const resolveYuqueTarget = async (
    libraryIdInput: unknown,
    groupIdInput: unknown,
  ) => {
    const libraryId =
      typeof libraryIdInput === "string" ? libraryIdInput.trim() : "";
    if (!isValidLibraryId(libraryId)) {
      throw new TutorialError("invalid-input", "无效的目标知识库");
    }
    const groupId =
      typeof groupIdInput === "string" ? groupIdInput.trim() : "";
    if (!groupId) {
      throw new TutorialError("invalid-input", "请选择目标分组");
    }
    const library = await storage.getLibrary(libraryId);
    if (!library) {
      throw new TutorialError("not-found", "目标知识库不存在");
    }
    const found = findTocGroupById(library.toc, groupId);
    if (!found) {
      throw new TutorialError("invalid-input", "目标分组不存在，请重新选择");
    }
    if (found.depth >= 4) {
      throw new TutorialError(
        "invalid-input",
        "目标分组层级过深（文档最多 4 层）",
      );
    }
    return { library, group: found.group, groupDepth: found.depth };
  };

  router.get(
    "/tutorial/admin/yuque",
    wrapHtml(async (c) => {
      const session = requireAdminPage(c);
      if (!session) return;
      const [libraries, unread] = await Promise.all([
        storage.listLibraries(),
        storage
          .getUnreadMessageCount(session.userId)
          .catch(() => 0),
      ]);
      const targets: YuqueLibraryTarget[] = libraries.map((library) => ({
        id: library.id,
        name: library.name,
        owner: library.owner,
        ownerName: library.ownerName,
        groups: collectGroupTargets(library.toc),
      }));
      const defaultLibrary =
        libraries.find((library) => library.id === "v1s7axx") ||
        libraries[0];
      sendHtml(
        c,
        200,
        renderYuqueImportPage({
          adminId: session.userId,
          libraries: targets,
          defaultLibraryId: defaultLibrary?.id || "",
          defaultGroupTitle: "转载文章",
          adminIds: adminIdList,
          unreadMessages: unread,
        }),
      );
    }),
  );

  router.get(
    "/tutorial/admin",
    wrapHtml(async (c) => {
      const session = requireAdminPage(c);
      if (!session) return;
      const [tutorials, profiles, bans] = await Promise.all([
        storage.scanAll(),
        storage.listAuthorProfiles().catch(() => []),
        storage.listBans(),
      ]);
      const banMap = new Map(bans.map((ban) => [ban.userId, ban]));
      const sortedTutorials = [...tutorials].sort(
        (a, b) => (Date.parse(b.updated) || 0) - (Date.parse(a.updated) || 0),
      );
      const articles: AdminArticleItem[] = sortedTutorials.map((item) => ({
        slug: item.slug,
        title: item.title,
        author: item.author,
        authorName: item.authorName || item.author,
        published: item.published,
        updated: item.updated,
        hasPendingTakedown: Boolean(
          item.takedown && !item.takedown.acknowledgedAt,
        ),
      }));
      const userMap = new Map<string, AdminUserItem>();
      const ensureUser = (userId: string, displayName: string) => {
        let entry = userMap.get(userId);
        if (!entry) {
          entry = {
            userId,
            displayName: displayName || userId,
            articleCount: 0,
            publishedCount: 0,
            isAdmin: isAdminUser(userId),
            banned: banMap.get(userId) ?? null,
          };
          userMap.set(userId, entry);
        } else if (displayName && entry.displayName === entry.userId) {
          entry.displayName = displayName;
        }
        return entry;
      };
      for (const profile of profiles) {
        ensureUser(profile.userId, profile.authorName);
      }
      for (const item of tutorials) {
        const entry = ensureUser(item.author, item.authorName || item.author);
        entry.articleCount++;
        if (item.published) entry.publishedCount++;
      }
      for (const ban of bans) {
        ensureUser(ban.userId, ban.displayName);
      }
      const users = [...userMap.values()].sort((a, b) => {
        if (a.isAdmin !== b.isAdmin) return a.isAdmin ? -1 : 1;
        return (
          b.articleCount - a.articleCount ||
          a.displayName.localeCompare(b.displayName, "zh-Hans-CN")
        );
      });
      sendHtml(
        c,
        200,
        renderAdminPage({
          adminId: session.userId,
          articles,
          users,
          totalBanned: bans.length,
          adminIds: adminIdList,
          unreadMessages: await storage
            .getUnreadMessageCount(session.userId)
            .catch(() => 0),
        }),
      );
    }),
  );

  router.get(
    "/tutorial/admin/banned",
    wrapHtml(async (c) => {
      const session = requireAdminPage(c);
      if (!session) return;
      const items = await storage.listBans();
      sendHtml(
        c,
        200,
        renderBannedPage({
          adminId: session.userId,
          items,
          unreadMessages: await storage
            .getUnreadMessageCount(session.userId)
            .catch(() => 0),
        }),
      );
    }),
  );

  router.get("/tutorial/avatar/:file", async (c) => {
    try {
      const file = String(c.params?.file ?? "");
      const info = await storage.getAvatarFile(file);
      if (!info) {
        sendAssetNotFound(c);
        return;
      }
      c.status = 200;
      c.set("Content-Type", info.contentType);
      c.set("Content-Length", String(info.size));
      c.set("X-Content-Type-Options", "nosniff");
      c.set("Cache-Control", "public, max-age=31536000, immutable");
      const avatarStream = createReadStream(info.path);
      avatarStream.on("error", (error) => {
        logger.warn(
          `[教程] 头像流读取失败：${(error as Error)?.message ?? String(error)}`,
        );
      });
      c.body = avatarStream;
    } catch (error) {
      logger.error(
        `[教程] 读取头像失败：${(error as Error)?.message ?? String(error)}`,
      );
      sendAssetNotFound(c);
    }
  });

  // ------------------------------------------------------------ 编辑 API

  router.post(
    "/api/tutorial/create",
    wrapApi(async (c) => {
      const session = requireApiSession(c);
      if (!session) return;
      const body = parseBody(c, true);
      if (!body) {
        sendJson(c, 400, { ok: false, error: "请求体必须是 JSON 对象" });
        return;
      }
      const tutorial = await storage.create({
        author: session.userId,
        authorName: session.displayName,
        title: body.title as string | undefined,
        tags: body.tags,
        body: body.body as string | undefined,
        library: body.library,
        parentId: body.parentId,
      });
      sendJson(c, 200, { ok: true, tutorial: toMeta(tutorial) });
    }),
  );

  router.get(
    "/api/tutorial/list",
    wrapApi(async (c) => {
      const session = requireApiSession(c);
      if (!session) return;
      const [tutorials, banned] = await Promise.all([
        storage.listByAuthor(session.userId),
        storage.getBan(session.userId),
      ]);
      sendJson(c, 200, {
        ok: true,
        tutorials: tutorials.map(toMeta),
        banned,
        isAdmin: isAdminUser(session.userId),
      });
    }),
  );

  router.get(
    "/api/tutorial/get",
    wrapApi(async (c) => {
      const session = requireApiSession(c);
      if (!session) return;
      const slug = queryString(c.query?.slug);
      if (!isValidSlug(slug)) {
        sendJson(c, 400, { ok: false, error: "无效的文章标识" });
        return;
      }
      const tutorial = await storage.readBySlug(slug);
      if (!tutorial) {
        sendJson(c, 404, { ok: false, error: "教程不存在" });
        return;
      }
      if (tutorial.author !== session.userId) {
        sendJson(c, 403, { ok: false, error: "无权访问他人的教程" });
        return;
      }
      sendJson(c, 200, { ok: true, tutorial });
    }),
  );

  router.post(
    "/api/tutorial/save",
    wrapApi(async (c) => {
      const session = requireApiSession(c);
      if (!session) return;
      const body = parseBody(c);
      if (!body) {
        sendJson(c, 400, { ok: false, error: "请求体必须是 JSON 对象" });
        return;
      }
      const slug = typeof body.slug === "string" ? body.slug.trim() : "";
      if (!isValidSlug(slug)) {
        sendJson(c, 400, {
          ok: false,
          error: "无效的文章标识：仅允许小写字母、数字和连字符",
        });
        return;
      }
      const result = await storage.save({
        slug,
        author: session.userId,
        authorName: session.displayName,
        title: body.title as string | undefined,
        tags: body.tags,
        body: body.body as string | undefined,
      });
      sendJson(c, 200, {
        ok: true,
        created: result.created,
        tutorial: toMeta(result.tutorial),
      });
    }),
  );

  router.post(
    "/api/tutorial/publish",
    wrapApi(async (c) => {
      const session = requireApiSession(c);
      if (!session) return;
      const body = parseBody(c);
      if (!body) {
        sendJson(c, 400, { ok: false, error: "请求体必须是 JSON 对象" });
        return;
      }
      const slug = typeof body.slug === "string" ? body.slug.trim() : "";
      if (!isValidSlug(slug)) {
        sendJson(c, 400, {
          ok: false,
          error: "无效的文章标识：仅允许小写字母、数字和连字符",
        });
        return;
      }
      if (
        body.published !== undefined &&
        typeof body.published !== "boolean"
      ) {
        sendJson(c, 400, { ok: false, error: "published 必须是布尔值" });
        return;
      }
      if (
        body.origin !== undefined &&
        typeof body.origin !== "string"
      ) {
        sendJson(c, 400, { ok: false, error: "origin 必须是字符串" });
        return;
      }
      if (body.source !== undefined && typeof body.source !== "string") {
        sendJson(c, 400, { ok: false, error: "source 必须是字符串" });
        return;
      }
      if (
        body.agreement !== undefined &&
        typeof body.agreement !== "boolean"
      ) {
        sendJson(c, 400, { ok: false, error: "agreement 必须是布尔值" });
        return;
      }
      const published =
        typeof body.published === "boolean" ? body.published : undefined;
      const tutorial = await storage.setPublished(
        slug,
        session.userId,
        published,
        {
          origin: body.origin,
          source: body.source,
          agreement: body.agreement,
          requireDeclaration: published !== false,
        },
      );
      sendJson(c, 200, { ok: true, tutorial: toMeta(tutorial) });
    }),
  );

  // 文章评论 / 回复（登录用户；封禁用户不可评论）
  router.post(
    "/api/tutorial/comments",
    wrapApi(async (c) => {
      const session = requireApiSession(c);
      if (!session) return;
      const body = parseBody(c);
      if (!body) {
        sendJson(c, 400, { ok: false, error: "请求体必须是 JSON 对象" });
        return;
      }
      const slug = typeof body.slug === "string" ? body.slug.trim() : "";
      if (!isValidSlug(slug)) {
        sendJson(c, 400, {
          ok: false,
          error: "无效的文章标识：仅允许小写字母、数字和连字符",
        });
        return;
      }
      if (
        body.parentId !== undefined &&
        body.parentId !== null &&
        typeof body.parentId !== "string"
      ) {
        sendJson(c, 400, { ok: false, error: "parentId 必须是字符串" });
        return;
      }
      const profile = await storage
        .getProfileByUser(session.userId)
        .catch(() => null);
      const authorName =
        profile?.authorName || session.displayName || session.userId;
      const result = await storage.addComment(
        slug,
        session.userId,
        authorName,
        body.content,
        body.parentId,
      );
      const { comment, tutorial, parent } = result;
      const excerpt =
        comment.content.length > 120
          ? `${comment.content.slice(0, 120)}…`
          : comment.content;
      const link = `/tutorials/${encodeURIComponent(slug)}#comments`;
      const notified = new Set<string>();
      if (
        parent &&
        parent.author &&
        parent.author !== session.userId
      ) {
        notified.add(parent.author);
        await sendSiteMessage(parent.author, {
          type: "reply",
          title: "收到新回复",
          content: `${authorName} 回复了你在《${tutorial.title}》下的评论：\n${excerpt}`,
          link,
        });
      }
      if (
        tutorial.author &&
        tutorial.author !== session.userId &&
        !notified.has(tutorial.author)
      ) {
        notified.add(tutorial.author);
        await sendSiteMessage(tutorial.author, {
          type: parent ? "reply" : "comment",
          title: parent ? "文章评论收到新回复" : "文章收到新评论",
          content: `${authorName} 在《${tutorial.title}》下${
            parent ? "回复了评论" : "发表了评论"
          }：\n${excerpt}`,
          link,
        });
      }
      sendJson(c, 200, { ok: true, comment });
    }),
  );

  // 作者确认管理员下架原因
  router.post(
    "/api/tutorial/takedown/ack",
    wrapApi(async (c) => {
      const session = requireApiSession(c);
      if (!session) return;
      const body = parseBody(c);
      if (!body) {
        sendJson(c, 400, { ok: false, error: "请求体必须是 JSON 对象" });
        return;
      }
      const slug = typeof body.slug === "string" ? body.slug.trim() : "";
      if (!isValidSlug(slug)) {
        sendJson(c, 400, {
          ok: false,
          error: "无效的文章标识：仅允许小写字母、数字和连字符",
        });
        return;
      }
      const tutorial = await storage.acknowledgeTakedown(slug, session.userId);
      sendJson(c, 200, { ok: true, tutorial: toMeta(tutorial) });
    }),
  );

  // ------------------------------------------------------------ 知识库 API

  router.get(
    "/api/tutorial/libraries",
    wrapApi(async (c) => {
      const session = requireApiSession(c);
      if (!session) return;
      let libraries = await storage.listLibrariesByOwner(session.userId);
      if (libraries.length === 0) {
        const created = await storage.ensureDefaultLibrary(
          session.userId,
          session.displayName,
        );
        libraries = [created];
      }
      sendJson(c, 200, { ok: true, libraries });
    }),
  );

  router.post(
    "/api/tutorial/libraries/create",
    wrapApi(async (c) => {
      const session = requireApiSession(c);
      if (!session) return;
      const body = parseBody(c);
      if (!body) {
        sendJson(c, 400, { ok: false, error: "请求体必须是 JSON 对象" });
        return;
      }
      const library = await storage.createLibrary(
        session.userId,
        session.displayName,
        { name: body.name, description: body.description },
      );
      sendJson(c, 200, { ok: true, library });
    }),
  );

  router.post(
    "/api/tutorial/libraries/update",
    wrapApi(async (c) => {
      const session = requireApiSession(c);
      if (!session) return;
      const body = parseBody(c);
      if (!body) {
        sendJson(c, 400, { ok: false, error: "请求体必须是 JSON 对象" });
        return;
      }
      const library = await storage.updateLibrary(
        String(body.id ?? ""),
        session.userId,
        { name: body.name, description: body.description },
      );
      sendJson(c, 200, { ok: true, library });
    }),
  );

  router.post(
    "/api/tutorial/libraries/delete",
    wrapApi(async (c) => {
      const session = requireApiSession(c);
      if (!session) return;
      const body = parseBody(c);
      if (!body) {
        sendJson(c, 400, { ok: false, error: "请求体必须是 JSON 对象" });
        return;
      }
      const result = await storage.deleteLibrary(
        String(body.id ?? ""),
        session.userId,
      );
      sendJson(c, 200, { ok: true, ...result });
    }),
  );

  router.post(
    "/api/tutorial/libraries/toc",
    wrapApi(async (c) => {
      const session = requireApiSession(c);
      if (!session) return;
      const body = parseBody(c);
      if (!body) {
        sendJson(c, 400, { ok: false, error: "请求体必须是 JSON 对象" });
        return;
      }
      const library = await storage.saveLibraryToc(
        String(body.id ?? ""),
        session.userId,
        body.toc,
      );
      sendJson(c, 200, { ok: true, library });
    }),
  );

  router.post(
    "/api/tutorial/libraries/move-doc",
    wrapApi(async (c) => {
      const session = requireApiSession(c);
      if (!session) return;
      const body = parseBody(c);
      if (!body) {
        sendJson(c, 400, { ok: false, error: "请求体必须是 JSON 对象" });
        return;
      }
      const slug = typeof body.slug === "string" ? body.slug.trim() : "";
      if (!isValidSlug(slug)) {
        sendJson(c, 400, {
          ok: false,
          error: "无效的文章标识：仅允许小写字母、数字和连字符",
        });
        return;
      }
      const tutorial = await storage.moveTutorialToLibrary(
        slug,
        session.userId,
        body.libraryId,
        body.parentId,
      );
      sendJson(c, 200, { ok: true, tutorial: toMeta(tutorial) });
    }),
  );

  // ------------------------------------------------------------ 管理员 API

  // 语雀导入：预览目录（只读取语雀知识库目录，不抓正文）
  router.post(
    "/api/tutorial/admin/yuque/preview",
    wrapApi(async (c) => {
      const admin = requireAdminApi(c);
      if (!admin) return;
      const body = parseBody(c);
      if (!body) {
        sendJson(c, 400, { ok: false, error: "请求体必须是 JSON 对象" });
        return;
      }
      let rawSources: string[] = [];
      if (Array.isArray(body.sources)) {
        rawSources = body.sources.map((item) => String(item ?? "").trim());
      } else if (typeof body.sources === "string") {
        rawSources = body.sources
          .split(/\r?\n/)
          .map((line) => line.trim());
      }
      const sources = [
        ...new Set(rawSources.filter((line) => line && !line.startsWith("#"))),
      ];
      if (sources.length === 0) {
        sendJson(c, 400, { ok: false, error: "请填写至少一个语雀知识库地址" });
        return;
      }
      if (sources.length > 30) {
        sendJson(c, 400, { ok: false, error: "一次最多预览 30 个知识库" });
        return;
      }
      const cookies = parseCookiesInput(body.cookies);
      const target = await resolveYuqueTarget(body.libraryId, body.groupId);
      const tutorials = await storage.scanAll();
      const existingBySource = new Map<string, (typeof tutorials)[number]>();
      for (const tutorial of tutorials) {
        if (!tutorial.source) continue;
        const previous = existingBySource.get(tutorial.source);
        if (!previous || (!previous.published && tutorial.published)) {
          existingBySource.set(tutorial.source, tutorial);
        }
      }

      const seenDocUrls = new Set<string>();
      const sourceResults: any[] = [];
      let totalDocs = 0;
      for (const raw of sources) {
        try {
          const book = await fetchYuqueBook(raw, { cookies });
          const sourceAuthor =
            book.userName ||
            (await fetchYuqueAuthorName(book.source.namespace, { cookies }));
          const docs = extractYuqueDocs(book);
          const docsOut: any[] = [];
          for (const doc of docs) {
            if (seenDocUrls.has(doc.sourceUrl)) continue;
            seenDocUrls.add(doc.sourceUrl);
            const existing = existingBySource.get(doc.sourceUrl);
            docsOut.push({
              docSlug: doc.docSlug,
              title: doc.title,
              sourceUrl: doc.sourceUrl,
              level: doc.level,
              namespace: book.source.namespace,
              bookSlug: book.source.bookSlug,
              bookId: book.bookId,
              bookName: book.bookName,
              sourceAuthor,
              existing: existing
                ? {
                    slug: existing.slug,
                    published: existing.published,
                    library: existing.library,
                  }
                : null,
            });
          }
          totalDocs += docsOut.length;
          sourceResults.push({
            url: raw,
            namespace: book.source.namespace,
            bookSlug: book.source.bookSlug,
            bookId: book.bookId,
            bookName: book.bookName,
            sourceAuthor,
            docCount: docsOut.length,
            docs: docsOut,
          });
        } catch (error) {
          sourceResults.push({
            url: raw,
            error: (error as Error)?.message || String(error),
          });
        }
      }
      sendJson(c, 200, {
        ok: true,
        library: { id: target.library.id, name: target.library.name },
        group: { id: target.group.id, title: target.group.title },
        totalDocs,
        sources: sourceResults,
      });
    }),
  );

  // 语雀导入：读取单篇正文并保存为草稿（由管理页逐篇调用，便于显示进度/断点续跑）
  router.post(
    "/api/tutorial/admin/yuque/import-doc",
    wrapApi(async (c) => {
      const admin = requireAdminApi(c);
      if (!admin) return;
      const body = parseBody(c);
      if (!body) {
        sendJson(c, 400, { ok: false, error: "请求体必须是 JSON 对象" });
        return;
      }
      const doc =
        body.doc && typeof body.doc === "object" && !Array.isArray(body.doc)
          ? (body.doc as Record<string, unknown>)
          : {};
      const docSlug =
        typeof doc.docSlug === "string" ? doc.docSlug.trim() : "";
      if (!/^[A-Za-z0-9_-]{1,120}$/.test(docSlug)) {
        sendJson(c, 400, { ok: false, error: "无效的语雀文档标识" });
        return;
      }
      const bookId = String(doc.bookId ?? "").trim();
      if (!/^\d+$/.test(bookId)) {
        sendJson(c, 400, { ok: false, error: "无效的语雀知识库 id" });
        return;
      }
      const sourceUrl =
        typeof doc.sourceUrl === "string" ? doc.sourceUrl.trim() : "";
      if (
        !/^https?:\/\//i.test(sourceUrl) ||
        sourceUrl.length > 2000
      ) {
        sendJson(c, 400, { ok: false, error: "无效的原文地址" });
        return;
      }
      const title = String(doc.title ?? "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 200);
      if (!title) {
        sendJson(c, 400, { ok: false, error: "缺少文档标题" });
        return;
      }
      const existingSlug =
        typeof doc.existingSlug === "string" ? doc.existingSlug.trim() : "";
      const defaultTag =
        typeof body.tag === "string"
          ? body.tag.replace(/\s+/g, " ").trim().slice(0, 40)
          : "";
      const cookies = parseCookiesInput(body.cookies);
      const target = await resolveYuqueTarget(body.libraryId, body.groupId);

      let existing: Awaited<ReturnType<TutorialStorage["readBySlug"]>> = null;
      if (existingSlug) {
        if (!isValidSlug(existingSlug)) {
          sendJson(c, 400, { ok: false, error: "无效的已有文章标识" });
          return;
        }
        existing = await storage.readBySlug(existingSlug);
        if (!existing) {
          sendJson(c, 400, {
            ok: false,
            error: "已有草稿不存在，请重新预览后再导入",
          });
          return;
        }
        if (existing.source !== sourceUrl) {
          sendJson(c, 400, {
            ok: false,
            error: "已有文章与原网址不匹配，请重新预览后再导入",
          });
          return;
        }
        if (existing.published) {
          sendJson(c, 200, {
            ok: true,
            action: "skipped",
            reason: "文章已发布，跳过",
            slug: existing.slug,
            title: existing.title,
          });
          return;
        }
        if (existing.library && existing.library !== target.library.id) {
          sendJson(c, 200, {
            ok: true,
            action: "skipped",
            reason: "同源文章在其它知识库，跳过",
            slug: existing.slug,
            title: existing.title,
          });
          return;
        }
      }

      if (!existing) {
        // 前端预览可能已过期（例如重复点击导入），服务端再按 sourceUrl 兜底查重
        const sameSource = (await storage.scanAll()).find(
          (item) => item.source === sourceUrl,
        );
        if (sameSource) {
          if (sameSource.published) {
            sendJson(c, 200, {
              ok: true,
              action: "skipped",
              reason: "文章已发布，跳过",
              slug: sameSource.slug,
              title: sameSource.title,
            });
            return;
          }
          if (
            sameSource.library &&
            sameSource.library !== target.library.id
          ) {
            sendJson(c, 200, {
              ok: true,
              action: "skipped",
              reason: "同源文章在其它知识库，跳过",
              slug: sameSource.slug,
              title: sameSource.title,
            });
            return;
          }
          existing = sameSource;
        }
      }

      let markdown: string;
      try {
        markdown = await fetchYuqueDocMarkdown(bookId, docSlug, { cookies });
      } catch (error) {
        sendJson(c, 502, {
          ok: false,
          error: `读取语雀文档失败：${(error as Error)?.message || String(error)}`,
        });
        return;
      }
      if (Buffer.byteLength(markdown, "utf8") > 2 * 1024 * 1024) {
        sendJson(c, 413, {
          ok: false,
          error: "语雀文档正文超过 2MB 限制，无法导入",
        });
        return;
      }

      if (existing) {
        const tags = [...(existing.tags || [])];
        if (defaultTag && !tags.includes(defaultTag) && tags.length < 20) {
          tags.push(defaultTag);
        }
        const saved = await storage.save({
          slug: existing.slug,
          author: existing.author,
          authorName: existing.authorName,
          title,
          tags,
          body: markdown,
          origin: "reprint",
          source: sourceUrl,
        });
        sendJson(c, 200, {
          ok: true,
          action: "updated",
          slug: saved.tutorial.slug,
          title: saved.tutorial.title,
        });
        return;
      }

      const created = await storage.create({
        author: target.library.owner,
        authorName: target.library.ownerName || target.library.owner,
        title,
        tags: defaultTag ? [defaultTag] : [],
        body: markdown,
        library: target.library.id,
        parentId: target.group.id,
        origin: "reprint",
        source: sourceUrl,
      });
      sendJson(c, 200, {
        ok: true,
        action: "created",
        slug: created.slug,
        title: created.title,
      });
    }),
  );

  router.post(
    "/api/tutorial/admin/comments/delete",
    wrapApi(async (c) => {
      const admin = requireAdminApi(c);
      if (!admin) return;
      const body = parseBody(c);
      if (!body) {
        sendJson(c, 400, { ok: false, error: "请求体必须是 JSON 对象" });
        return;
      }
      const slug = typeof body.slug === "string" ? body.slug.trim() : "";
      if (!isValidSlug(slug)) {
        sendJson(c, 400, {
          ok: false,
          error: "无效的文章标识：仅允许小写字母、数字和连字符",
        });
        return;
      }
      const commentId =
        typeof body.commentId === "string" ? body.commentId.trim() : "";
      if (!commentId) {
        sendJson(c, 400, { ok: false, error: "缺少评论 ID" });
        return;
      }
      const result = await storage.deleteComment(slug, commentId);
      sendJson(c, 200, { ok: true, removed: result.removed, slug });
    }),
  );

  router.post(
    "/api/tutorial/admin/unpublish",
    wrapApi(async (c) => {
      const admin = requireAdminApi(c);
      if (!admin) return;
      const body = parseBody(c);
      if (!body) {
        sendJson(c, 400, { ok: false, error: "请求体必须是 JSON 对象" });
        return;
      }
      const slug = typeof body.slug === "string" ? body.slug.trim() : "";
      if (!isValidSlug(slug)) {
        sendJson(c, 400, {
          ok: false,
          error: "无效的文章标识：仅允许小写字母、数字和连字符",
        });
        return;
      }
      const tutorial = await storage.unpublishByAdmin(
        slug,
        admin.userId,
        body.reason,
      );
      await sendSiteMessage(tutorial.author, {
        type: "takedown",
        title: "文章已被管理员下架",
        content: `《${tutorial.title}》已被管理员下架，原因：${
          tutorial.takedown?.reason || "未填写原因"
        }\n请到编辑器阅读并确认下架原因后再重新发布。`,
        link: `/tutorial/edit#${tutorial.slug}`,
      });
      sendJson(c, 200, { ok: true, tutorial: toMeta(tutorial) });
    }),
  );

  router.post(
    "/api/tutorial/admin/ban",
    wrapApi(async (c) => {
      const admin = requireAdminApi(c);
      if (!admin) return;
      const body = parseBody(c);
      if (!body) {
        sendJson(c, 400, { ok: false, error: "请求体必须是 JSON 对象" });
        return;
      }
      const targetUserId =
        typeof body.userId === "string" ? body.userId.trim() : "";
      if (!targetUserId) {
        sendJson(c, 400, { ok: false, error: "缺少要封禁的用户 ID" });
        return;
      }
      if (isAdminUser(targetUserId)) {
        sendJson(c, 400, { ok: false, error: "不能封禁管理员" });
        return;
      }
      const ban = await storage.banUser(
        admin.userId,
        targetUserId,
        body.reason,
        typeof body.displayName === "string" ? body.displayName : undefined,
      );
      await sendSiteMessage(targetUserId, {
        type: "ban",
        title: "账号已被封禁",
        content: `原因：${ban.reason}\n封禁期间不能发布文章，已发布文章已锁定编辑；仍可创建和编辑草稿。`,
        link: "/tutorial/edit",
      });
      sendJson(c, 200, { ok: true, ban });
    }),
  );

  router.post(
    "/api/tutorial/admin/unban",
    wrapApi(async (c) => {
      const admin = requireAdminApi(c);
      if (!admin) return;
      const body = parseBody(c);
      if (!body) {
        sendJson(c, 400, { ok: false, error: "请求体必须是 JSON 对象" });
        return;
      }
      const targetUserId =
        typeof body.userId === "string" ? body.userId.trim() : "";
      if (!targetUserId) {
        sendJson(c, 400, { ok: false, error: "缺少要解封的用户 ID" });
        return;
      }
      const removed = await storage.unbanUser(targetUserId);
      if (removed) {
        await sendSiteMessage(targetUserId, {
          type: "unban",
          title: "账号已解封",
          content: "你的账号已解除封禁，现在可以正常发布文章了。",
          link: "/tutorial/edit",
        });
      }
      sendJson(c, 200, { ok: true, removed });
    }),
  );

  // 删除（软删除到个人回收站，保留 5 天）
  router.post(
    "/api/tutorial/delete",
    wrapApi(async (c) => {
      const session = requireApiSession(c);
      if (!session) return;
      const body = parseBody(c);
      if (!body) {
        sendJson(c, 400, { ok: false, error: "请求体必须是 JSON 对象" });
        return;
      }
      const slug = typeof body.slug === "string" ? body.slug.trim() : "";
      if (!isValidSlug(slug)) {
        sendJson(c, 400, {
          ok: false,
          error: "无效的文章标识：仅允许小写字母、数字和连字符",
        });
        return;
      }
      const deleted = await storage.deleteTutorial(slug, session.userId);
      sendJson(c, 200, {
        ok: true,
        slug,
        deletedAt: deleted.deletedAt,
        expiresAt: deleted.expiresAt,
        retentionDays: TRASH_RETENTION_DAYS,
      });
    }),
  );

  router.get(
    "/api/tutorial/trash",
    wrapApi(async (c) => {
      const session = requireApiSession(c);
      if (!session) return;
      const items = await storage.listTrash(session.userId);
      sendJson(c, 200, {
        ok: true,
        retentionDays: TRASH_RETENTION_DAYS,
        items,
      });
    }),
  );

  router.post(
    "/api/tutorial/restore",
    wrapApi(async (c) => {
      const session = requireApiSession(c);
      if (!session) return;
      const body = parseBody(c);
      if (!body) {
        sendJson(c, 400, { ok: false, error: "请求体必须是 JSON 对象" });
        return;
      }
      const slug = typeof body.slug === "string" ? body.slug.trim() : "";
      if (!isValidSlug(slug)) {
        sendJson(c, 400, {
          ok: false,
          error: "无效的文章标识：仅允许小写字母、数字和连字符",
        });
        return;
      }
      const tutorial = await storage.restoreTutorial(slug, session.userId);
      sendJson(c, 200, { ok: true, tutorial: toMeta(tutorial) });
    }),
  );

  // Vditor 图片上传（multipart，字段 slug + file）
  router.post(
    "/api/tutorial/assets",
    wrapApi(async (c) => {
      const file = pickUploadedFile(c);
      const tempPath = file
        ? String(file.filepath || file.path || "")
        : "";
      try {
        const session = requireApiSession(c);
        if (!session) return;
        const body = parseBody(c, true) ?? {};
        const slug = (
          queryString(c.query?.slug) ||
          String(body.slug ?? "")
        ).trim();
        if (!isValidSlug(slug)) {
          sendJson(c, 400, {
            ok: false,
            error: "无效的文章标识：仅允许小写字母、数字和连字符",
          });
          return;
        }
        if (!file) {
          sendJson(c, 400, { ok: false, error: "缺少图片文件" });
          return;
        }
        if (!tempPath) {
          sendJson(c, 400, { ok: false, error: "图片临时文件不存在" });
          return;
        }
        const result = await storage.saveAsset(slug, session.userId, {
          tempPath,
          originalName: String(file.originalFilename || file.name || "image"),
          mime: String(file.mimetype || file.type || ""),
          size: Number(file.size) || undefined,
        });
        sendJson(c, 200, {
          ok: true,
          url: result.url,
          filename: result.filename,
        });
      } finally {
        if (tempPath) {
          await rm(tempPath, { force: true }).catch(() => undefined);
        }
      }
    }),
  );

  // 个人头像上传 / 恢复默认
  router.post(
    "/api/tutorial/avatar",
    wrapApi(async (c) => {
      const file = pickUploadedFile(c);
      const tempPath = file
        ? String(file.filepath || file.path || "")
        : "";
      try {
        const session = requireApiSession(c);
        if (!session) return;
        if (!file) {
          sendJson(c, 400, { ok: false, error: "缺少头像文件" });
          return;
        }
        if (!tempPath) {
          sendJson(c, 400, { ok: false, error: "头像临时文件不存在" });
          return;
        }
        const result = await storage.saveAvatar(
          session.userId,
          session.displayName,
          {
            tempPath,
            originalName: String(file.originalFilename || file.name || "avatar"),
            mime: String(file.mimetype || file.type || ""),
            size: Number(file.size) || undefined,
          },
        );
        sendJson(c, 200, {
          ok: true,
          avatarUrl: result.avatarUrl,
          profile: result.profile,
        });
      } finally {
        if (tempPath) {
          await rm(tempPath, { force: true }).catch(() => undefined);
        }
      }
    }),
  );

  router.post(
    "/api/tutorial/avatar/reset",
    wrapApi(async (c) => {
      const session = requireApiSession(c);
      if (!session) return;
      await storage.removeAvatar(session.userId);
      sendJson(c, 200, { ok: true, avatarUrl: "" });
    }),
  );
}
