/**
 * 语雀公开知识库读取工具（管理员导入页面使用）。
 *
 * 公开知识库不需要 token，也不需要浏览器：
 * - 知识库页面 HTML 里的 window.appData.book 带有目录（book.toc）和 book.id
 * - 文档正文请求 /api/docs/{slug}?book_id={id}&mode=markdown，读取 sourcecode 字段
 *
 * 如遇到需要登录的源，可以让管理员临时填写语雀 Cookie（仅随本次请求使用，不落盘）。
 */

export interface YuqueSource {
  namespace: string;
  bookSlug: string;
  kbUrl: string;
}

export interface YuqueTocItem {
  type?: string;
  title?: string;
  url?: string;
  uuid?: string;
  doc_id?: string | number;
  level?: number;
  parent_uuid?: string;
  [key: string]: unknown;
}

export interface YuqueBookInfo {
  source: YuqueSource;
  bookId: string;
  bookName: string;
  bookSlug: string;
  toc: YuqueTocItem[];
  userName?: string;
}

export interface YuqueDocItem {
  docSlug: string;
  title: string;
  sourceUrl: string;
  level: number;
}

export interface YuqueFetchOptions {
  cookies?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  /** 两次语雀请求之间的最小间隔（默认读取 YUQUE_MIN_INTERVAL_MS 或 1800ms） */
  minIntervalMs?: number;
  /** 失败重试的基础间隔（默认读取 YUQUE_RETRY_BASE_MS 或 2000ms） */
  retryBaseMs?: number;
  /** 最大重试次数（默认读取 YUQUE_MAX_RETRIES 或 3） */
  maxRetries?: number;
}

const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36";
const RETRYABLE_STATUS = new Set([400, 408, 425, 429, 500, 502, 503, 504]);

let nextRequestAt = 0;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function envNumber(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

function resolvePositive(
  value: unknown,
  envName: string,
  fallback: number,
  allowZero: boolean,
): number {
  if (value !== undefined && value !== null && value !== "") {
    const num = Number(value);
    if (Number.isFinite(num) && (allowZero ? num >= 0 : num > 0)) {
      return allowZero ? Math.floor(num) : Math.max(1, Math.floor(num));
    }
  }
  return envNumber(envName, fallback);
}

/** 全局请求节流：避免短时间高频请求触发语雀 400 / 500 */
async function waitForRateLimit(intervalMs: number): Promise<void> {
  if (intervalMs <= 0) return;
  const now = Date.now();
  const slot = Math.max(now, nextRequestAt);
  nextRequestAt = slot + intervalMs;
  const wait = slot - now;
  if (wait > 0) await sleep(wait);
}

function parseRetryAfterMs(value: string | null): number {
  if (!value) return 0;
  const seconds = Number(value.trim());
  if (Number.isFinite(seconds) && seconds > 0) {
    return Math.min(60_000, Math.floor(seconds * 1000));
  }
  const date = Date.parse(value);
  if (!Number.isNaN(date)) {
    return Math.max(0, Math.min(60_000, date - Date.now()));
  }
  return 0;
}

export function parseYuqueSourceUrl(input: unknown): YuqueSource {
  const text = String(input ?? "").trim();
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new Error(`无效的语雀知识库地址：${text || "(空)"}`);
  }
  if (!/(^|\.)yuque\.com$/i.test(url.hostname)) {
    throw new Error(`不是语雀域名：${text}`);
  }
  const parts = url.pathname.split("/").filter(Boolean);
  if (parts.length < 2) {
    throw new Error(
      `语雀知识库地址应类似 https://www.yuque.com/<用户>/<知识库>：${text}`,
    );
  }
  const namespace = decodeURIComponent(parts[0]);
  const bookSlug = decodeURIComponent(parts[1]);
  const kbUrl = `https://www.yuque.com/${encodeURIComponent(namespace)}/${encodeURIComponent(bookSlug)}`;
  return { namespace, bookSlug, kbUrl };
}

