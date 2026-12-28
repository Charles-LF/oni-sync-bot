import type { Context } from "koishi";
import type {
  FeedbackCommentRole,
  FeedbackCommentRow,
  FeedbackListPage,
  FeedbackListQuery,
  FeedbackRow,
  FeedbackStatus,
} from "./index";

/**
 * 反馈工单的数据访问：工单本体 + 讨论区。
 *
 * 只做读写与状态迁移，不负责推送或权限判断（那些在 `FeedbackPlugin` 里）。
 * 单独成类是因为工单是插件里唯一「多表 + 多状态」的领域，混在通用 CRUD 里
 * 会让 `DatabaseService` 难以阅读。
 */
export class FeedbackRepository {
  constructor(private readonly ctx: Context) {}


  /** 新建工单，返回自增工单号 */
  async createFeedback(entry: {
    userId: string;
    userName?: string;
    channelId: string;
    platform?: string;
    content: string;
  }): Promise<FeedbackRow> {
    const content = (entry.content ?? "").trim();
    if (!content) throw new Error("反馈内容不能为空");

    const created = await this.ctx.database.create("feedbacks", {
      userId: String(entry.userId ?? ""),
      userName: String(entry.userName ?? ""),
      channelId: String(entry.channelId ?? ""),
      platform: String(entry.platform ?? ""),
      content,
      status: "pending",
      replyContent: "",
      repliedBy: "",
      createdAt: Date.now(),
      repliedAt: 0,
      closedBy: "",
      closedAt: 0,
      closeReason: "",
    });
    return created as FeedbackRow;
  }

  async getFeedback(id: number): Promise<FeedbackRow | undefined> {
    const rows = await this.ctx.database.get("feedbacks", { id });
    return rows[0];
  }

  /** 某用户最近一条工单（冷却期判断用） */
  async latestFeedbackOf(userId: string): Promise<FeedbackRow | undefined> {
    const id = String(userId ?? "");
    if (!id) return undefined;
    const rows = await this.ctx.database.get("feedbacks", { userId: id });
    return rows.sort((a, b) => b.createdAt - a.createdAt)[0];
  }

  /**
   * 分页列出工单。
   *
   * 关键词（内容 / 用户 / 群号）在内存里过滤：工单量级是人工处理级，
   * 一次取回几百上千行完全可接受，还能避开各驱动的 LIKE 语法差异。
   */
  async listFeedbacks(query: FeedbackListQuery = {}): Promise<FeedbackListPage> {
    const limit = Math.max(1, Math.min(query.limit ?? 20, 200));
    const offset = Math.max(0, query.offset ?? 0);
    const filter: Record<string, unknown> = {};
    if (query.status) filter.status = query.status;

    const all = await this.ctx.database.get("feedbacks", {}, [
      "id",
      "status",
    ]);
    const pendingTotal = all.filter((row) => row.status === "pending").length;
    const repliedTotal = all.filter((row) => row.status === "replied").length;
    const closedTotal = all.filter((row) => row.status === "closed").length;

    const keyword = (query.keyword ?? "").trim().toLowerCase();
    if (keyword) {
      const rows = await this.ctx.database.get("feedbacks", filter);
      const matched = rows
        .filter(
          (row) =>
            row.content.toLowerCase().includes(keyword) ||
            (row.userName ?? "").toLowerCase().includes(keyword) ||
            row.userId.toLowerCase().includes(keyword) ||
            row.channelId.toLowerCase().includes(keyword),
        )
        .sort((a, b) => b.createdAt - a.createdAt);
      return {
        entries: matched.slice(offset, offset + limit),
        total: matched.length,
        pendingTotal,
        repliedTotal,
        closedTotal,
      };
    }

    const entries = await this.ctx.database.get("feedbacks", filter, {
      sort: { createdAt: "desc" },
      limit,
      offset,
    });
    const total =
      query.status === "pending"
        ? pendingTotal
        : query.status === "replied"
          ? repliedTotal
          : query.status === "closed"
            ? closedTotal
            : all.length;

    return { entries, total, pendingTotal, repliedTotal, closedTotal };
  }

  /** 最近 N 条未关闭工单（命令列表用，按提交时间正序） */
  async listOpenFeedbacks(limit = 10): Promise<FeedbackRow[]> {
    const rows = await this.ctx.database.get("feedbacks", {});
    return rows
      .filter((row) => row.status !== "closed")
      .sort((a, b) => a.createdAt - b.createdAt)
      .slice(0, Math.max(1, limit));
  }

  /**
   * 网页首页用：未关闭工单分页列表（按提交时间倒序，可按 pending/replied 筛选）。
   *
   * 与 `listFeedbacks` 的区别是只返回未关闭工单；计数仍给出三类总数供页签展示。
   */
  async listOpenFeedbacksPage(
    query: {
      status?: FeedbackStatus | "open";
      offset?: number;
      limit?: number;
      keyword?: string;
    } = {},
  ): Promise<FeedbackListPage> {
    const limit = Math.max(1, Math.min(query.limit ?? 10, 100));
    const offset = Math.max(0, query.offset ?? 0);
    const rows = await this.ctx.database.get("feedbacks", {});
    const pendingTotal = rows.filter((row) => row.status === "pending").length;
    const repliedTotal = rows.filter((row) => row.status === "replied").length;
    const closedTotal = rows.filter((row) => row.status === "closed").length;

    let open = rows
      .filter((row) => row.status !== "closed")
      .sort((a, b) => b.createdAt - a.createdAt);
    if (query.status === "pending" || query.status === "replied") {
      open = open.filter((row) => row.status === query.status);
    }

    const keyword = (query.keyword ?? "").trim().toLowerCase();
    if (keyword) {
      open = open.filter(
        (row) =>
          (row.content ?? "").toLowerCase().includes(keyword) ||
          (row.userName ?? "").toLowerCase().includes(keyword) ||
          (row.userId ?? "").toLowerCase().includes(keyword) ||
          (row.channelId ?? "").toLowerCase().includes(keyword),
      );
    }

    return {
      entries: open.slice(offset, offset + limit),
      total: open.length,
      pendingTotal,
      repliedTotal,
      closedTotal,
    };
  }

