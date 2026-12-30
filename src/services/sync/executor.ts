import {
  DatabaseService,
  type SnapshotStatus,
  type SnapshotType,
  type SyncSnapshotRow,
} from "../database";
import { buildSyncSummary } from "../wiki";
import {
  classifySyncResult,
  decideIgnore,
  type SyncItemOutcome,
} from "../../utils/ignore";
import {
  getErrorMessage,
  isDuplicateUploadError,
  isUnsupportedUploadError,
  logger,
  normalizeImageTitle,
  stripImagePrefix,
} from "../../utils/tools";
import { MAX_RETRY } from "./constants";
import type {
  ProgressReporter,
  RunToken,
  SyncPhaseSetter,
  SyncReporter,
  SyncResult,
} from "./protocol";
import type { SyncService } from "./index";

/** 一次同步执行的结果 */
export interface ExecResult {
  success: boolean;
  reason?: string;
  detail?: string;
  /** 成功时源站的新版本（revid / sha1），写回快照 */
  version?: string;
}

/** 默认触发人（命令里不填 user 时写进编辑摘要） */
const DEFAULT_USER = "同步坤器人";

/** 不出现在同步里的历史页面（与忽略规则叠加） */
const DEFAULT_IGNORED_PAGES = new Set([
  "教程",
  "MediaWiki:Common.css",
  "首页",
  "Main Page",
]);

/**
 * 把 bwiki 的中文本地化前缀换成源站规范名。
 *
 * 源站（wiki.gg）只认 `Template:` / `Module:`，而管理员常常直接从 bwiki 复制
 * `模板:Foo` / `模块:Foo`；不归一化会查不到源站页面，误判成「源站不存在」。
 */
function normalizeWatchedTitle(
  kind: "module" | "template",
  title: string,
): string {
  const trimmed = String(title ?? "").trim();
  if (!trimmed) return trimmed;
  const aliases =
    kind === "template"
      ? [
          ["模板:", "Template:"],
          ["template:", "Template:"],
        ]
      : [
          ["模块:", "Module:"],
          ["module:", "Module:"],
        ];
  const lower = trimmed.toLowerCase();
  for (const [from, to] of aliases) {
    if (lower.startsWith(from.toLowerCase())) {
      return `${to}${trimmed.slice(from.length).trim()}`;
    }
  }
  return trimmed;
}

  // ------------------------------------------------------------ 队列执行

  /**
   * 执行待同步队列：`page → image` 串行，每条之间随机停顿。
   *
   * 模块不在自动队列里（只支持手动同步），失败累计到 `MAX_RETRY` 后转 error（熔断）。
   */
export async function drainQueue(
  host: SyncService,
    token: RunToken,
    report: ProgressReporter,
    setPhase: SyncPhaseSetter,
    recorder: SyncReporter,
  ): Promise<{ synced: number; skipped: number; failed: number }> {
    setPhase("syncing");

    const limits = {
      page: Math.max(1, host.config.syncMaxPagesPerRun ?? 300),
      image: Math.max(1, host.config.syncMaxImagesPerRun ?? 100),
    };
    const rows = await host.db.listPendingSnapshots(limits);
    const ignoreRules = await host.db.loadIgnoreRuleSet();

    report({
      phase: "同步队列",
      current: 0,
      total: rows.length,
      message: rows.length ? `准备同步 ${rows.length} 条` : "队列为空",
    });
    recorder.log?.(
      "info",
      rows.length
        ? `[同步队列] 待处理 ${rows.length} 条（页面上限 ${limits.page} / 图片上限 ${limits.image}）`
        : "[同步队列] 待同步队列为空",
    );

    let synced = 0;
    let skipped = 0;
    let failed = 0;

    for (let i = 0; i < rows.length; i++) {
      await token.checkpoint();
      const row = rows[i];

      const ignore = decideIgnore(
        ignoreRules,
        row.type,
        row.title,
        row.type === "page" && DEFAULT_IGNORED_PAGES.has(row.title),
      );

      let result: ExecResult;
      if (ignore.ignored) {
        result = { success: true, reason: "ignored", detail: ignore.message };
      } else {
        try {
          result = await executeSnapshot(host, row);
        } catch (error) {
          result = { success: false, reason: getErrorMessage(error) };
        }
      }

      const outcome = host.reportItem(recorder, `${row.type}/${row.title}`, result);
      await applySnapshotResult(host, row, result, outcome);

      if (outcome.action === "synced") synced++;
      else if (outcome.action === "skipped") skipped++;
      else failed++;

      report({
        phase: "同步队列",
        current: i + 1,
        total: rows.length,
        synced,
        skipped,
        failed,
        message: `${i + 1}/${rows.length} · ${row.type}/${row.title}`,
      });

      await host.pauseBetweenWrites(row.type);
    }

    if (rows.length > 0) {
      recorder.log?.(
        "info",
        `[同步队列] 完成：成功 ${synced}、跳过 ${skipped}、失败 ${failed}`,
      );
    }
    return { synced, skipped, failed };
  }

  /** 执行一条快照对应的同步动作（不更新快照） */
