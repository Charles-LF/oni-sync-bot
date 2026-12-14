import type { Context } from "koishi";
import type {
  ChangeItem,
  SyncLogPage,
  SyncLogQuery,
  SyncLogRow,
} from "../DatabaseService";
import { logger } from "../../utils/tools";
import { WRITE_CHUNK } from "./shared";

/** 写满这么多条才做一次裁剪 */
const TRIM_EVERY = 200;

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
 * 最近更改记录（sync_logs）的读写与裁剪。
 */
export class ChangesRepository {
  private writtenSinceTrim = 0;

  constructor(private readonly ctx: Context) {}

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
}
