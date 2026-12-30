import type { Context } from "koishi";
import { gzipSync } from "node:zlib";
import { rm } from "node:fs/promises";
import type { Config } from "../../config";
import type {
  FeedbackCommentRow,
  FeedbackImage,
  FeedbackListPage,
  FeedbackRow,
  FeedbackStatus,
} from "../../services/database";
import { TtlCache } from "../../utils/cache";
import { formatWikiTime, stripImageMarkup } from "../../utils/format";
import { getErrorMessage, logger } from "../../utils/tools";
import {
  buildClearSessionCookie,
  buildLoginBrowserCookie,
  buildSessionCookie,
  LOGIN_BROWSER_COOKIE,
  parseCookie,
  SESSION_COOKIE,
  SESSION_TTL_MS,
  type SessionRecord,
  type TutorialAuth,
} from "../tutorial/auth";
import { escapeHtml } from "../tutorial/render";
import {
  getRouter,
  resolveTutorialBaseUrl,
  type RouteContext,
  type RouterLike,
} from "../tutorial/router";
import {
  GUEST_VIEWER,
  resolveFeedbackViewer,
  tutorialAdminIds,
  type FeedbackAccessBase,
  type FeedbackViewer,
} from "./access";
import { adminChannels, notifyAdmins, notifyComment } from "./notify";
import {
  feedbackImagePath,
  MAX_FEEDBACK_IMAGES,
  type FeedbackImageStore,
} from "./images";

export interface FeedbackWebDb {
  createFeedback(entry: {
    userId: string;
    userName?: string;
    channelId: string;
    platform?: string;
    content: string;
    images?: FeedbackImage[];
  }): Promise<FeedbackRow>;
  latestFeedbackOf?(userId: string): Promise<FeedbackRow | undefined>;
  getFeedback(id: number): Promise<FeedbackRow | undefined>;
  listOpenFeedbacksPage(query: {
    status?: FeedbackStatus | "open";
    offset?: number;
    limit?: number;
    keyword?: string;
  }): Promise<FeedbackListPage>;
  listFeedbacks(query: {
    status?: FeedbackStatus;
    offset?: number;
    limit?: number;
    keyword?: string;
  }): Promise<FeedbackListPage>;
  listFeedbackComments(feedbackId: number): Promise<FeedbackCommentRow[]>;
  addFeedbackComment(
    feedbackId: number,
    entry: {
      userId?: string;
      userName?: string;
      role: "user" | "admin" | "system";
      content: string;
      images?: FeedbackImage[];
    },
  ): Promise<FeedbackCommentRow>;
}

export interface FeedbackWebHost {
  proactiveStateForChannel?(
    channelId: string,
    platform?: string,
    options?: { refresh?: boolean },
  ): Promise<{ allowed: boolean; known: boolean }>;
  replyAndNotify(
    ctx: Context,
    id: number,
    replyContent: string,
    adminId: string,
    options?: { userId?: string; images?: FeedbackImage[] },
  ): Promise<{
    ok: boolean;
    message: string;
    notified?: boolean;
    warning?: string;
    entry?: FeedbackRow;
  }>;
  closeAndNotify(
    ctx: Context,
    id: number,
    closedBy: string,
    reason: string,
  ): Promise<{
    ok: boolean;
    message: string;
    notified?: boolean;
    warning?: string;
    entry?: FeedbackRow;
  }>;
}

export interface FeedbackWebDeps {
  auth: TutorialAuth;
  db: FeedbackWebDb;
  sync?: any;
  host: FeedbackWebHost;
  /** 宿主 FeedbackPlugin 的 ctx（带 oniDb / oniSync / bots），用于调用 host 方法 */
  ctx?: Context;
  /** Koishi database（查 binding / user / channel） */
  database?: any;
  bots?: Iterable<any>;
  imageStore?: FeedbackImageStore;
  config: Config;
  memberCacheTtlMs?: number;
}

const PAGE_SIZE = 10;
const MAX_REPLY_LENGTH = 2000;
const MAX_CLOSE_REASON_LENGTH = 500;

function headerValue(
  headers: RouteContext["headers"],
  name: string,
): string | undefined {
  if (!headers) return undefined;
  const lower = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() !== lower) continue;
    const value = headers[key];
    return Array.isArray(value) ? value.join("; ") : value;
  }
  return undefined;
}

function queryString(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value) && typeof value[0] === "string") return value[0];
  return "";
}

function compressText(
  c: RouteContext,
  text: string,
): { payload: string | Buffer; compressed: boolean } {
  if (text.length < 1024) return { payload: text, compressed: false };
  const accept = headerValue(c.headers, "accept-encoding") || "";
  if (!/\bgzip\b/i.test(accept)) return { payload: text, compressed: false };
  try {
    const buffer = gzipSync(Buffer.from(text, "utf8"), { level: 6 });
    if (buffer.length >= Buffer.byteLength(text, "utf8")) {
      return { payload: text, compressed: false };
    }
    return { payload: buffer, compressed: true };
  } catch {
    return { payload: text, compressed: false };
  }
}

function sendTextResponse(
  c: RouteContext,
  status: number,
  payload: string,
  contentType: string,
  cacheControl: string,
): void {
  const { payload: body, compressed } = compressText(c, payload);
  c.status = status;
  c.set("X-Content-Type-Options", "nosniff");
  c.set("Cache-Control", cacheControl);
  c.set("Vary", "Accept-Encoding");
  if (compressed) c.set("Content-Encoding", "gzip");
  c.body = body;
  c.set("Content-Type", contentType);
  c.set(
    "Content-Length",
    String(
      Buffer.isBuffer(body) ? body.length : Buffer.byteLength(body, "utf8"),
    ),
  );
}

function sendHtml(
  c: RouteContext,
  status: number,
  html: string,
  cacheControl = "no-cache",
): void {
  sendTextResponse(c, status, html, "text/html; charset=utf-8", cacheControl);
}

function sendJson(c: RouteContext, status: number, payload: unknown): void {
  sendTextResponse(
    c,
    status,
    JSON.stringify(payload),
    "application/json; charset=utf-8",
    "no-store",
  );
}

function parseBody(
  c: RouteContext,
  allowEmpty = false,
): Record<string, unknown> | null {
  let body = c.request?.body;
  if (typeof body === "string") {
    if (!body.trim() && allowEmpty) return {};
    try {
      body = JSON.parse(body);
    } catch {
      return null;
    }
  }
  if (body === undefined || body === null) return allowEmpty ? {} : null;
  if (typeof body !== "object" || Array.isArray(body)) return null;
  return body as Record<string, unknown>;
}

interface UploadedFileLike {
  filepath?: string;
  path?: string;
  originalFilename?: string;
  name?: string;
  mimetype?: string;
  type?: string;
  size?: number;
}

function pickUploadedFile(c: RouteContext): UploadedFileLike | null {
  const files = c.request?.files;
  if (!files || typeof files !== "object") return null;
  const record = files as Record<string, unknown>;
  const candidates: unknown[] = [
    record.file,
    record["file[]"],
    ...Object.values(record),
  ];
  for (const candidate of candidates) {
    const value = Array.isArray(candidate) ? candidate[0] : candidate;
    if (value && typeof value === "object") {
      return value as UploadedFileLike;
    }
  }
  return null;
}

function safeJsonForScript(value: unknown): string {
  return JSON.stringify(value).replace(/</g, "\\u003c");
}

function statusLabel(status?: FeedbackStatus): string {
  if (status === "closed") return "已关闭";
  if (status === "replied") return "已回复";
  return "待回复";
}

function formatTime(ts: number): string {
  if (!ts || !Number.isFinite(Number(ts))) return "-";
  try {
    return formatWikiTime(new Date(Number(ts)).toISOString());
  } catch {
    return "-";
  }
}

function feedbackListUrl(params: {
  mode?: "open" | "closed";
  status?: string;
  keyword?: string;
  page?: number;
}): string {
  const path = params.mode === "closed" ? "/feedback/closed" : "/feedback";
  const query = new URLSearchParams();
  if (params.mode !== "closed" && params.status && params.status !== "open") {
    query.set("status", params.status);
  }
  if (params.keyword) query.set("q", params.keyword);
  if (params.page && params.page > 1) query.set("page", String(params.page));
  const text = query.toString();
  return text ? `${path}?${text}` : path;
}

// ------------------------------------------------------------ 页面样式

