import { generatePinyinInfo } from "../../utils/tools";
import {
  findFuzzyMatches,
  type ScorablePage,
} from "../../utils/matcher";
import {
  buildAvatarUrl,
  extractSummary,
  type AuthorProfile,
  type Tutorial,
  type TutorialStorage,
} from "./storage";

/**
 * 教程目录（公开博客 + 查教程命令共用）：
 * - 只缓存元数据、摘要、拼音索引，不缓存正文；
 * - 60 秒 TTL 或 storage.version 变化时重建；
 * - 搜索复用 查wiki 的精准匹配 + findFuzzyMatches 排序；
 * - 列表支持关键词、标签、作者筛选，可选排序与分页。
 */

const CACHE_TTL = 60_000;
const SEARCH_SUMMARY_LENGTH = 400;

export type TutorialSort =
  | "relevance"
  | "updated"
  | "created"
  | "title"
  | "author";

export type TutorialSortOrder = "asc" | "desc";

export interface TutorialCard {
  slug: string;
  title: string;
  author: string;
  authorName: string;
  avatarUrl: string;
  tags: string[];
  published: boolean;
  library: string;
  created: string;
  updated: string;
  summary: string;
  wordCount: number;
  readingMinutes: number;
}

export interface CatalogListQuery {
  q?: string;
  sort?: string;
  order?: string;
  tag?: string;
  author?: string;
  page?: number;
  pageSize?: number;
}

export interface TagCount {
  name: string;
  count: number;
}

export interface AuthorCount {
  key: string;
  name: string;
  avatarUrl: string;
  count: number;
}

export interface CatalogListResult {
  items: TutorialCard[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
  q: string;
  sort: TutorialSort;
  order: TutorialSortOrder;
  tag: string;
  author: string;
  tags: TagCount[];
  authors: AuthorCount[];
  totalPublished: number;
}

interface SearchEntry {
  page: ScorablePage;
  titlePinyinFull: string;
  titlePinyinFirst: string;
  card: TutorialCard;
}

interface CatalogCache {
  at: number;
  version: number;
  cards: TutorialCard[];
  pages: ScorablePage[];
  entries: SearchEntry[];
  byId: Map<number, SearchEntry>;
}

function countWords(text: string): number {
  const chinese = (text.match(/[\u4e00-\u9fff]/g) ?? []).length;
  const latin = (text.match(/[A-Za-z0-9_]+/g) ?? []).length;
  return chinese + latin;
}

function buildCard(tutorial: Tutorial, avatarUrl: string): TutorialCard {
  const plain = extractSummary(
    `${tutorial.title}\n${tutorial.body ?? ""}`,
    0,
  );
  const wordCount = countWords(plain);
  return {
    slug: tutorial.slug,
    title: tutorial.title,
    author: tutorial.author,
    authorName: tutorial.authorName || tutorial.author || "匿名",
    avatarUrl,
    tags: tutorial.tags,
    published: tutorial.published,
    library: tutorial.library || "",
    created: tutorial.created,
    updated: tutorial.updated,
    summary: extractSummary(tutorial.body ?? "", 180),
    wordCount,
    readingMinutes: Math.max(1, Math.ceil(wordCount / 400)),
  };
}

function compareText(a: string, b: string): number {
  return a.localeCompare(b, "zh-Hans-CN");
}

export class TutorialCatalog {
  private cache?: CatalogCache;
  private loading?: Promise<CatalogCache>;

  constructor(private readonly storage: TutorialStorage) {}

  private async load(): Promise<CatalogCache> {
    const now = Date.now();
    if (
      this.cache &&
      this.cache.version === this.storage.version &&
      now - this.cache.at < CACHE_TTL
    ) {
      return this.cache;
    }
    // 并发请求共用同一次重建，避免缓存过期瞬间多个请求同时扫盘 + 算拼音
    if (this.loading) return this.loading;
    const task = this.buildCache(now);
    this.loading = task;
    try {
      return await task;
    } finally {
      if (this.loading === task) this.loading = undefined;
    }
  }