export async function executeSnapshot(
  host: SyncService,row: SyncSnapshotRow): Promise<ExecResult> {
    if (row.type === "image") {
      return syncImage(host, row.title, row.last_synced_version);
    }
    if (row.type === "module") return syncModule(host, row.title);
    if (row.type === "template") return syncTemplate(host, row.title);
    return syncPage(host, row.title);
  }

export async function syncPage(
  host: SyncService,title: string, user = DEFAULT_USER): Promise<ExecResult> {
    const [source, target] = await Promise.all([
      host.wiki.getPageContentWithRevision("source", title),
      host.wiki.getPageContentWithRevision("target", title),
    ]);

    if (!source.revid && !source.content) {
      // 源站已删除：标记为已处理，避免进入重试 / 熔断循环
      return { success: true, reason: "source_missing", detail: "源站页面不存在" };
    }

    if (source.content && source.content === target.content) {
      return { success: true, reason: "no_change", version: source.revid };
    }

    await host.wiki.savePage(
      "target",
      title,
      source.content,
      buildSyncSummary(user, source.revid),
    );
    return { success: true, reason: "synced", version: source.revid };
  }

export async function syncModule(
  host: SyncService,title: string, user = DEFAULT_USER): Promise<ExecResult> {
    const targetTitle = /^Dev:/i.test(title)
      ? `Module:Dev/${title.replace(/^Dev:/i, "")}`
      : title;

    const [source, target] = await Promise.all([
      host.wiki.getPageContentWithRevision("source", title),
      host.wiki.getPageContentWithRevision("target", targetTitle),
    ]);

    if (!source.revid && !source.content) {
      return { success: true, reason: "source_missing", detail: "源站模块不存在" };
    }
    if (source.content && source.content === target.content) {
      return { success: true, reason: "no_change", version: source.revid };
    }

    await host.wiki.savePage(
      "target",
      targetTitle,
      source.content,
      buildSyncSummary(user, source.revid),
    );
    return { success: true, reason: "synced", version: source.revid };
  }

  /** 模板同步：与模块同构，但不做 `Dev:` 路径映射 */
export async function syncTemplate(
  host: SyncService,title: string, user = DEFAULT_USER): Promise<ExecResult> {
    const [source, target] = await Promise.all([
      host.wiki.getPageContentWithRevision("source", title),
      host.wiki.getPageContentWithRevision("target", title),
    ]);

    if (!source.revid && !source.content) {
      return { success: true, reason: "source_missing", detail: "源站模板不存在" };
    }
    if (source.content && source.content === target.content) {
      return { success: true, reason: "no_change", version: source.revid };
    }

    await host.wiki.savePage(
      "target",
      title,
      source.content,
      buildSyncSummary(user, source.revid),
    );
    return { success: true, reason: "synced", version: source.revid };
  }