const FEEDBACK_STYLES = `
:root {
  --bg: #f5f7fb;
  --bg-soft: #eef2f8;
  --card: #ffffff;
  --text: #1f2937;
  --text-soft: #4b5563;
  --muted: #6b7280;
  --border: #e5e7eb;
  --border-strong: #d1d5db;
  --accent: #2563eb;
  --accent-dark: #1d4ed8;
  --accent-soft: #eff6ff;
  --ok: #15803d;
  --ok-soft: #dcfce7;
  --warn: #b45309;
  --warn-soft: #fef3c7;
  --danger: #dc2626;
  --danger-soft: #fee2e2;
  --radius: 16px;
  --radius-sm: 10px;
  --shadow: 0 10px 30px rgba(15, 23, 42, 0.06);
}
* { box-sizing: border-box; }
.hidden { display: none !important; }
html { -webkit-text-size-adjust: 100%; }
body {
  margin: 0;
  background: var(--bg);
  color: var(--text);
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC",
    "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans SC", sans-serif;
  line-height: 1.7;
  font-size: 15px;
}
body.modal-open { overflow: hidden; }
a { color: var(--accent); text-decoration: none; }
a:hover { text-decoration: underline; }
button, input, textarea, select { font: inherit; }
img { max-width: 100%; }
.site-header {
  position: sticky;
  top: 0;
  z-index: 20;
  background: rgba(255, 255, 255, 0.92);
  backdrop-filter: blur(10px);
  border-bottom: 1px solid var(--border);
}
.site-header-inner {
  max-width: 1080px;
  margin: 0 auto;
  padding: 14px 22px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 18px;
}
.brand {
  display: inline-flex;
  align-items: baseline;
  gap: 8px;
  font-weight: 800;
  font-size: 20px;
  color: var(--text);
  letter-spacing: -0.01em;
  white-space: nowrap;
  flex: 0 0 auto;
}
.brand:hover { text-decoration: none; }
.brand span { color: var(--accent); }
.site-nav {
  display: flex;
  align-items: center;
  gap: 16px;
  font-size: 14px;
  flex-wrap: nowrap;
  flex: 0 0 auto;
}
.site-nav a { color: var(--text-soft); font-weight: 500; white-space: nowrap; }
.site-nav a:hover, .site-nav a.active { color: var(--accent); text-decoration: none; }
.site-nav a.active { font-weight: 700; }
.nav-cta {
  padding: 6px 12px;
  border: 1px solid var(--border);
  border-radius: 999px;
  background: var(--card);
  color: var(--text) !important;
}
.nav-user {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  color: var(--text-soft);
  font-size: 13px;
  max-width: 220px;
}
.nav-user-name {
  max-width: 150px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: 600;
  color: var(--text);
}
.logout-form { display: inline-flex; margin: 0; }
.nav-logout {
  border: 0;
  padding: 0;
  background: transparent;
  color: var(--text-soft);
  font: inherit;
  font-size: 14px;
  font-weight: 500;
  white-space: nowrap;
  cursor: pointer;
}
.nav-logout:hover { color: var(--danger); }
.container { max-width: 1080px; margin: 0 auto; padding: 30px 22px 70px; }
.page-hero { margin-bottom: 18px; }
.page-hero h1 {
  margin: 0 0 8px;
  font-size: 30px;
  line-height: 1.25;
  letter-spacing: -0.02em;
}
.page-hero p { margin: 0; color: var(--muted); font-size: 14px; }
.viewer-line {
  display: flex;
  align-items: center;
  gap: 8px 12px;
  flex-wrap: wrap;
  margin-top: 14px;
  color: var(--text-soft);
  font-size: 13px;
}
.viewer-chip {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  max-width: 100%;
  padding: 4px 12px 4px 4px;
  border: 1px solid var(--border);
  border-radius: 999px;
  background: var(--card);
  box-shadow: 0 2px 8px rgba(15, 23, 42, 0.05);
}
.viewer-avatar {
  width: 26px;
  height: 26px;
  border-radius: 50%;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  background: linear-gradient(135deg, #60a5fa, #2563eb);
  color: #fff;
  font-size: 12px;
  font-weight: 700;
}
.viewer-avatar.guest {
  background: linear-gradient(135deg, #cbd5e1, #94a3b8);
}
.viewer-name {
  max-width: 180px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 13px;
  font-weight: 600;
  color: var(--text);
}
.viewer-perm { color: var(--muted); font-size: 12px; line-height: 1.5; }
.viewer-login {
  font-size: 13px;
  font-weight: 600;
  color: var(--accent);
  white-space: nowrap;
}
.page-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 12px;
  margin-bottom: 18px;
  background: var(--card);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 12px 14px;
  box-shadow: var(--shadow);
}
.search-form { display: flex; gap: 8px; flex: 1; min-width: 240px; }
.search-input {
  flex: 1;
  min-width: 0;
  height: 38px;
  padding: 0 12px;
  border: 1px solid var(--border);
  border-radius: 10px;
  outline: none;
  background: #fbfcfe;
  color: var(--text);
}
.search-input:focus { border-color: var(--accent); background: var(--card); }
.tabs { display: flex; flex-wrap: wrap; gap: 6px; }
.tab {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 5px 11px;
  border-radius: 999px;
  border: 1px solid var(--border);
  background: var(--card);
  color: var(--text-soft);
  font-size: 13px;
  white-space: nowrap;
}
.tab:hover { border-color: var(--accent); color: var(--accent); text-decoration: none; }
.tab.active { background: var(--accent); border-color: var(--accent); color: #fff; font-weight: 600; }
.tab-count { font-size: 11px; opacity: 0.85; }
.btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 38px;
  padding: 0 14px;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--card);
  color: var(--text);
  cursor: pointer;
  font-size: 13px;
  font-weight: 500;
  white-space: nowrap;
  transition: background 0.15s ease, border-color 0.15s ease;
}
.btn:hover { background: var(--bg-soft); text-decoration: none; }
.btn.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
.btn.primary:hover { background: var(--accent-dark); }
.btn.danger { color: var(--danger); border-color: #fecaca; }
.btn.danger:hover { background: var(--danger-soft); }
.btn:disabled { opacity: 0.55; cursor: not-allowed; }
.ticket-list { display: grid; gap: 18px; }
.ticket-card {
  background: var(--card);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 20px 22px 18px;
  box-shadow: var(--shadow);
}
.ticket-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  margin-bottom: 12px;
}
.ticket-title {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 7px;
  font-size: 17px;
  font-weight: 700;
  line-height: 1.4;
}
.ticket-title .ticket-id { color: var(--text); }
.ticket-title .ticket-id:hover { color: var(--accent); text-decoration: none; }
.ticket-brand { color: var(--text-soft); font-weight: 600; font-size: 14px; }
.ticket-sep { color: var(--border-strong); font-weight: 400; }
.status-badge {
  display: inline-flex;
  align-items: center;
  padding: 1px 9px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
  line-height: 1.7;
  white-space: nowrap;
}
.status-badge.status-pending { background: var(--warn-soft); color: var(--warn); }
.status-badge.status-replied { background: var(--accent-soft); color: var(--accent-dark); }
.status-badge.status-closed { background: var(--bg-soft); color: var(--muted); }
.ticket-meta {
  display: grid;
  gap: 5px;
  padding: 10px 12px;
  border-radius: var(--radius-sm);
  background: #fbfcfe;
  border: 1px solid var(--border);
  color: var(--text-soft);
  font-size: 13px;
}
.meta-row { display: flex; align-items: baseline; gap: 7px; flex-wrap: wrap; }
.meta-row code {
  padding: 1px 6px;
  border-radius: 5px;
  background: var(--bg-soft);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 12px;
  word-break: break-all;
}
.ticket-section {
  margin-top: 14px;
  padding-top: 14px;
  border-top: 1px solid var(--border);
}
.section-label {
  font-size: 12px;
  font-weight: 700;
  color: var(--muted);
  margin-bottom: 8px;
  letter-spacing: 0.01em;
}
.ticket-content {
  font-size: 14px;
  color: var(--text);
  white-space: pre-wrap;
  word-break: break-word;
}
.comment-list { display: grid; gap: 10px; }
.comment-item {
  padding: 10px 12px;
  border-radius: var(--radius-sm);
  background: #fbfcfe;
  border: 1px solid var(--border);
}
.comment-meta {
  display: flex;
  align-items: center;
  gap: 7px;
  flex-wrap: wrap;
  color: var(--muted);
  font-size: 12px;
  margin-bottom: 4px;
}
.comment-meta strong { color: var(--text-soft); font-weight: 600; }
.comment-content {
  font-size: 14px;
  color: var(--text);
  white-space: pre-wrap;
  word-break: break-word;
}
.ticket-images {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  margin-top: 12px;
}
.ticket-image-link {
  display: block;
  flex: 0 0 auto;
  border: 1px solid var(--border);
  border-radius: 10px;
  overflow: hidden;
  background: #f8fafc;
  line-height: 0;
}
.ticket-image-link:hover { border-color: var(--accent); box-shadow: 0 4px 14px rgba(15, 23, 42, 0.12); }
.ticket-image-link img {
  display: block;
  width: 180px;
  height: 135px;
  max-width: 100%;
  object-fit: cover;
}
.comment-empty { color: var(--muted); font-size: 13px; }
.ticket-discussion {
  margin-top: 14px;
  padding-top: 12px;
  border-top: 1px solid var(--border);
}
.ticket-discussion > summary {
  list-style: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  cursor: pointer;
  color: var(--muted);
  font-size: 12px;
  font-weight: 700;
  letter-spacing: 0.01em;
  user-select: none;
}
.ticket-discussion > summary::-webkit-details-marker { display: none; }
.ticket-discussion > summary:hover { color: var(--accent); }
.discussion-toggle { font-size: 12px; font-weight: 500; color: var(--accent); }
.ticket-discussion[open] .discussion-toggle { color: var(--muted); }
.discussion-body { margin-top: 10px; }
.ticket-discussion-empty {
  margin-top: 14px;
  padding-top: 12px;
  border-top: 1px solid var(--border);
  color: var(--muted);
  font-size: 12px;
  font-weight: 700;
}
.ticket-actions {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 10px;
  margin-top: 16px;
  padding-top: 14px;
  border-top: 1px solid var(--border);
}
.ticket-actions .btn { width: 100%; height: 40px; }
.close-info {
  margin-top: 14px;
  padding: 11px 13px;
  border-radius: var(--radius-sm);
  background: var(--bg-soft);
  border: 1px solid var(--border);
  color: var(--text-soft);
  font-size: 13px;
}
.role-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 21px;
  padding: 0 7px;
  border: 1px solid rgba(255, 255, 255, 0.08);
  border-radius: 5px;
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.01em;
  line-height: 1;
  white-space: nowrap;
  background: linear-gradient(180deg, #334155 0%, #263244 100%);
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.12),
    0 1px 2px rgba(15, 23, 42, 0.28);
  text-shadow: 0 1px 1px rgba(0, 0, 0, 0.25);
}
.role-badge.admin {
  color: #fff;
  background: linear-gradient(180deg, #ffd970 0%, #f7b731 52%, #d99112 100%);
  border-color: #b7790a;
  box-shadow: 0 2px 0 #9a6306, 0 3px 6px rgba(120, 70, 0, 0.22),
    inset 0 1px 0 rgba(255, 255, 255, 0.55);
}
.role-badge.wiki { color: #58b7ff; }
.role-badge.user {
  color: #cbd5e1;
  background: linear-gradient(180deg, #3b475a 0%, #2d3748 100%);
}
.role-badge.system {
  color: #94a3b8;
  background: linear-gradient(180deg, #374151 0%, #28303d 100%);
  text-shadow: none;
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.08),
    0 1px 2px rgba(15, 23, 42, 0.18);
}
.pagination {
  display: flex;
  justify-content: center;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 22px;
}
.page-link, .page-current, .page-gap {
  min-width: 34px;
  height: 34px;
  padding: 0 10px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 9px;
  font-size: 13px;
  border: 1px solid var(--border);
  background: var(--card);
  color: var(--text-soft);
}
.page-link:hover { border-color: var(--accent); color: var(--accent); text-decoration: none; }
.page-current { background: var(--accent); border-color: var(--accent); color: #fff; font-weight: 600; }
.page-gap { border-color: transparent; background: transparent; color: var(--muted); }
.empty {
  background: var(--card);
  border: 1px dashed var(--border-strong);
  border-radius: var(--radius);
  padding: 46px 24px;
  text-align: center;
  color: var(--muted);
}
.empty h2 { margin: 0 0 8px; color: var(--text); font-size: 19px; }
.empty p { margin: 0 0 14px; }
.breadcrumb { margin-bottom: 16px; font-size: 13px; color: var(--muted); }
.breadcrumb a { color: var(--muted); }
.breadcrumb a:hover { color: var(--accent); }
.message-card, .guide-card {
  background: var(--card);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  box-shadow: var(--shadow);
  padding: 32px 34px;
  max-width: 720px;
  margin: 26px auto;
}
.message-card h1, .guide-card h1 { margin: 0 0 12px; font-size: 25px; }
.guide-card .lead { margin: 0 0 22px; color: var(--text-soft); }
.guide-steps { margin: 0 0 22px; padding-left: 22px; display: grid; gap: 13px; }
.guide-steps li { padding-left: 4px; color: var(--text-soft); }
.guide-tip {
  padding: 12px 14px;
  border-radius: var(--radius-sm);
  background: var(--accent-soft);
  color: #1e40af;
  font-size: 13px;
  margin-bottom: 20px;
}
.confirm-box {
  padding: 18px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: #fbfcfe;
  margin-bottom: 20px;
}
.confirm-label { font-size: 12px; color: var(--muted); margin-bottom: 8px; }
.confirm-code-row { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.confirm-code {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 22px;
  font-weight: 700;
  letter-spacing: 0.08em;
  padding: 8px 14px;
  border-radius: 10px;
  background: var(--accent-soft);
  border: 1px solid #cfe0ff;
  color: var(--accent-dark);
}
.confirm-status { font-size: 13px; color: var(--muted); margin-top: 14px; }
.confirm-status.ok { color: var(--ok); }
.confirm-status.error { color: var(--danger); }
.guide-actions { display: flex; flex-wrap: wrap; gap: 10px; }
.footer-note {
  max-width: 1080px;
  margin: 0 auto;
  padding: 0 22px 34px;
  color: var(--muted);
  font-size: 12px;
  text-align: center;
}
.footer-links {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  align-items: center;
  gap: 4px 10px;
}
.footer-links a { color: var(--muted); }
.footer-links a:hover { color: var(--accent); }
/* 弹窗 */
.modal-mask {
  position: fixed;
  inset: 0;
  z-index: 60;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 18px;
  background: rgba(15, 23, 42, 0.55);
  backdrop-filter: blur(3px);
  overflow-y: auto;
}
.modal-card {
  width: 100%;
  max-width: 560px;
  background: var(--card);
  border-radius: var(--radius);
  box-shadow: 0 24px 70px rgba(15, 23, 42, 0.3);
  padding: 20px 22px 18px;
  margin: auto;
}
.modal-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 12px;
}
.modal-head h3 { margin: 0; font-size: 18px; }
.modal-close {
  border: 0;
  background: transparent;
  color: var(--muted);
  font-size: 24px;
  line-height: 1;
  cursor: pointer;
  padding: 2px 6px;
  border-radius: 8px;
}
.modal-close:hover { background: var(--bg-soft); color: var(--text); }
.modal-body { display: grid; gap: 10px; }
.modal-foot {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  flex-wrap: wrap;
  margin-top: 16px;
}
.modal-note { margin: 0; color: var(--muted); font-size: 13px; }
.modal-notice {
  padding: 11px 13px;
  border-radius: var(--radius-sm);
  background: var(--accent-soft);
  color: #1e40af;
  font-size: 13px;
  margin: 0;
}
.modal-notice.warning { background: var(--warn-soft); color: var(--warn); }
.field-label { font-size: 13px; font-weight: 600; color: var(--text-soft); }
.modal-textarea, .modal-input {
  width: 100%;
  border: 1px solid var(--border);
  border-radius: 10px;
  padding: 9px 11px;
  outline: none;
  background: #fbfcfe;
  color: var(--text);
  font: inherit;
  font-size: 14px;
}
.modal-textarea { resize: vertical; min-height: 110px; }
.modal-textarea:focus, .modal-input:focus {
  border-color: var(--accent);
  background: var(--card);
  box-shadow: 0 0 0 3px rgba(37, 99, 235, 0.12);
}
.modal-result {
  padding: 10px 12px;
  border-radius: var(--radius-sm);
  font-size: 13px;
  line-height: 1.6;
  white-space: pre-wrap;
  word-break: break-word;
}
.modal-result.error { background: var(--danger-soft); color: var(--danger); }
.modal-result.warning { background: var(--warn-soft); color: var(--warn); }
.modal-result.success { background: var(--ok-soft); color: var(--ok); }
.hero-actions { margin-top: 12px; display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.upload-block { display: grid; gap: 6px; }
.upload-input { font-size: 12px; color: var(--text-soft); max-width: 100%; }
.upload-preview { display: flex; flex-wrap: wrap; gap: 8px; }
.upload-preview-item {
  position: relative;
  width: 84px;
  height: 84px;
  border-radius: 8px;
  overflow: hidden;
  border: 1px solid var(--border);
  background: #f8fafc;
}
.upload-preview-item img { width: 100%; height: 100%; object-fit: cover; display: block; }
.upload-remove {
  position: absolute;
  top: 2px;
  right: 2px;
  width: 20px;
  height: 20px;
  border: 0;
  border-radius: 50%;
  background: rgba(15, 23, 42, 0.72);
  color: #fff;
  font-size: 14px;
  line-height: 1;
  cursor: pointer;
}
.upload-status { font-size: 12px; color: var(--muted); min-height: 16px; }
.upload-status.error { color: var(--danger); }
.upload-status.ok { color: var(--ok); }
.toast {
  position: fixed;
  left: 50%;
  bottom: 26px;
  z-index: 80;
  transform: translateX(-50%);
  max-width: min(92vw, 520px);
  padding: 10px 16px;
  border-radius: 999px;
  background: #111827;
  color: #fff;
  font-size: 13px;
  box-shadow: 0 10px 30px rgba(15, 23, 42, 0.25);
}
@media (max-width: 720px) {
  .site-header-inner { padding: 12px 14px; gap: 10px; }
  .site-nav { gap: 10px; font-size: 13px; overflow-x: auto; }
  .site-nav .nav-secondary { display: none; }
  .brand { font-size: 18px; }
  .container { padding: 20px 14px 60px; }
  .page-hero h1 { font-size: 25px; }
  .ticket-card { padding: 16px 14px 14px; }
  .ticket-actions { grid-template-columns: 1fr; }
  .message-card, .guide-card { padding: 22px 16px; }
  .modal-card { padding: 16px 14px 14px; }
}
`;