function normalizeCrlf(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

async function fetchText(
  url: string,
  options: YuqueFetchOptions = {},
): Promise<string> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    throw new Error("当前 Node 环境缺少 fetch，无法读取语雀");
  }
  const timeoutMs = resolvePositive(
    options.timeoutMs,
    "YUQUE_TIMEOUT_MS",
    25_000,
    false,
  );
  const minIntervalMs = resolvePositive(
    options.minIntervalMs,
    "YUQUE_MIN_INTERVAL_MS",
    1800,
    true,
  );
  const retryBaseMs = resolvePositive(
    options.retryBaseMs,
    "YUQUE_RETRY_BASE_MS",
    2000,
    true,
  );
  const maxRetries = resolvePositive(
    options.maxRetries,
    "YUQUE_MAX_RETRIES",
    3,
    true,
  );
  const attempts = maxRetries + 1;
  let lastError: unknown;

  for (let attempt = 1; attempt <= attempts; attempt++) {
    await waitForRateLimit(minIntervalMs);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const headers: Record<string, string> = {
        "User-Agent": USER_AGENT,
        Accept: "text/html,application/json;q=0.9,*/*;q=0.8",
        Referer: "https://www.yuque.com/",
      };
      const cookies = String(options.cookies ?? "").trim();
      if (cookies) headers.Cookie = cookies;
      const response = await fetchImpl(url, {
        method: "GET",
        headers,
        redirect: "follow",
        signal: controller.signal,
      });
      if (response.ok) {
        return await response.text();
      }
      let bodySnippet = "";
      try {
        const body = await response.text();
        bodySnippet = body.replace(/\s+/g, " ").trim().slice(0, 180);
      } catch {
        // ignore
      }
      const error = new Error(
        `语雀返回 HTTP ${response.status}${
          bodySnippet ? `：${bodySnippet}` : ""
        }`,
      );
      (error as any).status = response.status;
      (error as any).retryAfterMs = parseRetryAfterMs(
        response.headers?.get?.("retry-after") ?? null,
      );
      if (!RETRYABLE_STATUS.has(response.status) || attempt >= attempts) {
        throw error;
      }
      lastError = error;
      const backoff =
        Math.max(retryBaseMs, (error as any).retryAfterMs || 0) *
          Math.pow(2, attempt - 1) +
        (retryBaseMs > 0 ? Math.floor(Math.random() * 400) : 0);
      await sleep(backoff);
    } catch (error) {
      if ((error as any)?.name === "AbortError") {
        lastError = new Error(`请求语雀超时（${timeoutMs}ms）`);
      } else {
        lastError = error;
      }
      const status = (lastError as any)?.status;
      // 非重试状态（如 404）或最后一次尝试直接抛出
      if (status && !RETRYABLE_STATUS.has(status)) throw lastError;
      if (attempt >= attempts) throw lastError;
      // 网络错误/超时也做退避重试
      if (!status) {
        const backoff =
          retryBaseMs * Math.pow(2, attempt - 1) +
          (retryBaseMs > 0 ? Math.floor(Math.random() * 400) : 0);
        await sleep(backoff);
      }
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

export function extractYuqueBookFromHtml(html: string): {
  bookId: string;
  bookName: string;
  bookSlug: string;
  toc: YuqueTocItem[];
  userName?: string;
} {
  const text = String(html ?? "");
  let data: any = null;
  const appDataMatch = text.match(
    /window\.appData\s*=\s*JSON\.parse\(decodeURIComponent\("([^"]+)"\)\)/,
  );
  if (appDataMatch) {
    try {
      data = JSON.parse(decodeURIComponent(appDataMatch[1]));
    } catch {
      data = null;
    }
  }
  if (!data) {
    // 兜底：有些页面可能直接把 appData 以 JSON 形式写出
    const plainMatch = text.match(/window\.appData\s*=\s*(\{[\s\S]*?\});/);
    if (plainMatch) {
      try {
        data = JSON.parse(plainMatch[1]);
      } catch {
        data = null;
      }
    }
  }
  const book = data?.book;
  if (!book || !Array.isArray(book.toc)) {
    throw new Error(
      "语雀页面中没有找到知识库目录（可能需要登录，或页面结构已变化）",
    );
  }
  const bookId = String(book.id ?? "").trim();
  if (!bookId) {
    throw new Error("语雀页面中没有找到知识库 id");
  }
  const user = book.user && typeof book.user === "object" ? book.user : null;
  const userName =
    user && typeof user.name === "string" && user.name.trim()
      ? user.name.trim()
      : undefined;
  return {
    bookId,
    bookName: String(book.name ?? book.slug ?? "未命名知识库").trim(),
    bookSlug: String(book.slug ?? "").trim(),
    toc: book.toc,
    ...(userName ? { userName } : {}),
  };
}

export async function fetchYuqueBook(
  sourceInput: string | YuqueSource,
  options: YuqueFetchOptions = {},
): Promise<YuqueBookInfo> {
  const source =
    typeof sourceInput === "string"
      ? parseYuqueSourceUrl(sourceInput)
      : sourceInput;
  const html = await fetchText(source.kbUrl, options);
  const parsed = extractYuqueBookFromHtml(html);
  return {
    source,
    bookId: parsed.bookId,
    bookName: parsed.bookName,
    bookSlug: parsed.bookSlug || source.bookSlug,
    toc: parsed.toc,
    ...(parsed.userName ? { userName: parsed.userName } : {}),
  };
}

export function extractYuqueDocs(
  book: Pick<YuqueBookInfo, "source" | "toc">,
): YuqueDocItem[] {
  const docs: YuqueDocItem[] = [];
  const seen = new Set<string>();
  for (const item of book.toc || []) {
    if (!item || item.type !== "DOC") continue;
    const docSlug = String(item.url ?? "").trim();
    if (!docSlug || seen.has(docSlug)) continue;
    seen.add(docSlug);
    const title =
      String(item.title ?? "").replace(/\s+/g, " ").trim() || docSlug;
    docs.push({
      docSlug,
      title,
      sourceUrl: `${book.source.kbUrl}/${encodeURIComponent(docSlug)}`,
      level: Number(item.level) || 0,
    });
  }
  return docs;
}

/** 读取语雀用户主页显示名；失败时退回 namespace */
export async function fetchYuqueAuthorName(
  namespace: string,
  options: YuqueFetchOptions = {},
): Promise<string> {
  const login = String(namespace ?? "").trim();
  if (!login) return "";
  try {
    const html = await fetchText(
      `https://www.yuque.com/${encodeURIComponent(login)}`,
      options,
    );
    const appDataMatch = html.match(
      /window\.appData\s*=\s*JSON\.parse\(decodeURIComponent\("([^"]+)"\)\)/,
    );
    if (appDataMatch) {
      try {
        const data = JSON.parse(decodeURIComponent(appDataMatch[1]));
        const name = String(data?.user?.name ?? "").trim();
        if (name) return name;
      } catch {
        // ignore
      }
    }
    const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    if (titleMatch) {
      const title = titleMatch[1]
        .replace(/\s+/g, " ")
        .replace(/&amp;/g, "&")
        .trim();
      const match = title.match(/^(.*?)\s*·\s*语雀/);
      if (match && match[1].trim()) return match[1].trim();
    }
  } catch {
    // ignore
  }
  return login;
}

/** 读取单篇语雀文档的 Markdown 源码 */
export async function fetchYuqueDocMarkdown(
  bookId: string,
  docSlug: string,
  options: YuqueFetchOptions = {},
): Promise<string> {
  const url = `https://www.yuque.com/api/docs/${encodeURIComponent(docSlug)}?book_id=${encodeURIComponent(
    String(bookId),
  )}&mode=markdown`;
  const text = await fetchText(url, options);
  let parsed: any;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("语雀返回的文档数据不是合法 JSON");
  }
  if (parsed && parsed.status && parsed.status !== 200) {
    throw new Error(
      `语雀文档接口返回错误（${parsed.status}）：${parsed.message || "无法读取"}`,
    );
  }
  const data = parsed?.data ?? parsed;
  const markdown =
    typeof data?.sourcecode === "string" ? data.sourcecode : "";
  if (!markdown.trim()) {
    throw new Error(
      "语雀没有返回 Markdown 正文（可能是登录可见文档，可尝试填写 Cookie）",
    );
  }
  return normalizeCrlf(markdown);
}
