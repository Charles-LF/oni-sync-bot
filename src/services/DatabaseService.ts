import { Context } from "koishi";
import {
  DEFAULT_IGNORE_RULES,
  DuplicateIgnoreRuleError,
  IgnoreRuleNotFoundError,
  IgnoreRuleSet,
  IGNORE_SEED_VERSION,
  normalizeIgnoreName,
  parseIgnoreType,
  requireIgnoreName,
  type IgnoreRule,
  type IgnoreType,
  type StoredIgnoreRule,
} from "../utils/ignore";
import { getErrorMessage, logger, generatePinyinInfo } from "../utils/tools";
import { formatWikiTime } from "../utils/format";
import { withRetry } from "../utils/async";

export interface WikiPages {
  id: number;
  title: string;
  pinyin_full: string;
  pinyin_first: string;
  contributor?: string;
  change_time?: string;
}

/** 最近更改：MediaWiki rcid 天然去重 */
export interface ChangeItem {
  id: string;
  title: string;
  user: string;
  timestamp: string;
  comment: string;
  sizeDiff: number;
  revid: string;
  parentid: string;
  ns: number;
  /** recentchanges 的 type：edit / new / log */
  type: "edit" | "new" | "log";
  pageid?: number;
  /** log 事件的具体动作（delete / move …） */
  logKind?: string;
  /** 该条目对应的快照类型 */
  entityType?: SnapshotType;
}

export interface SyncLogRow {
  id: string;
  title: string;
  user: string;
  timestamp: string;
  comment: string;
  sizeDiff: number;
  diffHtml: string;
  revid: string;
  parentid: string;
  ns: number;
}

export interface SyncConfigRow {
  key: string;
  value: string;
}

/** 本地快照：一行 = 一个页面 / 图片 / 模块的“已同步到哪个源站版本” */
export type SnapshotType = "page" | "image" | "module";
export type SnapshotStatus = "synced" | "pending" | "error";

export interface SyncSnapshotRow {
  /** `${type}:${title}`，主键（防止同名的页面与图片互相覆盖） */
  snapshotId: string;
  title: string;
  type: SnapshotType;
  /** 页面 / 模块存原站 revid，图片存 sha1 */
  last_synced_version: string;
  /** 连续失败次数，达到上限后转为 error（熔断） */
  retry_count: number;
  sync_status: SnapshotStatus;
  updatedAt: number;
}

export interface SnapshotListQuery {
  status?: SnapshotStatus;
  type?: SnapshotType;
  offset?: number;
  limit?: number;
  keyword?: string;
}

export interface SnapshotListPage {
  entries: SyncSnapshotRow[];
  total: number;
}

export interface SyncIgnoreRow {
  id: number;
  type: string;
  name: string;
  normalized: string;
  reason: string;
  createdAt: number;
}

/** 一次 `x` / `查wiki` 查询的关键字记录（数据看板用） */
export interface QueryLogRow {
  id: number;
  keyword: string;
  /** 去空白后的归一化关键字，用于聚合 */
  normalized: string;
  userId: string;
  platform: string;
  createdAt: number;
}

export interface QueryLogDraft {
  keyword: string;
  userId?: string;
  platform?: string;
}

/** 关键字排行榜一行 */
export interface KeywordRankRow {
  keyword: string;
  count: number;
}

/** 编辑排行榜一行 */
export interface EditorRankRow {
  user: string;
  edits: number;
  bytes: number;
}

/**
 * 工单状态：GitHub issue 式流程。
 *
 * - `pending`：还没人回复
 * - `replied`：管理员回复过，但仍在讨论中（**不是结束态**）
 * - `closed`：只有具备权限的人显式关单后才进入，之后不再接受讨论
 */
export type FeedbackStatus = "pending" | "replied" | "closed";

/** 讨论区一条记录的类型：提交者 / 管理员 / 系统（关单等） */
export type FeedbackCommentRole = "user" | "admin" | "system";

export interface FeedbackRow {
  /** 工单号（自增主键） */
  id: number;
  /** 提交者（平台内的 userId） */
  userId: string;
  /** 提交者显示名（群昵称 / 用户名，老工单为空时回落到 userId） */
  userName: string;
  /** 提交所在频道 / 群（回复时回推到同一个地方） */
  channelId: string;
  /** 平台标识，回推时用来挑 bot */
  platform: string;
  content: string;
  status: FeedbackStatus;
  /** 最近一次管理员回复（讨论全文在 `feedback_comments`） */
  replyContent: string;
  repliedBy: string;
  createdAt: number;
  repliedAt: number;
  /** 关单人 / 时间 / 理由 */
  closedBy: string;
  closedAt: number;
  closeReason: string;
}

/** 工单讨论区的一条消息 */
export interface FeedbackCommentRow {
  id: number;
  feedbackId: number;
  userId: string;
  userName: string;
  role: FeedbackCommentRole;
  content: string;
  createdAt: number;
}

export interface FeedbackListQuery {
  status?: FeedbackStatus;
  offset?: number;
  limit?: number;
  keyword?: string;
}

export interface FeedbackListPage {
  entries: FeedbackRow[];
  total: number;
  pendingTotal: number;
  repliedTotal: number;
  closedTotal: number;
}

export interface RankQuery {
  /** 只统计最近多少天（默认 30） */
  days?: number;
  /** 返回前多少条（默认 50） */
  limit?: number;
  /** 手动刷新：跳过后端 5 分钟缓存 */
  refresh?: boolean;
}

export interface SyncRunRow {
  id: string;
  taskId: string;
  trigger: string;
  state: string;
  startedAt: number;
  finishedAt: number;
  message: string;
  total: number;
  synced: number;
  skipped: number;
  failed: number;
}