// ------------------------------------------------------------ 渲染

function viewerInitial(name: string): string {
  const text = String(name ?? "").trim();
  if (!text) return "?";
  return Array.from(text)[0]!.toUpperCase();
}

/** 昵称过长时只展示前 15 个字符（超出部分用省略号） */
function shortName(name: unknown, max = 15): string {
  const text = String(name ?? "").trim();
  if (!text) return "";
  const chars = Array.from(text);
  return chars.length > max ? `${chars.slice(0, max).join("")}…` : text;
}

function viewerRoleBadge(viewer: FeedbackViewer): string {
  if (!viewer.loggedIn) return "";
  if (viewer.role === "admin") {
    return `<span class="role-badge admin">管理员</span>`;
  }
  if (viewer.role === "wiki") {
    return `<span class="role-badge wiki">wiki组</span>`;
  }
  return `<span class="role-badge user">普通用户</span>`;
}

function renderFeedbackLayout(options: {
  title: string;
  body: string;
  viewer: FeedbackViewer;
  active?: "open" | "closed";
}): string {
  const viewerHtml = options.viewer.loggedIn
    ? `<span class="nav-user" title="${escapeHtml(options.viewer.displayName)}"><span class="nav-user-name">${escapeHtml(shortName(options.viewer.displayName))}</span>${viewerRoleBadge(options.viewer)}</span>`
    : `<a class="nav-cta" href="/feedback/login">登录</a>`;
  const logoutHtml = options.viewer.loggedIn
    ? `<form class="logout-form nav-secondary" method="post" action="/feedback/logout"><button type="submit" class="nav-logout" title="退出当前账号">退出</button></form>`
    : "";

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(options.title)}</title>
<style>${FEEDBACK_STYLES}</style>
</head>
<body>
<header class="site-header">
  <div class="site-header-inner">
    <a class="brand" href="/feedback">缺氧<span>工单</span></a>
    <nav class="site-nav">
      <a href="/feedback" class="${options.active === "open" ? "active" : ""}">未关闭工单</a>
      <a href="/feedback/closed" class="${options.active === "closed" ? "active" : ""}">已关闭</a>
      <a class="nav-secondary" href="/tutorials">教程</a>
      ${viewerHtml}
      ${logoutHtml}
    </nav>
  </div>
</header>
<main class="container">
${options.body}
</main>
<footer class="footer-note">
  <div class="footer-links">
    <a href="/tutorial/terms">用户协议</a>
    <span>·</span>
    <a href="https://beian.miit.gov.cn/" target="_blank" rel="noopener">蜀ICP备2023018608号</a>
  </div>
</footer>
</body>
</html>`;
}

function renderMessagePage(title: string, message: string): string {
  return renderFeedbackLayout({
    title,
    viewer: { ...GUEST_VIEWER },
    body: `<section class="message-card">
  <h1>${escapeHtml(title)}</h1>
  <p>${escapeHtml(message)}</p>
  <p><a class="btn" href="/feedback">返回工单首页</a></p>
</section>`,
  });
}

function renderCommentRoleBadge(
  comment: FeedbackCommentRow,
  adminIds: Set<string>,
): string {
  if (comment.role === "system") {
    return `<span class="role-badge system">系统</span>`;
  }
  if (comment.role === "admin") {
    const uid = String(comment.userId ?? "").trim();
    if (uid && adminIds.has(uid)) {
      return `<span class="role-badge admin">管理员</span>`;
    }
    if (uid) {
      return `<span class="role-badge wiki">wiki组</span>`;
    }
    return `<span class="role-badge admin">管理员</span>`;
  }
  return `<span class="role-badge user">提交者</span>`;
}

function renderTicketImages(images: FeedbackImage[] | undefined): string {
  const list = (images ?? []).filter(
    (image) => image && typeof image.file === "string" && image.file,
  );
  if (list.length === 0) return "";
  return `<div class="ticket-images">${list
    .map((image, index) => {
      const src = feedbackImagePath(image.file);
      return `<a class="ticket-image-link" href="${escapeHtml(src)}" target="_blank" rel="noopener" title="点击查看大图"><img src="${escapeHtml(src)}" alt="图片 ${index + 1}" loading="lazy"></a>`;
    })
    .join("")}</div>`;
}

function renderTicketComments(
  comments: FeedbackCommentRow[],
  adminIds: Set<string>,
): string {
  if (!comments || comments.length === 0) {
    return `<div class="comment-empty">暂无讨论</div>`;
  }
  return `<div class="comment-list">
${comments
  .map(
    (comment) => `<div class="comment-item">
  <div class="comment-meta">
    ${renderCommentRoleBadge(comment, adminIds)}
    <strong title="${escapeHtml(comment.userName || "")}">${escapeHtml(shortName(comment.userName || "未知"))}</strong>
    <span>${formatTime(comment.createdAt)}</span>
  </div>
  <div class="comment-content">${escapeHtml(stripImageMarkup(comment.content) || ((comment.images ?? []).length ? "（见图片）" : ""))}</div>
  ${renderTicketImages(comment.images)}
</div>`,
  )
  .join("\n")}
