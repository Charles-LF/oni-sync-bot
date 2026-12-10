/** 工单反馈页面的数据结构（与后端 FeedbackRow / FeedbackListPage 对齐） */

export type FeedbackStatus = "pending" | "replied" | "closed";
export type FeedbackCommentRole = "user" | "admin" | "system";

export interface FeedbackRow {
  id: number;
  userId: string;
  userName: string;
  channelId: string;
  platform: string;
  content: string;
  status: FeedbackStatus;
  replyContent: string;
  repliedBy: string;
  createdAt: number;
  repliedAt: number;
  closedBy: string;
  closedAt: number;
  closeReason: string;
}

export interface FeedbackComment {
  id: number;
  feedbackId: number;
  userId: string;
  userName: string;
  role: FeedbackCommentRole;
  content: string;
  createdAt: number;
}

export interface FeedbackListPage {
  entries: FeedbackRow[];
  total: number;
  pendingTotal: number;
  repliedTotal: number;
  closedTotal: number;
}

export interface FeedbackReplyResult {
  ok: boolean;
  message: string;
  entry?: FeedbackRow;
}
