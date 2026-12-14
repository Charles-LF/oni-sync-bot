/** 批量写入的分片大小（sqlite 单条语句参数数量有限） */
export const WRITE_CHUNK = 200;

export const SYNC_CONFIG_KEYS = {
  /**
   * recentchanges 的查询游标（只是省流量的起点，**不是正确性水位**）。
   * 漏掉的变更由每日兜底对账与快照比对补齐。
   */
  recentChangesCursor: "recent_changes_cursor",
  /** 上次完整对账完成时间 */
  lastReconcileAt: "last_reconcile_at",
  /** 页面内容校验的轮转位置（无 rev 标记的页面按批次分批校验） */
  pageVerifySkip: "page_verify_skip",
  /** v2 前缀：早期版本写下的结果文案不再展示 */
  lastResultPrefix: "last_result:v2:",
  ignoreSeedVersion: "ignore_seed_version",
  /** 一次性迁移标记：模块改为「只手动同步」后清掉旧的模块快照 */
  moduleManualOnly: "module_manual_only",
  /** 模块检测：首次基线是否已完整入库（有值 = 可以开始检测） */
  moduleBaselineAt: "module_baseline_at",
  /** 模块检测：当前未关闭的模块工单 id */
  moduleTicketId: "module_ticket_id",
  /** 模块检测：该工单已经列过的模块（JSON：标题 → 版本） */
  moduleReportedChanges: "module_reported_changes",
  /** 模板检测：首次基线是否已完整入库（有值 = 可以开始检测） */
  templateBaselineAt: "template_baseline_at",
  /** 模板检测：当前未关闭的模板工单 id */
  templateTicketId: "template_ticket_id",
  /** 模板检测：该工单已经列过的模板（JSON：标题 → 版本） */
  templateReportedChanges: "template_reported_changes",
} as const;
