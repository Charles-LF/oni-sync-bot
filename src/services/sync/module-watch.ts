import { getErrorMessage, logger } from "../../utils/tools";
import {
  DatabaseService,
  SYNC_CONFIG_KEYS,
  type SyncSnapshotRow,
} from "../DatabaseService";
import type { WikiService } from "../WikiService";

/** MediaWiki 的 Module 命名空间 */
const MODULE_NAMESPACE = 828;
/** 每次向源站查询的标题数 */
const META_BATCH = 50;
/** `type:title` 前缀长度，用于从 snapshotId 还原标题 */
const SNAPSHOT_PREFIX = "module:";

export interface ModuleCandidate {
  /** 源站当前版本（revid）；空串表示已删除 / 未知 */
  revid: string;
  user?: string;
  comment?: string;
  timestamp?: string;
  deleted?: boolean;
}

export interface ModuleChange {
  title: string;
  /** 源站当前版本；空串表示源站已删除 */
  version: string;
  /** 上一次确认过的版本 */
  previous?: string;
  user?: string;
  comment?: string;
  timestamp?: string;
  kind: "edit" | "deleted";
}

export type ModuleChangeReporter = (
  changes: ModuleChange[],
) => void | Promise<void>;

export interface ModuleTicketState {
  ticketId?: number;
  /** 该工单已经列过的模块：标题 → 版本 */
  reported: Record<string, string>;
}

/**
 * 模块变更检测。
 *
 * 与页面不同，模块**永远不自动写目标站**：这里只做两件事——
 *
 * 1. 维护本地基线（`sync_snapshot` 里 `type=module` 的 `last_synced_version`）；
 * 2. 基线完成后比对源站版本，把差异交给上层生成工单。
 *
 * 因为源站与 bwiki 的内容本来就不保证一致，这里完全不读目标站，
 * 只按「源站版本是否变化」判断；管理员关单即视为两边已同步。
 */
export class ModuleWatch {
  private reporter?: ModuleChangeReporter;
  /** 并发去重：启动时的预跑与兜底对账可能同时触发基线 */
  private baselineTask?: Promise<{ ok: boolean; seeded: number }>;

  constructor(
    private readonly db: DatabaseService,
    private readonly wiki: WikiService,
  ) {}

  setReporter(reporter: ModuleChangeReporter | undefined): void {
    this.reporter = reporter;
  }

  /** 基线是否已完整入库；未完成时一律不检测、不推送 */
  isBaselineReady(): boolean {
    // 精简的测试替身 / 旧版 DatabaseService 可能没有 getConfig：
    // 这种环境下不做模块检测（视为已就绪，避免反复触发基线扫描）。
    if (typeof this.db.getConfig !== "function") return true;
    return Boolean(this.db.getConfig(SYNC_CONFIG_KEYS.moduleBaselineAt));
  }

  /**
   * 首次基线：把源站当前所有模块的版本记进快照，**不提醒、不写目标站**。
   *
   * 只有整轮扫描全部入库后才写 `module_baseline_at`；中途失败不写标记，
   * 下次调用会从断点继续（已有快照会被跳过，不会覆盖）。
   */
  ensureBaseline(): Promise<{ ok: boolean; seeded: number }> {
    if (this.isBaselineReady()) return Promise.resolve({ ok: true, seeded: 0 });
    if (!this.baselineTask) {
      this.baselineTask = this.runBaseline().finally(() => {
        this.baselineTask = undefined;
      });
    }
    return this.baselineTask;
  }

  private async runBaseline(): Promise<{ ok: boolean; seeded: number }> {
    let seeded = 0;
    try {
      for await (const batch of this.wiki.iteratePagesWithInfo(
        "source",
        MODULE_NAMESPACE,
        META_BATCH,
      )) {
        const rows = await this.buildBaselineRows(batch);
        if (rows.length === 0) continue;
        await this.db.upsertSnapshots(rows);
        seeded += rows.length;
      }
    } catch (error) {
      logger.warn(
        `[模块检测] 首次基线扫描失败，下次重试：${getErrorMessage(error)}`,
      );
      return { ok: false, seeded };
    }

    // 全部入库完成后才允许后续检测
    await this.db.setConfig(
      SYNC_CONFIG_KEYS.moduleBaselineAt,
      new Date().toISOString(),
    );
    logger.info(`[模块检测] 首次基线完成，写入 ${seeded} 条模块快照`);
    return { ok: true, seeded };
  }

