import {
  DatabaseService,
  SYNC_CONFIG_KEYS,
} from "../database";
import type {
  SnapshotStatus,
  SyncSnapshotRow,
} from "../database";
import { parseRevisionMarker } from "../wiki";
import { getErrorMessage, logger } from "../../utils/tools";
import {
  MAX_RETRY,
  META_BATCH,
  PAGE_VERIFY_PER_RUN,
  parseVerifyCursor,
} from "./constants";
import { createProgressLogger } from "./progress-log";
import type {
  ProgressReporter,
  RunToken,
  SyncPhaseSetter,
  SyncReporter,
  SyncRunSummary,
  SyncScope,
} from "./protocol";
import type { SyncService } from "./index";

  // ------------------------------------------------------------ 全量对账

export async function runReconcile(
  host: SyncService,
    scope: SyncScope,
    token: RunToken,
    report: ProgressReporter,
    setPhase: SyncPhaseSetter,
    trigger: string,
    recorder: SyncReporter,
  ): Promise<SyncRunSummary> {
    setPhase("reconciling");
    await host.refreshStats();
    host.publish(true);
    const compared = { value: 0 };
    const diffs = { value: 0 };

    const bump = (next: { compared: number; diffs: number }, phase: string) => {
      compared.value = next.compared;
      diffs.value = next.diffs;
      report({
        phase,
        compared: next.compared,
        diffs: next.diffs,
        message: `已比对 ${next.compared} 条，发现差异 ${next.diffs} 条`,
      });
    };

    if (scope === "all" || scope === "page") {
      await reconcilePages(
        host,
        "page",
        0,
        token,
        (next) => bump(next, "对账：页面"),
        recorder,
      );
    }
    if (scope === "all" || scope === "image") {
      await reconcileImages(
        host,
        token,
        (next) => bump(next, "对账：图片"),
        recorder,
      );
    }
    // 模块 / 模板：只检测源站版本变化并报工单，永远不写目标站。
    // - `all`（每日兜底 / 首次基线）里顺带比对一次，补增量漏掉的变更
    // - 首次运行时先完成基线入库；基线没完成前不检测、不提醒
    let watchedFound = 0;
    if (scope === "all") {
      for (const watch of [host.moduleWatch, host.templateWatch]) {
        try {
          watchedFound += await watch.detectFull();
        } catch (error) {
          logger.warn(
            `[${watch.label}检测] 兜底比对失败，本轮跳过：${getErrorMessage(error)}`,
          );
        }
      }
      recorder.log?.(
        "info",
        `[检测] 模块 / 模板检测完成：发现 ${watchedFound} 个变更（只提醒，不自动同步）`,
      );
    }
    // 手动 `sync.reconcile module|template`：立即做一次全量检测
    if (scope === "module" || scope === "template") {
      const watch = host.watchOf(scope);
      watchedFound = await watch.detectFull();
      report({
        phase: `${watch.label}检测`,
        compared: watchedFound,
        diffs: watchedFound,
        message: `发现 ${watchedFound} 个${watch.label}变更（只提醒，不自动同步）`,
      });
      recorder.log?.(
        "info",
        `[检测] ${watch.label}检测完成：发现 ${watchedFound} 个变更（只提醒，不自动同步）`,
      );
    }

    // 只有全量对账跑完才算“基线完成”；单类型手动对账不改变这个标记
    if (scope === "all") {
      await host.db.setLastReconcileAt();
    }

    report({
      phase: "对账完成",
      compared: compared.value,
      diffs: diffs.value,
      message: `已比对 ${compared.value} 条，发现差异 ${diffs.value} 条`,
    });

    const drain = await host.drainQueue(token, report, setPhase, recorder);
    await host.refreshStats();
    await host.publish(true);

    const prefix = trigger === "baseline" ? "首次基线" : "对账";
    const message =
      scope === "module" || scope === "template"
        ? `${host.watchOf(scope).label}检测：发现 ${watchedFound} 个变更（只提醒，不写目标站）`
        : `${prefix}：比对 ${compared.value} 条，差异 ${diffs.value} 条；` +
          `成功 ${drain.synced}、跳过 ${drain.skipped}、失败 ${drain.failed}` +
          (watchedFound > 0 ? `；模块 / 模板变更 ${watchedFound} 个` : "");
    return { ...drain, message };
  }

  /**
   * 页面对账：流式拉取源站元数据，按批查询目标站元数据并比对。
   *
   * 正常情况下只读元数据（lastrevid + 最近一次编辑摘要里的 rev 标记）。
   * 目标站最新编辑不是本插件写的（导入页 / 人工编辑 / 旧版本没有标记）时，
   * 无法用标记判断，改为**读两边正文比对**；这类页面每轮最多 50 个，
   * 用轮转位置保证跑完全站。
   *
   * 模块 / 模板不走这里：它们只做「源站版本 vs 本地基线」检测（见 `NamespaceWatch`）。
   */