export interface SyncRunItemRow {
  id: string;
  runId: string;
  title: string;
  action: string;
  reason: string;
  at: number;
}

export interface SyncRunLogRow {
  id: string;
  runId: string;
  level: string;
  message: string;
  at: number;
}

export interface SyncChangeListItem {
  id: string;
  title: string;
  user: string;
  timestamp: string;
  comment: string;
  sizeDiff: number;
  /** 该条目对应的快照状态（由 SyncService 关联后填充） */
  ns?: number;
  syncStatus?: SnapshotStatus | "unknown";
  retryCount?: number;
}

export interface SyncLogQuery {
  offset?: number;
  limit?: number;
  keyword?: string;
}

export interface SyncLogPage {
  entries: SyncChangeListItem[];
  total: number;
  totalAll: number;
}

export interface SyncRunFinish {
  state: "completed" | "stopped" | "failed";
  message: string;
  total?: number;
  synced?: number;
  skipped?: number;
  failed?: number;
}

export interface SyncRunLogDraft {
  seq: number;
  level: string;
  message: string;
  at: number;
}

export interface SyncRunItemDraft {
  seq: number;
  title: string;
  action: string;
  reason: string;
  at: number;
}

declare module "koishi" {
  interface Tables {
    wikipages: WikiPages;
    sync_logs: SyncLogRow;
    sync_config: SyncConfigRow;
    sync_snapshot: SyncSnapshotRow;
    sync_ignore: SyncIgnoreRow;
    sync_runs: SyncRunRow;
    sync_run_items: SyncRunItemRow;
    sync_run_logs: SyncRunLogRow;
    query_logs: QueryLogRow;
    feedbacks: FeedbackRow;
    feedback_comments: FeedbackCommentRow;
  }
}

/** `sync_config` 里用到的键集中在此 */
export const SYNC_CONFIG_KEYS = {
  /**
   * recentchanges 的查询游标（只是省流量的起点，**不是正确性水位**）。
   * 漏掉的变更由每日兜底对账与快照比对补齐。
   */
  recentChangesCursor: "recent_changes_cursor",
  /** 上次完整对账完成时间 */
  lastReconcileAt: "last_reconcile_at",
  /** v2 前缀：早期版本写下的结果文案不再展示 */
  lastResultPrefix: "last_result:v2:",
  ignoreSeedVersion: "ignore_seed_version",
  /** 一次性迁移标记：模块改为「只手动同步」后清掉旧的模块快照 */
  moduleManualOnly: "module_manual_only",
} as const;

/** 一次批量的插入上限 */
const WRITE_CHUNK = 200;
/** 写满这么多条才做一次裁剪 */
const TRIM_EVERY = 200;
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
const LIST_FIELDS = [
  "id",
  "title",
  "user",
  "timestamp",
  "comment",
  "sizeDiff",
  "ns",
] as const;

/**
 * 数据访问层：表结构 + 所有 CRUD。
 *
 * 不包含任何同步编排、消息发送或命令解析；上层拿到的是干净的数据方法。
 * 表结构在构造时注册（测试环境没有 `ctx.model` 时会自动跳过）。
 */
export class DatabaseService {
  private configCache = new Map<string, string>();
  private snapshotCount?: number;
  private writtenSinceTrim = 0;
  /** 距离上次查询日志裁剪已写入多少条 */
  private queryLogWrites = 0;

  constructor(private readonly ctx: Context) {
    this.registerModels();
  }

  private registerModels(): void {
    const ctx = this.ctx as any;
    if (!ctx.model?.extend) return;

    ctx.model.extend("wikipages", {
      id: "integer",
      title: "string",
      pinyin_full: "string",
      pinyin_first: "string",
      contributor: "string",
      change_time: "string",
    });

    ctx.model.extend(
      "sync_logs",
      {
        id: "string",
        title: "string",
        user: "string",
        timestamp: "string",
        comment: "string",
        sizeDiff: "integer",
        diffHtml: "text",
        revid: "string",
        parentid: "string",
        ns: "integer",
      },
      { primary: "id" },
    );

    ctx.model.extend(
      "sync_config",
      { key: "string", value: "text" },
      { primary: "key" },
    );

    ctx.model.extend(
      "sync_snapshot",
      {
        snapshotId: "string",
        title: "string",
        type: "string",
        last_synced_version: "string",
        retry_count: "integer",
        sync_status: "string",
        updatedAt: "integer",
      },
      { primary: "snapshotId" },
    );

    ctx.model.extend(
      "sync_ignore",
      {
        id: "unsigned",
        type: "string",
        name: "string",
        normalized: "string",
        reason: "string",
        createdAt: "integer",
      },
      { primary: "id", autoInc: true },
    );

    ctx.model.extend(
      "sync_runs",
      {
        id: "string",
        taskId: "string",
        trigger: "string",
        state: "string",
        startedAt: "integer",
        finishedAt: "integer",
        message: "text",
        total: "integer",
        synced: "integer",
        skipped: "integer",
        failed: "integer",
      },
      { primary: "id" },
    );

    ctx.model.extend(
      "sync_run_items",
      {
        id: "string",
        runId: "string",
        title: "string",
        action: "string",
        reason: "text",
        at: "integer",
      },
      { primary: "id" },
    );

    ctx.model.extend(
      "sync_run_logs",
      {
        id: "string",
        runId: "string",
        level: "string",
        message: "text",
        at: "integer",
      },
      { primary: "id" },
    );

    ctx.model.extend(
      "query_logs",
      {
        id: "unsigned",
        keyword: "string",
        normalized: "string",
        userId: "string",
        platform: "string",
        createdAt: "integer",
      },
      { primary: "id", autoInc: true },
    );

    ctx.model.extend(
      "feedbacks",
      {
        id: "unsigned",
        userId: "string",
        userName: "string",
        channelId: "string",
        platform: "string",
        content: "text",
        status: "string",
        replyContent: "text",
        repliedBy: "string",
        createdAt: "integer",
        repliedAt: "integer",
        closedBy: "string",
        closedAt: "integer",
        closeReason: "text",
      },
      { primary: "id", autoInc: true },
    );

    ctx.model.extend(
      "feedback_comments",
      {
        id: "unsigned",
        feedbackId: "unsigned",
        userId: "string",
        userName: "string",
        role: "string",
        content: "text",
        createdAt: "integer",
      },
      { primary: "id", autoInc: true },
    );
  }

