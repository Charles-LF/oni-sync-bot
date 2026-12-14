import {
  DatabaseService,
  type ChangeItem,
  type SnapshotType,
  type SyncSnapshotRow,
} from "../database";
import { normalizeImageTitle, getErrorMessage, logger } from "../../utils/tools";
import { createProgressLogger } from "./progress-log";
import type { BatchImageInfo, RecentChangeItem } from "../wiki";
import {
  collectWatchedCandidate,
  type WatchedCandidate,
  type WatchKind,
} from "./namespace-watch";
import { MAX_RETRY, typeOfNamespace } from "./constants";
import type {
  ProgressReporter,
  RunToken,
  SyncPhaseSetter,
  SyncReporter,
  SyncRunSummary,
} from "./protocol";
import type { SyncService } from "./index";

  // ------------------------------------------------------------ 增量对账

/** recentchanges 查询窗口：默认向前回看的秒数 */
const RC_OVERLAP_SECONDS = 600;

/** 一条待同步候选（来自 recentchanges 或强制命令） */
interface Candidate {
  type: SnapshotType;
  title: string;
  version: string;
  user?: string;
  timestamp?: string;
  comment?: string;
  sizeDiff?: number;
  pageid?: number;
}

function toChangeRecord(
  item: RecentChangeItem,
  type: SnapshotType,
  kind: string,
): ChangeItem {
  const ns = item.ns ?? 0;
  return {
    id: String(item.rcid ?? `${ns}:${item.title}:${item.timestamp}`),
    title: item.title ?? "",
    user: item.user || "未知",
    timestamp: item.timestamp || new Date().toISOString(),
    comment: item.comment || "",
    sizeDiff: (item.newlen ?? 0) - (item.oldlen ?? 0),
    revid: String(item.revid ?? ""),
    parentid: String(item.parentid ?? item.old_revid ?? ""),
    ns,
    type: item.type === "new" ? "new" : item.type === "log" ? "log" : "edit",
    pageid: item.pageid ?? 0,
    logKind: kind,
    entityType: type,
  };
}

