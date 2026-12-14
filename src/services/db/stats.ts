import type { Context } from "koishi";
import type {
  EditorRankRow,
  KeywordRankRow,
  QueryLogDraft,
  RankQuery,
} from "../DatabaseService";
import { getErrorMessage, logger } from "../../utils/tools";

/** 查询日志保留上限 / 每写多少条检查一次裁剪 */
const QUERY_LOG_KEEP = 50_000;
const QUERY_LOG_TRIM_EVERY = 500;

/** 排行榜参数的安全边界：防止前端传 0 / 负数 / 巨大值把库拖垮 */
function clampRankDays(days: number | undefined): number {
  const value = Number(days);
  if (!Number.isFinite(value) || value <= 0) return 30;
  return Math.min(Math.floor(value), 365);
}

function clampRankLimit(limit: number | undefined): number {
  const value = Number(limit);
  if (!Number.isFinite(value) || value <= 0) return 50;
  return Math.min(Math.floor(value), 200);
}

/**
 * 查询日志与排行榜（数据看板）：logQuery / trimQueryLogs / 关键字与编辑排行。
 */
export class StatsRepository {
  /** 距离上次查询日志裁剪已写入多少条 */
  private queryLogWrites = 0;

  constructor(private readonly ctx: Context) {}

  async logQuery(entry: QueryLogDraft): Promise<void> {
    const keyword = (entry.keyword ?? "").trim().slice(0, 64);
    if (!keyword) return;

    try {
      await this.ctx.database.create("query_logs", {
        keyword,
        normalized: keyword.toLowerCase(),
        userId: String(entry.userId ?? ""),
        platform: String(entry.platform ?? ""),
        createdAt: Date.now(),
      });
      if (++this.queryLogWrites >= QUERY_LOG_TRIM_EVERY) {
        this.queryLogWrites = 0;
        await this.trimQueryLogs(QUERY_LOG_KEEP);
      }
    } catch (error) {
      logger.debug(`记录查询关键字失败：${getErrorMessage(error)}`);
    }
  }

  /** 查询日志超过保留量时裁掉最旧的，避免低配机器库越来越大 */
  async trimQueryLogs(keep = QUERY_LOG_KEEP): Promise<number> {
    const ids = await this.ctx.database.get("query_logs", {}, [
      "id",
      "createdAt",
    ]);
    if (ids.length <= keep) return 0;

    const stale = ids
      .sort((a, b) => a.createdAt - b.createdAt)
      .slice(0, ids.length - keep)
      .map((row) => row.id);
    if (stale.length === 0) return 0;

    const result = await this.ctx.database.remove("query_logs", {
      id: { $in: stale },
    });
    return result?.removed ?? 0;
  }

  /**
   * 关键字排行榜：只取最近 `days` 天的记录，在内存里聚合。
   *
   * Koishi 的数据库 API 没有 group by，因此拉回**精简字段**（keyword/normalized）
   * 后聚合；有天数窗口 + 保留上限，单次成本可控，再叠加 5 分钟缓存足够用。
   */
  async keywordRank(
    query: RankQuery = {},
  ): Promise<KeywordRankRow[]> {
    const days = clampRankDays(query.days);
    const limit = clampRankLimit(query.limit);
    const since = Date.now() - days * 24 * 3600_000;

    const rows = await this.ctx.database.get(
      "query_logs",
      { createdAt: { $gt: since } },
      ["keyword", "normalized"],
    );

    const counter = new Map<string, { keyword: string; count: number }>();
    for (const row of rows) {
      const keyword = row.keyword ?? "";
      const key = (row.normalized || keyword.toLowerCase()).trim();
      if (!key) continue;
      const current = counter.get(key);
      if (current) current.count++;
      else counter.set(key, { keyword, count: 1 });
    }

    return [...counter.values()]
      .sort((a, b) => b.count - a.count || a.keyword.localeCompare(b.keyword))
      .slice(0, limit);
  }

  /**
   * 编辑排行榜：按 `sync_logs.user` 统计最近 N 天的编辑次数与累计字节变化。
   *
   * `timestamp` 是 ISO 字符串，这里在内存里 `Date.parse` 过滤，
   * 避免依赖各数据库驱动的字符串比较/日期函数差异。
   */
  async editorRank(query: RankQuery = {}): Promise<EditorRankRow[]> {
    const days = clampRankDays(query.days);
    const limit = clampRankLimit(query.limit);
    const since = Date.now() - days * 24 * 3600_000;

    const rows = await this.ctx.database.get("sync_logs", {}, [
      "user",
      "sizeDiff",
      "timestamp",
      "revid",
    ]);

    const counter = new Map<string, EditorRankRow>();
    for (const row of rows) {
      const time = Date.parse(row.timestamp);
      // 时间不可解析的行无法判断是否在窗口内，保守跳过而不是算进榜单
      if (!Number.isFinite(time) || time < since) continue;
      // log 事件（删除 / 移动）没有 revid，不算人肉编辑
      if (!row.revid) continue;

      const user = (row.user ?? "").trim() || "未知";
      const current = counter.get(user);
      if (current) {
        current.edits++;
        current.bytes += row.sizeDiff || 0;
      } else {
        counter.set(user, { user, edits: 1, bytes: row.sizeDiff || 0 });
      }
    }

    return [...counter.values()]
      .sort((a, b) => b.edits - a.edits || b.bytes - a.bytes)
      .slice(0, limit);
  }

  async countQueryLogs(): Promise<number> {
    const rows = await this.ctx.database.get("query_logs", {}, ["id"]);
    return rows.length;
  }
}