  // ------------------------------------------------------------ 页面索引

  async getPages(
    query: Partial<WikiPages> = {},
    options: { limit?: number; offset?: number } = {},
  ): Promise<WikiPages[]> {
    return this.ctx.database.get("wikipages", query, options);
  }

  async getPageById(id: number): Promise<WikiPages | undefined> {
    const rows = await this.ctx.database.get("wikipages", { id });
    return rows[0];
  }

  async countPages(): Promise<number> {
    const rows = await this.ctx.database.get("wikipages", {}, ["id"]);
    return rows.length;
  }

  async upsertPages(rows: WikiPages[]): Promise<void> {
    if (rows.length === 0) return;
    for (let i = 0; i < rows.length; i += WRITE_CHUNK) {
      await this.ctx.database.upsert("wikipages", rows.slice(i, i + WRITE_CHUNK));
    }
  }

  async removeAllPages(): Promise<number> {
    const result = await this.ctx.database.remove("wikipages", {});
    return result?.removed ?? 0;
  }

  // ------------------------------------------------------------ 查询日志 / 排行榜

  /**
   * 记录一次 `x` / `查wiki` 查询。
   *
   * 写库失败只记 debug：统计不能影响正常查词。
   */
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

  // ------------------------------------------------------------ 反馈工单

  /** 新建工单，返回自增工单号 */
  async createFeedback(entry: {
    userId: string;
    userName?: string;
    channelId: string;
    platform?: string;
    content: string;
  }): Promise<FeedbackRow> {
    const content = (entry.content ?? "").trim();
    if (!content) throw new Error("反馈内容不能为空");

    const created = await this.ctx.database.create("feedbacks", {
      userId: String(entry.userId ?? ""),
      userName: String(entry.userName ?? ""),
      channelId: String(entry.channelId ?? ""),
      platform: String(entry.platform ?? ""),
      content,
      status: "pending",
      replyContent: "",
      repliedBy: "",
      createdAt: Date.now(),
      repliedAt: 0,
      closedBy: "",
      closedAt: 0,
      closeReason: "",
    });
    return created as FeedbackRow;
  }

  async getFeedback(id: number): Promise<FeedbackRow | undefined> {
    const rows = await this.ctx.database.get("feedbacks", { id });
    return rows[0];
  }

  /** 某用户最近一条工单（冷却期判断用） */
  async latestFeedbackOf(userId: string): Promise<FeedbackRow | undefined> {
    const id = String(userId ?? "");
    if (!id) return undefined;
    const rows = await this.ctx.database.get("feedbacks", { userId: id });
    return rows.sort((a, b) => b.createdAt - a.createdAt)[0];
  }

  /**
   * 分页列出工单。
   *
   * 关键词（内容 / 用户 / 群号）在内存里过滤：工单量级是人工处理级，
   * 一次取回几百上千行完全可接受，还能避开各驱动的 LIKE 语法差异。
   */
  async listFeedbacks(query: FeedbackListQuery = {}): Promise<FeedbackListPage> {
    const limit = Math.max(1, Math.min(query.limit ?? 20, 200));
    const offset = Math.max(0, query.offset ?? 0);
    const filter: Record<string, unknown> = {};
    if (query.status) filter.status = query.status;

    const all = await this.ctx.database.get("feedbacks", {}, [
      "id",
      "status",
    ]);
    const pendingTotal = all.filter((row) => row.status === "pending").length;
    const repliedTotal = all.filter((row) => row.status === "replied").length;
    const closedTotal = all.filter((row) => row.status === "closed").length;

    const keyword = (query.keyword ?? "").trim().toLowerCase();
    if (keyword) {
      const rows = await this.ctx.database.get("feedbacks", filter);
      const matched = rows
        .filter(
          (row) =>
            row.content.toLowerCase().includes(keyword) ||
            (row.userName ?? "").toLowerCase().includes(keyword) ||
            row.userId.toLowerCase().includes(keyword) ||
            row.channelId.toLowerCase().includes(keyword),
        )
        .sort((a, b) => b.createdAt - a.createdAt);
      return {
        entries: matched.slice(offset, offset + limit),
        total: matched.length,
        pendingTotal,
        repliedTotal,
        closedTotal,
      };
    }

    const entries = await this.ctx.database.get("feedbacks", filter, {
      sort: { createdAt: "desc" },
      limit,
      offset,
    });
    const total =
      query.status === "pending"
        ? pendingTotal
        : query.status === "replied"
          ? repliedTotal
          : query.status === "closed"
            ? closedTotal
            : all.length;

    return { entries, total, pendingTotal, repliedTotal, closedTotal };
  }

