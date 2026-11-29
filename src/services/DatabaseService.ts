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
  /** recentchanges 的 type：edit / new */
  type: "edit" | "new";
  pageid?: number;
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

export interface SyncImageFingerprint {
  title: string;
  timestamp: string;
  sha1: string;
  synced_at: number;
}

export interface SyncIgnoreRow {
  id: number;
  type: string;
  name: string;
  normalized: string;
  reason: string;
  createdAt: number;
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
    sync_images: SyncImageFingerprint;
    sync_ignore: SyncIgnoreRow;
    sync_runs: SyncRunRow;
    sync_run_items: SyncRunItemRow;
    sync_run_logs: SyncRunLogRow;
  }
}

/** `sync_config` 里用到的键集中在此 */
export const SYNC_CONFIG_KEYS = {
  lastSyncTime: "last_sync_time",
  lastResultPrefix: "last_result:",
  ignoreSeedVersion: "ignore_seed_version",
} as const;

/** 一次批量的插入上限 */
const WRITE_CHUNK = 200;
/** 写满这么多条才做一次裁剪 */
const TRIM_EVERY = 200;
const LIST_FIELDS = ["id", "title", "user", "timestamp", "comment", "sizeDiff"] as const;

/**
 * 数据访问层：表结构 + 所有 CRUD。
 *
 * 不包含任何同步编排、消息发送或命令解析；上层拿到的是干净的数据方法。
 * 表结构在构造时注册（测试环境没有 `ctx.model` 时会自动跳过）。
 */
export class DatabaseService {
  private configCache = new Map<string, string>();
  private imageCount?: number;
  private writtenSinceTrim = 0;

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
      "sync_images",
      { title: "string", timestamp: "string", sha1: "string", synced_at: "integer" },
      { primary: "title" },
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

  // ------------------------------------------------------------ 配置 / 水位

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

  getLastSyncTime(): number | undefined {
    const raw = this.configCache.get(SYNC_CONFIG_KEYS.lastSyncTime);
    if (!raw) return undefined;
    const time = Date.parse(raw);
    return Number.isFinite(time) ? time : undefined;
  }

  async setLastSyncTime(time: number | string): Promise<void> {
    const iso = typeof time === "string" ? time : new Date(time).toISOString();
    await this.setConfig(SYNC_CONFIG_KEYS.lastSyncTime, iso);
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

  async getNewestChangeTime(): Promise<number | undefined> {
    const rows = await this.ctx.database.get("sync_logs", {}, {
      fields: ["timestamp"],
      sort: { timestamp: "desc" },
      limit: 1,
    });
    const raw = rows[0]?.timestamp;
    if (!raw) return undefined;
    const time = Date.parse(raw);
    return Number.isFinite(time) ? time : undefined;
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

  // ------------------------------------------------------------ 图片指纹

  async countImages(): Promise<number> {
    if (this.imageCount !== undefined) return this.imageCount;
    const rows = await this.ctx.database.get("sync_images", {}, ["title"]);
    this.imageCount = rows.length;
    return this.imageCount;
  }

  async loadImageIndex(): Promise<Map<string, SyncImageFingerprint>> {
    const rows = await this.ctx.database.get("sync_images", {});
    this.imageCount = rows.length;
    return new Map(rows.map((row) => [row.title, row]));
  }

  async upsertImages(rows: SyncImageFingerprint[]): Promise<void> {
    if (rows.length === 0) return;
    for (let i = 0; i < rows.length; i += WRITE_CHUNK) {
      await this.ctx.database.upsert("sync_images", rows.slice(i, i + WRITE_CHUNK));
    }
    this.imageCount = undefined;
  }

  invalidateImageCount(): void {
    this.imageCount = undefined;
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
