import type { Context } from "koishi";
import type {
  SnapshotListPage,
  SnapshotListQuery,
  SnapshotType,
  SyncSnapshotRow,
} from "../DatabaseService";
import { WRITE_CHUNK } from "./shared";

/**
 * 同步快照的数据访问：页面 / 图片 / 模块 / 模板的「已同步版本」与重试状态。
 *
 * 从 DatabaseService 拆出，避免通用 CRUD 文件继续膨胀；对外仍由
 * DatabaseService 同名方法转发。
 */
export class SnapshotRepository {
  constructor(private readonly ctx: Context) {}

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

  /** 按类型列出全部快照（模块检测用：需要和源站全量做差集） */
  async listSnapshotsByType(type: SnapshotType): Promise<SyncSnapshotRow[]> {
    return this.ctx.database.get("sync_snapshot", { type });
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
    const order: Array<keyof typeof limits> = ["page", "image"];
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
}