</div>`;
}

function renderTicketCard(
  row: FeedbackRow,
  comments: FeedbackCommentRow[],
  adminIds: Set<string>,
  options: { detailLink?: boolean; collapseDiscussion?: boolean } = {},
): string {
  const open = row.status !== "closed";
  const titleHref = `/feedback/t/${row.id}`;
  const title = options.detailLink
    ? `<h1 class="ticket-id">工单 #${row.id}</h1>`
    : `<a class="ticket-id" href="${titleHref}">工单 #${row.id}</a>`;
  const closeReason = stripImageMarkup(row.closeReason);
  const closeInfo = open
    ? ""
    : `<div class="close-info">
  🔒 由 <strong>${escapeHtml(row.closedBy || "管理员")}</strong> 于 ${formatTime(row.closedAt)} 关闭${
    closeReason
      ? ` · 理由：${escapeHtml(closeReason)}`
      : ""
  }
</div>`;
  const actions = open
    ? `<div class="ticket-actions">
  <button type="button" class="btn primary" data-action="reply" data-id="${row.id}">✏️ 回复</button>
  <button type="button" class="btn danger" data-action="close" data-id="${row.id}">🔒 关闭工单</button>
</div>`
    : "";
  const collapseDiscussion = options.collapseDiscussion !== false;
  const discussionHtml = collapseDiscussion
    ? comments.length > 0
      ? `<details class="ticket-discussion">
  <summary><span>💬 讨论（${comments.length} 条）</span><span class="discussion-toggle">展开 / 收起</span></summary>
  <div class="discussion-body">${renderTicketComments(comments, adminIds)}</div>
</details>`
      : `<div class="ticket-discussion-empty">💬 讨论（0 条）</div>`
    : `<section class="ticket-section">
  <div class="section-label">💬 讨论（${comments.length} 条）</div>
  ${renderTicketComments(comments, adminIds)}
</section>`;

  return `<article class="ticket-card" data-id="${row.id}" data-user-id="${escapeHtml(row.userId)}" data-status="${escapeHtml(row.status)}">
  <header class="ticket-head">
    <div class="ticket-title">
      <span>🛠️</span>
      <span class="ticket-brand">缺氧 BWiki</span>
      <span class="ticket-sep">|</span>
      ${title}
      <span class="status-badge status-${escapeHtml(row.status)}">${statusLabel(row.status)}</span>
    </div>
  </header>
  <div class="ticket-meta">
    <div class="meta-row"><span>👤</span> 提交者：<strong title="${escapeHtml(row.userName || "")}">${escapeHtml(shortName(row.userName || "未知"))}</strong></div>
    <div class="meta-row"><span>🕒</span> 提交时间：${formatTime(row.createdAt)}</div>
    <div class="meta-row"><span>💬</span> 频道：<code>${escapeHtml(row.channelId || "未知")}</code></div>
  </div>
  <section class="ticket-section">
    <div class="section-label">📝 反馈内容</div>
    <div class="ticket-content">${escapeHtml(stripImageMarkup(row.content) || ((row.images ?? []).length ? "（见图片）" : ""))}</div>
    ${renderTicketImages(row.images)}
  </section>
  ${discussionHtml}
  ${closeInfo}
  ${actions}
</article>`;
}

function renderPagination(options: {
  page: number;
  totalPages: number;
  buildUrl: (page: number) => string;
}): string {
  if (options.totalPages <= 1) return "";
  const current = Math.min(Math.max(1, options.page), options.totalPages);
  const pages: Array<number | "gap"> = [];
  for (let i = 1; i <= options.totalPages; i++) {
    if (
      i === 1 ||
      i === options.totalPages ||
      Math.abs(i - current) <= 1
    ) {
      pages.push(i);
    } else if (pages[pages.length - 1] !== "gap") {
      pages.push("gap");
    }
  }
  const links = pages
    .map((item) => {
      if (item === "gap") return `<span class="page-gap">…</span>`;
      if (item === current) {
        return `<span class="page-current">${item}</span>`;
      }
      return `<a class="page-link" href="${escapeHtml(options.buildUrl(item))}">${item}</a>`;
    })
    .join("\n");
  return `<nav class="pagination" aria-label="分页">
${current > 1 ? `<a class="page-link" href="${escapeHtml(options.buildUrl(current - 1))}">上一页</a>` : ""}
${links}
${current < options.totalPages ? `<a class="page-link" href="${escapeHtml(options.buildUrl(current + 1))}">下一页</a>` : ""}
</nav>`;
}

function renderModalMarkup(): string {
  return `<div id="fb-modal" class="modal-mask hidden" role="dialog" aria-modal="true" aria-labelledby="fb-modal-title">
  <div class="modal-card">
    <header class="modal-head">
      <h3 id="fb-modal-title">工单操作</h3>
      <button type="button" class="modal-close" id="fb-modal-close" aria-label="关闭">×</button>
    </header>
    <div class="modal-body" id="fb-modal-body"></div>
    <footer class="modal-foot" id="fb-modal-foot"></footer>
  </div>
</div>
<div id="fb-toast" class="toast hidden" role="status"></div>`;
}