  /** 最近 N 条未关闭工单（命令列表用，按提交时间正序） */
  async listOpenFeedbacks(limit = 10): Promise<FeedbackRow[]> {
    const rows = await this.ctx.database.get("feedbacks", {});
    return rows
      .filter((row) => row.status !== "closed")
      .sort((a, b) => a.createdAt - b.createdAt)
      .slice(0, Math.max(1, limit));
  }

  /**
   * 每日提醒用：未关闭总数 / 其中还没人回复的条数 / `since` 之后新增的条数 + 最早的 N 条明细。
   *
   * 只查一次表，计数与列表同源，避免「总数 3 条但列表只有 2 条」的错位。
   */
  async feedbackDigest(
    since: number,
    limit = 20,
  ): Promise<{
    openTotal: number;
    pendingTotal: number;
    recentTotal: number;
    entries: FeedbackRow[];
  }> {
    const rows = await this.ctx.database.get("feedbacks", {});
    const sorted = rows
      .filter((row) => row.status !== "closed")
      .sort((a, b) => a.createdAt - b.createdAt);
    return {
      openTotal: sorted.length,
      pendingTotal: sorted.filter((row) => row.status === "pending").length,
      recentTotal: sorted.filter((row) => Number(row.createdAt) >= since).length,
      entries: sorted.slice(0, Math.max(1, limit)),
    };
  }

  /** 工单讨论区（按时间正序） */
  async listFeedbackComments(feedbackId: number): Promise<FeedbackCommentRow[]> {
    const id = Number(feedbackId);
    if (!Number.isInteger(id) || id <= 0) return [];
    const rows = await this.ctx.database.get("feedback_comments", {
      feedbackId: id,
    });
    return rows.sort((a, b) => a.createdAt - b.createdAt);
  }

  /**
   * 往讨论区追加一条（提交者 / 管理员 / 系统）。
   *
   * 已关闭的工单不再接受讨论；管理员回复会同步刷新工单的「最新回复」字段，
   * 方便控制台列表和旧调用方继续读 `replyContent`。
   */
  async addFeedbackComment(
    feedbackId: number,
    entry: {
      userId?: string;
      userName?: string;
      role: FeedbackCommentRole;
      content: string;
    },
  ): Promise<FeedbackCommentRow> {
    const id = Number(feedbackId);
    if (!Number.isInteger(id) || id <= 0) throw new Error("无效的工单号");
    const content = (entry.content ?? "").trim();
    if (!content) throw new Error("内容不能为空");

    const row = await this.getFeedback(id);
    if (!row) throw new Error(`工单 #${id} 不存在`);
    if (row.status === "closed") {
      throw new Error(`工单 #${id} 已关闭，无法继续讨论`);
    }

    const created = (await this.ctx.database.create("feedback_comments", {
      feedbackId: id,
      userId: String(entry.userId ?? ""),
      userName: String(entry.userName ?? ""),
      role: entry.role,
      content,
      createdAt: Date.now(),
    })) as FeedbackCommentRow;

    if (entry.role === "admin") {
      await this.ctx.database.set(
        "feedbacks",
        { id },
        {
          status: "replied" as FeedbackStatus,
          replyContent: content,
          repliedBy: String(entry.userName ?? ""),
          repliedAt: created.createdAt,
        },
      );
    }

    return created;
  }

  /** 管理员回复：写入讨论区并返回刷新后的工单（允许多次回复，形成讨论） */
  async replyFeedback(
    id: number,
    replyContent: string,
    repliedBy: string,
  ): Promise<FeedbackRow> {
    const content = (replyContent ?? "").trim();
    if (!content) throw new Error("回复内容不能为空");

    await this.addFeedbackComment(id, {
      role: "admin",
      userName: String(repliedBy ?? ""),
      content,
    });
    return (await this.getFeedback(id))!;
  }

  /** 关单：只有具备权限的人才会调用到这里（权限在命令 / 控制台层校验） */
  async closeFeedback(
    id: number,
    closedBy: string,
    reason = "",
  ): Promise<FeedbackRow> {
    const row = await this.getFeedback(id);
    if (!row) throw new Error(`工单 #${id} 不存在`);
    if (row.status === "closed") throw new Error(`工单 #${id} 已经关闭`);

    const at = Date.now();
    const patch = {
      status: "closed" as FeedbackStatus,
      closedBy: String(closedBy ?? ""),
      closedAt: at,
      closeReason: String(reason ?? "").trim(),
    };
    await this.ctx.database.set("feedbacks", { id }, patch);
    await this.ctx.database.create("feedback_comments", {
      feedbackId: id,
      userId: "",
      userName: patch.closedBy,
      role: "system",
      content: patch.closeReason
        ? `关闭了工单：${patch.closeReason}`
        : "关闭了工单",
      createdAt: at,
    });
    return { ...row, ...patch };
  }

  /** 若数据库中不存在该页面，先写入基本数据（含拼音索引） */
  async ensurePage(pageId: number, title: string): Promise<void> {
    if (!pageId || pageId <= 0) return;

    try {
      await withRetry(
        async () => {
          const existing = await this.ctx.database.get("wikipages", { title });
          if (existing.length > 0) return;

          const { pinyin_full, pinyin_first } = generatePinyinInfo(title);
          const byId = await this.ctx.database.get("wikipages", { id: pageId });
          if (byId.length > 0) {
            await this.ctx.database.set(
              "wikipages",
              { id: pageId },
              { title, pinyin_full, pinyin_first },
            );
            return;
          }

          try {
            await this.ctx.database.create("wikipages", {
              id: pageId,
              title,
              pinyin_full,
              pinyin_first,
            });
          } catch {
            // 两次查询之间被并发写入抢了主键，退化为按主键更新
            await this.ctx.database.set(
              "wikipages",
              { id: pageId },
              { title, pinyin_full, pinyin_first },
            );
          }
        },
        { attempts: 3, delayMs: 500 },
      );
    } catch (error) {
      logger.warn(`[数据库] 初始化页面 ${title} 失败：${getErrorMessage(error)}`);
    }
  }