  private async buildCache(now: number): Promise<CatalogCache> {
    const version = this.storage.version;
    const tutorials = await this.storage.listPublished();
    const profiles = await this.storage
      .listAuthorProfiles()
      .catch((): AuthorProfile[] => []);
    const avatarByAuthor = new Map<string, string>();
    for (const profile of profiles) {
      avatarByAuthor.set(profile.userId, buildAvatarUrl(profile));
    }
    const cards: TutorialCard[] = [];
    const pages: ScorablePage[] = [];
    const entries: SearchEntry[] = [];
    const byId = new Map<number, SearchEntry>();

    tutorials.forEach((tutorial, index) => {
      const card = buildCard(
        tutorial,
        avatarByAuthor.get(tutorial.author) ?? "",
      );
      cards.push(card);

      // 与 查wiki 一致的标题拼音，用于精准匹配
      const titlePinyin = generatePinyinInfo(tutorial.title);
      // 标题 + 标签 + 正文摘要统一生成拼音，让这三部分都能被搜到
      const haystack = [
        tutorial.title,
        tutorial.tags.join(" "),
        extractSummary(tutorial.body ?? "", SEARCH_SUMMARY_LENGTH),
      ]
        .filter(Boolean)
        .join(" ");
      const { pinyin_full, pinyin_first } = generatePinyinInfo(haystack);
      const id = index + 1;
      const page: ScorablePage = {
        id,
        title: tutorial.title,
        pinyin_full,
        pinyin_first,
      };
      pages.push(page);
      const entry: SearchEntry = {
        page,
        titlePinyinFull: titlePinyin.pinyin_full,
        titlePinyinFirst: titlePinyin.pinyin_first,
        card,
      };
      entries.push(entry);
      byId.set(id, entry);
    });

    const cache: CatalogCache = {
      at: now,
      version,
      cards,
      pages,
      entries,
      byId,
    };
    this.cache = cache;
    return cache;
  }

  /** 与 查wiki 相同顺序：标题原样 → 全拼 → 首字母 → 忽略大小写标题 */
  private findPrecise(
    cache: CatalogCache,
    rawKey: string,
    queryKey: string,
  ): SearchEntry[] | null {
    const byTitle = cache.entries.filter(
      (entry) => entry.card.title === rawKey,
    );
    if (byTitle.length > 0) return byTitle;

    const byPinyinFull = cache.entries.filter(
      (entry) => entry.titlePinyinFull && entry.titlePinyinFull === queryKey,
    );
    if (byPinyinFull.length > 0) {
      return byPinyinFull.sort((a, b) =>
        compareText(a.card.title, b.card.title),
      );
    }

    const byPinyinFirst = cache.entries.filter(
      (entry) => entry.titlePinyinFirst && entry.titlePinyinFirst === queryKey,
    );
    if (byPinyinFirst.length > 0) {
      return byPinyinFirst.sort((a, b) =>
        compareText(a.card.title, b.card.title),
      );
    }

    const byTitleIgnoreCase = cache.entries.filter(
      (entry) => entry.card.title.toLowerCase() === queryKey,
    );
    if (byTitleIgnoreCase.length > 0) return byTitleIgnoreCase;

    return null;
  }

  /** 关键词搜索：返回按相关度排序的卡片 */
  async search(keyword: string): Promise<TutorialCard[]> {
    const rawKey = String(keyword ?? "").trim();
    if (!rawKey) return [];
    const cache = await this.load();
    const queryKey = rawKey.toLowerCase();

    const precise = this.findPrecise(cache, rawKey, queryKey);
    if (precise) return precise.map((entry) => entry.card);

    const { pinyin_full, pinyin_first } = generatePinyinInfo(queryKey);
    return findFuzzyMatches(
      cache.pages,
      queryKey,
      pinyin_full,
      pinyin_first,
    )
      .map((match) => cache.byId.get(match.id)?.card)
      .filter((card): card is TutorialCard => Boolean(card));
  }

  /** 全部已发布文章卡片（按 updated 倒序） */
  async all(): Promise<TutorialCard[]> {
    const cache = await this.load();
    return [...cache.cards].sort(
      (a, b) => (Date.parse(b.updated) || 0) - (Date.parse(a.updated) || 0),
    );
  }