const MODAL_SCRIPT = `<script>
(function () {
  "use strict";
  var VIEWER = __VIEWER_JSON__;
  var modal = document.getElementById("fb-modal");
  if (!modal) return;
  var titleEl = document.getElementById("fb-modal-title");
  var bodyEl = document.getElementById("fb-modal-body");
  var footEl = document.getElementById("fb-modal-foot");
  var closeBtn = document.getElementById("fb-modal-close");
  var toastEl = document.getElementById("fb-toast");
  var toastTimer = null;
  var needsReload = false;

  function clearNode(node) {
    while (node && node.firstChild) node.removeChild(node.firstChild);
  }
  function make(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }
  function openModal() {
    modal.classList.remove("hidden");
    document.body.classList.add("modal-open");
  }
  function closeModal() {
    modal.classList.add("hidden");
    document.body.classList.remove("modal-open");
    clearNode(bodyEl);
    clearNode(footEl);
    if (needsReload) {
      needsReload = false;
      window.location.reload();
    }
  }
  function showToast(text) {
    if (!toastEl) return;
    toastEl.textContent = text;
    toastEl.classList.remove("hidden");
    window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(function () {
      toastEl.classList.add("hidden");
    }, 5000);
  }
  function setResult(box, kind, text) {
    box.className = "modal-result " + kind;
    box.textContent = text;
    box.classList.remove("hidden");
  }
  function addFootButton(label, className, onClick) {
    var btn = make("button", "btn " + (className || ""), label);
    btn.type = "button";
    btn.addEventListener("click", onClick);
    footEl.appendChild(btn);
    return btn;
  }
  function promptLogin(message) {
    bodyEl.appendChild(make("p", "modal-notice", message));
    var link = make("a", "btn primary", "去登录");
    link.href = "/feedback/login";
    footEl.appendChild(link);
    addFootButton("取消", "", closeModal);
  }
  function postJson(url, payload) {
    return fetch(url, {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        return { status: res.status, data: data || {} };
      });
    });
  }
  function compressImageFile(file) {
    return new Promise(function (resolve) {
      if (!file || file.size <= 512 * 1024 || /^image\\/gif$/i.test(file.type || "")) {
        resolve(file);
        return;
      }
      if (!window.URL || !window.URL.createObjectURL || !document.createElement) {
        resolve(file);
        return;
      }
      var url = window.URL.createObjectURL(file);
      var img = new Image();
      img.onload = function () {
        try {
          var maxSide = 1920;
          var width0 = img.width || 1;
          var height0 = img.height || 1;
          var scale = Math.min(1, maxSide / Math.max(width0, height0));
          if (scale === 1 && file.size <= 1024 * 1024) {
            window.URL.revokeObjectURL(url);
            resolve(file);
            return;
          }
          var width = Math.max(1, Math.round(width0 * scale));
          var height = Math.max(1, Math.round(height0 * scale));
          var canvas = document.createElement("canvas");
          canvas.width = width;
          canvas.height = height;
          var ctx = canvas.getContext("2d");
          if (!ctx) {
            window.URL.revokeObjectURL(url);
            resolve(file);
            return;
          }
          ctx.drawImage(img, 0, 0, width, height);
          canvas.toBlob(function (blob) {
            window.URL.revokeObjectURL(url);
            if (!blob || !/^image\\/(webp|jpeg|png)$/i.test(blob.type || "")) {
              resolve(file);
              return;
            }
            if (blob.size >= file.size) {
              resolve(file);
              return;
            }
            var type = blob.type;
            var ext = type === "image/webp" ? ".webp" : type === "image/png" ? ".png" : ".jpg";
            var base = String(file.name || "image").replace(/\\.[^.]+$/, "");
            try {
              resolve(new File([blob], base + ext, { type: type }));
            } catch (e) {
              resolve(file);
            }
          }, "image/webp", 0.82);
        } catch (e) {
          try { window.URL.revokeObjectURL(url); } catch (_) {}
          resolve(file);
        }
      };
      img.onerror = function () {
        try { window.URL.revokeObjectURL(url); } catch (e) {}
        resolve(file);
      };
      img.src = url;
    });
  }

  function createImageUploader(host) {
    var images = [];
    var uploading = 0;
    var block = make("div", "upload-block");
    var label = make("label", "field-label", "图片（可选，最多 6 张）");
    var input = make("input", "upload-input");
    input.type = "file";
    input.accept = "image/png,image/jpeg,image/gif,image/webp";
    input.multiple = true;
    var preview = make("div", "upload-preview");
    var status = make("div", "upload-status");
    block.appendChild(label);
    block.appendChild(input);
    block.appendChild(preview);
    block.appendChild(status);
    host.appendChild(block);
    function setStatus(text, kind) {
      status.textContent = text || "";
      status.className = "upload-status" + (kind ? " " + kind : "");
    }
    function rerender() {
      clearNode(preview);
      images.forEach(function (image, index) {
        var item = make("div", "upload-preview-item");
        var img = make("img");
        img.src = "/feedback/image/" + encodeURIComponent(image.file);
        img.alt = "图片 " + (index + 1);
        item.appendChild(img);
        var remove = make("button", "upload-remove", "×");
        remove.type = "button";
        remove.title = "移除图片";
        remove.addEventListener("click", function () {
          images.splice(index, 1);
          rerender();
          setStatus(images.length ? "已添加 " + images.length + " 张图片" : "", images.length ? "ok" : "");
        });
        item.appendChild(remove);
        preview.appendChild(item);
      });
    }
    input.addEventListener("change", function () {
      var files = Array.prototype.slice.call(input.files || []);
      input.value = "";
      files.forEach(function (file) {
        if (images.length + uploading >= 6) {
          setStatus("最多上传 6 张图片", "error");
          return;
        }
        if (!/^image\\/(png|jpeg|gif|webp)$/i.test(file.type || "")) {
          setStatus("只支持 png / jpg / gif / webp 图片", "error");
          return;
        }
        if (file.size > 20 * 1024 * 1024) {
          setStatus("原图不能超过 20MB", "error");
          return;
        }
        uploading++;
        setStatus("图片处理中…", "");
        compressImageFile(file).then(function (outFile) {
          if (outFile.size > 5 * 1024 * 1024) {
            uploading--;
            setStatus("单张图片不能超过 5MB（压缩后仍过大）", "error");
            return;
          }
          setStatus("图片上传中…", "");
          var form = new FormData();
          form.append("file", outFile, outFile.name || "image");
          return fetch("/api/feedback/assets", {
            method: "POST",
            credentials: "same-origin",
            body: form
          }).then(function (res) {
            return res.json().catch(function () { return {}; }).then(function (data) {
              return { status: res.status, data: data || {} };
            });
          }).then(function (out) {
            uploading--;
            if (out.status === 401) {
              setStatus("登录已过期，请重新登录。", "error");
              return;
            }
            if (out.data.ok !== true) {
              setStatus(out.data.error || "图片上传失败", "error");
              return;
            }
            if (images.length >= 6) {
              setStatus("已达 6 张上限", "error");
              return;
            }
            images.push(out.data.image);
            rerender();
            setStatus(images.length >= 6 ? "已达 6 张上限" : "已添加 " + images.length + " 张图片", "ok");
          }).catch(function () {
            uploading--;
            setStatus("网络异常，图片上传失败", "error");
          });
        }).catch(function () {
          uploading--;
          setStatus("图片处理失败", "error");
        });
      });
    });
    return {
      getImages: function () { return images.slice(); },
      isUploading: function () { return uploading > 0; }
    };
  }

  function handleResult(out, resultBox, submitBtn, onSuccess) {
    var data = out.data || {};
    if (out.status === 401) {
      setResult(resultBox, "error", "登录已过期，请重新登录后再操作。");
      return;
    }
    if (data.ok !== true) {
      setResult(resultBox, "error", data.error || "操作失败，请稍后重试。");
      if (submitBtn) { submitBtn.disabled = false; submitBtn.textContent = submitBtn.getAttribute("data-label") || "提交"; }
      return;
    }
    if (data.warning) {
      setResult(resultBox, "warning", "已保存，但通知未发出：" + data.warning);
      needsReload = true;
      if (submitBtn) { submitBtn.disabled = true; }
      var refresh = addFootButton("刷新页面", "", function () { window.location.reload(); });
      refresh.className = "btn primary";
      return;
    }
    setResult(resultBox, "success", data.message || "操作成功");
    showToast(data.message || "操作成功");
    needsReload = true;
    if (submitBtn) { submitBtn.disabled = true; submitBtn.textContent = "已完成"; }
    // 不自动刷新页面：让用户看清结果提示，关闭弹窗或点「刷新页面」时再刷新列表
    clearNode(footEl);
    addFootButton("关闭", "", closeModal);
    addFootButton("刷新页面", "primary", function () { window.location.reload(); });
  }

  function openReply(id, ownerId) {
    clearNode(bodyEl);
    clearNode(footEl);
    titleEl.textContent = "回复工单 #" + id;
    if (!VIEWER.loggedIn) {
      promptLogin("请先登录后再回复或补充工单。");
      openModal();
      return;
    }
    var isSubmitter = !!ownerId && VIEWER.userId === ownerId;
    var isStaff = !!VIEWER.canModerate;
    if (!isSubmitter && !isStaff) {
      bodyEl.appendChild(make("p", "modal-notice warning", "没有权限：只有提交者本人可以补充自己的工单；回复他人工单需要属于 wiki 组或管理员。"));
      addFootButton("知道了", "", closeModal);
      openModal();
      return;
    }
    var asStaff = isStaff && !isSubmitter;
    bodyEl.appendChild(make(
      "p",
      "modal-note",
      asStaff
        ? "回复会推送到提交者所在的群聊；工单保持打开，可继续讨论。"
        : "补充内容会记录到工单讨论区，并提醒管理员查看。"
    ));
    bodyEl.appendChild(make("label", "field-label", asStaff ? "回复内容（必填，可只发图片）" : "补充内容（必填，可只发图片）"));
    var textarea = make("textarea", "modal-textarea");
    textarea.maxLength = 2000;
    textarea.rows = 5;
    textarea.placeholder = "写点有帮助的内容…";
    bodyEl.appendChild(textarea);
    var uploader = createImageUploader(bodyEl);
    var resultBox = make("div", "modal-result hidden");
    bodyEl.appendChild(resultBox);

    addFootButton("取消", "", closeModal);
    var submit = addFootButton(asStaff ? "提交回复" : "提交补充", "primary", function () {
      var text = String(textarea.value || "").trim();
      if (uploader.isUploading()) { setResult(resultBox, "error", "图片还在上传，请稍候…"); return; }
      var images = uploader.getImages();
      if (!text && images.length === 0) { setResult(resultBox, "error", "请填写内容或上传图片。"); textarea.focus(); return; }
      submit.disabled = true;
      submit.setAttribute("data-label", asStaff ? "提交回复" : "提交补充");
      submit.textContent = "提交中…";
      postJson("/api/feedback/reply", { id: Number(id), content: text, images: images })
        .then(function (out) { handleResult(out, resultBox, submit); })
        .catch(function () {
          submit.disabled = false;
          submit.textContent = submit.getAttribute("data-label") || "提交";
          setResult(resultBox, "error", "网络异常，请稍后重试。");
        });
    });
    openModal();
    window.setTimeout(function () { textarea.focus(); }, 30);
  }

  function openCreate() {
    clearNode(bodyEl);
    clearNode(footEl);
    titleEl.textContent = "新建工单";
    if (!VIEWER.loggedIn) {
      promptLogin("请先登录后再新建工单。");
      openModal();
      return;
    }
    if (!VIEWER.channelId) {
      bodyEl.appendChild(make("p", "modal-notice warning", "当前登录没有绑定 QQ 群：请先在目标 QQ 群里发送登录页上的「确认登录 XXXX-XXXX」后再新建工单，回复通知会发到该群。"));
      var loginLink = make("a", "btn primary", "去登录页");
      loginLink.href = "/feedback/login";
      footEl.appendChild(loginLink);
      addFootButton("取消", "", closeModal);
      openModal();
      return;
    }
    bodyEl.appendChild(make("p", "modal-note", "工单会绑定你登录时所在的群：" + VIEWER.channelId + "（回复 / 关单通知会推送到该群）。"));
    bodyEl.appendChild(make("label", "field-label", "反馈内容（必填，可只发图片）"));
    var textarea = make("textarea", "modal-textarea");
    textarea.maxLength = 2000;
    textarea.rows = 5;
    textarea.placeholder = "描述你遇到的问题或建议…";
    bodyEl.appendChild(textarea);
    var uploader = createImageUploader(bodyEl);
    var resultBox = make("div", "modal-result hidden");
    bodyEl.appendChild(resultBox);

    addFootButton("取消", "", closeModal);
    var submit = addFootButton("提交工单", "primary", function () {
      var text = String(textarea.value || "").trim();
      if (uploader.isUploading()) { setResult(resultBox, "error", "图片还在上传，请稍候…"); return; }
      var images = uploader.getImages();
      if (!text && images.length === 0) { setResult(resultBox, "error", "请填写反馈内容或上传图片。"); textarea.focus(); return; }
      submit.disabled = true;
      submit.setAttribute("data-label", "提交工单");
      submit.textContent = "提交中…";
      postJson("/api/feedback/create", { content: text, images: images })
        .then(function (out) {
          var data = out.data || {};
          if (out.status === 401) {
            setResult(resultBox, "error", "登录已过期，请重新登录后再操作。");
            submit.disabled = false;
            submit.textContent = "提交工单";
            return;
          }
          if (data.ok !== true) {
            setResult(resultBox, "error", data.error || "提交失败，请稍后重试。");
            submit.disabled = false;
            submit.textContent = "提交工单";
            return;
          }
          setResult(resultBox, "success", data.message || "工单已创建");
          showToast(data.message || "工单已创建");
          needsReload = true;
          clearNode(footEl);
          var viewLink = make("a", "btn primary", "查看工单");
          viewLink.href = data.ticketUrl || "/feedback";
          footEl.appendChild(viewLink);
          addFootButton("关闭", "", closeModal);
        })
        .catch(function () {
          submit.disabled = false;
          submit.textContent = "提交工单";
          setResult(resultBox, "error", "网络异常，请稍后重试。");
        });
    });
    openModal();
    window.setTimeout(function () { textarea.focus(); }, 30);
  }

  function openClose(id) {
    clearNode(bodyEl);
    clearNode(footEl);
    titleEl.textContent = "关闭工单 #" + id;
    if (!VIEWER.loggedIn) {
      promptLogin("请先登录后再关闭工单。");
      openModal();
      return;
    }
    if (!VIEWER.canClose) {
      bodyEl.appendChild(make("p", "modal-notice warning", "没有权限关闭工单：关闭工单需要属于 wiki 组（频道默认权限 2 级以上）或拥有管理员权限。"));
      addFootButton("知道了", "", closeModal);
      openModal();
      return;
    }
    bodyEl.appendChild(make("p", "modal-note", "关闭后工单不再接受补充，并会通知提交者。关单即视为问题已处理。"));
    bodyEl.appendChild(make("label", "field-label", "关单理由（必填）"));
    var input = make("input", "modal-input");
    input.type = "text";
    input.maxLength = 500;
    input.placeholder = "如：已修复 / 重复反馈";
    bodyEl.appendChild(input);
    var resultBox = make("div", "modal-result hidden");
    bodyEl.appendChild(resultBox);

    addFootButton("取消", "", closeModal);
    var submit = addFootButton("确认关闭工单", "danger", function () {
      var reason = String(input.value || "").trim();
      if (!reason) { setResult(resultBox, "error", "请填写关单理由。"); input.focus(); return; }
      submit.disabled = true;
      submit.setAttribute("data-label", "确认关闭工单");
      submit.textContent = "提交中…";
      postJson("/api/feedback/close", { id: Number(id), reason: reason })
        .then(function (out) { handleResult(out, resultBox, submit); })
        .catch(function () {
          submit.disabled = false;
          submit.textContent = submit.getAttribute("data-label") || "确认关闭工单";
          setResult(resultBox, "error", "网络异常，请稍后重试。");
        });
    });
    openModal();
    window.setTimeout(function () { input.focus(); }, 30);
  }

  document.addEventListener("click", function (event) {
    var target = event.target;
    var btn = target && target.closest ? target.closest("[data-action]") : null;
    if (!btn) return;
    var action = btn.getAttribute("data-action");
    var id = btn.getAttribute("data-id");
    if (!id || !/^[0-9]+$/.test(id)) return;
    var card = btn.closest(".ticket-card");
    var ownerId = (card && card.getAttribute("data-user-id")) || "";
    if (action === "reply") openReply(id, ownerId);
    else if (action === "close") openClose(id);
  });
  var newBtn = document.getElementById("fb-new-btn");
  if (newBtn) newBtn.addEventListener("click", openCreate);
  closeBtn.addEventListener("click", closeModal);
  modal.addEventListener("click", function (event) {
    if (event.target === modal) closeModal();
  });
  document.addEventListener("keydown", function (event) {
    if (event.key === "Escape" && !modal.classList.contains("hidden")) closeModal();
  });
})();
</script>`;

function renderModalScript(viewer: FeedbackViewer): string {
  const json = safeJsonForScript({
    loggedIn: viewer.loggedIn,
    userId: viewer.userId,
    role: viewer.role,
    canModerate: viewer.canModerate,
    canClose: viewer.canClose,
    channelId: viewer.channelId || "",
  });
  return MODAL_SCRIPT.replace("__VIEWER_JSON__", () => json);
}