  /**
   * 每日提醒用：未关闭总数 / 其中还没人回复的条数 / `since` 之后新增的条数 + 最早的 N 条明细。
   *
   * 只查一次表，计数与列表同源，避免「总数 3 条但列表只有 2 条」的错位。
   */
  async feedbackDigest(
    since: number,
    limit = 20,
  ): Promise<{
    openTotal: number;
    pendingTotal: number;
    recentTotal: number;
    entries: FeedbackRow[];
  }> {
    const rows = await this.ctx.database.get("feedbacks", {});
    const sorted = rows
      .filter((row) => row.status !== "closed")
      .sort((a, b) => a.createdAt - b.createdAt);
    return {
      openTotal: sorted.length,
      pendingTotal: sorted.filter((row) => row.status === "pending").length,
      recentTotal: sorted.filter((row) => Number(row.createdAt) >= since).length,
      entries: sorted.slice(0, Math.max(1, limit)),
    };
  }

  /** 工单讨论区（按时间正序） */
  async listFeedbackComments(feedbackId: number): Promise<FeedbackCommentRow[]> {
    const id = Number(feedbackId);
    if (!Number.isInteger(id) || id <= 0) return [];
    const rows = await this.ctx.database.get("feedback_comments", {
      feedbackId: id,
    });
    return rows.sort((a, b) => a.createdAt - b.createdAt);
  }

  /**
   * 往讨论区追加一条（提交者 / 管理员 / 系统）。
   *
   * 已关闭的工单不再接受讨论；管理员回复会同步刷新工单的「最新回复」字段，
   * 方便控制台列表和旧调用方继续读 `replyContent`。
   */
  async addFeedbackComment(
    feedbackId: number,
    entry: {
      userId?: string;
      userName?: string;
      role: FeedbackCommentRole;
      content: string;
    },
  ): Promise<FeedbackCommentRow> {
    const id = Number(feedbackId);
    if (!Number.isInteger(id) || id <= 0) throw new Error("无效的工单号");
    const content = (entry.content ?? "").trim();
    if (!content) throw new Error("内容不能为空");

    const row = await this.getFeedback(id);
    if (!row) throw new Error(`工单 #${id} 不存在`);
    if (row.status === "closed") {
      throw new Error(`工单 #${id} 已关闭，无法继续讨论`);
    }

    const created = (await this.ctx.database.create("feedback_comments", {
      feedbackId: id,
      userId: String(entry.userId ?? ""),
      userName: String(entry.userName ?? ""),
      role: entry.role,
      content,
      createdAt: Date.now(),
    })) as FeedbackCommentRow;

    if (entry.role === "admin") {
      await this.ctx.database.set(
        "feedbacks",
        { id },
        {
          status: "replied" as FeedbackStatus,
          replyContent: content,
          repliedBy: String(entry.userName ?? ""),
          repliedAt: created.createdAt,
        },
      );
    }

    return created;
  }

  /** 管理员回复：写入讨论区并返回刷新后的工单（允许多次回复，形成讨论） */
  async replyFeedback(
    id: number,
    replyContent: string,
    repliedBy: string,
    userId = "",
  ): Promise<FeedbackRow> {
    const content = (replyContent ?? "").trim();
    if (!content) throw new Error("回复内容不能为空");

    await this.addFeedbackComment(id, {
      role: "admin",
      userId: String(userId ?? ""),
      userName: String(repliedBy ?? ""),
      content,
    });
    return (await this.getFeedback(id))!;
  }

  /** 关单：只有具备权限的人才会调用到这里（权限在命令 / 控制台层校验） */
  async closeFeedback(
    id: number,
    closedBy: string,
    reason = "",
  ): Promise<FeedbackRow> {
    const row = await this.getFeedback(id);
    if (!row) throw new Error(`工单 #${id} 不存在`);
    if (row.status === "closed") throw new Error(`工单 #${id} 已经关闭`);

    // 关单理由必填：它是唯一的结单依据（关单视为双方已同步 / 问题已处理）
    const reasonText = String(reason ?? "").trim();
    if (!reasonText) {
      throw new Error("关单理由不能为空（例如：已修复 / 重复反馈）");
    }

    const at = Date.now();
    const patch = {
      status: "closed" as FeedbackStatus,
      closedBy: String(closedBy ?? ""),
      closedAt: at,
      closeReason: reasonText,
    };
    await this.ctx.database.set("feedbacks", { id }, patch);
    await this.ctx.database.create("feedback_comments", {
      feedbackId: id,
      userId: "",
      userName: patch.closedBy,
      role: "system",
      content: patch.closeReason
        ? `关闭了工单：${patch.closeReason}`
        : "关闭了工单",
      createdAt: at,
    });
    return { ...row, ...patch };
  }

  /** 若数据库中不存在该页面，先写入基本数据（含拼音索引） */
}