  async list(query: CatalogListQuery = {}): Promise<CatalogListResult> {
    const cache = await this.load();
    // 限制搜索参数长度，避免超长 query 触发无谓的拼音计算
    const q = String(query.q ?? "").trim().slice(0, 100);
    let items = q
      ? await this.search(q)
      : [...cache.cards].sort(
          (a, b) =>
            (Date.parse(b.updated) || 0) - (Date.parse(a.updated) || 0),
        );

    const tag = String(query.tag ?? "").trim().slice(0, 60);
    if (tag) {
      const lower = tag.toLowerCase();
      items = items.filter((card) =>
        card.tags.some((item) => item.toLowerCase() === lower),
      );
    }

    const author = String(query.author ?? "").trim().slice(0, 60);
    if (author) {
      const lower = author.toLowerCase();
      items = items.filter(
        (card) =>
          card.author.toLowerCase() === lower ||
          card.authorName.toLowerCase() === lower,
      );
    }

    const rawSort = String(query.sort ?? "").trim();
    const allowed: TutorialSort[] = [
      "relevance",
      "updated",
      "created",
      "title",
      "author",
    ];
    let sort: TutorialSort = allowed.includes(rawSort as TutorialSort)
      ? (rawSort as TutorialSort)
      : q
        ? "relevance"
        : "updated";
    if (sort === "relevance" && !q) sort = "updated";

    const defaultOrder: TutorialSortOrder =
      sort === "title" || sort === "author" ? "asc" : "desc";
    const order: TutorialSortOrder =
      query.order === "asc" || query.order === "desc"
        ? query.order
        : defaultOrder;

    if (sort === "relevance") {
      // 保持 search() 给出的相关度顺序（仅在 q 非空时存在）
    } else {
      const direction = order === "asc" ? 1 : -1;
      items = [...items].sort((a, b) => {
        let diff = 0;
        if (sort === "updated") {
          diff = (Date.parse(a.updated) || 0) - (Date.parse(b.updated) || 0);
        } else if (sort === "created") {
          diff = (Date.parse(a.created) || 0) - (Date.parse(b.created) || 0);
        } else if (sort === "title") {
          diff = compareText(a.title, b.title);
        } else if (sort === "author") {
          diff = compareText(a.authorName, b.authorName);
        }
        if (diff === 0) diff = compareText(a.slug, b.slug);
        return diff * direction;
      });
    }

    const tagMap = new Map<string, number>();
    const authorMap = new Map<string, AuthorCount>();
    for (const card of cache.cards) {
      for (const item of card.tags) {
        tagMap.set(item, (tagMap.get(item) ?? 0) + 1);
      }
      const key = card.authorName || card.author;
      const existing = authorMap.get(key);
      if (existing) {
        existing.count++;
        if (!existing.avatarUrl && card.avatarUrl) {
          existing.avatarUrl = card.avatarUrl;
        }
      } else {
        authorMap.set(key, {
          key,
          name: card.authorName || card.author || "匿名",
          avatarUrl: card.avatarUrl || "",
          count: 1,
        });
      }
    }
    const tags: TagCount[] = [...tagMap.entries()]
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count || compareText(a.name, b.name));
    const authors: AuthorCount[] = [...authorMap.values()].sort(
      (a, b) => b.count - a.count || compareText(a.name, b.name),
    );

    const rawPageSize = Number(query.pageSize);
    const pageSize =
      Number.isFinite(rawPageSize) && rawPageSize > 0
        ? Math.min(Math.floor(rawPageSize), 50)
        : 8;
    const total = items.length;
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const rawPage = Number(query.page);
    const page = Number.isFinite(rawPage)
      ? Math.min(Math.max(1, Math.floor(rawPage)), totalPages)
      : 1;
    const start = (page - 1) * pageSize;
    items = items.slice(start, start + pageSize);

    return {
      items,
      total,
      page,
      pageSize,
      totalPages,
      q,
      sort,
      order,
      tag,
      author,
      tags,
      authors,
      totalPublished: cache.cards.length,
    };
  }
}
