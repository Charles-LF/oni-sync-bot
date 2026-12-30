import { Context } from "koishi";
import { registerSyncModels } from "./models";
import { FeedbackRepository } from "./feedback";
import { SnapshotRepository } from "./snapshots";
import { RunRepository, createRunId as makeRunId } from "./runs";
import { IgnoreRepository } from "./ignore";
import { StatsRepository } from "./stats";
import { ChangesRepository } from "./changes";
import { SYNC_CONFIG_KEYS, WRITE_CHUNK } from "./shared";
import { getErrorMessage, logger, generatePinyinInfo } from "../../utils/tools";
import { formatWikiTime } from "../../utils/format";
import { withRetry } from "../../utils/async";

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
/**
 * 快照类型：页面 / 图片自动同步；模块与模板只检测变更、由人工同步。
 */
export type SnapshotType = "page" | "image" | "module" | "template";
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

/** 工单 / 评论附带图片（文件存磁盘 feedback-images，这里只存元数据） */
export interface FeedbackImage {
  /** 磁盘文件名（随机生成，也是 /feedback/image/:file 的路径） */
  file: string;
  width?: number;
  height?: number;
}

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
  /** 随工单提交的图片 */
  images?: FeedbackImage[];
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
  /** 评论附带的图片 */
  images?: FeedbackImage[];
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
export { SYNC_CONFIG_KEYS } from "./shared";



/**
 * 数据访问层：表结构 + 所有 CRUD。
 *
 * 不包含任何同步编排、消息发送或命令解析；上层拿到的是干净的数据方法。
 * 表结构在构造时注册（测试环境没有 `ctx.model` 时会自动跳过）。
 */
export class DatabaseService {
  private configCache = new Map<string, string>();
  /** 反馈工单领域（工单 + 讨论区），实现在 ./feedback.ts */
  private readonly feedbackRepo: FeedbackRepository;
  /** 同步快照领域，实现在 ./snapshots.ts */
  private readonly snapshotsRepo: SnapshotRepository;
  /** 运行记录领域，实现在 ./runs.ts */
  private readonly runsRepo: RunRepository;
  /** 忽略规则领域，实现在 ./ignore.ts */
  private readonly ignoreRepo: IgnoreRepository;
  /** 查询日志 / 排行榜领域，实现在 ./stats.ts */
  private readonly statsRepo: StatsRepository;
  /** 最近更改记录领域，实现在 ./changes.ts */
  private readonly changesRepo: ChangesRepository;