  /** 已有快照的模块保留原版本（老数据 / 手动同步过的更可信） */
  private async buildBaselineRows(
    batch: Array<{ title: string; revid: string }>,
  ): Promise<SyncSnapshotRow[]> {
    const ids = batch.map((page) =>
      DatabaseService.snapshotIdOf("module", page.title),
    );
    const existing = await this.db.getSnapshots(ids);
    const rows: SyncSnapshotRow[] = [];
    for (const page of batch) {
      const snapshotId = DatabaseService.snapshotIdOf("module", page.title);
      if (existing.has(snapshotId)) continue;
      rows.push({
        snapshotId,
        title: page.title,
        type: "module",
        last_synced_version: page.revid,
        retry_count: 0,
        sync_status: "synced",
        updatedAt: Date.now(),
      });
    }
    return rows;
  }

  /**
   * 增量检测（跟着最近更改跑）：只比较版本，不写目标站。
   * 返回本轮发现的变化条数。
   */
  async detect(candidates: Map<string, ModuleCandidate>): Promise<number> {
    if (!this.isBaselineReady() || candidates.size === 0) return 0;

    const snapshots = await this.db.getSnapshots([...candidates.keys()]);
    const changes: ModuleChange[] = [];
    const rows: SyncSnapshotRow[] = [];

    for (const [snapshotId, candidate] of candidates) {
      const title = snapshotId.slice(SNAPSHOT_PREFIX.length);
      const prev = snapshots.get(snapshotId);

      if (!prev) {
        // 基线之后新增的模块：只补基线，不提醒（避免一次刷出全站）
        rows.push(this.baselineRow(snapshotId, title, candidate.revid));
        continue;
      }
      if (candidate.deleted) {
        if (prev.sync_status !== "pending") {
          changes.push({
            title,
            version: "",
            previous: prev.last_synced_version,
            user: candidate.user,
            comment: candidate.comment,
            timestamp: candidate.timestamp,
            kind: "deleted",
          });
          rows.push(this.pendingRow(snapshotId, title, prev));
        }
        continue;
      }
      if (prev.last_synced_version === candidate.revid) continue;

      changes.push({
        title,
        version: candidate.revid,
        previous: prev.last_synced_version,
        user: candidate.user,
        comment: candidate.comment,
        timestamp: candidate.timestamp,
        kind: "edit",
      });
      rows.push(this.pendingRow(snapshotId, title, prev));
    }

    if (rows.length > 0) await this.db.upsertSnapshots(rows);
    await this.report(changes);
    return changes.length;
  }

  /**
   * 全量检测（每日兜底 / 手动触发）：补增量漏掉的变更，并发现源站已删除的模块。
   * 基线未完成时先跑基线，本轮不提醒。
   */
  async detectFull(): Promise<number> {
    if (!this.isBaselineReady()) {
      await this.ensureBaseline();
      return 0;
    }

    const changes: ModuleChange[] = [];
    const seen = new Set<string>();
    try {
      for await (const batch of this.wiki.iteratePagesWithInfo(
        "source",
        MODULE_NAMESPACE,
        META_BATCH,
      )) {
        const ids = batch.map((page) =>
          DatabaseService.snapshotIdOf("module", page.title),
        );
        const existing = await this.db.getSnapshots(ids);
        const rows: SyncSnapshotRow[] = [];

        for (const page of batch) {
          const snapshotId = DatabaseService.snapshotIdOf("module", page.title);
          seen.add(snapshotId);
          const prev = existing.get(snapshotId);
          if (!prev) {
            rows.push(this.baselineRow(snapshotId, page.title, page.revid));
            continue;
          }
          if (prev.last_synced_version === page.revid) continue;

          changes.push({
            title: page.title,
            version: page.revid,
            previous: prev.last_synced_version,
            kind: "edit",
          });
          rows.push(this.pendingRow(snapshotId, page.title, prev));
        }

        if (rows.length > 0) await this.db.upsertSnapshots(rows);
      }
    } catch (error) {
      // 扫描失败时不能把「没扫到」当成「已删除」，直接放弃本轮
      logger.warn(
        `[模块检测] 全量比对失败，本轮跳过：${getErrorMessage(error)}`,
      );
      return 0;
    }

    // 源站已经没有、本地仍挂着的模块：多半是删除或改名，交给管理员确认
    const stored = await this.db.listSnapshotsByType("module");
    const removedRows: SyncSnapshotRow[] = [];
    for (const row of stored) {
      if (seen.has(row.snapshotId) || row.sync_status === "pending") continue;
      changes.push({
        title: row.title,
        version: "",
        previous: row.last_synced_version,
        kind: "deleted",
      });
      removedRows.push({ ...row, sync_status: "pending", updatedAt: Date.now() });
    }
    if (removedRows.length > 0) await this.db.upsertSnapshots(removedRows);

    await this.report(changes);
    return changes.length;
  }