export async function syncImage(
  host: SyncService,
    fileName: string,
    recordedVersion?: string,
  ): Promise<ExecResult> {
    const bareName = stripImagePrefix(fileName);
    const source = await host.wiki.getImageInfo("source", bareName);
    if (!source) {
      // 源站已删除：没有可同步的内容，收敛为“已处理”，避免无限重试
      return { success: true, reason: "source_missing", detail: "源站已不存在该文件" };
    }

    const target = await host.wiki.getImageInfo("target", bareName);
    // BWiki 会对部分图片做转码 / 压缩，上传后目标站 sha1 与源站不再相同。
    // 只要目标站存在这张图、且源站 sha1 与本地快照记录的版本一致，
    // 就说明这个版本早就推上去了，不能因为 sha1 跨站不等而反复重传。
    const uploaded = (recordedVersion ?? "").trim();
    const sameSha1 = Boolean(target) && target!.sha1 === source.sha1;
    const sameAsUploaded = uploaded !== "" && uploaded === source.sha1;
    if (Boolean(target) && (sameSha1 || sameAsUploaded)) {
      // 目标站已是最新版本，但历史上可能还留着旧版本（升级前上传的存量）；
      // 顺手清一次，保证最终只保留最新版本。
      await cleanupImageVersions(host, bareName);
      return { success: true, reason: "no_change", version: source.sha1 };
    }

    const buffer = await host.wiki.downloadImage(source.url);
    try {
      await host.wiki.uploadImage(bareName, buffer, source.mime);
    } catch (error) {
      // 目标站已存在完全相同的文件（fileexists-no-change / duplicate）：
      // 这是「已是最新」而不是失败，直接当跳过处理，绝不累加 retry_count
      if (isDuplicateUploadError(error)) {
        logger.debug(
          `[图片] ${bareName} 目标站已是最新，跳过上传：${getErrorMessage(error)}`,
        );
        await cleanupImageVersions(host, bareName);
        return {
          success: true,
          reason: "image_exists",
          detail: "图片已是最新，跳过上传",
          version: source.sha1,
        };
      }
      // 目标站不支持的文件类型（.webp/.ico 等）：重试无意义，按跳过收敛
      if (isUnsupportedUploadError(error)) {
        logger.warn(
          `[图片] ${bareName} 目标站不接受该文件类型，跳过：${getErrorMessage(error)}`,
        );
        return {
          success: true,
          reason: "unsupported_type",
          detail: `目标站不支持该文件类型：${getErrorMessage(error)}`,
          version: source.sha1,
        };
      }
      throw error;
    }
    await cleanupImageVersions(host, bareName);
    return { success: true, reason: "synced", version: source.sha1 };
  }

  /** 清理目标站该文件的历史版本；失败只告警，不影响本次同步结果 */
export async function cleanupImageVersions(
  host: SyncService,fileName: string): Promise<void> {
    try {
      const result = await host.wiki.deleteOldImageVersions(fileName);
      if (result.deleted > 0) {
        logger.info(`[图片] ${fileName} 已清理 ${result.deleted} 个旧版本`);
      }
      if (result.failed > 0) {
        logger.warn(`[图片] ${fileName} 有 ${result.failed} 个旧版本删除失败`);
      }
    } catch (error) {
      logger.warn(
        `[图片] ${fileName} 清理旧版本失败：${getErrorMessage(error)}`,
      );
    }
  }

  /**
   * 把一次执行结果写回本地快照（插入或更新都走 upsert，保证手工操作也落库）：
   * - 成功 / 跳过：写回源站版本，`retry_count` 归零，`sync_status = synced`
   * - 失败：`retry_count + 1` 并保持 `pending`（回到队列等下一轮重试），
   *   累计到 `MAX_RETRY` 转 `error` 熔断
   */
export async function persistSnapshotOutcome(
  host: SyncService,
    base: { snapshotId: string; title: string; type: SnapshotType },
    prev: SyncSnapshotRow | undefined,
    result: ExecResult,
    outcome: SyncItemOutcome,
  ): Promise<void> {
    const updatedAt = Date.now();

    if (outcome.action === "synced" || outcome.action === "skipped") {
      const next: SyncSnapshotRow = {
        snapshotId: base.snapshotId,
        title: base.title,
        type: base.type,
        last_synced_version: result.version || prev?.last_synced_version || "",
        retry_count: 0,
        sync_status: "synced",
        updatedAt,
      };
      await host.db.upsertSnapshots([next]);
      host.trackSnapshotTransition(prev, next);
      return;
    }

    const retry = (prev?.retry_count ?? 0) + 1;
    const status: SnapshotStatus = retry >= MAX_RETRY ? "error" : "pending";
    const next: SyncSnapshotRow = {
      snapshotId: base.snapshotId,
      title: base.title,
      type: base.type,
      last_synced_version: prev?.last_synced_version ?? "",
      retry_count: retry,
      sync_status: status,
      updatedAt,
    };
    await host.db.upsertSnapshots([next]);
    host.trackSnapshotTransition(prev, next);

    if (status === "error") {
      logger.error(
        `[同步熔断] ${base.type}/${base.title} 连续失败 ${retry} 次，已暂停自动重试：${outcome.message}`,
      );
    }
  }

  /** 根据执行结果更新快照（成功写版本，失败累计重试 / 熔断） */
export async function applySnapshotResult(
  host: SyncService,
    row: SyncSnapshotRow,
    result: ExecResult,
    outcome: SyncItemOutcome,
  ): Promise<void> {
    await persistSnapshotOutcome(host, row, row, result, outcome);
  }

  // ------------------------------------------------------------ 日志事件

  /** 源站删除：同步删除 BWiki 页面 / 文件与本地快照 */