  async updateContributor(
    title: string,
    user: string,
    timestamp: string,
  ): Promise<void> {
    try {
      await this.ctx.database.set(
        "wikipages",
        { title },
        { contributor: user, change_time: formatWikiTime(timestamp) },
      );
    } catch (error) {
      logger.warn(
        `[数据库] 更新页面 ${title} 的贡献者失败：${getErrorMessage(error)}`,
      );
    }
  }

  // ------------------------------------------------------------ 配置 / 游标

  async loadConfig(): Promise<void> {
    try {
      const rows = await this.ctx.database.get("sync_config", {});
      this.configCache = new Map(rows.map((row) => [row.key, row.value]));
    } catch (error) {
      logger.warn(`读取同步配置失败：${getErrorMessage(error)}`);
    }
  }

  getConfig(key: string, fallback = ""): string {
    return this.configCache.get(key) ?? fallback;
  }

  async setConfig(key: string, value: string): Promise<void> {
    this.configCache.set(key, value);
    await this.ctx.database.upsert("sync_config", [{ key, value }]);
  }

  /** recentchanges 的查询起点（毫秒）；从未跑过返回 undefined */
  getRecentChangesCursor(): number | undefined {
    const raw = this.configCache.get(SYNC_CONFIG_KEYS.recentChangesCursor);
    if (!raw) return undefined;
    const time = Date.parse(raw);
    return Number.isFinite(time) ? time : undefined;
  }

  async setRecentChangesCursor(time: number | string): Promise<void> {
    const iso = typeof time === "string" ? time : new Date(time).toISOString();
    await this.setConfig(SYNC_CONFIG_KEYS.recentChangesCursor, iso);
  }

  getLastReconcileAt(): number | undefined {
    const raw = this.configCache.get(SYNC_CONFIG_KEYS.lastReconcileAt);
    if (!raw) return undefined;
    const time = Date.parse(raw);
    return Number.isFinite(time) ? time : undefined;
  }

  async setLastReconcileAt(time: number | string = Date.now()): Promise<void> {
    const iso = typeof time === "string" ? time : new Date(time).toISOString();
    await this.setConfig(SYNC_CONFIG_KEYS.lastReconcileAt, iso);
  }

  // ------------------------------------------------------------ 最近更改

  /** 批量写入变更记录，按 id（rcid）去重，返回真正新插入的记录 */
  async saveChanges(records: ChangeItem[]): Promise<ChangeItem[]> {
    if (records.length === 0) return [];

    const unique = new Map<string, ChangeItem>();
    for (const record of records) {
      if (!record.id || unique.has(record.id)) continue;
      unique.set(record.id, record);
    }

    const fresh: ChangeItem[] = [];
    const ids = [...unique.keys()];
    for (let i = 0; i < ids.length; i += WRITE_CHUNK) {
      const chunk = ids.slice(i, i + WRITE_CHUNK);
      const existing = await this.ctx.database.get(
        "sync_logs",
        { id: { $in: chunk } },
        ["id"],
      );
      const seen = new Set(existing.map((row) => row.id));
      const freshIds = chunk.filter((id) => !seen.has(id));
      if (freshIds.length === 0) continue;

      const rows = freshIds.map((id) => {
        const record = unique.get(id)!;
        return {
          id,
          title: record.title,
          user: record.user || "未知",
          timestamp: record.timestamp,
          comment: record.comment || "",
          sizeDiff: record.sizeDiff || 0,
          diffHtml: "",
          revid: record.revid || "",
          parentid: record.parentid || "",
          ns: record.ns ?? 0,
        };
      });
      await this.ctx.database.upsert("sync_logs", rows);
      fresh.push(...freshIds.map((id) => unique.get(id)!));
    }

    this.writtenSinceTrim += fresh.length;
    return fresh;
  }

  async listChanges(query: SyncLogQuery = {}): Promise<SyncLogPage> {
    const limit = Math.max(1, Math.min(query.limit ?? 50, 200));
    const offset = Math.max(0, query.offset ?? 0);
    const keyword = (query.keyword ?? "").trim().toLowerCase();

    const totalAll = (await this.ctx.database.get("sync_logs", {}, ["id"])).length;

    if (keyword) {
      const rows = await this.ctx.database.get("sync_logs", {}, [...LIST_FIELDS]);
      const matched = rows
        .filter(
          (row) =>
            row.title.toLowerCase().includes(keyword) ||
            row.user.toLowerCase().includes(keyword) ||
            row.comment.toLowerCase().includes(keyword),
        )
        .sort((a, b) => b.timestamp.localeCompare(a.timestamp));
      return {
        entries: matched.slice(offset, offset + limit),
        total: matched.length,
        totalAll,
      };
    }

    const entries = await this.ctx.database.get("sync_logs", {}, {
      fields: [...LIST_FIELDS],
      sort: { timestamp: "desc" },
      limit,
      offset,
    });
    return { entries, total: totalAll, totalAll };
  }

  async getChange(id: string): Promise<SyncLogRow | undefined> {
    const rows = await this.ctx.database.get("sync_logs", { id });
    return rows[0];
  }

  async saveDiffHtml(id: string, html: string): Promise<void> {
    await this.ctx.database.set("sync_logs", { id }, { diffHtml: html });
  }