export function renderFeedbackListPage(options: {
  mode: "open" | "closed";
  viewer: FeedbackViewer;
  status: "open" | "pending" | "replied";
  keyword: string;
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
  entries: Array<{ row: FeedbackRow; comments: FeedbackCommentRow[] }>;
  counts: { pending: number; replied: number; closed: number };
  adminIds: Set<string>;
}): string {
  const isClosed = options.mode === "closed";
  const tabs = isClosed
    ? ""
    : `<div class="tabs" role="tablist">
  <a class="tab ${options.status === "open" ? "active" : ""}" href="${escapeHtml(feedbackListUrl({ mode: "open", status: "open", keyword: options.keyword }))}">全部未关闭 <span class="tab-count">${options.counts.pending + options.counts.replied}</span></a>
  <a class="tab ${options.status === "pending" ? "active" : ""}" href="${escapeHtml(feedbackListUrl({ mode: "open", status: "pending", keyword: options.keyword }))}">待回复 <span class="tab-count">${options.counts.pending}</span></a>
  <a class="tab ${options.status === "replied" ? "active" : ""}" href="${escapeHtml(feedbackListUrl({ mode: "open", status: "replied", keyword: options.keyword }))}">已回复 <span class="tab-count">${options.counts.replied}</span></a>
</div>`;

  const viewerLine = options.viewer.loggedIn
    ? `<div class="viewer-line">
  <span class="viewer-chip">
    <span class="viewer-avatar">${escapeHtml(viewerInitial(options.viewer.displayName))}</span>
    <span class="viewer-name" title="${escapeHtml(options.viewer.displayName)}">${escapeHtml(shortName(options.viewer.displayName))}</span>
    ${viewerRoleBadge(options.viewer)}
  </span>
  <span class="viewer-perm">${options.viewer.canModerate ? "可以回复和关闭工单" : "可以补充自己提交的工单"}</span>
</div>`
    : `<div class="viewer-line">
  <span class="viewer-chip">
    <span class="viewer-avatar guest">?</span>
    <span class="viewer-name">未登录</span>
    <span class="role-badge user">游客</span>
  </span>
  <span class="viewer-perm">登录后可以补充自己提交的工单；wiki 组和管理员可以回复和关闭工单</span>
  <a class="viewer-login" href="/feedback/login">去登录 →</a>
</div>`;

  const cards = options.entries.length
    ? `<div class="ticket-list">
${options.entries
  .map((entry) =>
    renderTicketCard(entry.row, entry.comments, options.adminIds),
  )
  .join("\n")}
</div>
${renderPagination({
  page: options.page,
  totalPages: options.totalPages,
  buildUrl: (page) =>
    feedbackListUrl({
      mode: options.mode,
      status: options.status,
      keyword: options.keyword,
      page,
    }),
})}`
    : `<div class="empty">
  <h2>${isClosed ? "还没有已关闭的工单" : "目前没有未关闭的工单 🎉"}</h2>
  <p>${isClosed ? "工单关闭后会归档到这里。" : "群友发送 feedback <内容> 即可提交新工单。"}</p>
</div>`;

  const body = `<section class="page-hero">
  <h1>${isClosed ? "已关闭工单" : "反馈工单"}</h1>
  <p>${isClosed ? "已经处理完成的工单归档。" : "缺氧 BWiki 工单列表：查看未关闭工单，回复讨论或关闭工单。"}</p>
  ${viewerLine}
  ${!isClosed ? `<div class="hero-actions"><button type="button" class="btn primary" id="fb-new-btn">✏️ 新建工单</button></div>` : ""}
</section>
<div class="page-toolbar">
  <form class="search-form" method="get" action="${isClosed ? "/feedback/closed" : "/feedback"}">
    <input class="search-input" type="search" name="q" value="${escapeHtml(options.keyword)}" placeholder="搜索内容 / 昵称 / QQ / 群号" maxlength="100">
    ${!isClosed && options.status !== "open" ? `<input type="hidden" name="status" value="${escapeHtml(options.status)}">` : ""}
    <button type="submit" class="btn primary">搜索</button>
  </form>
  ${tabs}
</div>
${cards}
${renderModalMarkup()}
${renderModalScript(options.viewer)}`;

  return renderFeedbackLayout({
    title: isClosed ? "已关闭工单 - 缺氧工单" : "反馈工单 - 缺氧工单",
    body,
    viewer: options.viewer,
    active: isClosed ? "closed" : "open",
  });
}

export function renderFeedbackDetailPage(options: {
  viewer: FeedbackViewer;
  row: FeedbackRow;
  comments: FeedbackCommentRow[];
  adminIds: Set<string>;
}): string {
  const body = `<div class="breadcrumb"><a href="/feedback">← 返回未关闭工单</a> / 工单 #${options.row.id}</div>
${renderTicketCard(options.row, options.comments, options.adminIds, { detailLink: true, collapseDiscussion: false })}
${renderModalMarkup()}
${renderModalScript(options.viewer)}`;
  return renderFeedbackLayout({
    title: `工单 #${options.row.id} - 缺氧工单`,
    body,
    viewer: options.viewer,
    active: options.row.status === "closed" ? "closed" : "open",
  });
}

export interface FeedbackDeviceLoginOptions {
  code: string;
  redirect?: string;
}

function formatDisplayCode(code: string): string {
  const raw = String(code ?? "").toUpperCase();
  if (raw.length === 8) return `${raw.slice(0, 4)}-${raw.slice(4)}`;
  return raw;
}

export function renderFeedbackLoginPage(
  options: FeedbackDeviceLoginOptions,
): string {
  const normalized = String(options.code ?? "").toUpperCase();
  const displayCode = formatDisplayCode(normalized);
  const command = `确认登录 ${displayCode}`;
  const embeddedCode = safeJsonForScript(normalized);
  const embeddedRedirect = safeJsonForScript(options.redirect || "/feedback");

  const body = `<section class="guide-card">
  <h1>登录缺氧工单系统</h1>
  <p class="lead">不需要密码。把下面的确认指令发送到 QQ 群或私聊，机器人会根据你的 QQ 用户 ID 完成登录；网页会自动进入工单首页。</p>
  <div class="confirm-box">
    <div class="confirm-label">在 QQ 里发送下面这条指令（点击按钮可复制）：</div>
    <div class="confirm-code-row">
      <code class="confirm-code" id="confirm-command">${escapeHtml(command)}</code>
      <button type="button" class="btn primary" id="confirm-copy">复制确认指令</button>
    </div>
  </div>
  <ol class="guide-steps">
    <li>点击「复制确认指令」，粘贴到平时使用机器人的 <b>QQ 群或私聊</b> 并发送。</li>
    <li>只有发送这条指令的 QQ 账号会登录；群里的其他人无法使用你的登录码。</li>
    <li>登录码 <strong>10 分钟内有效、只能确认一次</strong>；确认后本页面会自动跳转，不需要刷新。</li>
    <li>登录状态与教程编辑器共用（30 天有效）。普通用户可以补充自己提交的工单；wiki 组和管理员可以回复、关闭工单。</li>
  </ol>
  <div class="guide-tip">
    🔒 登录码只显示在当前浏览器页面里。如果页面提示过期，刷新本页获取一个新的登录码即可。也可以在 QQ 发送「工单网页」获取本页面地址。
  </div>
  <div id="confirm-status" class="confirm-status">等待你在 QQ 里发送确认指令…</div>
  <div class="guide-actions" style="margin-top:18px">
    <a class="btn" href="/feedback">先去工单首页看看</a>
    <a class="btn" href="/feedback/login">刷新登录码</a>
  </div>
</section>
<script>
(function () {
  "use strict";
  var CODE = ${embeddedCode};
  var REDIRECT = ${embeddedRedirect};
  var statusEl = document.getElementById("confirm-status");
  var copyBtn = document.getElementById("confirm-copy");
  var timer = null;

  function setStatus(text, kind) {
    statusEl.textContent = text || "";
    statusEl.className = "confirm-status" + (kind ? " " + kind : "");
  }
  function stopPolling() {
    if (timer) { clearInterval(timer); timer = null; }
  }
  function fallbackCopy(text) {
    try {
      var input = document.createElement("textarea");
      input.value = text;
      input.style.position = "fixed";
      input.style.opacity = "0";
      document.body.appendChild(input);
      input.select();
      document.execCommand("copy");
      document.body.removeChild(input);
      setStatus("确认指令已复制，请到 QQ 发送。", "ok");
    } catch (e) {
      setStatus("复制失败，请手动选择上面的指令发送。", "error");
    }
  }
  copyBtn.addEventListener("click", function () {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(CODE ? "确认登录 " + CODE.slice(0, 4) + "-" + CODE.slice(4) : "").then(function () {
        setStatus("确认指令已复制，请到 QQ 发送。", "ok");
      }).catch(function () { fallbackCopy("确认登录 " + CODE.slice(0, 4) + "-" + CODE.slice(4)); });
    } else {
      fallbackCopy("确认登录 " + CODE.slice(0, 4) + "-" + CODE.slice(4));
    }
  });
  function poll() {
    if (document.hidden) return;
    fetch("/feedback/login/status?code=" + encodeURIComponent(CODE), {
      credentials: "same-origin",
      cache: "no-store"
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (res.status === 403) {
          stopPolling();
          setStatus((data && data.error) || "请在生成登录码的浏览器中继续。", "error");
          return null;
        }
        return data;
      });
    }).then(function (data) {
      if (!data) return;
      if (data.expired) {
        stopPolling();
        setStatus("登录码已过期或已使用，请刷新本页获取新的登录码。", "error");
        return;
      }
      if (data.confirmed) {
        stopPolling();
        setStatus("已确认登录，正在进入工单系统…", "ok");
        window.location.href = data.redirect || REDIRECT;
        return;
      }
      if (data.pending) {
        setStatus("等待你在 QQ 里发送确认指令…", "");
        return;
      }
      if (data.error) setStatus(data.error, "error");
    }).catch(function () {
      setStatus("网络异常，正在重试…", "");
    });
  }
  poll();
  timer = setInterval(poll, 1500);
})();
</script>`;

  return renderFeedbackLayout({
    title: "登录工单系统 - 缺氧工单",
    body,
    viewer: { ...GUEST_VIEWER },
  });
}

// ------------------------------------------------------------ 路由

function isSecureRequest(
  ctx: Context,
  config: Config,
  c: RouteContext,
): boolean {
  if (c.secure === true || c.protocol === "https") return true;
  const proto = headerValue(c.headers, "x-forwarded-proto");
  if (proto && proto.split(",")[0].trim().toLowerCase() === "https") {
    return true;
  }
  return /^https:\/\//i.test(resolveTutorialBaseUrl(ctx, config));
}

