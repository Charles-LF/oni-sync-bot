import type { Context } from "koishi";

/**
 * 注册本插件用到的全部数据库表。
 *
 * 只描述字段与主键，不含任何查询逻辑；测试环境没有 `ctx.model` 时直接跳过，
 * 这样纯内存的 fake database 也能直接构造 `DatabaseService`。
 */
export function registerSyncModels(context: Context): void {
  const ctx = context as any;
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
      images: "text",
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
      images: "text",
    },
    { primary: "id", autoInc: true },
  );
}