export async function reconcilePages(
  host: SyncService,
    type: "page",
    namespace: number,
    token: RunToken,
    onProgress: (stats: { compared: number; diffs: number }) => void,
    recorder?: SyncReporter,
  ): Promise<void> {
    let compared = 0;
    let diffs = 0;
    const logProgress = createProgressLogger(recorder, "对账");
    logProgress("开始扫描页面元数据", true);
    // 无 rev 标记页面的正文校验预算与轮转位置
    let verifyBudget = PAGE_VERIFY_PER_RUN;
    const verifySkip = parseVerifyCursor(
      host.db.getConfig(SYNC_CONFIG_KEYS.pageVerifySkip),
    );
    let verifySeen = 0;
    let verifyAttempted = 0;

    for await (const batch of host.wiki.iteratePagesWithInfo(
      "source",
      namespace,
      META_BATCH,
    )) {
      await token.checkpoint();

      const ids = batch.map((page) =>
        DatabaseService.snapshotIdOf(type, page.title),
      );
      const [targetMeta, existing] = await Promise.all([
        host.wiki.getTargetPagesMeta(batch.map((page) => page.title)),
        host.db.getSnapshots(ids),
      ]);

      // 一批页面全都查不到，只可能是本次请求失败（限流 / 网关错误），
      // 不能当成「目标站全缺」把整批重新入队
      if (batch.length > 0 && targetMeta.size === 0) {
        logger.warn(
          `[对账] 目标站页面元数据查询失败（${batch.length} 条），本轮跳过该批次`,
        );
        onProgress({ compared, diffs });
        continue;
      }

      type PageDecision = (typeof batch)[number];
      type Decision = {
        src: PageDecision;
        status: SnapshotStatus | "verify" | "defer";
      };
      const decisions: Decision[] = [];

      for (const src of batch) {
        compared++;
        const snapshotId = DatabaseService.snapshotIdOf(type, src.title);
        const prev = existing.get(snapshotId);

        // 已熔断的条目不再被自动对账改写，等人工处理
        if (prev?.sync_status === "error" && prev.retry_count >= MAX_RETRY) {
          decisions.push({ src, status: "defer" });
          continue;
        }

        const target = targetMeta.get(src.title);
        if (!target || target.missing) {
          decisions.push({ src, status: "pending" });
          continue;
        }

        const marker = parseRevisionMarker(target.comment);
        if (marker) {
          decisions.push({
            src,
            status: marker === src.revid ? "synced" : "pending",
          });
          continue;
        }

        // 没有 rev 标记：导入页 / 人工编辑 / 旧版本同步，标记不可信。
        // 按轮转位置分批做正文比对，避免一轮把整站正文全拉一遍。
        if (verifySeen < verifySkip || verifyBudget <= 0) {
          verifySeen++;
          decisions.push({ src, status: "defer" });
          continue;
        }
        verifySeen++;
        verifyBudget--;
        verifyAttempted++;
        decisions.push({ src, status: "verify" });
      }

      const verifyTitles = decisions
        .filter((decision) => decision.status === "verify")
        .map((decision) => decision.src.title);
      if (verifyTitles.length > 0) {
        const [sourceContents, targetContents] = await Promise.all([
          host.wiki.getPageContents("source", verifyTitles),
          host.wiki.getPageContents("target", verifyTitles),
        ]);
        for (const decision of decisions) {
          if (decision.status !== "verify") continue;
          const source = sourceContents.get(decision.src.title);
          const target = targetContents.get(decision.src.title);
          // 读取失败（undefined）不能当成「内容不同」，保持快照原样、下轮再试
          decision.status =
            source === undefined || target === undefined
              ? "defer"
              : source === target
                ? "synced"
                : "pending";
        }
      }

      const rows: SyncSnapshotRow[] = [];
      for (const { src, status } of decisions) {
        // defer = 本轮跳过（保持原快照）；verify 在上一段已经全部落定
        if (status === "defer" || status === "verify") continue;
        const snapshotId = DatabaseService.snapshotIdOf(type, src.title);
        const prev = existing.get(snapshotId);

        if (status === "pending") diffs++;
        rows.push({
          snapshotId,
          title: src.title,
          type,
          // 只有确认同步过（或本次建立基线）才记录源站版本；
          // 待同步行保留上一次真正推上去的版本，否则执行阶段会误判“已是最新”
          last_synced_version:
            status === "synced" ? src.revid : (prev?.last_synced_version ?? ""),
          retry_count: prev?.retry_count ?? 0,
          sync_status: status,
          updatedAt: Date.now(),
        });
      }

      await host.db.upsertSnapshots(rows);
      for (const row of rows) {
        host.trackSnapshotTransition(existing.get(row.snapshotId), row);
      }
      onProgress({ compared, diffs });
      host.publish(false);
      logProgress(
        `页面已比对 ${compared} 条，发现差异 ${diffs} 条，最近：${
          batch[batch.length - 1]?.title ?? "-"
        }`,
      );
    }

    // 预算没用完说明已经扫到结尾，下一轮从头的未校验页面开始；
    // 否则从本轮停下的位置继续，保证所有无标记页面最终都被校验一遍。
    const nextSkip =
      verifyBudget > 0 ? 0 : verifySkip + verifyAttempted;
    await host.db.setConfig(
      SYNC_CONFIG_KEYS.pageVerifySkip,
      String(nextSkip),
    );

    onProgress({ compared, diffs });
    logProgress(`页面扫描完成：比对 ${compared} 条，差异 ${diffs} 条`, true);
  }

  /**
   * 图片对账。
   *
   * BWiki 会对部分图片做二次处理（转码 / 压缩），跨站 sha1 天然可能对不上，
   * 因此判断依据是**本地快照记录的源站 sha1**：
   * - 目标站没有这张图 → 待同步（补传 / 源站已删）
   * - 目标站有图，且源站 sha1 与上次成功上传的版本一致 → 已同步
   * - 源站 sha1 变了 → 待同步
   *
   * 只比 sha1 会让「被 BWiki 处理过的图」每次对账都重新入队，
   * 一天几百上千条，队列永远清不完。
   */
