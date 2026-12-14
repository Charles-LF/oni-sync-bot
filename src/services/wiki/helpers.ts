import { load } from "cheerio";
import type { Mwn } from "mwn";

export const USER_AGENT = "OniSyncBot/1.0 (https://klei.vip; Charles@klei.vip)";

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
export function normalizePages(pages: unknown): any[] {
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
export function buildTitleAliases(res: unknown): Map<string, string> {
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
export function aliasTitle(aliases: Map<string, string>, title: string): string {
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
export function extractPageText(res: any): string {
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