  async clearChanges(): Promise<number> {
    const result = await this.ctx.database.remove("sync_logs", {});
    this.writtenSinceTrim = 0;
    return result?.removed ?? 0;
  }

  async trimChanges(max: number): Promise<number> {
    if (this.writtenSinceTrim < TRIM_EVERY) return 0;
    this.writtenSinceTrim = 0;

    const limit = Number.isFinite(max) ? Math.max(200, Math.floor(max)) : 5000;
    const rows = await this.ctx.database.get("sync_logs", {}, ["id", "timestamp"]);
    const overflow = rows.length - limit;
    if (overflow <= 0) return 0;

    rows.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
    const ids = rows.slice(0, overflow).map((row) => row.id);
    for (let i = 0; i < ids.length; i += WRITE_CHUNK) {
      await this.ctx.database.remove("sync_logs", {
        id: { $in: ids.slice(i, i + WRITE_CHUNK) },
      });
    }
    logger.debug(`[数据库] 已清理 ${ids.length} 条过期更改记录`);
    return ids.length;
  }

  // ------------------------------------------------------------ 本地快照

  static snapshotIdOf(type: SnapshotType, title: string): string {
    return `${type}:${title}`;
  }

  async countSnapshots(): Promise<number> {
    if (this.snapshotCount !== undefined) return this.snapshotCount;
    const rows = await this.ctx.database.get("sync_snapshot", {}, ["snapshotId"]);
    this.snapshotCount = rows.length;
    return this.snapshotCount;
  }

  /** 快照是否为空：为空说明需要跑一次首次基线（Baseline） */
  async isSnapshotEmpty(): Promise<boolean> {
    const rows = await this.ctx.database.get("sync_snapshot", {}, {
      fields: ["snapshotId"],
      limit: 1,
    });
    return rows.length === 0;
  }

  async getSnapshot(snapshotId: string): Promise<SyncSnapshotRow | undefined> {
    const rows = await this.ctx.database.get("sync_snapshot", { snapshotId });
    return rows[0];
  }

  /** 批量取快照（最近更改列表关联状态用） */
  async getSnapshots(snapshotIds: string[]): Promise<Map<string, SyncSnapshotRow>> {
    const unique = [...new Set(snapshotIds.filter(Boolean))];
    const result = new Map<string, SyncSnapshotRow>();
    for (let i = 0; i < unique.length; i += WRITE_CHUNK) {
      const chunk = unique.slice(i, i + WRITE_CHUNK);
      const rows = await this.ctx.database.get("sync_snapshot", {
        snapshotId: { $in: chunk },
      });
      for (const row of rows) result.set(row.snapshotId, row);
    }
    return result;
  }

  async snapshotStats(): Promise<{
    total: number;
    synced: number;
    pending: number;
    error: number;
  }> {
    const rows = await this.ctx.database.get("sync_snapshot", {}, [
      "snapshotId",
      "sync_status",
    ]);
    const stats = { total: rows.length, synced: 0, pending: 0, error: 0 };
    for (const row of rows) {
      if (row.sync_status === "pending") stats.pending++;
      else if (row.sync_status === "error") stats.error++;
      else stats.synced++;
    }
    this.snapshotCount = stats.total;
    return stats;
  }

  async upsertSnapshots(rows: SyncSnapshotRow[]): Promise<void> {
    if (rows.length === 0) return;
    for (let i = 0; i < rows.length; i += WRITE_CHUNK) {
      await this.ctx.database.upsert(
        "sync_snapshot",
        rows.slice(i, i + WRITE_CHUNK),
      );
    }
    this.snapshotCount = undefined;
  }

  async patchSnapshot(
    snapshotId: string,
    patch: Partial<Omit<SyncSnapshotRow, "snapshotId">>,
  ): Promise<void> {
    await this.ctx.database.set(
      "sync_snapshot",
      { snapshotId },
      { ...patch, updatedAt: patch.updatedAt ?? Date.now() },
    );
    this.snapshotCount = undefined;
  }

  async deleteSnapshot(snapshotId: string): Promise<void> {
    await this.ctx.database.remove("sync_snapshot", { snapshotId });
    this.snapshotCount = undefined;
  }

  /** 页面改名 / 删除时按标题清理（type 缺省表示三种类型都清） */
  async deleteSnapshotsByTitle(
    type: SnapshotType | undefined,
    title: string,
  ): Promise<number> {
    const result = await this.ctx.database.remove(
      "sync_snapshot",
      type ? { type, title } : { title },
    );
    this.snapshotCount = undefined;
    return result?.removed ?? 0;
  }

  /**
   * 待同步队列：按 `page → image` 的顺序各取上限。
   *
   * 模块（命名空间 828）**不参与自动同步**，只能手动同步，
   * 因此这里不返回 `module`，避免自动向 BWiki 灌模块。
   */
  async listPendingSnapshots(limits: {
    page: number;
    image: number;
  }): Promise<SyncSnapshotRow[]> {
    const order: SnapshotType[] = ["page", "image"];
    const result: SyncSnapshotRow[] = [];
    for (const type of order) {
      const limit = Math.max(0, limits[type] ?? 0);
      if (limit === 0) continue;
      const rows = await this.ctx.database.get(
        "sync_snapshot",
        { type, sync_status: "pending" },
        { limit },
      );
      result.push(...rows);
    }
    return result;
  }

  /** 模块改为「只手动」后，清掉自动对账年代留下的模块快照 */
  async purgeModuleSnapshots(): Promise<number> {
    const result = await this.ctx.database.remove("sync_snapshot", {
      type: "module",
    });
    this.snapshotCount = undefined;
    return result?.removed ?? 0;
  }