  // ------------------------------------------------------------ 工单状态

  /** 当前模块工单与已上报的模块清单（由插件层负责建单 / 推送） */
  ticketState(): ModuleTicketState {
    const rawId = this.db.getConfig(SYNC_CONFIG_KEYS.moduleTicketId);
    const ticketId = Number(rawId);
    return {
      ticketId: Number.isInteger(ticketId) && ticketId > 0 ? ticketId : undefined,
      reported: parseReported(
        this.db.getConfig(SYNC_CONFIG_KEYS.moduleReportedChanges),
      ),
    };
  }

  async saveTicketState(state: ModuleTicketState): Promise<void> {
    if (state.ticketId) {
      await this.db.setConfig(
        SYNC_CONFIG_KEYS.moduleTicketId,
        String(state.ticketId),
      );
    }
    await this.db.setConfig(
      SYNC_CONFIG_KEYS.moduleReportedChanges,
      JSON.stringify(state.reported ?? {}),
    );
  }

  async clearTicketState(): Promise<void> {
    await this.db.setConfig(SYNC_CONFIG_KEYS.moduleTicketId, "");
    await this.db.setConfig(SYNC_CONFIG_KEYS.moduleReportedChanges, "");
  }

  /**
   * 关单 = 管理员确认「源站与镜像站已经同步」。
   *
   * 把工单里列过的模块版本推进到上报时的版本，并清空工单状态；
   * 若上报之后源站又改了，下一轮检测会再次提醒（那时确实还没同步）。
   */
  async acknowledge(ticketId?: number): Promise<number> {
    const state = this.ticketState();
    if (!state.ticketId) return 0;
    if (ticketId !== undefined && Number(ticketId) !== state.ticketId) return 0;

    const rows: SyncSnapshotRow[] = [];
    for (const [title, version] of Object.entries(state.reported)) {
      if (!version) continue;
      rows.push(this.baselineRow(DatabaseService.snapshotIdOf("module", title), title, version));
    }
    if (rows.length > 0) await this.db.upsertSnapshots(rows);
    await this.clearTicketState();
    logger.info(
      `[模块检测] 工单 #${state.ticketId} 已关闭，${rows.length} 个模块记为已同步`,
    );
    return rows.length;
  }

  // ------------------------------------------------------------ 内部

  private baselineRow(
    snapshotId: string,
    title: string,
    version: string,
  ): SyncSnapshotRow {
    return {
      snapshotId,
      title,
      type: "module",
      last_synced_version: version,
      retry_count: 0,
      sync_status: "synced",
      updatedAt: Date.now(),
    };
  }

  /** 标记待处理，但保留「上次确认的版本」作为下次比较的基线 */
  private pendingRow(
    snapshotId: string,
    title: string,
    prev: SyncSnapshotRow,
  ): SyncSnapshotRow {
    return {
      snapshotId,
      title,
      type: "module",
      last_synced_version: prev.last_synced_version,
      retry_count: 0,
      sync_status: "pending",
      updatedAt: Date.now(),
    };
  }

  private async report(changes: ModuleChange[]): Promise<void> {
    if (changes.length === 0 || !this.reporter) return;
    try {
      await this.reporter(changes);
    } catch (error) {
      logger.error(`[模块检测] 推送变更失败：${getErrorMessage(error)}`);
    }
  }
}

function parseReported(raw: string): Record<string, string> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const result: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === "string") result[key] = value;
    }
    return result;
  } catch {
    return {};
  }
}