export function registerFeedbackRoutes(
  ctx: Context,
  config: Config,
  deps: FeedbackWebDeps,
): void {
  const router = getRouter(ctx);
  if (!router) {
    logger.warn("[反馈] 未找到 server/router 服务，工单网页路由未注册");
    return;
  }
  if (typeof router.use === "function" && deps.imageStore) {
    const maxPayload = deps.imageStore.maxBytes + 512 * 1024;
    const guard: any = async (c: any, next: () => Promise<unknown>) => {
      if (String(c.path ?? "") !== "/api/feedback/assets") return next();
      const header =
        c.headers?.["content-length"] ?? c.headers?.["Content-Length"];
      const length = Number(Array.isArray(header) ? header[0] : header);
      if (Number.isFinite(length) && length > maxPayload) {
        c.status = 413;
        c.set("Content-Type", "application/json; charset=utf-8");
        c.set("Cache-Control", "no-store");
        c.body = JSON.stringify({ ok: false, error: "图片超过大小限制" });
        return;
      }
      return next();
    };
    guard[Symbol.for("noParseBody")] = true;
    router.use(guard);
  }
  const { auth } = deps;
  const hostCtx = deps.ctx ?? ctx;
  const readService = (target: any, name: string) =>
    target && typeof target.get === "function" ? target.get(name) : undefined;
  const database = deps.database ?? readService(ctx, "database");
  const bots = deps.bots ?? readService(ctx, "bots");
  const accessCache = new TtlCache<FeedbackAccessBase>(
    deps.memberCacheTtlMs ?? 60_000,
  );
  const adminIds = tutorialAdminIds(config);

  const currentSession = (c: RouteContext): SessionRecord | null => {
    const token = parseCookie(headerValue(c.headers, "cookie"), SESSION_COOKIE);
    return auth.getSession(token);
  };

  const isSecure = (c: RouteContext): boolean =>
    isSecureRequest(ctx, config, c);

  const establishSession = (
    c: RouteContext,
    record: {
      userId: string;
      displayName?: string;
      channelId?: string;
      platform?: string;
    },
  ): void => {
    const oldCookie = parseCookie(
      headerValue(c.headers, "cookie"),
      SESSION_COOKIE,
    );
    if (oldCookie) auth.destroySession(oldCookie);
    const session = auth.createSession(
      record.userId,
      record.displayName,
      record.channelId || record.platform
        ? { channelId: record.channelId, platform: record.platform }
        : undefined,
    );
    c.set(
      "Set-Cookie",
      buildSessionCookie(session.token, {
        secure: isSecure(c),
        maxAgeMs: SESSION_TTL_MS,
      }),
    );
  };

  const viewerFor = (session: SessionRecord | null): Promise<FeedbackViewer> => {
    if (!session) return Promise.resolve({ ...GUEST_VIEWER });
    return resolveFeedbackViewer(
      {
        config,
        database,
        bots,
        cache: accessCache,
      },
      {
        userId: session.userId,
        displayName: session.displayName,
        channelId: session.channelId,
      },
    );
  };

  /** 校验前端提交的已上传图片文件名，返回服务端重新解析出的元数据 */
  const resolveSubmittedImages = async (
    raw: unknown,
  ): Promise<FeedbackImage[]> => {
    const list = Array.isArray(raw) ? raw : [];
    const out: FeedbackImage[] = [];
    const seen = new Set<string>();
    for (const item of list) {
      if (out.length >= MAX_FEEDBACK_IMAGES) break;
      const file =
        typeof item === "string"
          ? item
          : item && typeof item === "object"
            ? String((item as any).file ?? "")
            : "";
      const key = file.trim();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      if (!deps.imageStore) continue;
      const image = await deps.imageStore.inspect(key);
      if (image) out.push(image);
    }
    return out;
  };

  const requireApiSession = (c: RouteContext): SessionRecord | null => {
    const session = currentSession(c);
    if (!session) {
      sendJson(c, 401, {
        ok: false,
        error: "未登录或登录已过期，请在 QQ 发送「工单网页」获取登录页地址",
      });
      return null;
    }
    return session;
  };

  const wrapApi =
    (handler: (c: RouteContext) => Promise<void>) =>
    async (c: RouteContext): Promise<void> => {
      try {
        await handler(c);
      } catch (error) {
        logger.error(
          `[反馈网页] API 处理失败：${(error as Error)?.message ?? String(error)}`,
        );
        sendJson(c, 500, { ok: false, error: "服务器内部错误，请稍后重试" });
      }
    };

  const wrapHtml =
    (handler: (c: RouteContext) => Promise<void>) =>
    async (c: RouteContext): Promise<void> => {
      try {
        await handler(c);
      } catch (error) {
        logger.error(
          `[反馈网页] 页面渲染失败：${(error as Error)?.message ?? String(error)}`,
        );
        sendHtml(
          c,
          500,
          renderMessagePage("服务器错误", "页面加载失败，请稍后重试。"),
        );
      }
    };

  const redirectFeedback = (c: RouteContext): void => {
    c.status = 302;
    c.set("Location", "/feedback");
    c.redirect("/feedback");
  };
  for (const path of ["/工单", "/%E5%B7%A5%E5%8D%95"]) {
    router.get(path, redirectFeedback);
  }

  // ------------------------------------------------------------ 登录（与教程共用设备码和 session）

  router.get(
    "/feedback/login",
    wrapHtml(async (c) => {
      if (currentSession(c)) {
        c.set("Cache-Control", "no-store");
        c.redirect("/feedback");
        return;
      }
      const existingBrowser = parseCookie(
        headerValue(c.headers, "cookie"),
        LOGIN_BROWSER_COOKIE,
      );
      const created = auth.createLoginCode(existingBrowser);
      c.set(
        "Set-Cookie",
        buildLoginBrowserCookie(created.browserId, {
          secure: isSecure(c),
        }),
      );
      sendHtml(
        c,
        200,
        renderFeedbackLoginPage({ code: created.code }),
        "no-store",
      );
    }),
  );

  router.get(
    "/feedback/login/status",
    wrapApi(async (c) => {
      const code = queryString(c.query?.code);
      if (!code) {
        sendJson(c, 400, { ok: false, error: "缺少登录码" });
        return;
      }
      const browserId =
        parseCookie(
          headerValue(c.headers, "cookie"),
          LOGIN_BROWSER_COOKIE,
        ) || "";
      const result = auth.claimLoginCode(code, browserId);
      if (result.status === "pending") {
        sendJson(c, 200, { ok: true, pending: true, confirmed: false });
        return;
      }
      if (result.status === "wrong-browser") {
        sendJson(c, 403, {
          ok: false,
          error: "请在生成登录码的浏览器中继续确认",
        });
        return;
      }
      if (result.status === "expired" || result.status === "not-found") {
        sendJson(c, 200, { ok: false, expired: true });
        return;
      }
      establishSession(c, {
        userId: result.record.userId!,
        displayName: result.record.displayName,
        channelId: result.record.channelId,
        platform: result.record.platform,
      });
      sendJson(c, 200, {
        ok: true,
        confirmed: true,
        redirect: "/feedback",
      });
    }),
  );

  const logoutHandler = async (c: RouteContext): Promise<void> => {
    const token = parseCookie(
      headerValue(c.headers, "cookie"),
      SESSION_COOKIE,
    );
    if (token) auth.destroySession(token);
    c.set(
      "Set-Cookie",
      buildClearSessionCookie({ secure: isSecure(c) }),
    );
    c.set("Cache-Control", "no-store");
    c.redirect("/feedback");
  };
  router.post("/feedback/logout", wrapHtml(logoutHandler));
  router.get("/feedback/logout", wrapHtml(logoutHandler));

  // ------------------------------------------------------------ 图片上传 / 新建工单

  router.post(
    "/api/feedback/assets",
    wrapApi(async (c) => {
      const file = pickUploadedFile(c);
      const tempPath = file
        ? String(file.filepath || file.path || "")
        : "";
      try {
        const session = requireApiSession(c);
        if (!session) return;
        if (!deps.imageStore) {
          sendJson(c, 500, { ok: false, error: "图片存储未初始化" });
          return;
        }
        if (!file) {
          sendJson(c, 400, { ok: false, error: "缺少图片文件" });
          return;
        }
        if (!tempPath) {
          sendJson(c, 400, { ok: false, error: "图片临时文件不存在" });
          return;
        }
        const image = await deps.imageStore.saveUploadedFile(tempPath);
        sendJson(c, 200, { ok: true, image });
      } catch (error) {
        sendJson(c, 400, { ok: false, error: getErrorMessage(error) });
      } finally {
        if (tempPath) {
          await rm(tempPath, { force: true }).catch(() => undefined);
        }
      }
    }),
  );

  router.post(
    "/api/feedback/create",
    wrapApi(async (c) => {
      const session = requireApiSession(c);
      if (!session) return;
      const body = parseBody(c);
      if (!body) {
        sendJson(c, 400, { ok: false, error: "请求体格式错误" });
        return;
      }
      const content = String(body.content ?? "").trim();
      if (content.length > MAX_REPLY_LENGTH) {
        sendJson(c, 400, {
          ok: false,
          error: `反馈内容太长（上限 ${MAX_REPLY_LENGTH} 字）`,
        });
        return;
      }
      const images = await resolveSubmittedImages(body.images);
      if (!content && images.length === 0) {
        sendJson(c, 400, { ok: false, error: "请填写反馈内容或上传图片" });
        return;
      }
      const channelId = String(session.channelId ?? "").trim();
      if (!channelId) {
        sendJson(c, 400, {
          ok: false,
          error:
            "当前登录未绑定 QQ 群：请先在目标 QQ 群里发送「确认登录 XXXX-XXXX」后再新建工单",
        });
        return;
      }
      const cooldownMinutes = Math.max(
        0,
        Number(config.feedbackCooldownMinutes ?? 10),
      );
      if (
        cooldownMinutes > 0 &&
        typeof (deps.db as any).latestFeedbackOf === "function"
      ) {
        try {
          const latest = await (deps.db as any).latestFeedbackOf(
            session.userId,
          );
          const wait = latest
            ? Number(latest.createdAt) +
              cooldownMinutes * 60_000 -
              Date.now()
            : 0;
          if (wait > 0) {
            const minutes = Math.max(1, Math.ceil(wait / 60_000));
            sendJson(c, 429, {
              ok: false,
              error: `你刚提交过工单 #${latest.id}，请 ${minutes} 分钟后再试`,
            });
            return;
          }
        } catch (error) {
          logger.debug(
            `[反馈] 网页新建工单冷却检查失败：${getErrorMessage(error)}`,
          );
        }
      }
      const viewer = await viewerFor(session);
      const platform = String(session.platform ?? "").trim() || "qq";
      try {
        const row = await deps.db.createFeedback({
          userId: session.userId,
          userName: viewer.displayName,
          channelId,
          platform,
          content,
          images,
        });
        const ticketUrl = `/feedback/t/${row.id}`;
        logger.info(
          `[反馈] #${row.id} 来自工单网页 ${row.userName || row.userId} @ ${channelId}`,
        );
        notifyAdmins(hostCtx, config, row);
        sendJson(c, 200, {
          ok: true,
          id: row.id,
          message: `工单 #${row.id} 已创建`,
          ticketUrl,
          channelId,
        });
      } catch (error) {
        sendJson(c, 400, { ok: false, error: getErrorMessage(error) });
      }
    }),
  );

  // ------------------------------------------------------------ 列表 / 详情页

  const parsePage = (c: RouteContext): number => {
    const raw = Number(queryString(c.query?.page));
    return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 1;
  };

  const loadComments = async (
    entries: FeedbackRow[],
  ): Promise<Map<number, FeedbackCommentRow[]>> => {
    const map = new Map<number, FeedbackCommentRow[]>();
    await Promise.all(
      entries.map(async (row) => {
        try {
          map.set(row.id, await deps.db.listFeedbackComments(row.id));
        } catch {
          map.set(row.id, []);
        }
      }),
    );
    return map;
  };

  router.get(
    "/feedback",
    wrapHtml(async (c) => {
      const session = currentSession(c);
      const viewer = await viewerFor(session);
      const keyword = queryString(c.query?.q).trim().slice(0, 100);
      const rawStatus = queryString(c.query?.status);
      const status: "open" | "pending" | "replied" =
        rawStatus === "pending" || rawStatus === "replied"
          ? rawStatus
          : "open";
      const page = parsePage(c);
      const result = await deps.db.listOpenFeedbacksPage({
        status,
        keyword,
        offset: (page - 1) * PAGE_SIZE,
        limit: PAGE_SIZE,
      });
      const totalPages = Math.max(1, Math.ceil(result.total / PAGE_SIZE));
      const currentPage = Math.min(page, totalPages);
      if (currentPage !== page) {
        const offset = (currentPage - 1) * PAGE_SIZE;
        const corrected = await deps.db.listOpenFeedbacksPage({
          status,
          keyword,
          offset,
          limit: PAGE_SIZE,
        });
        result.entries = corrected.entries;
      }
      const comments = await loadComments(result.entries);
      sendHtml(
        c,
        200,
        renderFeedbackListPage({
          mode: "open",
          viewer,
          status,
          keyword,
          page: currentPage,
          pageSize: PAGE_SIZE,
          total: result.total,
          totalPages,
          entries: result.entries.map((row) => ({
            row,
            comments: comments.get(row.id) ?? [],
          })),
          counts: {
            pending: result.pendingTotal,
            replied: result.repliedTotal,
            closed: result.closedTotal,
          },
          adminIds,
        }),
      );
    }),
  );

  router.get(
    "/feedback/closed",
    wrapHtml(async (c) => {
      const session = currentSession(c);
      const viewer = await viewerFor(session);
      const keyword = queryString(c.query?.q).trim().slice(0, 100);
      const page = parsePage(c);
      const result = await deps.db.listFeedbacks({
        status: "closed",
        keyword,
        offset: (page - 1) * PAGE_SIZE,
        limit: PAGE_SIZE,
      });
      const totalPages = Math.max(1, Math.ceil(result.total / PAGE_SIZE));
      const currentPage = Math.min(page, totalPages);
      if (currentPage !== page) {
        const corrected = await deps.db.listFeedbacks({
          status: "closed",
          keyword,
          offset: (currentPage - 1) * PAGE_SIZE,
          limit: PAGE_SIZE,
        });
        result.entries = corrected.entries;
      }
      const comments = await loadComments(result.entries);
      sendHtml(
        c,
        200,
        renderFeedbackListPage({
          mode: "closed",
          viewer,
          status: "open",
          keyword,
          page: currentPage,
          pageSize: PAGE_SIZE,
          total: result.total,
          totalPages,
          entries: result.entries.map((row) => ({
            row,
            comments: comments.get(row.id) ?? [],
          })),
          counts: {
            pending: result.pendingTotal,
            replied: result.repliedTotal,
            closed: result.closedTotal,
          },
          adminIds,
        }),
      );
    }),
  );

  router.get("/feedback/image/:filename", async (c) => {
    try {
      const filename = String(c.params?.filename ?? "");
      const store = deps.imageStore;
      const info = store ? await store.getImage(filename) : null;
      if (!store || !info) {
        c.status = 404;
        c.set("Content-Type", "text/plain; charset=utf-8");
        c.set("Cache-Control", "no-store");
        c.set("X-Content-Type-Options", "nosniff");
        c.body = "Not Found";
        return;
      }
      c.status = 200;
      c.set("Content-Type", info.contentType);
      c.set("Content-Length", String(info.size));
      c.set("X-Content-Type-Options", "nosniff");
      c.set("Cache-Control", "public, max-age=31536000, immutable");
      const stream = store.createStream(info.path);
      stream.on("error", (error) => {
        logger.warn(`[反馈] 图片流读取失败：${getErrorMessage(error)}`);
      });
      c.body = stream;
    } catch (error) {
      logger.warn(`[反馈] 读取工单图片失败：${getErrorMessage(error)}`);
      c.status = 404;
      c.body = "Not Found";
    }
  });

  router.get(
    "/feedback/t/:id",
    wrapHtml(async (c) => {
      const id = Number(c.params?.id);
      if (!Number.isInteger(id) || id <= 0) {
        sendHtml(
          c,
          404,
          renderMessagePage("工单不存在", "这个工单号无效，或者链接有误。"),
        );
        return;
      }
      const row = await deps.db.getFeedback(id);
      if (!row) {
        sendHtml(
          c,
          404,
          renderMessagePage("工单不存在", "这个工单不存在，或者链接有误。"),
        );
        return;
      }
      const session = currentSession(c);
      const viewer = await viewerFor(session);
      const comments = await deps.db.listFeedbackComments(id).catch(() => []);
      sendHtml(
        c,
        200,
        renderFeedbackDetailPage({ viewer, row, comments, adminIds }),
      );
    }),
  );

  // ------------------------------------------------------------ 操作 API

  router.post(
    "/api/feedback/reply",
    wrapApi(async (c) => {
      const session = requireApiSession(c);
      if (!session) return;
      const body = parseBody(c);
      if (!body) {
        sendJson(c, 400, { ok: false, error: "请求体格式错误" });
        return;
      }
      const id = Number(body.id);
      const content = String(body.content ?? "").trim();
      if (!Number.isInteger(id) || id <= 0) {
        sendJson(c, 400, { ok: false, error: "无效的工单号" });
        return;
      }
      const images = await resolveSubmittedImages(body.images);
      if (!content && images.length === 0) {
        sendJson(c, 400, { ok: false, error: "回复内容不能为空（可以只发图片）" });
        return;
      }
      if (content.length > MAX_REPLY_LENGTH) {
        sendJson(c, 400, {
          ok: false,
          error: `回复内容太长（上限 ${MAX_REPLY_LENGTH} 字）`,
        });
        return;
      }

      const viewer = await viewerFor(session);
      const row = await deps.db.getFeedback(id);
      if (!row) {
        sendJson(c, 404, { ok: false, error: `工单 #${id} 不存在` });
        return;
      }
      if (row.status === "closed") {
        sendJson(c, 400, { ok: false, error: "工单已关闭，无法继续讨论" });
        return;
      }
      const isSubmitter = Boolean(row.userId) && row.userId === session.userId;
      const isStaff = viewer.canModerate;
      if (!isSubmitter && !isStaff) {
        sendJson(c, 403, {
          ok: false,
          error: "没有权限回复该工单：只有提交者本人或 wiki 组/管理员可以回复",
        });
        return;
      }

      try {
        if (isStaff && !isSubmitter) {
          const outcome = await deps.host.replyAndNotify(
            hostCtx,
            id,
            content,
            viewer.displayName,
            { userId: session.userId, images },
          );
          if (!outcome.ok) {
            sendJson(c, 400, { ok: false, error: outcome.message });
            return;
          }
          sendJson(c, 200, {
            ok: true,
            message: outcome.message,
            notified: outcome.notified !== false,
            ...(outcome.warning ? { warning: outcome.warning } : {}),
            entry: outcome.entry,
          });
          return;
        }

        const comment = await deps.db.addFeedbackComment(id, {
          userId: session.userId,
          userName: viewer.displayName,
          role: "user",
          content,
          images,
        });
        notifyComment(hostCtx, config, row, comment);

        let notified = true;
        let warning = "";
        const channels = adminChannels(config);
        if (
          channels.length > 0 &&
          typeof deps.host.proactiveStateForChannel === "function"
        ) {
          const states = await Promise.all(
            channels.map((channelId) =>
              deps.host.proactiveStateForChannel!(
                channelId,
                config.notifyBotPlatform || "qq",
                { refresh: true },
              ),
            ),
          );
          const anyReachable = states.some(
            (state) => !state.known || state.allowed,
          );
          if (!anyReachable) {
            notified = false;
            warning =
              "机器人没有权限在管理员群发送主动消息（allow_proactive_msg=false），提醒可能未发出。";
          }
        }
        sendJson(c, 200, {
          ok: true,
          message: "已补充内容，管理员会收到提醒",
          notified,
          ...(warning ? { warning } : {}),
          entry: comment,
        });
      } catch (error) {
        sendJson(c, 400, { ok: false, error: getErrorMessage(error) });
      }
    }),
  );

  router.post(
    "/api/feedback/close",
    wrapApi(async (c) => {
      const session = requireApiSession(c);
      if (!session) return;
      const body = parseBody(c);
      if (!body) {
        sendJson(c, 400, { ok: false, error: "请求体格式错误" });
        return;
      }
      const id = Number(body.id);
      const reason = String(body.reason ?? "").trim();
      if (!Number.isInteger(id) || id <= 0) {
        sendJson(c, 400, { ok: false, error: "无效的工单号" });
        return;
      }
      if (!reason) {
        sendJson(c, 400, { ok: false, error: "关单理由不能为空" });
        return;
      }
      if (reason.length > MAX_CLOSE_REASON_LENGTH) {
        sendJson(c, 400, {
          ok: false,
          error: `关单理由太长（上限 ${MAX_CLOSE_REASON_LENGTH} 字）`,
        });
        return;
      }

      const viewer = await viewerFor(session);
      if (!viewer.canClose) {
        sendJson(c, 403, {
          ok: false,
          error:
            "没有权限关闭工单：需要属于 wiki 组（频道默认权限 2 级以上）或拥有管理员权限",
        });
        return;
      }
      try {
        const outcome = await deps.host.closeAndNotify(
          hostCtx,
          id,
          viewer.displayName,
          reason,
        );
        if (!outcome.ok) {
          sendJson(c, 400, { ok: false, error: outcome.message });
          return;
        }
        sendJson(c, 200, {
          ok: true,
          message: outcome.message,
          notified: outcome.notified !== false,
          ...(outcome.warning ? { warning: outcome.warning } : {}),
          entry: outcome.entry,
        });
      } catch (error) {
        sendJson(c, 400, { ok: false, error: getErrorMessage(error) });
      }
    }),
  );
}