export async function runDelta(
  host: SyncService,
    token: RunToken,
    report: ProgressReporter,
    setPhase: SyncPhaseSetter,
    recorder: SyncReporter,
  ): Promise<SyncRunSummary> {
    setPhase("reconciling");
    // 以数据库为准初始化计数，随后按批次增量维护（扫描过程中面板也能看到变化）
    await host.refreshStats();
    host.publish(true);
    const now = new Date();
    const cursor = host.db.getRecentChangesCursor();
    const overlapMs =
      Math.max(0, Math.floor(host.config.syncOverlapSeconds ?? RC_OVERLAP_SECONDS)) *
      1000;
    const since =
      cursor !== undefined && cursor <= now.getTime()
        ? cursor - overlapMs
        : now.getTime() - Math.max(1, host.config.syncFallbackHours ?? 24) * 3600_000;

    report({
      phase: "拉取最近更改",
      compared: 0,
      diffs: 0,
      message: `窗口 ${new Date(since).toISOString()} → ${now.toISOString()}`,
    });

    const candidates = new Map<string, Candidate>();
    const logEvents: Array<{
      kind: "delete" | "move" | "upload";
      title: string;
      ns: number;
      /** recentchanges 中的先后顺序，用来避免“删除后又被重建”被误删 */
      seq: number;
    }> = [];
    const lastEventSeq = new Map<string, number>();
    const records: ChangeItem[] = [];
    /** 模块 / 模板只做变更检测（不记录、不入队、不推送卡片），单独收集 */
    const watchedCandidates: Record<WatchKind, Map<string, WatchedCandidate>> = {
      module: new Map(),
      template: new Map(),
    };
    let changes = 0;
    let eventSeq = 0;
    let lastTitle = "";
    const logProgress = createProgressLogger(recorder, "增量");

    for await (const batch of host.wiki.iterateRecentChanges(
      new Date(since).toISOString(),
      now.toISOString(),
    )) {
      await token.checkpoint();

      for (const item of batch) {
        const title = item.title?.trim();
        if (!title) continue;
        const type = typeOfNamespace(item.ns);
        if (!type) continue;
        // 模块 / 模板永远不自动写目标站：只收集候选，交给 Watch 比对版本
        if (type === "module" || type === "template") {
          collectWatchedCandidate(watchedCandidates[type], item, type);
          continue;
        }

        const snapshotId = DatabaseService.snapshotIdOf(type, title);
        lastTitle = title;
        const seq = ++eventSeq;

        if (item.type === "log") {
          const logtype = (item.logtype ?? "").toLowerCase();
          const action = (item.logaction ?? "").toLowerCase();
          if (logtype === "delete" || action === "delete") {
            lastEventSeq.set(snapshotId, seq);
            logEvents.push({ kind: "delete", title, ns: item.ns ?? 0, seq });
          } else if (logtype === "move" || action === "move") {
            lastEventSeq.set(snapshotId, seq);
            logEvents.push({ kind: "move", title, ns: item.ns ?? 0, seq });
          } else if (
            type === "image" &&
            (logtype === "upload" ||
              action === "upload" ||
              action === "overwrite" ||
              action === "revert")
          ) {
            // 上传 / 覆盖不会产生文件描述页的 edit 事件，只有 upload 日志；
            // 不把这类日志转成候选，增量对账就永远拉不到图片更新。
            lastEventSeq.set(snapshotId, seq);
            changes++;
            logEvents.push({ kind: "upload", title, ns: item.ns ?? 0, seq });
          } else {
            continue;
          }
          records.push(toChangeRecord(item, type, logtype || action));
          continue;
        }

        if (!item.revid) continue;
        lastEventSeq.set(snapshotId, seq);
        changes++;
        records.push(toChangeRecord(item, type, item.type ?? "edit"));

        // 同标题只保留最新一次修订（时间正序，后出现的覆盖前面的）
        candidates.set(snapshotId, {
          type,
          title,
          version: String(item.revid),
          user: item.user,
          timestamp: item.timestamp,
          comment: item.comment,
          sizeDiff: (item.newlen ?? 0) - (item.oldlen ?? 0),
          pageid: item.pageid,
        });
      }

      report({
        phase: "拉取最近更改",
        compared: candidates.size,
        message: `已拉取 ${changes} 条编辑/上传 / ${logEvents.length} 条日志`,
      });
      logProgress(
        `已拉取 ${changes} 条编辑/上传、${logEvents.length} 条日志，最近：${
          lastTitle || "-"
        }`,
      );
    }

    // 删除 / 移动：立即在 BWiki 上处理（串行 + 抖动）；上传只更新候选
    for (const event of logEvents) {
      await token.checkpoint();
      const type = typeOfNamespace(event.ns) ?? "page";
      const snapshotId = DatabaseService.snapshotIdOf(type, event.title);
      if (event.kind === "upload") {
        candidates.set(snapshotId, {
          type,
          title: event.title,
          version: "",
          comment: "源站图片上传 / 覆盖",
        });
        continue;
      }

      // 同一窗口里“删除后又被重建/覆盖”时，删除日志不应把新内容删掉
      if ((lastEventSeq.get(snapshotId) ?? 0) > event.seq) {
        recorder.log?.(
          "info",
          `[日志事件] 源站${event.kind === "delete" ? "删除" : "移动"} ` +
            `${type}/${event.title} 后已有新变更，跳过`,
        );
        continue;
      }

      candidates.delete(snapshotId);
      if (event.kind === "delete") {
        recorder.log?.("info", `[日志事件] 源站删除 ${type}/${event.title}`);
        await host.handleDelete(type, event.title);
      } else {
        recorder.log?.("info", `[日志事件] 源站移动 ${type}/${event.title}`);
        const moved = await host.handleMove(type, event.title);
        if (moved) {
          candidates.set(DatabaseService.snapshotIdOf(type, moved), {
            type,
            title: moved,
            version:
              type === "image" ? "" : await host.wiki.getLatestRevision(moved),
            comment: "页面移动后重新同步",
          });
        }
      }
      await host.pauseBetweenWrites(type === "image" ? "image" : "page");
    }

    // 图片候选的版本用源站 sha1（页面的 revid 对图片没有意义）。
    // 批量查询失败时保留空版本，交给 syncImage 再判定，最多多一次无谓的入队。
    const imageCandidates = [...candidates.values()].filter(
      (candidate) => candidate.type === "image",
    );
    if (imageCandidates.length > 0) {
      let imageInfos = new Map<string, BatchImageInfo>();
      try {
        imageInfos = await host.wiki.getImageInfos(
          imageCandidates.map((candidate) => candidate.title),
        );
      } catch (error) {
        logger.warn(
          `[增量] 批量查询源站图片 sha1 失败：${getErrorMessage(error)}`,
        );
      }
      for (const candidate of imageCandidates) {
        const info =
          imageInfos.get(candidate.title) ??
          imageInfos.get(normalizeImageTitle(candidate.title));
        if (info?.sha1) candidate.version = info.sha1;
      }
    }

    // 与本地快照比对：只有版本不同且未熔断的才入队
    const snapshots = await host.db.getSnapshots([...candidates.keys()]);
    const pending: SyncSnapshotRow[] = [];
    let skippedByCircuit = 0;

    for (const [snapshotId, candidate] of candidates) {
      const prev = snapshots.get(snapshotId);
      if (prev?.sync_status === "error" && prev.retry_count >= MAX_RETRY) {
        skippedByCircuit++;
        continue;
      }
      if (
        prev?.sync_status === "synced" &&
        prev.last_synced_version === candidate.version
      ) {
        continue;
      }
      pending.push({
        snapshotId,
        title: candidate.title,
        type: candidate.type,
        // 待同步行的 `last_synced_version` 必须保留「上一次真正推上去的版本」，
        // 写入待同步的新版本会让后续执行误认为已经是最新而跳过
        last_synced_version: prev?.last_synced_version ?? "",
        retry_count: prev?.retry_count ?? 0,
        sync_status: "pending",
        updatedAt: Date.now(),
      });
    }

    await host.db.upsertSnapshots(pending);
    for (const row of pending) {
      host.trackSnapshotTransition(snapshots.get(row.snapshotId), row);
    }
    await host.db.setRecentChangesCursor(now.getTime());
    recorder.log?.(
      "info",
      `[增量] 候选 ${candidates.size} 条，待同步 ${pending.length} 条` +
        (skippedByCircuit > 0 ? `，熔断跳过 ${skippedByCircuit} 条` : ""),
    );

    // 模块 / 模板变更只报警不写站：失败也不该影响页面 / 图片的增量结果
    for (const kind of ["module", "template"] as const) {
      const watch = host.watchOf(kind);
      const candidates = watchedCandidates[kind];
      if (!watch.isBaselineReady()) {
        // 基线还没完成（启动时 Wiki 可能尚未登录）：每小时顺带重试一次，
        // 避免要等到第二天兜底才有基线
        void watch.ensureBaseline();
      } else if (candidates.size > 0) {
        try {
          await watch.detect(candidates);
        } catch (error) {
          logger.warn(
            `[${watch.label}检测] 增量比对失败，本轮跳过：${getErrorMessage(error)}`,
          );
        }
      }
    }

    if (records.length > 0) {
      const fresh = await host.db.saveChanges(records);
      if (fresh.length > 0) await host.db.trimChanges(host.config.syncLogLimit ?? 5000);
      host.enqueueNotifications(fresh);
    }

    report({
      phase: "对账完成",
      compared: candidates.size,
      diffs: pending.length,
      message:
        `变更 ${changes} 条，待同步 ${pending.length} 条` +
        (skippedByCircuit > 0 ? `，熔断跳过 ${skippedByCircuit} 条` : ""),
    });

    const drain = await host.drainQueue(token, report, setPhase, recorder);
    await host.refreshStats();
    await host.publish(true);

    const message =
      `变更 ${changes} 条 / 待同步 ${pending.length} 条；` +
      `成功 ${drain.synced}、跳过 ${drain.skipped}、失败 ${drain.failed}`;
    return { ...drain, message };
  }