  constructor(private readonly ctx: Context) {
    registerSyncModels(ctx);
    this.feedbackRepo = new FeedbackRepository(ctx);
    this.snapshotsRepo = new SnapshotRepository(ctx);
    this.runsRepo = new RunRepository(ctx);
    this.ignoreRepo = new IgnoreRepository(ctx);
    this.statsRepo = new StatsRepository(ctx);
    this.changesRepo = new ChangesRepository(ctx);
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
  logQuery(...args: Parameters<StatsRepository["logQuery"]>) {
    return this.statsRepo.logQuery(...args);
  }

  trimQueryLogs(...args: Parameters<StatsRepository["trimQueryLogs"]>) {
    return this.statsRepo.trimQueryLogs(...args);
  }

  keywordRank(...args: Parameters<StatsRepository["keywordRank"]>) {
    return this.statsRepo.keywordRank(...args);
  }

  editorRank(...args: Parameters<StatsRepository["editorRank"]>) {
    return this.statsRepo.editorRank(...args);
  }

  countQueryLogs(...args: Parameters<StatsRepository["countQueryLogs"]>) {
    return this.statsRepo.countQueryLogs(...args);
  }

  // ------------------------------------------------------------ 反馈工单（转发给 FeedbackRepository）

  createFeedback(...args: Parameters<FeedbackRepository["createFeedback"]>) {
    return this.feedbackRepo.createFeedback(...args);
  }

  getFeedback(...args: Parameters<FeedbackRepository["getFeedback"]>) {
    return this.feedbackRepo.getFeedback(...args);
  }

  latestFeedbackOf(...args: Parameters<FeedbackRepository["latestFeedbackOf"]>) {
    return this.feedbackRepo.latestFeedbackOf(...args);
  }

  listFeedbacks(...args: Parameters<FeedbackRepository["listFeedbacks"]>) {
    return this.feedbackRepo.listFeedbacks(...args);
  }

  listOpenFeedbacks(...args: Parameters<FeedbackRepository["listOpenFeedbacks"]>) {
    return this.feedbackRepo.listOpenFeedbacks(...args);
  }

  listOpenFeedbacksPage(
    ...args: Parameters<FeedbackRepository["listOpenFeedbacksPage"]>
  ) {
    return this.feedbackRepo.listOpenFeedbacksPage(...args);
  }

  feedbackDigest(...args: Parameters<FeedbackRepository["feedbackDigest"]>) {
    return this.feedbackRepo.feedbackDigest(...args);
  }

  listFeedbackComments(...args: Parameters<FeedbackRepository["listFeedbackComments"]>) {
    return this.feedbackRepo.listFeedbackComments(...args);
  }

  addFeedbackComment(...args: Parameters<FeedbackRepository["addFeedbackComment"]>) {
    return this.feedbackRepo.addFeedbackComment(...args);
  }

  replyFeedback(...args: Parameters<FeedbackRepository["replyFeedback"]>) {
    return this.feedbackRepo.replyFeedback(...args);
  }

  closeFeedback(...args: Parameters<FeedbackRepository["closeFeedback"]>) {
    return this.feedbackRepo.closeFeedback(...args);
  }

  purgeClosedFeedbacks(
    ...args: Parameters<FeedbackRepository["purgeClosedFeedbacks"]>
  ) {
    return this.feedbackRepo.purgeClosedFeedbacks(...args);
  }

  listFeedbackImageFiles(
    ...args: Parameters<FeedbackRepository["listFeedbackImageFiles"]>
  ) {
    return this.feedbackRepo.listFeedbackImageFiles(...args);
  }

  // ------------------------------------------------------------ 页面索引（续）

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
  saveChanges(...args: Parameters<ChangesRepository["saveChanges"]>) {
    return this.changesRepo.saveChanges(...args);
  }

  listChanges(...args: Parameters<ChangesRepository["listChanges"]>) {
    return this.changesRepo.listChanges(...args);
  }

  getChange(...args: Parameters<ChangesRepository["getChange"]>) {
    return this.changesRepo.getChange(...args);
  }

  saveDiffHtml(...args: Parameters<ChangesRepository["saveDiffHtml"]>) {
    return this.changesRepo.saveDiffHtml(...args);
  }

  trimChanges(...args: Parameters<ChangesRepository["trimChanges"]>) {
    return this.changesRepo.trimChanges(...args);
  }

  // ------------------------------------------------------------ 本地快照

  static snapshotIdOf(type: SnapshotType, title: string): string {
    return `${type}:${title}`;
  }

  /** 快照是否为空：为空说明需要跑一次首次基线（Baseline） */
  isSnapshotEmpty(...args: Parameters<SnapshotRepository["isSnapshotEmpty"]>) {
    return this.snapshotsRepo.isSnapshotEmpty(...args);
  }

  getSnapshot(...args: Parameters<SnapshotRepository["getSnapshot"]>) {
    return this.snapshotsRepo.getSnapshot(...args);
  }

  getSnapshots(...args: Parameters<SnapshotRepository["getSnapshots"]>) {
    return this.snapshotsRepo.getSnapshots(...args);
  }

  listSnapshotsByType(...args: Parameters<SnapshotRepository["listSnapshotsByType"]>) {
    return this.snapshotsRepo.listSnapshotsByType(...args);
  }

  snapshotStats(...args: Parameters<SnapshotRepository["snapshotStats"]>) {
    return this.snapshotsRepo.snapshotStats(...args);
  }

  upsertSnapshots(...args: Parameters<SnapshotRepository["upsertSnapshots"]>) {
    return this.snapshotsRepo.upsertSnapshots(...args);
  }

  patchSnapshot(...args: Parameters<SnapshotRepository["patchSnapshot"]>) {
    return this.snapshotsRepo.patchSnapshot(...args);
  }

  deleteSnapshotsByTitle(...args: Parameters<SnapshotRepository["deleteSnapshotsByTitle"]>) {
    return this.snapshotsRepo.deleteSnapshotsByTitle(...args);
  }

  listPendingSnapshots(...args: Parameters<SnapshotRepository["listPendingSnapshots"]>) {
    return this.snapshotsRepo.listPendingSnapshots(...args);
  }

  purgeModuleSnapshots(...args: Parameters<SnapshotRepository["purgeModuleSnapshots"]>) {
    return this.snapshotsRepo.purgeModuleSnapshots(...args);
  }

  listSnapshots(...args: Parameters<SnapshotRepository["listSnapshots"]>) {
    return this.snapshotsRepo.listSnapshots(...args);
  }

  retrySnapshot(...args: Parameters<SnapshotRepository["retrySnapshot"]>) {
    return this.snapshotsRepo.retrySnapshot(...args);
  }

  resetAllErrorSnapshots(...args: Parameters<SnapshotRepository["resetAllErrorSnapshots"]>) {
    return this.snapshotsRepo.resetAllErrorSnapshots(...args);
  }

  // ------------------------------------------------------------ 忽略规则

  listIgnoreRules(...args: Parameters<IgnoreRepository["listIgnoreRules"]>) {
    return this.ignoreRepo.listIgnoreRules(...args);
  }

  findIgnoreRule(...args: Parameters<IgnoreRepository["findIgnoreRule"]>) {
    return this.ignoreRepo.findIgnoreRule(...args);
  }

  insertIgnoreRule(...args: Parameters<IgnoreRepository["insertIgnoreRule"]>) {
    return this.ignoreRepo.insertIgnoreRule(...args);
  }

  deleteIgnoreRule(...args: Parameters<IgnoreRepository["deleteIgnoreRule"]>) {
    return this.ignoreRepo.deleteIgnoreRule(...args);
  }

  addIgnoreRule(...args: Parameters<IgnoreRepository["addIgnoreRule"]>) {
    return this.ignoreRepo.addIgnoreRule(...args);
  }

  removeIgnoreRule(...args: Parameters<IgnoreRepository["removeIgnoreRule"]>) {
    return this.ignoreRepo.removeIgnoreRule(...args);
  }

  seedIgnoreDefaults(...args: Parameters<IgnoreRepository["seedIgnoreDefaults"]>) {
    return this.ignoreRepo.seedIgnoreDefaults(...args);
  }

  loadIgnoreRuleSet(...args: Parameters<IgnoreRepository["loadIgnoreRuleSet"]>) {
    return this.ignoreRepo.loadIgnoreRuleSet(...args);
  }

  // ------------------------------------------------------------ 运行记录

  static createRunId(taskId: string, at = Date.now()): string {
    return makeRunId(taskId, at);
  }

  beginRun(...args: Parameters<RunRepository["beginRun"]>) {
    return this.runsRepo.beginRun(...args);
  }

  finishRun(...args: Parameters<RunRepository["finishRun"]>) {
    return this.runsRepo.finishRun(...args);
  }

  appendRunLogs(...args: Parameters<RunRepository["appendRunLogs"]>) {
    return this.runsRepo.appendRunLogs(...args);
  }

  appendRunItems(...args: Parameters<RunRepository["appendRunItems"]>) {
    return this.runsRepo.appendRunItems(...args);
  }

  latestRun(...args: Parameters<RunRepository["latestRun"]>) {
    return this.runsRepo.latestRun(...args);
  }

  getRun(...args: Parameters<RunRepository["getRun"]>) {
    return this.runsRepo.getRun(...args);
  }

  listRunItems(...args: Parameters<RunRepository["listRunItems"]>) {
    return this.runsRepo.listRunItems(...args);
  }

  listRunLogs(...args: Parameters<RunRepository["listRunLogs"]>) {
    return this.runsRepo.listRunLogs(...args);
  }

  trimRunLogs(...args: Parameters<RunRepository["trimRunLogs"]>) {
    return this.runsRepo.trimRunLogs(...args);
  }

  trimRuns(...args: Parameters<RunRepository["trimRuns"]>) {
    return this.runsRepo.trimRuns(...args);
  }

  closeDanglingRuns(...args: Parameters<RunRepository["closeDanglingRuns"]>) {
    return this.runsRepo.closeDanglingRuns(...args);
  }


}