  /**
   * 控制台明细抽屉：按状态 / 类型 / 关键词分页查询。
   *
   * 关键词走内存过滤（条数上限是整站页面量级，一次取回几百 KB 可接受），
   * 不依赖具体驱动的正则 / LIKE 语法。
   */
  async listSnapshots(query: SnapshotListQuery = {}): Promise<SnapshotListPage> {
    const limit = Math.max(1, Math.min(query.limit ?? 50, 200));
    const offset = Math.max(0, query.offset ?? 0);
    const filter: Record<string, unknown> = {};
    if (query.status) filter.sync_status = query.status;
    if (query.type) filter.type = query.type;

    const ids = await this.ctx.database.get("sync_snapshot", filter, ["snapshotId"]);
    const total = ids.length;
    const keyword = (query.keyword ?? "").trim().toLowerCase();

    if (keyword) {
      const rows = await this.ctx.database.get("sync_snapshot", filter);
      const matched = rows
        .filter((row) => row.title.toLowerCase().includes(keyword))
        .sort((a, b) => b.updatedAt - a.updatedAt);
      return { entries: matched.slice(offset, offset + limit), total: matched.length };
    }

    const entries = await this.ctx.database.get("sync_snapshot", filter, {
      sort: { updatedAt: "desc" },
      limit,
      offset,
    });
    return { entries, total };
  }

  /** 控制台点击「重试」：重置熔断标记，重新排队 */
  async retrySnapshot(snapshotId: string): Promise<boolean> {
    const row = await this.getSnapshot(snapshotId);
    if (!row) return false;
    await this.patchSnapshot(snapshotId, {
      retry_count: 0,
      sync_status: "pending",
    });
    return true;
  }

  async resetAllErrorSnapshots(): Promise<number> {
    const rows = await this.ctx.database.get("sync_snapshot", {
      sync_status: "error",
    });
    for (const row of rows) {
      await this.patchSnapshot(row.snapshotId, {
        retry_count: 0,
        sync_status: "pending",
      });
    }
    return rows.length;
  }

  // ------------------------------------------------------------ 忽略规则

  async listIgnoreRules(type?: IgnoreType): Promise<StoredIgnoreRule[]> {
    const rows = await this.ctx.database.get(
      "sync_ignore",
      type ? { type } : {},
      { sort: { createdAt: "desc" } },
    );
    return rows.map(toStoredRule);
  }

  async findIgnoreRule(
    type: IgnoreType,
    name: string,
  ): Promise<StoredIgnoreRule | undefined> {
    const normalized = normalizeIgnoreName(type, name);
    if (!normalized) return undefined;
    const rows = await this.ctx.database.get("sync_ignore", { type, normalized });
    return rows[0] ? toStoredRule(rows[0]) : undefined;
  }

  async insertIgnoreRule(rule: IgnoreRule): Promise<StoredIgnoreRule> {
    const name = rule.name.trim();
    const normalized = normalizeIgnoreName(rule.type, name);
    const createdAt = Date.now();
    const created = await this.ctx.database.create("sync_ignore", {
      type: rule.type,
      name,
      normalized,
      reason: (rule.reason ?? "").trim(),
      createdAt,
    });

    if (created?.id) return toStoredRule(created);

    const stored = await this.findIgnoreRule(rule.type, name);
    if (!stored) throw new Error(`忽略规则写入后读取失败：${rule.type}/${name}`);
    return stored;
  }

  async deleteIgnoreRule(type: IgnoreType, name: string): Promise<number> {
    const normalized = normalizeIgnoreName(type, name);
    if (!normalized) return 0;
    const result = await this.ctx.database.remove("sync_ignore", {
      type,
      normalized,
    });
    return result?.removed ?? 0;
  }

  async addIgnoreRule(input: {
    type: string;
    name: string;
    reason?: string;
  }): Promise<StoredIgnoreRule> {
    const type = parseIgnoreType(input.type);
    const name = requireIgnoreName(type, input.name);
    const existing = await this.findIgnoreRule(type, name);
    if (existing) throw new DuplicateIgnoreRuleError(existing);

    return this.insertIgnoreRule({
      type,
      name,
      reason: (input.reason ?? "").trim(),
    });
  }

  async removeIgnoreRule(input: {
    type: string;
    name: string;
  }): Promise<string> {
    const type = parseIgnoreType(input.type);
    const name = requireIgnoreName(type, input.name);
    const removed = await this.deleteIgnoreRule(type, name);
    if (removed === 0) throw new IgnoreRuleNotFoundError(type, name);
    return `已移除忽略规则 ${type}/${name}`;
  }

  /** 内置规则只在版本变化时补种一次 */
  async seedIgnoreDefaults(
    version: string = IGNORE_SEED_VERSION,
    rules: readonly IgnoreRule[] = DEFAULT_IGNORE_RULES,
  ): Promise<number> {
    const rows = await this.ctx.database.get("sync_config", {
      key: SYNC_CONFIG_KEYS.ignoreSeedVersion,
    });
    if (rows[0]?.value === version) return 0;

    let inserted = 0;
    for (const rule of rules) {
      if (await this.findIgnoreRule(rule.type, rule.name)) continue;
      await this.insertIgnoreRule(rule);
      inserted += 1;
    }

    await this.ctx.database.upsert("sync_config", [
      { key: SYNC_CONFIG_KEYS.ignoreSeedVersion, value: version },
    ]);
    return inserted;
  }