export async function handleDelete(
  host: SyncService,type: SnapshotType, title: string): Promise<void> {
    // 文件（命名空间 6）也用 action=delete 删除，目标站会连同当前版本
    // 和全部历史版本一起删掉；deletePage 已把「本来就不存在」视为成功。
    const reason =
      type === "image" ? "源站文件已删除，同步删除" : "源站页面已删除，同步删除";
    const ok = await host.wiki.deletePage("target", title, reason);
    if (ok) {
      await host.db.deleteSnapshotsByTitle(type, title);
      logger.info(`[日志事件] 源站删除 ${title} → BWiki 已删除`);
    } else {
      logger.warn(`[日志事件] 源站删除 ${title} → BWiki 删除失败，请手动处理`);
    }
  }

  /** 源站移动：删除旧标题，返回新标题（由调用方入队） */
export async function handleMove(
  host: SyncService,type: SnapshotType, oldTitle: string): Promise<string> {
    const newTitle = await host.wiki.getMoveTarget(oldTitle);
    const deleted = await host.wiki.deletePage(
      "target",
      oldTitle,
      `源站页面已移动至 ${newTitle || "新标题"}`,
    );
    if (deleted) {
      await host.db.deleteSnapshotsByTitle(type, oldTitle);
    } else {
      logger.warn(`[日志事件] 源站移动 ${oldTitle} → 旧标题删除失败，保留本地快照`);
    }

    if (!newTitle) {
      logger.warn(`[日志事件] ${oldTitle} 发生移动但未取到目标标题，跳过`);
      return "";
    }
    logger.info(`[日志事件] 源站移动 ${oldTitle} → ${newTitle}`);
    return newTitle;
  }

  // ------------------------------------------------------------ 强制同步（命令）

export async function forceSync(
  host: SyncService,
    type: SnapshotType,
    title: string,
    run: () => Promise<ExecResult>,
  ): Promise<SyncResult> {
    if (host.isLocked) {
      return {
        success: false,
        reason: "busy",
        detail: `「${host.lockLabel}」正在运行，请稍后再试`,
      };
    }

    const snapshotId = DatabaseService.snapshotIdOf(type, title);
    const prev = await host.db.getSnapshot(snapshotId);

    // 忽略名单依然有效：强制同步不等于绕过“永不同步”的约定。
    // 但快照要收敛成 synced，否则这条记录会永远挂在「待同步」里。
    const ignoreRules = await host.db.loadIgnoreRuleSet();
    const ignore = decideIgnore(
      ignoreRules,
      type,
      title,
      type === "page" && DEFAULT_IGNORED_PAGES.has(title),
    );
    if (ignore.ignored) {
      if (prev && prev.sync_status !== "synced") {
        await persistSnapshotOutcome(host, 
          { snapshotId, title, type },
          prev,
          { success: true, reason: "ignored", detail: ignore.message },
          classifySyncResult({ success: true, reason: "ignored" }),
        );
      }
      return { success: true, reason: "ignored", detail: ignore.message };
    }

    try {
      return await host.withSyncLock(`手动同步 ${title}`, async () => {
        // 抛错也要落库：失败必须回到队列重试，不能悄悄什么都没发生
        let exec: ExecResult;
        try {
          exec = await run();
        } catch (error) {
          exec = { success: false, reason: getErrorMessage(error) };
        }
        const outcome = classifySyncResult(exec);
        await persistSnapshotOutcome(host, 
          { snapshotId, title, type },
          prev,
          exec,
          outcome,
        );
        return exec;
      });
    } catch (error) {
      return { success: false, reason: getErrorMessage(error) };
    }
  }

export async function syncSinglePage(
  host: SyncService,pageTitle: string, user = "sync-bot"): Promise<SyncResult> {
    return forceSync(host, "page", pageTitle, () => syncPage(host, pageTitle, user));
  }

export async function syncSingleModule(
  host: SyncService,moduleTitle: string, user = "sync-bot"): Promise<SyncResult> {
    const title = normalizeWatchedTitle("module", moduleTitle);
    return forceSync(host, "module", title, () => syncModule(host, title, user));
  }

export async function syncSingleTemplate(
  host: SyncService,templateTitle: string, user = "sync-bot"): Promise<SyncResult> {
    const title = normalizeWatchedTitle("template", templateTitle);
    return forceSync(host, "template", title, () => syncTemplate(host, title, user));
  }

export async function syncSingleImage(
  host: SyncService,fileName: string): Promise<SyncResult> {
    return forceSync(host, "image", normalizeImageTitle(fileName), () =>
      syncImage(host, fileName),
    );
  }