export async function reconcileImages(
  host: SyncService,
    token: RunToken,
    onProgress: (stats: { compared: number; diffs: number }) => void,
    recorder?: SyncReporter,
  ): Promise<void> {
    let compared = 0;
    let diffs = 0;
    const logProgress = createProgressLogger(recorder, "对账");
    logProgress("开始扫描图片元数据", true);

    // 上传后的清理只能覆盖“本轮新上传”的图片，升级前已经留下的旧版本
    // 需要在对账时补清。每次按配置限额清理，避免一次删太多触发目标站风控。
    const cleanupBudget = Math.max(
      0,
      host.config.syncImageVersionCleanupPerRun ?? 0,
    );
    let cleanupImages = 0;
    let cleanupVersions = 0;
    let cleanupCandidates = 0;
    const cleanupTargets: Array<{ title: string; archived: string[] }> = [];

    for await (const batch of host.wiki.iterateImagesWithSha1(META_BATCH)) {
      await token.checkpoint();

      const ids = batch.map((image) =>
        DatabaseService.snapshotIdOf("image", image.title),
      );
      const [targetMeta, existing] = await Promise.all([
        host.wiki.getTargetImagesSha1(batch.map((image) => image.title)),
        host.db.getSnapshots(ids),
      ]);

      if (batch.length > 0 && targetMeta.size === 0) {
        logger.warn(
          `[对账] 目标站图片 sha1 查询失败（${batch.length} 条），本轮跳过该批次`,
        );
        onProgress({ compared, diffs });
        continue;
      }

      const rows: SyncSnapshotRow[] = [];
      for (const src of batch) {
        compared++;
        const snapshotId = DatabaseService.snapshotIdOf("image", src.title);
        const prev = existing.get(snapshotId);

        if (prev?.sync_status === "error" && prev.retry_count >= MAX_RETRY) {
          continue;
        }

        const target = targetMeta.get(src.title);
        if (
          cleanupBudget > 0 &&
          target &&
          !target.missing &&
          (target.archived?.length ?? 0) > 0
        ) {
          cleanupCandidates++;
          cleanupTargets.push({
            title: src.title,
            archived: target.archived ?? [],
          });
        }
        const exactMatch =
          Boolean(target) && !target!.missing && target!.sha1 === src.sha1;
        // 快照里记录的版本就是这个源站 sha1：说明这一版已经成功推过
        // （BWiki 可能转过码导致 sha1 跨站不等，因此不能只信 exactMatch）
        const recordedMatch =
          Boolean(prev?.last_synced_version) &&
          prev!.last_synced_version === src.sha1;
        const status: SnapshotStatus =
          !target || target.missing
            ? "pending"
            : exactMatch || recordedMatch
              ? "synced"
              : "pending";

        if (status === "pending") diffs++;
        rows.push({
          snapshotId,
          title: src.title,
          type: "image",
          last_synced_version:
            status === "synced" ? src.sha1 : (prev?.last_synced_version ?? ""),
          retry_count: prev?.retry_count ?? 0,
          sync_status: status,
          updatedAt: Date.now(),
        });
      }

      await host.db.upsertSnapshots(rows);
      for (const row of rows) {
        host.trackSnapshotTransition(existing.get(row.snapshotId), row);
      }

      for (const item of cleanupTargets) {
        if (cleanupImages >= cleanupBudget) break;
        await token.checkpoint();
        cleanupImages++;
        const result = await host.wiki.deleteOldImageVersions(
          item.title,
          item.archived,
        );
        cleanupVersions += result.deleted;
        if (result.failed > 0) {
          logger.warn(
            `[对账] ${item.title} 有 ${result.failed} 个旧版本删除失败，后续对账会重试`,
          );
        }
        await host.pauseBetweenWrites("image");
      }
      cleanupTargets.length = 0;

      onProgress({ compared, diffs });
      host.publish(false);
      logProgress(
        `图片已比对 ${compared} 条，发现差异 ${diffs} 条，最近：${
          batch[batch.length - 1]?.title ?? "-"
        }`,
      );
    }

    if (cleanupCandidates > 0) {
      if (cleanupImages > 0) {
        logger.info(
          `[对账] 已清理 ${cleanupImages} 张图片的 ${cleanupVersions} 个历史版本`,
        );
      }
      if (cleanupCandidates > cleanupImages) {
        logger.warn(
          `[对账] ${cleanupCandidates} 张图片仍有多余历史版本，本轮已按上限清理 ` +
            `${cleanupImages} 张，剩余会在后续对账继续清理`,
        );
      }
    }

    onProgress({ compared, diffs });
    logProgress(`图片扫描完成：比对 ${compared} 条，差异 ${diffs} 条`, true);
  }
