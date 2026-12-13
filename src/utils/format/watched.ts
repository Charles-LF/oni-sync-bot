import { formatWikiTime } from "./common";

export interface WatchedChangeLine {
  title: string;
  /** 源站当前版本；空串表示源站已删除 */
  version?: string;
  /** 上次确认的版本 */
  previous?: string;
  user?: string;
  comment?: string;
  timestamp?: string;
  kind: "edit" | "deleted";
}

export interface WatchedChangeTicketInput {
  /** 中文名：模块 / 模板 */
  label: string;
  changes: WatchedChangeLine[];
  /** 正文最多列出多少条，其余只显示数量 */
  limit?: number;
}

/**
 * 模块 / 模板变更提醒（写进反馈工单的正文）。
 *
 * 纯文本：工单内容会同时出现在控制台详情和 QQ 卡片里，
 * 用列表比表格更稳妥（QQ 卡片的 markdown 子集不支持表格）。
 */
export function formatWatchedChangeTicket(
  input: WatchedChangeTicketInput,
): string {
  const label = (input.label ?? "模块").trim() || "模块";
  const command = label === "模板" ? "sync.template" : "sync.module";
  const changes = (input.changes ?? []).filter((change) => change?.title);
  const limit = Math.max(1, input.limit ?? 50);
  const total = changes.length;
  const shown = changes.slice(0, limit);

  const lines: string[] = [
    `🤖 ${label}同步检测：源站有 ${total} 个${label}发生变化，需要手动同步到镜像站`,
    "",
  ];

  shown.forEach((change, index) => {
    lines.push(`${index + 1}. ${change.title}`);
    if (change.kind === "deleted") {
      lines.push(
        `   已从源站删除（上次版本 ${change.previous || "未知"}），请确认镜像站是否需要一并处理`,
      );
    } else {
      lines.push(
        `   版本 ${change.version || "未知"}（上次 ${change.previous || "未知"}）`,
      );
      const at = change.timestamp
        ? formatWikiTime(change.timestamp)
        : "";
      const who = (change.user ?? "").trim();
      if (who || at) {
        lines.push(`   编辑：${who || "未知"}${at ? ` · ${at}` : ""}`);
      }
      const comment = (change.comment ?? "").trim();
      if (comment) lines.push(`   摘要：${comment}`);
    }
  });

  if (total > shown.length) {
    lines.push("", `…另有 ${total - shown.length} 个${label}未列出`);
  }

  lines.push(
    "",
    "处理方式",
    `· 逐个执行 \`${command} <${label}名>\`，成功后会自动记为已处理`,
    "· 全部处理完后关闭本工单；关单即视为源站与镜像站已经同步",
  );

  return lines.join("\n");
}