  async loadIgnoreRuleSet(): Promise<IgnoreRuleSet> {
    try {
      return new IgnoreRuleSet(await this.listIgnoreRules());
    } catch (error) {
      logger.warn(
        `读取忽略规则失败，本轮不应用动态规则：${getErrorMessage(error)}`,
      );
      return new IgnoreRuleSet();
    }
  }

  // ------------------------------------------------------------ 运行记录

  static createRunId(taskId: string, at = Date.now()): string {
    return `${taskId}-${at.toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  }

  async beginRun(taskId: string, trigger: string): Promise<string> {
    const id = DatabaseService.createRunId(taskId);
    await this.ctx.database.create("sync_runs", {
      id,
      taskId,
      trigger,
      state: "running",
      startedAt: Date.now(),
      finishedAt: 0,
      message: "",
      total: 0,
      synced: 0,
      skipped: 0,
      failed: 0,
    });
    return id;
  }

  async finishRun(runId: string, patch: SyncRunFinish): Promise<void> {
    await this.ctx.database.set(
      "sync_runs",
      { id: runId },
      {
        state: patch.state,
        message: patch.message,
        finishedAt: Date.now(),
        total: patch.total ?? 0,
        synced: patch.synced ?? 0,
        skipped: patch.skipped ?? 0,
        failed: patch.failed ?? 0,
      },
    );
  }

  async appendRunLogs(runId: string, logs: SyncRunLogDraft[]): Promise<void> {
    if (logs.length === 0) return;
    const rows = logs.map((log) => ({
      id: `${runId}#${pad(log.seq)}`,
      runId,
      level: log.level,
      message: log.message,
      at: log.at,
    }));
    for (let i = 0; i < rows.length; i += 100) {
      await this.ctx.database.upsert("sync_run_logs", rows.slice(i, i + 100));
    }
  }

  async appendRunItems(runId: string, items: SyncRunItemDraft[]): Promise<void> {
    if (items.length === 0) return;
    const rows = items.map((item) => ({
      id: `${runId}#${pad(item.seq)}`,
      runId,
      title: item.title,
      action: item.action,
      reason: item.reason,
      at: item.at,
    }));
    for (let i = 0; i < rows.length; i += 100) {
      await this.ctx.database.upsert("sync_run_items", rows.slice(i, i + 100));
    }
  }

  async latestRun(taskId?: string): Promise<SyncRunRow | undefined> {
    const rows = await this.ctx.database.get(
      "sync_runs",
      taskId ? { taskId } : {},
      { sort: { startedAt: "desc" }, limit: 1 },
    );
    return rows[0];
  }

  async getRun(runId: string): Promise<SyncRunRow | undefined> {
    const rows = await this.ctx.database.get("sync_runs", { id: runId });
    return rows[0];
  }

  async listRuns(taskId?: string, limit = 20): Promise<SyncRunRow[]> {
    return this.ctx.database.get(
      "sync_runs",
      taskId ? { taskId } : {},
      { sort: { startedAt: "desc" }, limit },
    );
  }

  async listRunItems(runId: string, limit = 2000): Promise<SyncRunItemRow[]> {
    return this.ctx.database.get(
      "sync_run_items",
      { runId },
      { sort: { id: "asc" }, limit },
    );
  }

  async listRunLogs(runId: string, limit = 2000): Promise<SyncRunLogRow[]> {
    return this.ctx.database.get(
      "sync_run_logs",
      { runId },
      { sort: { id: "asc" }, limit },
    );
  }

  async trimRunLogs(runId: string, keep: number): Promise<number> {
    const limit = Math.max(1, Math.floor(keep));
    const rows = await this.ctx.database.get("sync_run_logs", { runId }, ["id"]);
    const overflow = rows.length - limit;
    if (overflow <= 0) return 0;

    const ids = rows.map((row) => row.id).sort().slice(0, overflow);
    for (let i = 0; i < ids.length; i += 100) {
      await this.ctx.database.remove("sync_run_logs", {
        id: { $in: ids.slice(i, i + 100) },
      });
    }
    return ids.length;
  }

  async trimRuns(keep: number): Promise<number> {
    const limit = Math.max(1, Math.floor(keep));
    const runs = await this.ctx.database.get("sync_runs", {}, ["id", "startedAt"]);
    const overflow = runs.length - limit;
    if (overflow <= 0) return 0;

    const stale = runs
      .sort((a, b) => b.startedAt - a.startedAt)
      .slice(limit)
      .map((run) => run.id);

    for (const runId of stale) {
      await this.ctx.database.remove("sync_run_logs", { runId });
      await this.ctx.database.remove("sync_run_items", { runId });
      await this.ctx.database.remove("sync_runs", { id: runId });
    }
    return stale.length;
  }

  /** 进程重启后，上次遗留的 running 记录不可能再结束，标记为 stopped */
  async closeDanglingRuns(): Promise<void> {
    try {
      const result = await this.ctx.database.set(
        "sync_runs",
        { state: "running" },
        {
          state: "stopped",
          message: "进程重启，任务已中断",
          finishedAt: Date.now(),
        },
      );
      const affected = (result as { matched?: number } | undefined)?.matched;
      if (affected) {
        logger.info(`[同步任务] 已把 ${affected} 条中断的运行记录标记为 stopped`);
      }
    } catch (error) {
      logger.debug(`清理中断运行记录失败：${getErrorMessage(error)}`);
    }
  }
}

function toStoredRule(row: SyncIgnoreRow): StoredIgnoreRule {
  return {
    id: row.id,
    type: row.type as IgnoreType,
    name: row.name,
    reason: row.reason ?? "",
    createdAt: row.createdAt,
  };
}

function pad(seq: number): string {
  return String(seq).padStart(7, "0");
}
