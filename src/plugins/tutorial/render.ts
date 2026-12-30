import { formatWikiTime } from "../../utils/format";
import { formatLoginCode } from "./auth";
import type {
  CatalogListResult,
  TutorialCard,
  TutorialSortOrder,
} from "./search";
import {
  isValidSourceUrl,
  type ArticleComment,
  type BanRecord,
  type SiteMessage,
  type TrashEntry,
  type Tutorial,
} from "./storage";
import type {
  KnowledgeBase,
  LibraryTocNode,
} from "./libraries";

function safeJsonForScript(value: unknown): string {
  return JSON.stringify(value).replace(/</g, "\\u003c");
}

/** HTML 转义：所有用户可控内容都必须经过这里 */
export function escapeHtml(value: unknown): string {
  return String(value ?? "").replace(/[&<>"']/g, (char) => {
    switch (char) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      case "'":
        return "&#39;";
      default:
        return char;
    }
  });
}

export interface TocItem {
  level: number;
  id: string;
  text: string;
}

export interface ListUrlParams {
  q?: string;
  sort?: string;
  order?: string;
  tag?: string;
  author?: string;
  page?: number;
}

export function buildListUrl(params: ListUrlParams = {}): string {
  const query = new URLSearchParams();
  const q = String(params.q ?? "").trim();
  if (q) query.set("q", q);
  if (params.sort) query.set("sort", params.sort);
  if (params.order) query.set("order", params.order);
  if (params.tag) query.set("tag", params.tag);
  if (params.author) query.set("author", params.author);
  if (params.page && params.page > 1) query.set("page", String(params.page));
  const text = query.toString();
  return text ? `/tutorials?${text}` : "/tutorials";
}

export interface PageShellOptions {
  title: string;
  body: string;
  description?: string;
  extraHead?: string;
  /** 当前查看者是否为教程管理员（用于显示管理入口） */
  isAdmin?: boolean;
  /** 当前登录用户的未读站内信数量 */
  unreadMessages?: number;
  /** 当前是否已登录 */
  loggedIn?: boolean;
}

const PUBLIC_STYLES = `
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
  --code-bg: #f3f4f6;
  --radius: 16px;
  --radius-sm: 10px;
  --shadow: 0 10px 30px rgba(15, 23, 42, 0.06);
}
* { box-sizing: border-box; }
.hidden { display: none !important; }
html { -webkit-text-size-adjust: 100%; scroll-behavior: smooth; }
body {
  margin: 0;
  background: var(--bg);
  color: var(--text);
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC",
    "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans SC", sans-serif;
  line-height: 1.75;
  font-size: 15px;
}
a { color: var(--accent); text-decoration: none; }
a:hover { text-decoration: underline; }
button, input, select { font: inherit; }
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
  max-width: 1120px;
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
  gap: 18px;
  font-size: 14px;
  flex-wrap: nowrap;
  flex: 0 0 auto;
}
.site-nav a { color: var(--text-soft); font-weight: 500; white-space: nowrap; }
.site-nav a:hover { color: var(--accent); text-decoration: none; }
.site-nav .nav-cta {
  padding: 6px 12px;
  border: 1px solid var(--border);
  border-radius: 999px;
  background: var(--card);
  color: var(--text);
}
.nav-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 16px;
  height: 16px;
  padding: 0 4px;
  margin-left: 2px;
  border-radius: 999px;
  background: var(--danger);
  color: #fff;
  font-size: 10px;
  font-weight: 700;
  line-height: 1;
  vertical-align: 1px;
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
.nav-logout:hover { color: var(--danger); text-decoration: none; }
.logout-inline { display: inline-flex; margin: 0; }
.container { max-width: 1120px; margin: 0 auto; padding: 30px 22px 70px; }
.home-hero { margin-bottom: 26px; }
.home-hero h1 {
  margin: 0 0 8px;
  font-size: 34px;
  line-height: 1.25;
  letter-spacing: -0.03em;
}
.home-hero p { margin: 0; color: var(--muted); font-size: 15px; }
.search-panel {
  margin-top: 20px;
  background: var(--card);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 14px;
  box-shadow: var(--shadow);
}
.search-form { display: flex; gap: 10px; }
.search-input-wrap { flex: 1; min-width: 0; position: relative; }
.search-input {
  width: 100%;
  height: 44px;
  padding: 0 14px 0 40px;
  border: 1px solid var(--border);
  border-radius: 12px;
  outline: none;
  background: #fbfcfe;
  color: var(--text);
  transition: border-color 0.15s ease, box-shadow 0.15s ease;
}
.search-input:focus {
  border-color: var(--accent);
  box-shadow: 0 0 0 3px rgba(37, 99, 235, 0.12);
  background: var(--card);
}
.search-icon {
  position: absolute;
  left: 14px;
  top: 50%;
  transform: translateY(-50%);
  color: var(--muted);
  font-size: 16px;
  pointer-events: none;
}
.btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 44px;
  padding: 0 18px;
  border: 1px solid var(--border);
  border-radius: 12px;
  background: var(--card);
  color: var(--text);
  cursor: pointer;
  font-size: 14px;
  font-weight: 500;
  white-space: nowrap;
  transition: background 0.15s ease, border-color 0.15s ease;
}
.btn:hover { background: var(--bg-soft); text-decoration: none; }
.btn.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
.btn.primary:hover { background: var(--accent-dark); }
.btn.small { height: 34px; padding: 0 12px; border-radius: 9px; font-size: 13px; }
.btn.danger { color: var(--danger); border-color: #fecaca; }
.btn.danger:hover { background: var(--danger-soft); }
.blog-layout {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 290px;
  gap: 26px;
  align-items: start;
}
.feed-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 12px 18px;
  margin-bottom: 16px;
}
.feed-count { color: var(--muted); font-size: 14px; }
.feed-count strong { color: var(--text); }
.sort-form { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.select {
  height: 36px;
  padding: 0 10px;
  border: 1px solid var(--border);
  border-radius: 9px;
  background: var(--card);
  color: var(--text);
  outline: none;
  font-size: 13px;
}
.select:focus { border-color: var(--accent); }
.active-filters { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 14px; }
.filter-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 3px 10px;
  border-radius: 999px;
  background: var(--accent-soft);
  color: var(--accent-dark);
  font-size: 12px;
}
.filter-chip a { color: var(--accent-dark); font-weight: 700; }
.filter-chip a:hover { text-decoration: none; }
.card-list { display: grid; gap: 16px; }
.post-card {
  position: relative;
  background: var(--card);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 22px 24px;
  cursor: pointer;
  transition: box-shadow 0.16s ease, transform 0.16s ease, border-color 0.16s ease;
}
.post-card:hover {
  border-color: #c7d7f5;
  box-shadow: 0 10px 26px rgba(15, 23, 42, 0.08);
  transform: translateY(-1px);
}
.post-card-link {
  position: absolute;
  inset: 0;
  z-index: 1;
  border-radius: var(--radius);
}
.post-card-link:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}
.post-card h2 {
  margin: 0 0 10px;
  font-size: 21px;
  line-height: 1.4;
  letter-spacing: -0.01em;
  color: var(--text);
  transition: color 0.15s ease;
}
.post-card:hover h2 { color: var(--accent); }
.post-card .tag { position: relative; z-index: 2; }
.post-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 14px;
  color: var(--muted);
  font-size: 13px;
}
.author-inline { display: inline-flex; align-items: center; gap: 7px; }
.avatar {
  width: 24px;
  height: 24px;
  border-radius: 50%;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: linear-gradient(135deg, #60a5fa, #2563eb);
  color: #fff;
  font-size: 12px;
  font-weight: 700;
  flex: 0 0 auto;
}
.avatar.large { width: 32px; height: 32px; font-size: 14px; }
.avatar.sm { width: 20px; height: 20px; font-size: 10px; }
.avatar.xl { width: 96px; height: 96px; font-size: 34px; }
.avatar { overflow: hidden; }
.avatar-img { object-fit: cover; background: #e5e7eb; padding: 0; }
.avatar img { width: 100%; height: 100%; object-fit: cover; display: block; }
.tags { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 10px; }
.tag {
  display: inline-block;
  padding: 2px 9px;
  border-radius: 999px;
  background: var(--accent-soft);
  color: var(--accent-dark);
  font-size: 12px;
  line-height: 1.6;
}
.tag:hover { background: #dbeafe; text-decoration: none; }
.muted { color: var(--muted); font-size: 11px; }
.post-excerpt { margin: 12px 0 0; color: var(--text-soft); font-size: 14px; }
.read-more {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  margin-top: 12px;
  font-size: 13px;
  font-weight: 600;
  color: var(--accent);
}
.sidebar { display: grid; gap: 16px; position: sticky; top: 84px; }
.side-card {
  background: var(--card);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 18px 18px 16px;
}
.side-title {
  font-size: 14px;
  font-weight: 700;
  margin: 0 0 12px;
  display: flex;
  align-items: center;
  justify-content: space-between;
}
.side-title small { font-weight: 400; color: var(--muted); font-size: 12px; }
.tag-cloud { display: flex; flex-wrap: wrap; gap: 7px; }
.tag-cloud .tag.active { background: var(--accent); color: #fff; }
.author-list { display: grid; gap: 4px; }
.author-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 6px 8px;
  border-radius: 8px;
  color: var(--text-soft);
  font-size: 13px;
}
.author-row:hover { background: var(--bg-soft); text-decoration: none; color: var(--accent); }
.author-row.active { background: var(--accent-soft); color: var(--accent-dark); font-weight: 600; }
.author-row .count { color: var(--muted); font-size: 12px; }
.side-note { color: var(--muted); font-size: 13px; line-height: 1.65; }
.side-note code {
  padding: 1px 6px;
  border-radius: 5px;
  background: var(--bg-soft);
  color: var(--text);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 12px;
}
.pagination {
  display: flex;
  justify-content: center;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 26px;
}
.page-link, .page-current, .page-gap {
  min-width: 36px;
  height: 36px;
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
  padding: 46px 26px;
  text-align: center;
  color: var(--muted);
}
.empty h2 { margin: 0 0 8px; color: var(--text); font-size: 19px; }
.empty p { margin: 0 0 14px; }
.footer-note {
  max-width: 1120px;
  margin: 0 auto;
  padding: 0 22px 34px;
  color: var(--muted);
  font-size: 12px;
  text-align: center;
  display: grid;
  gap: 6px;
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
/* 文章顶部原创 / 转载声明 */
.license-notice {
  display: flex;
  align-items: flex-start;
  gap: 12px;
  margin: 0 0 22px;
  padding: 13px 16px;
  border: 1px solid #eab308;
  border-left: 4px solid #eab308;
  border-radius: 12px;
  background: #fffbeb;
  color: #713f12;
  transition: background 0.15s ease, border-color 0.15s ease;
}
.license-notice:hover {
  background: #fef3c7;
  border-color: #ca8a04;
  text-decoration: none;
}
.license-icon {
  flex: 0 0 auto;
  width: 28px;
  height: 28px;
  border-radius: 50%;
  border: 2px solid #b45309;
  color: #b45309;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 15px;
  font-weight: 700;
  line-height: 1;
}
.license-body {
  display: grid;
  gap: 2px;
  min-width: 0;
  font-size: 13px;
  line-height: 1.65;
}
.license-body strong { font-size: 14px; color: #92400e; }
.license-source { word-break: break-all; color: #b45309; }
/* 用户协议 / 授权协议页面 */
.legal-card {
  max-width: 860px;
  margin: 0 auto;
  padding: 34px 38px 40px;
  background: var(--card);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  box-shadow: var(--shadow);
}
.legal-card h1 { margin: 0 0 8px; font-size: 30px; line-height: 1.3; }
.legal-meta { margin: 0 0 22px; color: var(--muted); font-size: 13px; }
.legal-card h2 { margin: 26px 0 8px; font-size: 18px; line-height: 1.45; }
.legal-card p, .legal-card li { color: var(--text-soft); }
.legal-card p { margin: 0.7em 0; }
.legal-card ul, .legal-card ol { padding-left: 1.4em; margin: 0.7em 0; }
.legal-card li + li { margin-top: 0.35em; }
.legal-card a { word-break: break-all; }
.legal-badge {
  display: inline-block;
  margin-bottom: 12px;
  padding: 3px 10px;
  border-radius: 999px;
  background: var(--warn-soft);
  color: var(--warn);
  font-size: 12px;
  font-weight: 600;
}
/* 文章页 */
.breadcrumb { margin-bottom: 16px; font-size: 14px; }
.article-layout {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 240px;
  gap: 26px;
  align-items: start;
}
.article {
  background: var(--card);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 34px 38px 40px;
  box-shadow: var(--shadow);
}
.article-header {
  border-bottom: 1px solid var(--border);
  padding-bottom: 20px;
  margin-bottom: 26px;
}
.article-header h1 {
  margin: 0 0 14px;
  font-size: 32px;
  line-height: 1.35;
  letter-spacing: -0.02em;
}
.article-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 16px; color: var(--muted); font-size: 13px; }
.article-aside { position: sticky; top: 84px; }
.toc-list { list-style: none; margin: 0; padding: 0; display: grid; gap: 5px; }
.toc-list a { display: block; color: var(--muted); font-size: 13px; line-height: 1.5; padding: 2px 0; }
.toc-list a:hover { color: var(--accent); text-decoration: none; }
.toc-list .toc-level-3 { padding-left: 12px; }
.toc-list .toc-level-4 { padding-left: 24px; }
.toc-mobile { display: none; margin: 0 0 22px; border: 1px solid var(--border); border-radius: var(--radius-sm); padding: 10px 14px; background: #fbfcfe; }
.toc-mobile summary { cursor: pointer; font-size: 14px; font-weight: 600; }
.toc-mobile .toc-list { margin-top: 10px; }
.markdown-body { font-size: 16px; word-break: break-word; }
.markdown-body > :first-child { margin-top: 0; }
.markdown-body h1, .markdown-body h2, .markdown-body h3,
.markdown-body h4, .markdown-body h5, .markdown-body h6 {
  line-height: 1.4;
  margin: 1.6em 0 0.6em;
  scroll-margin-top: 80px;
}
.markdown-body h1 { font-size: 1.7em; }
.markdown-body h2 { font-size: 1.4em; padding-bottom: 0.25em; border-bottom: 1px solid var(--border); }
.markdown-body h3 { font-size: 1.2em; }
.markdown-body p { margin: 0.85em 0; }
.markdown-body ul, .markdown-body ol { padding-left: 1.6em; }
.markdown-body li + li { margin-top: 0.25em; }
.markdown-body blockquote {
  margin: 1em 0;
  padding: 10px 16px;
  border-left: 4px solid var(--accent);
  background: var(--accent-soft);
  color: #374151;
  border-radius: 0 8px 8px 0;
}
.markdown-body code {
  padding: 0.14em 0.38em;
  border-radius: 5px;
  background: var(--code-bg);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 0.9em;
}
.markdown-body pre {
  margin: 1em 0;
  padding: 14px 16px;
  border-radius: 12px;
  background: #0f172a;
  color: #e2e8f0;
  overflow-x: auto;
}
.markdown-body pre code { background: transparent; color: inherit; padding: 0; }
.markdown-body img { max-width: 100%; height: auto; border-radius: 10px; display: block; margin: 1em auto; cursor: zoom-in; }
.markdown-body img:hover { box-shadow: 0 8px 24px rgba(15, 23, 42, 0.16); }
/* 图片灯箱 */
.lightbox {
  position: fixed;
  inset: 0;
  z-index: 100;
  display: none;
  align-items: center;
  justify-content: center;
  padding: 18px;
  background: rgba(2, 6, 23, 0.88);
  backdrop-filter: blur(4px);
  overflow: auto;
  cursor: zoom-out;
}
.lightbox.open { display: flex; }
.lightbox-img {
  max-width: 94vw;
  max-height: 90vh;
  border-radius: 10px;
  background: #fff;
  box-shadow: 0 24px 70px rgba(0, 0, 0, 0.55);
  cursor: zoom-in;
}
.lightbox-img.zoomed {
  max-width: none;
  max-height: none;
  margin: auto;
  cursor: zoom-out;
}
.lightbox-close {
  position: fixed;
  top: max(14px, env(safe-area-inset-top));
  right: 16px;
  z-index: 101;
  width: 42px;
  height: 42px;
  border: 0;
  border-radius: 50%;
  background: rgba(255, 255, 255, 0.18);
  color: #fff;
  font-size: 26px;
  line-height: 1;
  cursor: pointer;
}
.lightbox-close:hover { background: rgba(255, 255, 255, 0.28); }
.lightbox-caption {
  position: fixed;
  left: 0;
  right: 0;
  bottom: max(14px, env(safe-area-inset-bottom));
  z-index: 101;
  padding: 0 20px;
  text-align: center;
  color: rgba(255, 255, 255, 0.82);
  font-size: 12px;
  pointer-events: none;
}
body.lightbox-open { overflow: hidden; }
.markdown-body table { border-collapse: collapse; width: 100%; margin: 1em 0; font-size: 14px; }
.markdown-body th, .markdown-body td { border: 1px solid var(--border); padding: 8px 10px; text-align: left; }
.markdown-body th { background: var(--bg); }
.markdown-body hr { border: 0; border-top: 1px solid var(--border); margin: 2em 0; }
.markdown-body ul.contains-task-list { list-style: none; padding-left: 0.2em; }
.markdown-body li.task-list-item { margin-left: 0; }
.markdown-body .task-list-checkbox {
  width: 15px;
  height: 15px;
  margin: 0 8px 0 0;
  vertical-align: -2px;
  accent-color: var(--accent);
}
.code-block {
  margin: 1em 0;
  border-radius: 12px;
  overflow: hidden;
  background: #0f172a;
  border: 1px solid #1e293b;
}
.code-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 6px 12px;
  background: #111c33;
  border-bottom: 1px solid #1e293b;
  color: #94a3b8;
  font-size: 12px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}
.code-copy-btn {
  border: 1px solid #334155;
  background: transparent;
  color: #cbd5e1;
  border-radius: 6px;
  padding: 2px 8px;
  font-size: 12px;
  cursor: pointer;
}
.code-copy-btn:hover { background: #1e293b; }
.code-copy-btn.copied { color: #86efac; border-color: #166534; }
.code-block pre {
  margin: 0;
  border-radius: 0;
  background: transparent;
  padding: 14px 16px;
}
.code-block pre code {
  background: transparent;
  color: #e2e8f0;
  padding: 0;
  font-size: 13px;
  line-height: 1.65;
}
.hl-comment { color: #94a3b8; font-style: italic; }
.hl-string { color: #86efac; }
.hl-keyword { color: #93c5fd; }
.hl-literal { color: #fca5a5; }
.hl-number { color: #fdba74; }
.hl-function { color: #fde68a; }
.hl-tag { color: #f472b6; }
.hl-attr { color: #c4b5fd; }
.post-nav {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 14px;
  margin-top: 18px;
}
.post-nav a {
  background: var(--card);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  padding: 14px 16px;
  display: block;
  color: var(--text);
}
.post-nav a:hover { border-color: var(--accent); text-decoration: none; }
.post-nav .nav-label { display: block; color: var(--muted); font-size: 12px; margin-bottom: 4px; }
.post-nav .nav-title { font-size: 14px; font-weight: 600; }
.post-nav .next { text-align: right; }
.related-section { margin-top: 30px; }
.related-section h2 { font-size: 20px; margin: 0 0 14px; }
.related-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 14px; }
.related-card {
  background: var(--card);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  padding: 16px;
  display: block;
  color: var(--text);
}
.related-card:hover { border-color: var(--accent); text-decoration: none; }
.related-card h3 { margin: 0 0 8px; font-size: 15px; line-height: 1.45; }
.related-card p { margin: 8px 0 0; font-size: 13px; color: var(--muted); }
/* 消息 / 登录引导 */
.message-card, .guide-card {
  background: var(--card);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  box-shadow: var(--shadow);
  padding: 34px 36px;
  max-width: 720px;
  margin: 26px auto;
}
.message-card h1, .guide-card h1 { margin: 0 0 12px; font-size: 25px; }
.guide-card .lead { margin: 0 0 22px; color: var(--text-soft); }
.guide-steps { margin: 0 0 22px; padding-left: 22px; display: grid; gap: 14px; }
.guide-steps li { padding-left: 4px; color: var(--text-soft); }
.guide-steps strong { color: var(--text); }
.inline-command {
  display: inline-block;
  padding: 2px 9px;
  border-radius: 7px;
  background: var(--bg-soft);
  border: 1px solid var(--border);
  color: var(--text);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 13px;
  font-weight: 600;
}
.guide-tip {
  padding: 12px 14px;
  border-radius: var(--radius-sm);
  background: var(--accent-soft);
  color: #1e40af;
  font-size: 13px;
  margin-bottom: 20px;
}
.warning-banner {
  padding: 12px 14px;
  border-radius: var(--radius-sm);
  background: var(--warn-soft);
  color: var(--warn);
  font-size: 13px;
  margin-bottom: 18px;
}
.warning-banner strong { display: block; margin-bottom: 2px; }
.guide-actions { display: flex; flex-wrap: wrap; gap: 10px; }
/* 个人中心 */
.profile-card { max-width: 760px; }
.profile-top {
  display: flex;
  align-items: center;
  gap: 24px;
  flex-wrap: wrap;
  padding: 22px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: #fbfcfe;
  margin-bottom: 20px;
}
.profile-info { display: grid; gap: 10px; min-width: 0; flex: 1; }
.profile-field { display: flex; align-items: baseline; gap: 12px; flex-wrap: wrap; font-size: 14px; }
.profile-field .field-label { color: var(--muted); font-size: 12px; min-width: 64px; }
.profile-field code {
  padding: 2px 8px;
  border-radius: 6px;
  background: var(--bg-soft);
  border: 1px solid var(--border);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 13px;
  word-break: break-all;
}
.profile-hint { color: var(--muted); font-size: 12px; }
.avatar-upload {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  padding: 16px 18px;
  border: 1px dashed var(--border-strong);
  border-radius: var(--radius-sm);
  margin-bottom: 18px;
}
.avatar-upload input[type="file"] {
  font-size: 13px;
  color: var(--text-soft);
  max-width: 100%;
}
.profile-status { font-size: 13px; color: var(--muted); }
.profile-status.ok { color: var(--ok); }
.profile-status.error { color: var(--danger); }
.profile-actions { display: flex; gap: 10px; flex-wrap: wrap; }
/* 回收站 */
.trash-card { max-width: 840px; }
.trash-list { display: grid; gap: 12px; margin-bottom: 16px; }
.trash-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
  flex-wrap: wrap;
  padding: 16px 18px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: #fbfcfe;
}
.trash-main { min-width: 0; flex: 1; }
.trash-item h2 { margin: 0 0 6px; font-size: 17px; line-height: 1.4; }
.trash-meta { display: flex; flex-wrap: wrap; gap: 4px 14px; color: var(--muted); font-size: 12px; }
.trash-empty { text-align: center; padding: 30px 16px; color: var(--muted); }
.trash-empty h2 { color: var(--text); font-size: 18px; margin: 0 0 8px; }
.trash-empty p { margin: 0 0 14px; }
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
/* 管理员标识 */
.role-badge {
  display: inline-flex;
  align-items: center;
  padding: 1px 7px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
  line-height: 1.6;
  white-space: nowrap;
  vertical-align: 1px;
}
.role-badge.admin { background: #fef3c7; color: #92400e; border: 1px solid #fde68a; }
/* 知识库广场 */
.kb-hero {
  margin-bottom: 22px;
  padding: 28px 30px;
  border-radius: var(--radius);
  background: linear-gradient(135deg, #eff6ff 0%, #ffffff 62%, #fefce8 100%);
  border: 1px solid var(--border);
  box-shadow: var(--shadow);
}
.kb-hero h1 { margin: 0 0 8px; font-size: 30px; line-height: 1.3; letter-spacing: -0.02em; }
.kb-hero p { margin: 0; color: var(--muted); }
.kb-hero-actions { display: flex; gap: 10px; flex-wrap: wrap; margin-top: 16px; }
.kb-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 16px; }
.kb-card {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
  padding: 20px;
  border-radius: var(--radius);
  border: 1px solid var(--border);
  background: var(--card);
  color: var(--text);
  box-shadow: 0 2px 10px rgba(15, 23, 42, 0.03);
  transition: border-color 0.16s ease, box-shadow 0.16s ease, transform 0.16s ease;
}
.kb-card:hover {
  border-color: #c7d7f5;
  box-shadow: 0 10px 26px rgba(15, 23, 42, 0.08);
  transform: translateY(-1px);
  text-decoration: none;
}
.kb-card h2 { margin: 0; font-size: 18px; line-height: 1.4; color: var(--text); }
.kb-card-desc {
  margin: 0;
  color: var(--text-soft);
  font-size: 13px;
  line-height: 1.65;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  min-height: 2.3em;
}
.kb-card-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  margin-top: auto;
  color: var(--muted);
  font-size: 12px;
}
.kb-card-stats { display: flex; gap: 10px; flex-wrap: wrap; align-items: center; }
.kb-card-more { color: var(--accent); font-weight: 600; font-size: 13px; }
/* 知识库页 / 文档内目录树 */
.kb-layout { display: grid; grid-template-columns: 260px minmax(0, 1fr); gap: 24px; align-items: start; }
.kb-head-card {
  background: var(--card);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 24px 26px;
  box-shadow: var(--shadow);
  margin-bottom: 20px;
}
.kb-head-card h1 { margin: 0 0 8px; font-size: 28px; line-height: 1.35; }
.kb-head-desc { margin: 0 0 14px; color: var(--text-soft); white-space: pre-wrap; }
.kb-head-meta { display: flex; flex-wrap: wrap; gap: 8px 16px; align-items: center; color: var(--muted); font-size: 13px; }
.kb-tree-card {
  position: sticky;
  top: 84px;
  display: flex;
  flex-direction: column;
  max-height: calc(100vh - 100px);
  overflow: hidden;
  background: var(--card);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 16px;
  min-width: 0;
}
.kb-tree-card.collapsed { max-height: none; }
.kb-tree-card.collapsed .kb-tree { display: none; }
.kb-tree-head {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 10px;
  font-size: 13px;
  font-weight: 700;
}
.kb-tree-head a { font-weight: 500; font-size: 12px; }
.kb-tree-head-right { display: inline-flex; align-items: center; gap: 8px; font-weight: 400; }
.kb-tree-toggle {
  border: 1px solid var(--border);
  border-radius: 999px;
  background: var(--card);
  color: var(--text-soft);
  padding: 2px 8px;
  font-size: 11px;
  line-height: 1.5;
  cursor: pointer;
  white-space: nowrap;
}
.kb-tree-toggle:hover { border-color: var(--accent); color: var(--accent); }
.kb-tree {
  display: grid;
  gap: 2px;
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding-right: 4px;
  scrollbar-width: thin;
  scrollbar-color: var(--border-strong) transparent;
  overscroll-behavior: contain;
}
.kb-tree::-webkit-scrollbar { width: 6px; }
.kb-tree::-webkit-scrollbar-thumb { background: var(--border-strong); border-radius: 999px; }
.kb-tree::-webkit-scrollbar-track { background: transparent; }
.kb-group { margin: 2px 0; }
.kb-group > summary {
  cursor: pointer;
  list-style: none;
  padding: 5px 7px;
  border-radius: 8px;
  color: var(--text-soft);
  font-size: 13px;
  font-weight: 600;
  user-select: none;
}
.kb-group > summary::-webkit-details-marker { display: none; }
.kb-group > summary::before {
  content: "▸";
  display: inline-block;
  width: 16px;
  color: var(--muted);
  transition: transform 0.12s ease;
}
.kb-group[open] > summary::before { transform: rotate(90deg); }
.kb-group > summary:hover { background: var(--bg-soft); }
.kb-group-children { margin-left: 12px; padding-left: 8px; border-left: 1px dashed var(--border); display: grid; gap: 2px; }
.kb-doc-link {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  padding: 5px 8px;
  border-radius: 8px;
  color: var(--text-soft);
  font-size: 13px;
  line-height: 1.5;
  word-break: break-word;
}
.kb-doc-link:hover { background: var(--bg-soft); color: var(--accent); text-decoration: none; }
.kb-doc-link.active { background: var(--accent-soft); color: var(--accent-dark); font-weight: 600; }
.kb-doc-link::before { content: "📄"; font-size: 11px; opacity: 0.7; flex: 0 0 auto; }
.kb-doc-list { display: grid; gap: 12px; }
.kb-doc-card {
  display: block;
  padding: 16px 18px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--card);
  color: var(--text);
}
.kb-doc-card:hover { border-color: var(--accent); text-decoration: none; }
.kb-doc-card h3 { margin: 0 0 6px; font-size: 16px; line-height: 1.45; }
.kb-doc-card p { margin: 0; color: var(--muted); font-size: 13px; }
.kb-doc-card .post-meta { margin-top: 8px; }
.doc-shell { display: grid; grid-template-columns: 250px minmax(0, 1fr); gap: 24px; align-items: start; }
.doc-shell .article-layout { grid-template-columns: minmax(0, 1fr) 200px; gap: 20px; }
.doc-breadcrumb { display: flex; flex-wrap: wrap; gap: 4px 8px; align-items: center; margin-bottom: 14px; font-size: 13px; color: var(--muted); }
.doc-breadcrumb a { color: var(--accent); }
/* 管理后台 / 封禁页面 */
.admin-card {
  max-width: 1040px;
  margin: 0 auto;
  background: var(--card);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 26px 28px 32px;
  box-shadow: var(--shadow);
}
.admin-card h1 { margin: 0 0 8px; font-size: 26px; }
.admin-tabs { display: flex; gap: 8px; flex-wrap: wrap; margin: 14px 0 20px; }
.admin-tab {
  padding: 6px 12px;
  border-radius: 9px;
  border: 1px solid var(--border);
  background: #fbfcfe;
  color: var(--text-soft);
  font-size: 13px;
}
.admin-tab.active, .admin-tab:hover { border-color: var(--accent); color: var(--accent); text-decoration: none; }
.admin-section { margin-top: 24px; }
.admin-section h2 { margin: 0 0 12px; font-size: 18px; }
.admin-list { display: grid; gap: 10px; }
.admin-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
  flex-wrap: wrap;
  padding: 13px 15px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: #fbfcfe;
}
.admin-row-main { min-width: 0; flex: 1; }
.admin-row-title { font-weight: 600; font-size: 14px; word-break: break-word; }
.admin-row-meta { display: flex; gap: 4px 12px; flex-wrap: wrap; color: var(--muted); font-size: 12px; margin-top: 3px; }
.admin-row-actions { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
.admin-input {
  height: 34px;
  min-width: 220px;
  max-width: 100%;
  padding: 0 10px;
  border: 1px solid var(--border);
  border-radius: 9px;
  background: #fff;
  color: var(--text);
  font: inherit;
  font-size: 13px;
  outline: none;
}
.admin-input:focus { border-color: var(--accent); }
.admin-modal {
  position: fixed;
  inset: 0;
  z-index: 80;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 18px;
}
.admin-modal.hidden { display: none !important; }
.admin-modal-backdrop { position: absolute; inset: 0; background: rgba(15, 23, 42, 0.45); }
.admin-modal-card {
  position: relative;
  width: min(500px, 100%);
  padding: 22px;
  border-radius: var(--radius);
  background: var(--card);
  border: 1px solid var(--border);
  box-shadow: 0 24px 60px rgba(15, 23, 42, 0.22);
}
.admin-modal-card h2 { margin: 0 0 6px; font-size: 19px; }
.admin-modal-card p { margin: 0 0 12px; color: var(--muted); font-size: 13px; }
.admin-modal-card textarea {
  width: 100%;
  min-height: 96px;
  resize: vertical;
  padding: 10px 12px;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: #fbfcfe;
  color: var(--text);
  font: inherit;
  outline: none;
}
.admin-modal-card textarea:focus { border-color: var(--accent); background: var(--card); }
.admin-modal-actions { display: flex; justify-content: flex-end; gap: 10px; margin-top: 14px; }
.admin-modal-error { margin-top: 8px; color: var(--danger); font-size: 13px; }
.admin-badge-banned { background: var(--danger-soft); color: var(--danger); border: 1px solid #fecaca; }
.admin-badge-published { background: var(--ok-soft); color: var(--ok); border: 1px solid #bbf7d0; }
.admin-badge-draft { background: var(--warn-soft); color: var(--warn); border: 1px solid #fde68a; }
.btn:disabled { opacity: 0.6; cursor: not-allowed; }
/* 语雀导入 */
.yuque-form { display: grid; gap: 14px; }
.yuque-row { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
.yuque-field { display: grid; gap: 5px; }
.yuque-field label { font-size: 12px; color: var(--muted); }
.yuque-textarea {
  width: 100%;
  min-height: 110px;
  padding: 10px 12px;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: #fbfcfe;
  color: var(--text);
  font: inherit;
  font-size: 13px;
  line-height: 1.6;
  resize: vertical;
  outline: none;
}
.yuque-textarea:focus { border-color: var(--accent); background: var(--card); }
.yuque-cookie { border: 1px dashed var(--border-strong); border-radius: 10px; padding: 10px 12px; background: #fbfcfe; }
.yuque-cookie summary { cursor: pointer; color: var(--text-soft); font-size: 13px; }
.yuque-cookie-help { margin: 8px 0 4px; color: var(--muted); font-size: 12px; line-height: 1.65; }
.yuque-cookie-help p { margin: 0 0 5px; }
.yuque-cookie-help code { padding: 1px 5px; border-radius: 5px; background: var(--bg-soft); color: var(--text); font-size: 11px; }
.yuque-cookie .yuque-textarea { margin-top: 8px; min-height: 70px; }
.yuque-actions { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.yuque-status { font-size: 13px; color: var(--muted); }
.yuque-status.ok { color: var(--ok); }
.yuque-status.error { color: var(--danger); }
.yuque-preview, .yuque-progress, .yuque-log { margin-top: 16px; }
.yuque-preview {
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  padding: 14px 16px;
  background: #fbfcfe;
  max-height: 360px;
  overflow: auto;
}
.yuque-source-title { font-weight: 700; font-size: 14px; margin: 10px 0 6px; }
.yuque-source-title:first-child { margin-top: 0; }
.yuque-source-error { color: var(--danger); font-size: 13px; margin: 6px 0; }
.yuque-doc-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 5px 0;
  border-bottom: 1px dashed var(--border);
  font-size: 13px;
}
.yuque-doc-row:last-child { border-bottom: 0; }
.yuque-doc-title { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.yuque-doc-meta { flex: 0 0 auto; color: var(--muted); font-size: 12px; display: flex; gap: 8px; align-items: center; }
.yuque-progress { font-size: 13px; color: var(--text-soft); }
.yuque-log {
  max-height: 260px;
  overflow: auto;
  padding: 10px 12px;
  border-radius: var(--radius-sm);
  background: #0f172a;
  color: #e2e8f0;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 12px;
  line-height: 1.6;
  white-space: pre-wrap;
  word-break: break-word;
}
/* 文章评论 */
.comments-section {
  margin-top: 30px;
  padding-top: 24px;
  border-top: 1px solid var(--border);
}
.comments-section h2 { margin: 0 0 16px; font-size: 20px; display: flex; align-items: baseline; gap: 8px; }
.comments-count { font-size: 13px; font-weight: 400; color: var(--muted); }
.comment-list { display: grid; gap: 14px; margin-bottom: 20px; }
.comment-item {
  padding: 14px 16px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: #fbfcfe;
}
.comment-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-bottom: 7px; }
.comment-author { font-size: 13px; font-weight: 600; color: var(--text); }
.comment-time { color: var(--muted); font-size: 12px; }
.comment-actions { margin-left: auto; display: flex; gap: 6px; align-items: center; }
.comment-reply-btn, .comment-delete-btn {
  padding: 2px 8px;
  border: 1px solid var(--border);
  border-radius: 7px;
  background: var(--card);
  color: var(--text-soft);
  font-size: 12px;
  cursor: pointer;
}
.comment-reply-btn:hover { border-color: var(--accent); color: var(--accent); }
.comment-delete-btn { color: var(--danger); border-color: #fecaca; }
.comment-delete-btn:hover { background: var(--danger-soft); }
.comment-body { color: var(--text-soft); font-size: 14px; line-height: 1.7; white-space: pre-wrap; word-break: break-word; }
.comment-children { margin: 12px 0 0 16px; padding-left: 12px; border-left: 2px solid var(--border); display: grid; gap: 10px; }
.comment-children .comment-item { background: var(--card); }
.comment-form {
  padding: 16px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: #fbfcfe;
}
.comment-form textarea {
  width: 100%;
  min-height: 96px;
  padding: 10px 12px;
  border: 1px solid var(--border);
  border-radius: 10px;
  resize: vertical;
  background: var(--card);
  color: var(--text);
  font: inherit;
  font-size: 14px;
  line-height: 1.65;
  outline: none;
}
.comment-form textarea:focus { border-color: var(--accent); }
.comment-form-foot { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; margin-top: 10px; }
.comment-error { color: var(--danger); font-size: 13px; }
.comment-reply-hint {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin-bottom: 8px;
  padding: 6px 10px;
  border-radius: 8px;
  background: var(--accent-soft);
  color: var(--accent-dark);
  font-size: 13px;
}
.comment-reply-hint button { border: 0; background: transparent; color: var(--accent-dark); cursor: pointer; font-size: 12px; text-decoration: underline; }
.comments-login {
  padding: 16px;
  border: 1px dashed var(--border-strong);
  border-radius: var(--radius-sm);
  text-align: center;
  color: var(--muted);
  font-size: 14px;
}
.comments-login p { margin: 0 0 10px; }
/* 站内信 */
.messages-card {
  max-width: 820px;
  margin: 0 auto;
  background: var(--card);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 26px 28px 30px;
  box-shadow: var(--shadow);
}
.messages-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 14px; flex-wrap: wrap; margin-bottom: 18px; }
.messages-head h1 { margin: 0 0 6px; font-size: 26px; }
.messages-head p { margin: 0; color: var(--muted); font-size: 13px; }
.message-list { display: grid; gap: 10px; }
.message-item {
  display: flex;
  gap: 12px;
  padding: 13px 15px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: #fbfcfe;
  color: var(--text);
  transition: border-color 0.15s ease, background 0.15s ease;
}
.message-item:hover { border-color: var(--accent); text-decoration: none; }
.message-item.unread { background: #f0f7ff; border-color: #bfdbfe; }
.message-icon {
  flex: 0 0 auto;
  padding: 2px 8px;
  height: 24px;
  display: inline-flex;
  align-items: center;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 600;
  background: var(--bg-soft);
  color: var(--text-soft);
  white-space: nowrap;
}
.message-icon.comment, .message-icon.reply { background: var(--accent-soft); color: var(--accent-dark); }
.message-icon.ban { background: var(--danger-soft); color: var(--danger); }
.message-icon.unban { background: var(--ok-soft); color: var(--ok); }
.message-icon.takedown { background: var(--warn-soft); color: var(--warn); }
.message-body { min-width: 0; flex: 1; display: grid; gap: 4px; }
.message-title { font-size: 14px; font-weight: 600; line-height: 1.5; }
.message-content { color: var(--text-soft); font-size: 13px; line-height: 1.65; white-space: pre-wrap; word-break: break-word; }
.message-time { color: var(--muted); font-size: 12px; display: flex; align-items: center; gap: 8px; }
.unread-dot { color: var(--danger); font-weight: 600; }
@media (max-width: 960px) {
  .kb-layout, .doc-shell { grid-template-columns: 1fr; }
  .kb-tree-card { position: static; max-height: none; }
  .kb-tree-card:not(.collapsed) .kb-tree { max-height: 58vh; }
  .doc-shell .article-layout { grid-template-columns: 1fr; }
  .kb-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
@media (max-width: 640px) {
  .profile-top { flex-direction: column; align-items: flex-start; }
  .profile-field .field-label { min-width: 0; }
}
@media (max-width: 960px) {
  .blog-layout, .article-layout { grid-template-columns: 1fr; }
  .sidebar { position: static; }
  .article-aside { display: none; }
  .toc-mobile { display: block; }
  .related-grid { grid-template-columns: 1fr; }
}
@media (max-width: 720px) {
  .site-header-inner { padding: 10px 14px; gap: 10px; }
  .brand { font-size: 18px; gap: 4px; }
  .site-nav { gap: 10px; flex: 0 1 auto; min-width: 0; overflow-x: auto; scrollbar-width: none; }
  .site-nav::-webkit-scrollbar { display: none; }
  .site-nav a { font-size: 13px; }
  .site-nav .nav-secondary { display: none; }
  .site-nav .nav-cta { padding: 5px 10px; }
}
@media (max-width: 640px) {
  .container { padding: 20px 14px 50px; }
  .site-header-inner { padding: 10px 14px; }
  .home-hero h1 { font-size: 26px; }
  .search-form { flex-direction: column; }
  .post-card { padding: 18px; }
  .article { padding: 22px 18px 28px; }
  .article-header h1 { font-size: 25px; }
  .post-nav { grid-template-columns: 1fr; }
  .message-card, .guide-card { padding: 24px 18px; }
  .legal-card { padding: 24px 18px 28px; }
  .legal-card h1 { font-size: 25px; }
  .kb-grid { grid-template-columns: 1fr; }
  .kb-hero { padding: 22px 18px; }
  .kb-head-card, .admin-card, .messages-card { padding: 20px 16px 24px; }
  .doc-shell .article-layout { grid-template-columns: 1fr; }
  .comment-children { margin-left: 6px; padding-left: 8px; }
  .yuque-row { grid-template-columns: 1fr; }
}
`;

export function renderLayout(options: PageShellOptions): string {
  const description = options.description
    ? `<meta name="description" content="${escapeHtml(options.description)}">`
    : "";
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(options.title)}</title>
${description}
<style>${PUBLIC_STYLES}</style>
${options.extraHead ?? ""}
</head>
<body>
<header class="site-header">
  <div class="site-header-inner">
    <a class="brand" href="/tutorials">缺氧<span>知识库</span></a>
    <nav class="site-nav">
      <a href="/tutorials">全部文章</a>
      <a href="/tutorial/kbs">知识库</a>
      <a href="/feedback">工单</a>
      ${options.isAdmin ? `<a class="nav-secondary" href="/tutorial/admin">管理后台</a>` : ""}
      ${options.isAdmin ? `<a class="nav-secondary" href="/tutorial/admin/banned">封禁用户</a>` : ""}
      <a href="/tutorial/messages">站内信${options.unreadMessages && options.unreadMessages > 0 ? ` <span class="nav-badge">${options.unreadMessages > 99 ? "99+" : options.unreadMessages}</span>` : ""}</a>
      <a href="/tutorial/me">个人中心</a>
      <a class="nav-cta" href="/tutorial/login">写教程</a>
      ${
        options.loggedIn
          ? `<form class="logout-form nav-secondary" method="post" action="/tutorial/logout"><button type="submit" class="nav-logout" title="退出当前账号">退出</button></form>`
          : ""
      }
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
    <a href="/tutorial/license">授权协议</a>
    <span>·</span>
    <a href="https://beian.miit.gov.cn/" target="_blank" rel="noopener">蜀ICP备2023018608号</a>
  </div>
</footer>
</body>
</html>`;
}

export function renderMessagePage(title: string, message: string): string {
  return renderLayout({
    title,
    body: `<section class="message-card">
  <h1>${escapeHtml(title)}</h1>
  <p>${escapeHtml(message)}</p>
</section>`,
  });
}

/** 全站用户协议页 `/tutorial/terms` */
export function renderTermsPage(): string {
  const body = `<article class="legal-card">
  <h1>用户协议</h1>
  <p class="legal-meta">最后更新：2026 年 12 月 26 日</p>
  <p>欢迎使用「缺氧教程」（以下简称“本站”）。当你访问本站、注册登录、发布或编辑教程、上传图片或使用其他功能时，即表示你已阅读、理解并同意本协议的全部内容。如不同意本协议，请停止使用相关功能。</p>

  <h2>一、服务说明</h2>
  <p>本站是面向《缺氧》玩家的社区教程分享与展示平台，提供教程浏览、搜索、编辑、图片上传及作者管理等功能。本站仅提供信息存储与展示服务，不对用户发布内容的准确性、完整性或适用性作出保证。</p>

  <h2>二、账号与登录</h2>
  <ul>
    <li>本站通过 QQ 机器人和设备码识别作者身份，无需设置密码。请妥善保管登录设备与登录码，不得冒用他人身份或绕过权限访问他人内容。</li>
    <li>你应对自己账号下发布、保存、删除的全部内容负责。发现账号被他人使用时，请及时在 QQ 群或私聊联系管理员处理。</li>
  </ul>

  <h2>三、内容规范</h2>
  <p>你在本站发布的内容（包括教程正文、标题、标签、图片、头像及转载来源等）不得违反法律法规或公序良俗，不得包含：</p>
  <ul>
    <li>违法违规、淫秽色情、暴力恐怖、赌博诈骗、侮辱诽谤或侵犯他人合法权益的信息；</li>
    <li>未经授权转载、抄袭或侵犯他人著作权、商标权、隐私权的内容；</li>
    <li>恶意代码、病毒、钓鱼链接、垃圾广告或误导性信息；</li>
    <li>其他干扰本站正常运营或损害其他用户利益的内容。</li>
  </ul>

  <h2>四、知识产权与授权</h2>
  <ul>
    <li>你发布的原创教程，默认按照本站《<a href="/tutorial/license">授权协议</a>》（知识共享 署名-非商业性使用 4.0 国际，CC BY-NC 4.0）向公众授权；发布时需勾选确认同意该协议。</li>
    <li>你发布转载文章时，应确保已获得合法授权，并在文章顶部如实填写以 http:// 或 https:// 开头的原文来源地址。转载文章的版权归原作者所有。</li>
    <li>你应保证发布内容不侵犯第三方权利。因内容侵权产生纠纷的，由发布者自行承担责任。</li>
  </ul>

  <h2>五、内容管理与删除</h2>
  <ul>
    <li>你可以随时编辑或删除自己名下的教程。删除后的教程会进入个人回收站并保留 5 天，期间可以恢复；超过 5 天后将自动永久删除。</li>
    <li>你理解并同意，本站有权对违反本协议或法律法规的内容进行下架、删除或限制展示，情节严重的可限制相关账号继续使用本服务。</li>
  </ul>

  <h2>六、免责声明</h2>
  <ul>
    <li>教程内容仅供学习与交流参考。游戏版本更新可能导致教程内容失效，请以游戏实际情况为准。</li>
    <li>教程中涉及的第三方网站链接、转载来源链接由第三方提供，本站不对其内容、安全性或可用性负责。</li>
    <li>因网络故障、设备故障、不可抗力或第三方服务异常导致的服务中断或数据损失，本站将在合理范围内协助处理，但不承担超出法律规定的责任。</li>
  </ul>

  <h2>七、协议变更</h2>
  <p>本站可能根据法律法规或运营需要更新本协议，更新后的协议将在本页面公布并自公布之日起生效。你继续使用本站服务，即视为接受更新后的协议。</p>

  <h2>八、联系我们</h2>
  <p>如对本协议有疑问，或发现违规内容、侵权内容，可通过平时使用机器人的 QQ 群或私聊联系管理员。</p>
</article>`;

  return renderLayout({
    title: "用户协议 - 缺氧教程",
    description: "缺氧教程用户协议",
    body,
  });
}

/** 全站授权协议页 `/tutorial/license`（CC BY-NC 4.0） */
export function renderLicensePage(): string {
  const body = `<article class="legal-card">
  <h1>授权协议</h1>
  <p class="legal-meta">最后更新：2026 年 12 月 26 日</p>
  <div class="legal-badge">CC BY-NC 4.0 · 署名-非商业性使用 4.0 国际</div>
  <p>本站标注为「原创」并已发布的教程，作者在发布时勾选同意本协议，即表示将该作品按照 <strong>知识共享 署名-非商业性使用 4.0 国际许可协议</strong>（Creative Commons Attribution-NonCommercial 4.0 International，简称 <strong>CC BY-NC 4.0</strong>）向公众授权。</p>

  <h2>你可以自由地：</h2>
  <ul>
    <li><strong>共享</strong>：以任何媒介或格式复制、发行、展览、表演、放映、广播或通过信息网络传播本作品；</li>
    <li><strong>演绎</strong>：改编、翻译、注释、整理或以其他方式二次创作，但须遵守本协议规定的条件。</li>
  </ul>

  <h2>但必须遵守以下条件：</h2>
  <ul>
    <li><strong>署名（BY）</strong>：你必须保留作者的署名（作者昵称或姓名）、作品来源链接及本协议声明，注明是否对作品进行了修改，且不得以暗示作者认可你的使用方式的方式署名。</li>
    <li><strong>非商业性使用（NC）</strong>：你不得将本作品用于商业目的，包括但不限于出售、付费墙内容、商业推广、付费课程或商业产品中直接使用。</li>
    <li><strong>不得附加限制</strong>：你不得通过法律条款或技术措施，限制他人行使本协议允许的权利。</li>
  </ul>

  <h2>转载文章</h2>
  <p>标注为「转载」的文章不适用本站的原创授权，其版权归原作者所有。转载者须在文章顶部注明原文来源地址，并确保已获得合法授权。如权利人认为转载内容侵犯其合法权益，可通过 QQ 群或私聊联系管理员，我们会及时核实并处理。</p>

  <h2>协议全文</h2>
  <p>你可以访问知识共享官方页面查看本协议的完整条款：</p>
  <ul>
    <li><a href="https://creativecommons.org/licenses/by-nc/4.0/deed.zh-hans" target="_blank" rel="noopener noreferrer">CC BY-NC 4.0 协议摘要（中文）</a></li>
    <li><a href="https://creativecommons.org/licenses/by-nc/4.0/legalcode" target="_blank" rel="noopener noreferrer">CC BY-NC 4.0 法律文本（英文）</a></li>
  </ul>

  <h2>发布确认</h2>
  <p>发布原创文章前，你需要在发布设置中勾选确认同意本协议，只有勾选后才能发布；发布后文章顶部会显示原创声明提示框，点击可返回本页面。若文章为转载，请在发布设置中选择「本文为转载文章」并填写以 http:// 或 https:// 开头的来源地址。</p>
</article>`;

  return renderLayout({
    title: "授权协议 - 缺氧教程",
    description: "缺氧教程授权协议（CC BY-NC 4.0）",
    body,
  });
}

export interface PublicRenderOptions {
  isAdmin?: boolean;
  adminIds?: string[];
  unreadMessages?: number;
  loggedIn?: boolean;
}

function adminIdSet(adminIds?: string[]): Set<string> {
  return new Set(
    (adminIds ?? [])
      .map((id) => String(id ?? "").trim())
      .filter(Boolean),
  );
}

function renderRoleBadge(userId: string, adminIds?: string[]): string {
  if (!adminIds || adminIds.length === 0) return "";
  const set = adminIdSet(adminIds);
  return set.has(String(userId ?? "").trim())
    ? ` <span class="role-badge admin">管理员</span>`
    : "";
}

function displayName(name: string, fallback = "匿名"): string {
  return (name || fallback).trim() || fallback;
}

function avatarInitial(name: string): string {
  const chars = Array.from(name.trim());
  return chars[0] || "匿";
}

function formatDate(iso: string): string {
  const text = formatWikiTime(iso);
  return text.length >= 10 ? text.slice(0, 10) : text;
}

/** 作者头像：有上传头像时用图片，否则回退到首字圆形头像 */
function renderAvatar(
  name: string,
  avatarUrl?: string,
  extraClass = "",
): string {
  const cls = `avatar${extraClass ? ` ${extraClass}` : ""}`;
  if (avatarUrl) {
    return `<span class="${cls}"><img src="${escapeHtml(avatarUrl)}" alt="${escapeHtml(name)}" loading="lazy"></span>`;
  }
  return `<span class="${cls}">${escapeHtml(avatarInitial(name))}</span>`;
}

function renderTags(tags: string[], linkable = true): string {
  if (!tags.length) return "";
  const items = tags
    .map((tag) => {
      const label = escapeHtml(tag);
      if (!linkable) return `<span class="tag">${label}</span>`;
      return `<a class="tag" href="${escapeHtml(
        buildListUrl({ tag }),
      )}">${label}</a>`;
    })
    .join("");
  return `<div class="tags">${items}</div>`;
}

function renderPostCard(card: TutorialCard, adminIds?: string[]): string {
  const url = `/tutorials/${encodeURIComponent(card.slug)}`;
  const author = displayName(card.authorName || card.author);
  return `<article class="post-card">
  <a class="post-card-link" href="${url}" aria-label="阅读教程：${escapeHtml(card.title)}"></a>
  <h2>${escapeHtml(card.title)}</h2>
  <div class="post-meta">
    <span class="author-inline">
      ${renderAvatar(author, card.avatarUrl)}
      <span>${escapeHtml(author)}${renderRoleBadge(card.author, adminIds)}</span>
    </span>
    <span>更新于 ${escapeHtml(formatDate(card.updated))}</span>
    <span>约 ${card.readingMinutes} 分钟读完</span>
  </div>
  ${renderTags(card.tags)}
  ${card.summary ? `<p class="post-excerpt">${escapeHtml(card.summary)}</p>` : ""}
  <span class="read-more">阅读全文 →</span>
</article>`;
}

function pageNumbers(page: number, totalPages: number): Array<number | "gap"> {
  if (totalPages <= 7) {
    return Array.from({ length: totalPages }, (_, index) => index + 1);
  }
  const result: Array<number | "gap"> = [1];
  const start = Math.max(2, page - 1);
  const end = Math.min(totalPages - 1, page + 1);
  if (start > 2) result.push("gap");
  for (let i = start; i <= end; i++) result.push(i);
  if (end < totalPages - 1) result.push("gap");
  result.push(totalPages);
  return result;
}

/** 全部文章列表 `/tutorial/articles` */
export function renderListPage(
  result: CatalogListResult,
  options: PublicRenderOptions = {},
): string {
  const baseParams: ListUrlParams = {
    q: result.q,
    sort: result.sort,
    order: result.order,
    tag: result.tag,
    author: result.author,
  };
  const clearTagParams: ListUrlParams = { ...baseParams, tag: "", page: 1 };
  const clearAuthorParams: ListUrlParams = { ...baseParams, author: "", page: 1 };
  const clearSearchParams: ListUrlParams = { ...baseParams, q: "", page: 1 };
  const clearAllParams: ListUrlParams = { page: 1 };

  const searchHidden: string[] = [];
  if (result.sort !== "relevance") {
    searchHidden.push(`<input type="hidden" name="sort" value="${escapeHtml(result.sort)}">`);
    searchHidden.push(`<input type="hidden" name="order" value="${escapeHtml(result.order)}">`);
  }
  if (result.tag) {
    searchHidden.push(`<input type="hidden" name="tag" value="${escapeHtml(result.tag)}">`);
  }
  if (result.author) {
    searchHidden.push(`<input type="hidden" name="author" value="${escapeHtml(result.author)}">`);
  }

  const sortHidden: string[] = [];
  if (result.q) sortHidden.push(`<input type="hidden" name="q" value="${escapeHtml(result.q)}">`);
  if (result.tag) sortHidden.push(`<input type="hidden" name="tag" value="${escapeHtml(result.tag)}">`);
  if (result.author) sortHidden.push(`<input type="hidden" name="author" value="${escapeHtml(result.author)}">`);

  const sortOptions: Array<{ value: string; label: string }> = [
    ...(result.q ? [{ value: "relevance", label: "相关度优先" }] : []),
    { value: "updated", label: "最近更新" },
    { value: "created", label: "最新发布" },
    { value: "title", label: "标题" },
    { value: "author", label: "作者" },
  ];
  const sortSelect = sortOptions
    .map(
      (option) =>
        `<option value="${option.value}"${option.value === result.sort ? " selected" : ""}>${option.label}</option>`,
    )
    .join("");
  const orderSelect = (
    [
      ["desc", "降序"],
      ["asc", "升序"],
    ] as Array<[TutorialSortOrder, string]>
  )
    .map(
      ([value, label]) =>
        `<option value="${value}"${value === result.order ? " selected" : ""}>${label}</option>`,
    )
    .join("");

  const filterChips: string[] = [];
  if (result.q) {
    filterChips.push(
      `<span class="filter-chip">搜索：${escapeHtml(result.q)} <a href="${escapeHtml(buildListUrl(clearSearchParams))}" title="清除搜索">×</a></span>`,
    );
  }
  if (result.tag) {
    filterChips.push(
      `<span class="filter-chip">标签：${escapeHtml(result.tag)} <a href="${escapeHtml(buildListUrl(clearTagParams))}" title="清除标签">×</a></span>`,
    );
  }
  if (result.author) {
    filterChips.push(
      `<span class="filter-chip">作者：${escapeHtml(result.author)} <a href="${escapeHtml(buildListUrl(clearAuthorParams))}" title="清除作者">×</a></span>`,
    );
  }

  const cards = result.items
    .map((card) => renderPostCard(card, options.adminIds))
    .join("\n");
  const listPart =
    result.items.length > 0
      ? `<div class="card-list">${cards}</div>`
      : `<div class="empty">
  <h2>${
    result.q
      ? `没有找到与「${escapeHtml(result.q)}」相关的教程`
      : result.tag || result.author
        ? "当前筛选条件下没有教程"
        : "还没有已发布的教程"
  }</h2>
  <p>${
    result.q
      ? "换个关键词试试，支持中文、全拼和首字母搜索。"
      : result.totalPublished === 0
        ? "去 QQ 发送「教程编辑」创建你的知识库和第一篇教程吧。"
        : "试试清除筛选条件查看全部教程。"
  }</p>
  ${
    result.q || result.tag || result.author
      ? `<a class="btn" href="${escapeHtml(buildListUrl(clearAllParams))}">查看全部教程</a>`
      : ""
  }
</div>`;

  const paginationHtml =
    result.totalPages > 1
      ? `<nav class="pagination" aria-label="分页">
${result.page > 1 ? `<a class="page-link" href="${escapeHtml(buildListUrl({ ...baseParams, page: result.page - 1 }))}">上一页</a>` : ""}
${pageNumbers(result.page, result.totalPages)
  .map((item) =>
    item === "gap"
      ? `<span class="page-gap">…</span>`
      : item === result.page
        ? `<span class="page-current">${item}</span>`
        : `<a class="page-link" href="${escapeHtml(buildListUrl({ ...baseParams, page: item }))}">${item}</a>`,
  )
  .join("")}
${result.page < result.totalPages ? `<a class="page-link" href="${escapeHtml(buildListUrl({ ...baseParams, page: result.page + 1 }))}">下一页</a>` : ""}
</nav>`
      : "";

  const tagCloud = result.tags.length
    ? result.tags
        .map((tag) => {
          const active = tag.name.toLowerCase() === result.tag.toLowerCase();
          const href = active
            ? buildListUrl(clearTagParams)
            : buildListUrl({ ...baseParams, tag: tag.name, page: 1 });
          return `<a class="tag${active ? " active" : ""}" href="${escapeHtml(href)}">${escapeHtml(tag.name)} <span class="muted">${tag.count}</span></a>`;
        })
        .join("")
    : `<span class="side-note">还没有标签</span>`;

  const authorListHtml = result.authors.length
    ? result.authors
        .map((author) => {
          const active =
            author.key.toLowerCase() === result.author.toLowerCase();
          const href = active
            ? buildListUrl(clearAuthorParams)
            : buildListUrl({ ...baseParams, author: author.key, page: 1 });
          return `<a class="author-row${active ? " active" : ""}" href="${escapeHtml(href)}">
  <span class="author-inline">${renderAvatar(author.name, author.avatarUrl, "sm")}<span>${escapeHtml(author.name)}${renderRoleBadge(author.key, options.adminIds)}</span></span>
  <span class="count">${author.count}</span>
</a>`;
        })
        .join("")
    : `<span class="side-note">还没有作者</span>`;

  const body = `<section class="home-hero">
  <div class="breadcrumb"><a href="/tutorial/kbs">知识库广场 →</a></div>
  <h1>缺氧教程</h1>
  <p>共 ${result.totalPublished} 篇已发布教程 · 支持搜索标题、标签和正文，也支持拼音与首字母</p>
  <div class="search-panel">
    <form class="search-form" method="get" action="/tutorials">
      ${searchHidden.join("")}
      <div class="search-input-wrap">
        <span class="search-icon">🔍</span>
        <input class="search-input" type="search" name="q" value="${escapeHtml(result.q)}" placeholder="搜索教程，例如：电力 / dianli / 新手" autocomplete="off">
      </div>
      <button class="btn primary" type="submit">搜索</button>
      ${result.q ? `<a class="btn" href="${escapeHtml(buildListUrl(clearSearchParams))}">清空</a>` : ""}
    </form>
  </div>
</section>
<div class="blog-layout">
  <section>
    <div class="feed-toolbar">
      <div class="feed-count">
        ${
          result.q
            ? `搜索「${escapeHtml(result.q)}」找到 <strong>${result.total}</strong> 篇教程`
            : `共 <strong>${result.total}</strong> 篇教程`
        }
      </div>
      <form class="sort-form" method="get" action="/tutorials">
        ${sortHidden.join("")}
        <label class="feed-count" for="sort-select">排序</label>
        <select id="sort-select" class="select" name="sort" onchange="this.form.submit()">${sortSelect}</select>
        <select class="select" name="order" aria-label="排序方向" onchange="this.form.submit()">${orderSelect}</select>
        <noscript><button class="btn small" type="submit">应用</button></noscript>
      </form>
    </div>
    ${filterChips.length ? `<div class="active-filters">${filterChips.join("")}</div>` : ""}
    ${listPart}
    ${paginationHtml}
  </section>
  <aside class="sidebar">
    <div class="side-card" id="tags">
      <div class="side-title">标签 <small>${result.tags.length} 个</small></div>
      <div class="tag-cloud">${tagCloud}</div>
    </div>
    <div class="side-card">
      <div class="side-title">作者 <small>${result.authors.length} 位</small></div>
      <div class="author-list">${authorListHtml}</div>
    </div>
    <div class="side-card">
      <div class="side-title">写教程</div>
      <p class="side-note">想分享自己的缺氧经验？在 QQ 群或私聊发送 <code>教程编辑</code>，打开登录页后按提示发送确认指令即可登录。</p>
      <a class="btn small" href="/tutorial/login">查看登录说明</a>
    </div>
  </aside>
</div>`;

  return renderLayout({
    title: result.q ? `搜索：${result.q} - 缺氧教程` : "全部文章 - 缺氧教程",
    description: "缺氧社区教程集合",
    body,
    isAdmin: options.isAdmin,
    unreadMessages: options.unreadMessages,
    loggedIn: options.loggedIn,
  });
}

export interface LibraryPlazaItem {
  id: string;
  name: string;
  description: string;
  owner: string;
  ownerName: string;
  avatarUrl: string;
  docCount: number;
  updatedAt: string;
}

export interface LibraryPlazaOptions extends PublicRenderOptions {
  q: string;
  sort: string;
  order: TutorialSortOrder;
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
  items: LibraryPlazaItem[];
}

function buildKbPlazaUrl(params: {
  q?: string;
  sort?: string;
  order?: string;
  page?: number;
}): string {
  const query = new URLSearchParams();
  if (params.q) query.set("q", params.q);
  if (params.sort) query.set("sort", params.sort);
  if (params.order) query.set("order", params.order);
  if (params.page && params.page > 1) query.set("page", String(params.page));
  const text = query.toString();
  return text ? `/tutorial/kbs?${text}` : "/tutorial/kbs";
}

/** 知识库广场 `/tutorial/kbs` */
export function renderKbPlazaPage(options: LibraryPlazaOptions): string {
  const searchHidden: string[] = [];
  if (options.sort !== "updated") {
    searchHidden.push(`<input type="hidden" name="sort" value="${escapeHtml(options.sort)}">`);
    searchHidden.push(`<input type="hidden" name="order" value="${escapeHtml(options.order)}">`);
  }
  const sortHidden: string[] = [];
  if (options.q) {
    sortHidden.push(`<input type="hidden" name="q" value="${escapeHtml(options.q)}">`);
  }

  const sortOptions: Array<{ value: string; label: string }> = [
    { value: "updated", label: "最近更新" },
    { value: "created", label: "最新创建" },
    { value: "name", label: "名称" },
  ];
  const sortSelect = sortOptions
    .map(
      (item) =>
        `<option value="${item.value}"${item.value === options.sort ? " selected" : ""}>${item.label}</option>`,
    )
    .join("");
  const orderSelect = (
    [
      ["desc", "降序"],
      ["asc", "升序"],
    ] as Array<[TutorialSortOrder, string]>
  )
    .map(
      ([value, label]) =>
        `<option value="${value}"${value === options.order ? " selected" : ""}>${label}</option>`,
    )
    .join("");

  const cards = options.items
    .map((item) => {
      const ownerName = displayName(item.ownerName || item.owner);
      return `<a class="kb-card" href="/tutorial/kb/${encodeURIComponent(item.id)}">
  <h2>${escapeHtml(item.name)}</h2>
  <p class="kb-card-desc">${item.description ? escapeHtml(item.description) : "暂无简介"}</p>
  <div class="kb-card-meta">
    <span class="author-inline">
      ${renderAvatar(ownerName, item.avatarUrl, "sm")}
      <span>${escapeHtml(ownerName)}${renderRoleBadge(item.owner, options.adminIds)}</span>
    </span>
    <span class="kb-card-stats">
      <span>${item.docCount} 篇文档</span>
      <span>更新于 ${escapeHtml(formatDate(item.updatedAt))}</span>
    </span>
  </div>
  <span class="kb-card-more">进入知识库 →</span>
</a>`;
    })
    .join("\n");

  const listPart =
    options.items.length > 0
      ? `<div class="kb-grid">${cards}</div>`
      : `<div class="empty">
  <h2>${options.q ? `没有找到与「${escapeHtml(options.q)}」相关的知识库` : "还没有公开的知识库"}</h2>
  <p>${options.q ? "换个关键词试试，支持知识库名称、简介和作者。" : "登录后在编辑器里创建自己的知识库并发布文档吧。"}</p>
  ${options.q ? `<a class="btn" href="/tutorial/kbs">查看全部知识库</a>` : `<a class="btn primary" href="/tutorial/login">写教程</a>`}
</div>`;

  const paginationHtml =
    options.totalPages > 1
      ? `<nav class="pagination" aria-label="分页">
${options.page > 1 ? `<a class="page-link" href="${escapeHtml(buildKbPlazaUrl({ q: options.q, sort: options.sort, order: options.order, page: options.page - 1 }))}">上一页</a>` : ""}
${pageNumbers(options.page, options.totalPages)
  .map((item) =>
    item === "gap"
      ? `<span class="page-gap">…</span>`
      : item === options.page
        ? `<span class="page-current">${item}</span>`
        : `<a class="page-link" href="${escapeHtml(buildKbPlazaUrl({ q: options.q, sort: options.sort, order: options.order, page: item }))}">${item}</a>`,
  )
  .join("")}
${options.page < options.totalPages ? `<a class="page-link" href="${escapeHtml(buildKbPlazaUrl({ q: options.q, sort: options.sort, order: options.order, page: options.page + 1 }))}">下一页</a>` : ""}
</nav>`
      : "";

  const body = `<section class="kb-hero">
  <h1>缺氧知识库</h1>
  <p>像语雀一样整理你的缺氧经验：知识库 → 目录树 → 文档。当前共 ${options.total} 个公开知识库。</p>
  <div class="search-panel">
    <form class="search-form" method="get" action="/tutorial/kbs">
      ${searchHidden.join("")}
      <div class="search-input-wrap">
        <span class="search-icon">🔍</span>
        <input class="search-input" type="search" name="q" value="${escapeHtml(options.q)}" placeholder="搜索知识库名称、简介或作者" autocomplete="off">
      </div>
      <button class="btn primary" type="submit">搜索</button>
      ${options.q ? `<a class="btn" href="/tutorial/kbs">清空</a>` : ""}
    </form>
  </div>
  <div class="kb-hero-actions">
    <a class="btn primary" href="/tutorial/login">创建我的知识库</a>
    <a class="btn" href="/tutorials">浏览全部文章</a>
  </div>
</section>
<div class="feed-toolbar">
  <div class="feed-count">${options.q ? `搜索「${escapeHtml(options.q)}」找到 <strong>${options.total}</strong> 个知识库` : `共 <strong>${options.total}</strong> 个知识库`}</div>
  <form class="sort-form" method="get" action="/tutorial/kbs">
    ${sortHidden.join("")}
    <label class="feed-count" for="kb-sort-select">排序</label>
    <select id="kb-sort-select" class="select" name="sort" onchange="this.form.submit()">${sortSelect}</select>
    <select class="select" name="order" aria-label="排序方向" onchange="this.form.submit()">${orderSelect}</select>
    <noscript><button class="btn small" type="submit">应用</button></noscript>
  </form>
</div>
${listPart}
${paginationHtml}`;

  return renderLayout({
    title: options.q ? `搜索知识库：${options.q} - 缺氧教程` : "缺氧知识库",
    description: "缺氧社区知识库与教程集合",
    body,
    isAdmin: options.isAdmin,
    unreadMessages: options.unreadMessages,
    loggedIn: options.loggedIn,
  });
}

/** 左侧知识库目录：手机端默认折叠，桌面端展开；可手动收起/展开 */
function renderKbTreeScript(): string {
  return `<script>
(function () {
  "use strict";
  var card = document.getElementById("kb-tree-card");
  var toggle = document.getElementById("kb-tree-toggle");
  if (!card || !toggle) return;
  var media = window.matchMedia ? window.matchMedia("(max-width: 960px)") : null;
  function setCollapsed(collapsed) {
    card.classList.toggle("collapsed", collapsed);
    toggle.textContent = collapsed ? "展开目录" : "收起目录";
    toggle.setAttribute("aria-expanded", collapsed ? "false" : "true");
  }
  if (media && media.matches) setCollapsed(true);
  toggle.addEventListener("click", function () {
    setCollapsed(!card.classList.contains("collapsed"));
  });
  if (media) {
    var onChange = function (event) { setCollapsed(event.matches); };
    if (media.addEventListener) media.addEventListener("change", onChange);
    else if (media.addListener) media.addListener(onChange);
  }
})();
</script>`;
}

function renderKbTree(
  toc: LibraryTocNode[],
  docsBySlug: Map<string, TutorialCard>,
  currentSlug = "",
): string {
  const visit = (nodes: LibraryTocNode[]): string => {
    return nodes
      .map((node) => {
        if (node.type === "doc") {
          const card = docsBySlug.get(node.slug);
          if (!card) return "";
          const active = node.slug === currentSlug;
          return `<a class="kb-doc-link${active ? " active" : ""}" href="/tutorials/${encodeURIComponent(node.slug)}"${
            active ? ' aria-current="page"' : ""
          }>${escapeHtml(card.title)}</a>`;
        }
        const children = visit(node.children);
        if (!children) return "";
        const countDocs = (nodes: LibraryTocNode[]): number =>
          nodes.reduce(
            (sum, item) =>
              sum + (item.type === "doc" ? 1 : countDocs(item.children)),
            0,
          );
        const count = countDocs(node.children);
        return `<details class="kb-group" open>
  <summary>${escapeHtml(node.title)} <span class="muted">${count || ""}</span></summary>
  <div class="kb-group-children">${children}</div>
</details>`;
      })
      .join("");
  };
  return visit(toc);
}

export interface KbPageOptions extends PublicRenderOptions {
  library: KnowledgeBase;
  toc: LibraryTocNode[];
  cards: TutorialCard[];
  ownerAvatarUrl?: string;
  isOwner?: boolean;
}

/** 知识库公开页 `/tutorial/kb/:id` */
export function renderKbPage(options: KbPageOptions): string {
  const library = options.library;
  const cardsBySlug = new Map(options.cards.map((card) => [card.slug, card]));
  const ownerName = displayName(library.ownerName || library.owner);
  const treeHtml = renderKbTree(options.toc, cardsBySlug);
  const docSlugs: string[] = [];
  const collect = (nodes: LibraryTocNode[]) => {
    for (const node of nodes) {
      if (node.type === "doc") docSlugs.push(node.slug);
      else collect(node.children);
    }
  };
  collect(options.toc);
  const docs = docSlugs
    .map((slug) => cardsBySlug.get(slug))
    .filter((card): card is TutorialCard => Boolean(card));
  const docListHtml = docs.length
    ? `<div class="kb-doc-list">${docs
        .map(
          (card) => `<a class="kb-doc-card" href="/tutorials/${encodeURIComponent(card.slug)}">
  <h3>${escapeHtml(card.title)}</h3>
  ${card.summary ? `<p>${escapeHtml(card.summary.slice(0, 120))}</p>` : ""}
  <div class="post-meta">
    <span>更新于 ${escapeHtml(formatDate(card.updated))}</span>
    <span>约 ${card.readingMinutes} 分钟读完</span>
  </div>
</a>`,
        )
        .join("")}</div>`
    : `<div class="empty"><h2>这个知识库还没有已发布文档</h2><p>等作者发布文档后，就会显示在这里。</p></div>`;

  const body = `<a class="breadcrumb" href="/tutorial/kbs">← 返回知识库广场</a>
<section class="kb-head-card">
  <h1>${escapeHtml(library.name)}</h1>
  ${library.description ? `<p class="kb-head-desc">${escapeHtml(library.description)}</p>` : ""}
  <div class="kb-head-meta">
    <span class="author-inline">
      ${renderAvatar(ownerName, options.ownerAvatarUrl)}
      <span>${escapeHtml(ownerName)}${renderRoleBadge(library.owner, options.adminIds)}</span>
    </span>
    <span>${docs.length} 篇已发布文档</span>
    <span>更新于 ${escapeHtml(formatDate(library.updatedAt))}</span>
    ${options.isOwner ? `<a class="btn small" href="/tutorial/edit?kb=${encodeURIComponent(library.id)}">管理知识库</a>` : ""}
  </div>
</section>
<div class="kb-layout">
  <aside class="kb-tree-card" id="kb-tree-card">
    <div class="kb-tree-head">
      <span>目录</span>
      <span class="kb-tree-head-right">
        <span class="muted">${docs.length} 篇</span>
        <button type="button" class="kb-tree-toggle" id="kb-tree-toggle" aria-expanded="true">收起目录</button>
      </span>
    </div>
    <div class="kb-tree">${treeHtml || '<span class="side-note">暂无已发布文档</span>'}</div>
  </aside>
  <section>${docListHtml}</section>
</div>
${renderKbTreeScript()}`;

  return renderLayout({
    title: `${library.name} - 缺氧知识库`,
    description: library.description || `${library.name} 知识库`,
    body,
    isAdmin: options.isAdmin,
    unreadMessages: options.unreadMessages,
    loggedIn: options.loggedIn,
  });
}

export interface ArticleViewer {
  loggedIn: boolean;
  userId?: string;
  displayName?: string;
  bannedReason?: string;
}

export interface ArticlePageOptions extends PublicRenderOptions {
  toc: TocItem[];
  prev: TutorialCard | null;
  next: TutorialCard | null;
  related: TutorialCard[];
  avatarUrl?: string;
  library?: KnowledgeBase | null;
  libraryToc?: LibraryTocNode[];
  libraryCards?: TutorialCard[];
  comments?: ArticleComment[];
  viewer?: ArticleViewer;
}

function renderCommentsSection(
  tutorial: Tutorial,
  options: ArticlePageOptions,
): string {
  const comments = [...(options.comments ?? [])].sort(
    (a, b) => (Date.parse(a.createdAt) || 0) - (Date.parse(b.createdAt) || 0),
  );
  const byId = new Map(comments.map((comment) => [comment.id, comment]));
  const childrenByParent = new Map<string, ArticleComment[]>();
  const roots: ArticleComment[] = [];
  for (const comment of comments) {
    const parentId =
      comment.parentId &&
      comment.parentId !== comment.id &&
      byId.has(comment.parentId)
        ? comment.parentId
        : null;
    if (parentId) {
      const list = childrenByParent.get(parentId) ?? [];
      list.push(comment);
      childrenByParent.set(parentId, list);
    } else {
      roots.push(comment);
    }
  }
  const viewer = options.viewer ?? { loggedIn: false };
  const canReply = Boolean(viewer.loggedIn && !viewer.bannedReason);

  const renderNode = (comment: ArticleComment, visited: Set<string>): string => {
    if (visited.has(comment.id)) return "";
    visited.add(comment.id);
    const author = displayName(comment.authorName || comment.author);
    const children = childrenByParent.get(comment.id) ?? [];
    const childrenHtml = children
      .map((child) => renderNode(child, visited))
      .join("");
    return `<article class="comment-item" id="comment-${escapeHtml(comment.id)}" data-comment-id="${escapeHtml(comment.id)}">
  <div class="comment-head">
    ${renderAvatar(author, "", "sm")}
    <span class="comment-author">${escapeHtml(author)}${renderRoleBadge(comment.author, options.adminIds)}</span>
    <span class="comment-time">${escapeHtml(formatWikiTime(comment.createdAt))}</span>
    ${
      canReply || options.isAdmin
        ? `<span class="comment-actions">${
            canReply
              ? `<button type="button" class="comment-reply-btn" data-id="${escapeHtml(comment.id)}" data-author="${escapeHtml(author)}">回复</button>`
              : ""
          }${
            options.isAdmin
              ? `<button type="button" class="comment-delete-btn" data-id="${escapeHtml(comment.id)}" data-author="${escapeHtml(author)}">删除</button>`
              : ""
          }</span>`
        : ""
    }
  </div>
  <div class="comment-body">${escapeHtml(comment.content)}</div>
  ${childrenHtml ? `<div class="comment-children">${childrenHtml}</div>` : ""}
</article>`;
  };

  const visited = new Set<string>();
  const listHtml = roots.length
    ? `<div class="comment-list">${roots
        .map((comment) => renderNode(comment, visited))
        .join("")}</div>`
    : `<p class="side-note">还没有评论，来发表第一条吧。</p>`;

  let formHtml = "";
  if (!viewer.loggedIn) {
    formHtml = `<div class="comments-login">
  <p>登录后即可发表评论或回复。</p>
  <a class="btn small primary" href="/tutorial/login">去登录</a>
</div>`;
  } else if (viewer.bannedReason) {
    formHtml = `<div class="comments-login">
  <p>账号已被封禁，无法发表评论：${escapeHtml(viewer.bannedReason)}</p>
</div>`;
  } else {
    formHtml = `<form class="comment-form" id="comment-form">
  <input type="hidden" id="comment-parent-id" value="">
  <div id="comment-reply-hint" class="comment-reply-hint hidden">
    <span id="comment-reply-text"></span>
    <button type="button" id="comment-reply-cancel">取消回复</button>
  </div>
  <textarea id="comment-content" maxlength="2000" rows="4" placeholder="写下你的评论或回复…"></textarea>
  <div class="comment-form-foot">
    <span id="comment-error" class="comment-error"></span>
    <span class="moderation-hint">登录用户可评论 / 回复，最多 2000 字</span>
    <button type="submit" class="btn small primary" id="comment-submit">发表评论</button>
  </div>
</form>`;
  }

  return `<section class="comments-section" id="comments">
  <h2>评论 <span class="comments-count">${comments.length} 条</span></h2>
  ${listHtml}
  ${formHtml}
</section>`;
}

function renderDeclarationNotice(tutorial: Tutorial): string {
  const source = String(tutorial.source ?? "").trim();
  if (tutorial.origin === "reprint" && isValidSourceUrl(source)) {
    return `<a class="license-notice reprint" href="${escapeHtml(source)}" target="_blank" rel="noopener noreferrer">
  <span class="license-icon" aria-hidden="true">©</span>
  <span class="license-body">
    <strong>本文为转载文章</strong>
    <span>来源：<span class="license-source">${escapeHtml(source)}</span>。版权归原作者所有，点击前往原文。</span>
  </span>
</a>`;
  }
  return `<a class="license-notice" href="/tutorial/license">
  <span class="license-icon" aria-hidden="true">©</span>
  <span class="license-body">
    <strong>原创声明</strong>
    <span>本文为作者原创作品，采用「署名-非商业性使用 4.0 国际（CC BY-NC 4.0）」授权协议，点击查看协议详情。</span>
  </span>
</a>`;
}

/** 公开文章页 `/tutorials/:slug` */
export function renderArticlePage(
  tutorial: Tutorial,
  contentHtml: string,
  options: ArticlePageOptions,
): string {
  const author = displayName(tutorial.authorName || tutorial.author);
  const plain = `${tutorial.title}\n${tutorial.body ?? ""}`;
  const chinese = (plain.match(/[\u4e00-\u9fff]/g) ?? []).length;
  const latin = (plain.match(/[A-Za-z0-9_]+/g) ?? []).length;
  const wordCount = chinese + latin;
  const readingMinutes = Math.max(1, Math.ceil(wordCount / 400));

  const tocList = options.toc.length
    ? `<ul class="toc-list">${options.toc
        .map(
          (item) =>
            `<li class="toc-level-${item.level}"><a href="#${escapeHtml(item.id)}">${escapeHtml(item.text)}</a></li>`,
        )
        .join("")}</ul>`
    : "";

  const relatedHtml =
    options.related.length > 0
      ? `<section class="related-section">
  <h2>相关教程</h2>
  <div class="related-grid">
    ${options.related
      .map(
        (card) => `<a class="related-card" href="/tutorials/${encodeURIComponent(card.slug)}">
  <h3>${escapeHtml(card.title)}</h3>
  <div class="post-meta">${escapeHtml(displayName(card.authorName || card.author))} · ${escapeHtml(formatDate(card.updated))}</div>
  ${card.summary ? `<p>${escapeHtml(card.summary.slice(0, 80))}</p>` : ""}
</a>`,
      )
      .join("")}
  </div>
</section>`
      : "";

  const prevNextHtml =
    options.prev || options.next
      ? `<nav class="post-nav">
  ${
    options.prev
      ? `<a class="prev" href="/tutorials/${encodeURIComponent(options.prev.slug)}"><span class="nav-label">← 上一篇</span><span class="nav-title">${escapeHtml(options.prev.title)}</span></a>`
      : `<span></span>`
  }
  ${
    options.next
      ? `<a class="next" href="/tutorials/${encodeURIComponent(options.next.slug)}"><span class="nav-label">下一篇 →</span><span class="nav-title">${escapeHtml(options.next.title)}</span></a>`
      : `<span></span>`
  }
</nav>`
      : "";

  const library = options.library ?? null;
  const libraryCardsBySlug = new Map(
    (options.libraryCards ?? []).map((card) => [card.slug, card]),
  );
  const libraryTree =
    library && options.libraryToc
      ? renderKbTree(options.libraryToc, libraryCardsBySlug, tutorial.slug)
      : "";
  const topNav = library
    ? `<div class="doc-breadcrumb">
  <a href="/tutorial/kbs">知识库广场</a><span>/</span>
  <a href="/tutorial/kb/${encodeURIComponent(library.id)}">${escapeHtml(library.name)}</a><span>/</span>
  <span>${escapeHtml(tutorial.title)}</span>
</div>`
    : `<a class="breadcrumb" href="/tutorial/kbs">← 返回知识库广场</a>`;

  const adminButton = options.isAdmin
    ? `<button type="button" class="btn small danger" id="admin-unpublish-btn" data-slug="${escapeHtml(tutorial.slug)}" data-title="${escapeHtml(tutorial.title)}">管理员下架</button>`
    : "";

  const articleLayoutHtml = `<div class="article-layout">
  <div>
    <article class="article">
      ${renderDeclarationNotice(tutorial)}
      <header class="article-header">
        <h1>${escapeHtml(tutorial.title)}</h1>
        <div class="article-meta">
          <span class="author-inline">
            ${renderAvatar(author, options.avatarUrl, "large")}
            <span>${escapeHtml(author)}${renderRoleBadge(tutorial.author, options.adminIds)}</span>
          </span>
          <span>发布于 ${escapeHtml(formatDate(tutorial.created))}</span>
          <span>更新于 ${escapeHtml(formatDate(tutorial.updated))}</span>
          <span>约 ${readingMinutes} 分钟读完</span>
          <span>${wordCount} 字</span>
          ${adminButton}
        </div>
        ${renderTags(tutorial.tags, true)}
      </header>
      ${
        options.toc.length
          ? `<details class="toc-mobile"><summary>文章目录</summary>${tocList}</details>`
          : ""
      }
      <div class="markdown-body">${contentHtml}</div>
      ${renderCommentsSection(tutorial, options)}
    </article>
    ${prevNextHtml}
    ${relatedHtml}
  </div>
  ${
    options.toc.length
      ? `<aside class="article-aside">
    <div class="side-card">
      <div class="side-title">文章目录</div>
      ${tocList}
    </div>
  </aside>`
      : `<aside class="article-aside"></aside>`
  }
</div>`;

  const kbTreeScript = library && libraryTree ? renderKbTreeScript() : "";
  const fullArticle =
    library && libraryTree
      ? `<div class="doc-shell">
  <aside class="kb-tree-card" id="kb-tree-card">
    <div class="kb-tree-head">
      <a href="/tutorial/kb/${encodeURIComponent(library.id)}">${escapeHtml(library.name)}</a>
      <span class="kb-tree-head-right">
        <span class="muted">目录</span>
        <button type="button" class="kb-tree-toggle" id="kb-tree-toggle" aria-expanded="true">收起目录</button>
      </span>
    </div>
    <div class="kb-tree">${libraryTree}</div>
  </aside>
  <div>${topNav}${articleLayoutHtml}</div>
</div>`
      : `${topNav}${articleLayoutHtml}`;

  const commentScript =
    options.viewer?.loggedIn && !options.viewer.bannedReason
      ? `<script>
(function () {
  "use strict";
  var form = document.getElementById("comment-form");
  if (!form) return;
  var SLUG = ${safeJsonForScript(tutorial.slug)};
  var parentInput = document.getElementById("comment-parent-id");
  var content = document.getElementById("comment-content");
  var submit = document.getElementById("comment-submit");
  var errorEl = document.getElementById("comment-error");
  var hint = document.getElementById("comment-reply-hint");
  var hintText = document.getElementById("comment-reply-text");
  var cancelReply = document.getElementById("comment-reply-cancel");
  function setReply(id, author) {
    if (!parentInput || !hint || !hintText) return;
    parentInput.value = id || "";
    if (id) {
      hintText.textContent = "正在回复 " + (author || "该用户");
      hint.classList.remove("hidden");
    } else {
      hint.classList.add("hidden");
      hintText.textContent = "";
    }
  }
  var replyButtons = document.querySelectorAll(".comment-reply-btn");
  for (var i = 0; i < replyButtons.length; i++) {
    (function (btn) {
      btn.addEventListener("click", function () {
        setReply(btn.getAttribute("data-id") || "", btn.getAttribute("data-author") || "");
        if (content) content.focus();
      });
    })(replyButtons[i]);
  }
  if (cancelReply) cancelReply.addEventListener("click", function () { setReply("", ""); });
  var deleteButtons = document.querySelectorAll(".comment-delete-btn");
  for (var j = 0; j < deleteButtons.length; j++) {
    (function (btn) {
      btn.addEventListener("click", function () {
        var commentId = btn.getAttribute("data-id") || "";
        var commentAuthor = btn.getAttribute("data-author") || "该用户";
        if (!commentId) return;
        if (!window.confirm("确定删除 " + commentAuthor + " 的这条评论及其回复吗？")) return;
        btn.disabled = true;
        fetch("/api/tutorial/admin/comments/delete", {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ slug: SLUG, commentId: commentId })
        }).then(function (res) {
          return res.json().catch(function () { return {}; }).then(function (data) {
            if (res.status === 401) { window.location.href = "/tutorial/login"; throw new Error("登录已过期"); }
            if (res.status === 403) throw new Error(data.error || "没有管理员权限");
            if (!res.ok || data.ok === false) throw new Error(data.error || ("删除失败（" + res.status + "）"));
            return data;
          });
        }).then(function () {
          window.location.hash = "comments";
          window.location.reload();
        }).catch(function (err) {
          if (errorEl) errorEl.textContent = (err && err.message) || "删除失败";
          btn.disabled = false;
        });
      });
    })(deleteButtons[j]);
  }
  form.addEventListener("submit", function (event) {
    event.preventDefault();
    if (!content || !submit) return;
    var text = content.value.trim();
    if (!text) { if (errorEl) errorEl.textContent = "请填写评论内容"; content.focus(); return; }
    if (errorEl) errorEl.textContent = "";
    submit.disabled = true;
    submit.textContent = "发送中…";
    fetch("/api/tutorial/comments", {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        slug: SLUG,
        content: text,
        parentId: parentInput && parentInput.value ? parentInput.value : undefined
      })
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (res.status === 401) { window.location.href = "/tutorial/login"; throw new Error("请先登录"); }
        if (res.status === 403 && data.code === "banned") throw new Error(data.error || "账号已被封禁");
        if (!res.ok || data.ok === false) throw new Error(data.error || ("发送失败（" + res.status + "）"));
        return data;
      });
    }).then(function () {
      window.location.hash = "comments";
      window.location.reload();
    }).catch(function (err) {
      if (errorEl) errorEl.textContent = (err && err.message) || "发送失败，请重试";
      submit.disabled = false;
      submit.textContent = "发表评论";
    });
  });
})();
</script>`
      : "";

  const adminModalHtml = options.isAdmin
    ? `<div id="admin-modal" class="admin-modal hidden" role="dialog" aria-modal="true" aria-labelledby="admin-modal-title">
  <div class="admin-modal-backdrop" id="admin-modal-backdrop"></div>
  <div class="admin-modal-card">
    <h2 id="admin-modal-title">管理员下架文章</h2>
    <p>下架后文章会变回作者草稿，作者确认下架原因后才能重新发布。</p>
    <textarea id="admin-reason" maxlength="500" placeholder="请填写下架原因（必填）"></textarea>
    <div id="admin-error" class="admin-modal-error"></div>
    <div class="admin-modal-actions">
      <button type="button" class="btn" id="admin-cancel">取消</button>
      <button type="button" class="btn primary" id="admin-confirm">确认下架</button>
    </div>
  </div>
</div>
<script>
(function () {
  "use strict";
  var btn = document.getElementById("admin-unpublish-btn");
  if (!btn) return;
  var modal = document.getElementById("admin-modal");
  var reason = document.getElementById("admin-reason");
  var error = document.getElementById("admin-error");
  var cancel = document.getElementById("admin-cancel");
  var confirm = document.getElementById("admin-confirm");
  var backdrop = document.getElementById("admin-modal-backdrop");
  if (!modal || !reason || !error || !cancel || !confirm || !backdrop) return;
  function close() { modal.classList.add("hidden"); error.textContent = ""; }
  function open() { reason.value = ""; error.textContent = ""; modal.classList.remove("hidden"); reason.focus(); }
  btn.addEventListener("click", open);
  cancel.addEventListener("click", close);
  backdrop.addEventListener("click", close);
  document.addEventListener("keydown", function (event) {
    if (event.key === "Escape" && !modal.classList.contains("hidden")) close();
  });
  confirm.addEventListener("click", function () {
    var text = reason.value.trim();
    if (!text) { error.textContent = "请填写下架原因"; reason.focus(); return; }
    confirm.disabled = true;
    cancel.disabled = true;
    confirm.textContent = "提交中…";
    fetch("/api/tutorial/admin/unpublish", {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ slug: btn.getAttribute("data-slug"), reason: text })
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (!res.ok || data.ok === false) throw new Error(data.error || ("操作失败（" + res.status + "）"));
        return data;
      });
    }).then(function () {
      window.location.href = "/tutorial/admin";
    }).catch(function (err) {
      error.textContent = (err && err.message) || "操作失败";
      confirm.disabled = false;
      cancel.disabled = false;
      confirm.textContent = "确认下架";
    });
  });
})();
</script>`
    : "";

  const body = `${fullArticle}
<div class="lightbox" id="lightbox" role="dialog" aria-modal="true" aria-label="图片预览">
  <button type="button" class="lightbox-close" id="lightbox-close" aria-label="关闭图片预览">×</button>
  <img class="lightbox-img" id="lightbox-img" alt="">
  <div class="lightbox-caption" id="lightbox-caption"></div>
</div>
<script>
(function () {
  "use strict";
  var overlay = document.getElementById("lightbox");
  var preview = document.getElementById("lightbox-img");
  var caption = document.getElementById("lightbox-caption");
  var closeBtn = document.getElementById("lightbox-close");
  if (!overlay || !preview || !closeBtn) return;

  function open(src, alt) {
    preview.src = src;
    preview.alt = alt || "";
    preview.classList.remove("zoomed");
    caption.textContent = alt || "";
    overlay.classList.add("open");
    document.body.classList.add("lightbox-open");
  }

  function close() {
    overlay.classList.remove("open");
    document.body.classList.remove("lightbox-open");
    preview.classList.remove("zoomed");
    preview.removeAttribute("src");
  }

  var images = document.querySelectorAll(".markdown-body img");
  for (var i = 0; i < images.length; i++) {
    (function (image) {
      image.setAttribute("role", "button");
      image.setAttribute("tabindex", "0");
      image.title = "点击查看大图";
      image.addEventListener("click", function (event) {
        event.preventDefault();
        open(image.currentSrc || image.src, image.alt);
      });
      image.addEventListener("keydown", function (event) {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          open(image.currentSrc || image.src, image.alt);
        }
      });
    })(images[i]);
  }

  closeBtn.addEventListener("click", close);
  overlay.addEventListener("click", function (event) {
    if (event.target === overlay) close();
  });
  preview.addEventListener("click", function (event) {
    event.stopPropagation();
    preview.classList.toggle("zoomed");
  });
  document.addEventListener("keydown", function (event) {
    if (event.key === "Escape" && overlay.classList.contains("open")) close();
  });

  function fallbackCopyCode(text, done) {
    try {
      var input = document.createElement("textarea");
      input.value = text;
      input.style.position = "fixed";
      input.style.opacity = "0";
      document.body.appendChild(input);
      input.select();
      document.execCommand("copy");
      document.body.removeChild(input);
      done();
    } catch (e) {}
  }

  var copyButtons = document.querySelectorAll(".code-copy-btn");
  for (var c = 0; c < copyButtons.length; c++) {
    (function (btn) {
      btn.addEventListener("click", function () {
        var block = btn.closest ? btn.closest(".code-block") : null;
        var codeEl = block ? block.querySelector("code") : null;
        var text = codeEl ? codeEl.innerText : "";
        function done() {
          btn.textContent = "已复制";
          btn.classList.add("copied");
          setTimeout(function () {
            btn.textContent = "复制";
            btn.classList.remove("copied");
          }, 1500);
        }
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(text).then(done).catch(function () {
            fallbackCopyCode(text, done);
          });
        } else {
          fallbackCopyCode(text, done);
        }
      });
    })(copyButtons[c]);
  }
})();
</script>
${kbTreeScript}
${commentScript}
${adminModalHtml}`;

  return renderLayout({
    title: `${tutorial.title} - 缺氧教程`,
    description: tutorial.title,
    body,
    isAdmin: options.isAdmin,
    unreadMessages: options.unreadMessages,
    loggedIn: options.viewer?.loggedIn,
  });
}

export interface DeviceLoginOptions {
  /** 归一化后的 8 位登录码（无连字符），页面负责格式化展示 */
  code: string;
}

/** 设备码登录页：页面显示登录码，用户把「确认登录 XXXX-XXXX」发到 QQ */
export function renderDeviceLoginPage(options: DeviceLoginOptions): string {
  const normalized = String(options.code ?? "").toUpperCase();
  const displayCode = formatLoginCode(normalized);
  const command = `确认登录 ${displayCode}`;
  const embeddedCode = safeJsonForScript(normalized);
  const embeddedCommand = safeJsonForScript(command);

  const body = `<section class="guide-card">
  <h1>登录教程编辑器</h1>
  <p class="lead">不需要密码。把下面的确认指令发送到 QQ 群或私聊，机器人会根据你的 QQ 用户 ID 完成登录，网页会自动进入编辑器。</p>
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
  </ol>
  <div class="guide-tip">
    🔒 登录码只显示在当前浏览器页面里。如果页面提示过期，刷新本页获取一个新的登录码即可。
  </div>
  <div id="confirm-status" class="confirm-status">等待你在 QQ 里发送确认指令…</div>
  <div class="guide-actions" style="margin-top:18px">
    <a class="btn" href="/tutorials">先去教程广场看看</a>
    <a class="btn" href="/tutorial/login">刷新登录码</a>
  </div>
</section>
<script>
(function () {
  "use strict";
  var CODE = ${embeddedCode};
  var COMMAND = ${embeddedCommand};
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
      navigator.clipboard.writeText(COMMAND).then(function () {
        setStatus("确认指令已复制，请到 QQ 发送。", "ok");
      }).catch(function () {
        fallbackCopy(COMMAND);
      });
    } else {
      fallbackCopy(COMMAND);
    }
  });

  function poll() {
    if (document.hidden) return;
    fetch("/tutorial/login/status?code=" + encodeURIComponent(CODE), {
      credentials: "same-origin",
      cache: "no-store"
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (res.status === 403) {
          stopPolling();
          setStatus((data && data.error) || "请在生成登录码的浏览器中继续。", "error");
          return;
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
      if (data.confirmed && data.redirect) {
        stopPolling();
        setStatus("已确认登录，正在进入教程编辑器…", "ok");
        window.location.href = data.redirect;
        return;
      }
      if (data.pending) {
        setStatus("等待你在 QQ 里发送确认指令…", "");
        return;
      }
      if (data.error) {
        setStatus(data.error, "error");
      }
    }).catch(function () {
      setStatus("网络异常，正在重试…", "");
    });
  }

  poll();
  timer = setInterval(poll, 1500);
})();
</script>`;

  return renderLayout({
    title: "登录教程编辑器 - 缺氧教程",
    body,
  });
}

export interface LoginGuideOptions {
  message?: string;
}

/** 登录引导页：解释设备码登录步骤 */
export function renderLoginGuidePage(options: LoginGuideOptions = {}): string {
  const notice = options.message
    ? `<div class="warning-banner"><strong>${escapeHtml(options.message)}</strong></div>`
    : "";

  const body = `<section class="guide-card">
  <h1>登录教程编辑器</h1>
  <p class="lead">教程编辑器只对教程作者开放，不需要注册账号或密码。登录使用 QQ 设备码：网页显示登录码，在 QQ 里发送确认指令即可。</p>
  ${notice}
  <ol class="guide-steps">
    <li>点击下方「打开登录页」（或在 QQ 群/私聊发送 <span class="inline-command">教程编辑</span> 获取登录页地址）。</li>
    <li>打开登录页后，页面会显示一条 <span class="inline-command">确认登录 ABCD-EFGH</span> 指令，复制它。</li>
    <li>把这条指令发送到你平时使用机器人的 <b>QQ 群或私聊</b>。机器人会根据发送这条指令的 QQ 用户 ID 登录。</li>
    <li>确认后网页会自动进入编辑器；登录码 10 分钟内有效、只能确认一次，登录状态保持 30 天。</li>
  </ol>
  <div class="guide-tip">
    💡 登录后只会看到并只能修改 <strong>你名下</strong> 的教程。群里其他人打开登录页会得到自己的登录码，无法使用你的登录码或登录到你的账号。
  </div>
  <div class="guide-actions">
    <a class="btn primary" href="/tutorial/login">打开登录页</a>
    <a class="btn" href="/tutorials">先去教程广场看看</a>
  </div>
</section>`;

  return renderLayout({
    title: "登录教程编辑器 - 缺氧教程",
    body,
  });
}

export interface MessagesPageOptions extends PublicRenderOptions {
  userId: string;
  displayName: string;
  messages: SiteMessage[];
  unread: number;
}

const MESSAGE_TYPE_LABELS: Record<string, string> = {
  comment: "评论",
  reply: "回复",
  ban: "封禁",
  unban: "解封",
  takedown: "下架",
  system: "系统",
};

/** 站内信列表 `/tutorial/messages` */
export function renderMessagesPage(options: MessagesPageOptions): string {
  const rows = options.messages.length
    ? `<div class="message-list">${options.messages
        .map((message) => {
          const typeLabel = MESSAGE_TYPE_LABELS[message.type] ?? "系统";
          const unread = !message.readAt;
          return `<a class="message-item${unread ? " unread" : ""}" href="/tutorial/messages/read?id=${encodeURIComponent(message.id)}">
  <span class="message-icon ${escapeHtml(message.type)}">${escapeHtml(typeLabel)}</span>
  <span class="message-body">
    <span class="message-title">${escapeHtml(message.title)}${unread ? ' <span class="unread-dot">未读</span>' : ""}</span>
    <span class="message-content">${escapeHtml(message.content)}</span>
    <span class="message-time">${escapeHtml(formatWikiTime(message.createdAt))}</span>
  </span>
</a>`;
        })
        .join("")}</div>`
    : `<div class="empty">
  <h2>站内信是空的</h2>
  <p>收到评论回复、文章下架或账号封禁通知时，会显示在这里。</p>
  <a class="btn primary" href="/tutorial/kbs">去知识库广场看看</a>
</div>`;

  const body = `<section class="messages-card">
  <div class="messages-head">
    <div>
      <h1>站内信</h1>
      <p>${escapeHtml(options.displayName)} · ${options.unread > 0 ? `有 <strong>${options.unread}</strong> 条未读` : "全部已读"}</p>
    </div>
    <div class="guide-actions">
      ${options.unread > 0 ? `<a class="btn small" href="/tutorial/messages/read?all=1">全部标为已读</a>` : ""}
      <a class="btn small" href="/tutorial/edit">返回编辑器</a>
      <a class="btn small" href="/tutorial/me">个人中心</a>
    </div>
  </div>
  ${rows}
</section>`;

  return renderLayout({
    title: "站内信 - 缺氧教程",
    description: "站内信与通知",
    body,
    isAdmin: options.isAdmin,
    unreadMessages: options.unread,
    loggedIn: true,
  });
}

export interface ProfilePageOptions {
  userId: string;
  displayName: string;
  avatarUrl?: string;
  maxImageSize?: number;
  isAdmin?: boolean;
  unreadMessages?: number;
}

/** 个人中心：查看自己的 ID / 名称并上传头像 */
export function renderProfilePage(options: ProfilePageOptions): string {
  const userId = String(options.userId ?? "");
  const displayName = String(options.displayName || userId || "匿名").trim() || "匿名";
  const avatarUrl = String(options.avatarUrl ?? "");
  const maxImageSize =
    Number.isFinite(Number(options.maxImageSize)) &&
    Number(options.maxImageSize) > 0
      ? Math.floor(Number(options.maxImageSize))
      : 2 * 1024 * 1024;
  const maxMb = Math.max(1, Math.round((maxImageSize / 1024 / 1024) * 10) / 10);
  const initial = Array.from(displayName)[0] || "匿";
  const embedded = JSON.stringify({ displayName, initial, avatarUrl }).replace(
    /</g,
    "\\u003c",
  );

  const resetButton = avatarUrl
    ? `<button type="button" id="avatar-reset-btn" class="btn">恢复默认头像</button>`
    : "";

  const body = `<section class="guide-card profile-card">
  <a class="breadcrumb" href="/tutorial/edit">← 返回教程编辑器</a>
  <h1>个人中心</h1>
  <p class="lead">这里可以查看你的账号信息并更换头像。头像会显示在教程广场、文章页和编辑器顶部。</p>
  <div class="profile-top">
    <div id="avatar-preview">${renderAvatar(displayName, avatarUrl, "xl")}</div>
    <div class="profile-info">
      <div class="profile-field">
        <span class="field-label">用户 ID</span>
        <code id="profile-user-id">${escapeHtml(userId)}</code>
      </div>
      <div class="profile-field">
        <span class="field-label">显示名称</span>
        <span id="profile-display-name">${escapeHtml(displayName)}</span>
      </div>
      <div class="profile-field">
        <span class="field-label">身份</span>
        <span>${options.isAdmin ? '<span class="role-badge admin">管理员</span>' : "普通用户"}</span>
      </div>
      <div class="profile-field">
        <span class="field-label">头像</span>
        <span class="profile-hint">支持 png / jpg / gif / webp / avif，最大 ${maxMb}MB</span>
      </div>
    </div>
  </div>
  <div class="avatar-upload">
    <input type="file" id="avatar-file" accept="image/png,image/jpeg,image/gif,image/webp,image/avif">
    <button type="button" id="avatar-upload-btn" class="btn primary">上传新头像</button>
    ${resetButton}
    <span id="profile-status" class="profile-status"></span>
  </div>
  <div class="profile-actions">
    <a class="btn" href="/tutorial/edit">返回编辑器</a>
    <a class="btn" href="/tutorial/trash">个人回收站</a>
    <a class="btn" href="/tutorial/kbs">知识库广场</a>
    <a class="btn" href="/tutorial/messages">站内信${options.unreadMessages && options.unreadMessages > 0 ? `（${options.unreadMessages}）` : ""}</a>
    ${options.isAdmin ? `<a class="btn" href="/tutorial/admin">管理后台</a><a class="btn" href="/tutorial/admin/banned">封禁用户</a>` : ""}
    <form class="logout-inline" method="post" action="/tutorial/logout"><button type="submit" class="btn danger">退出登录</button></form>
  </div>
</section>
<script>
(function () {
  "use strict";
  var PROFILE = ${embedded};
  var preview = document.getElementById("avatar-preview");
  var fileInput = document.getElementById("avatar-file");
  var uploadBtn = document.getElementById("avatar-upload-btn");
  var statusEl = document.getElementById("profile-status");
  var resetBtn = document.getElementById("avatar-reset-btn");

  function setStatus(text, kind) {
    statusEl.textContent = text || "";
    statusEl.className = "profile-status" + (kind ? " " + kind : "");
  }

  function renderAvatarNode(url) {
    preview.textContent = "";
    if (url) {
      var img = document.createElement("img");
      img.className = "avatar xl avatar-img";
      img.src = url;
      img.alt = PROFILE.displayName;
      preview.appendChild(img);
    } else {
      var span = document.createElement("span");
      span.className = "avatar xl";
      span.textContent = PROFILE.initial || "匿";
      preview.appendChild(span);
    }
  }

  function bindReset() {
    if (!resetBtn) return;
    resetBtn.addEventListener("click", function () {
      resetBtn.disabled = true;
      setStatus("正在恢复默认头像…", "");
      fetch("/api/tutorial/avatar/reset", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: "{}"
      }).then(function (res) {
        return res.json().catch(function () { return {}; }).then(function (data) {
          if (res.status === 401) {
            window.location.href = "/tutorial/login";
            throw new Error("登录已过期，请重新获取登录链接");
          }
          if (!res.ok || data.ok === false) throw new Error(data.error || ("操作失败（" + res.status + "）"));
          return data;
        });
      }).then(function () {
        PROFILE.avatarUrl = "";
        renderAvatarNode("");
        if (resetBtn && resetBtn.parentNode) resetBtn.parentNode.removeChild(resetBtn);
        resetBtn = null;
        setStatus("已恢复默认头像", "ok");
      }).catch(function (err) {
        setStatus((err && err.message) || "操作失败", "error");
      }).then(function () {
        if (resetBtn) resetBtn.disabled = false;
      });
    });
  }

  function prepareAvatarFile(file) {
    return new Promise(function (resolve) {
      if (!file || !/^image\\/(jpeg|png|webp|bmp)$/i.test(file.type || "")) {
        resolve(file);
        return;
      }
      if (typeof URL === "undefined" || !URL.createObjectURL || typeof Image === "undefined") {
        resolve(file);
        return;
      }
      var objectUrl = URL.createObjectURL(file);
      var image = new Image();
      function cleanup() {
        try { URL.revokeObjectURL(objectUrl); } catch (e) {}
      }
      image.onload = function () {
        try {
          var side = Math.min(image.width, image.height);
          var out = Math.min(512, side);
          var canvas = document.createElement("canvas");
          canvas.width = out;
          canvas.height = out;
          var ctx = canvas.getContext("2d");
          if (!ctx || !canvas.toBlob) {
            cleanup();
            resolve(file);
            return;
          }
          var sx = Math.floor((image.width - side) / 2);
          var sy = Math.floor((image.height - side) / 2);
          if ((file.type || "").toLowerCase() === "image/jpeg") {
            ctx.fillStyle = "#ffffff";
            ctx.fillRect(0, 0, out, out);
          }
          ctx.drawImage(image, sx, sy, side, side, 0, 0, out, out);
          canvas.toBlob(function (blob) {
            cleanup();
            if (!blob || blob.size >= file.size) {
              resolve(file);
              return;
            }
            var type = (blob.type || "").toLowerCase();
            if (type !== "image/webp" && type !== "image/jpeg" && type !== "image/png") {
              resolve(file);
              return;
            }
            var ext = type === "image/webp" ? ".webp" : (type === "image/jpeg" ? ".jpg" : ".png");
            var base = String(file.name || "avatar").replace(/\\.[^.]+$/, "");
            try {
              resolve(new File([blob], base + ext, { type: type }));
            } catch (e) {
              resolve(file);
            }
          }, "image/webp", 0.85);
        } catch (e) {
          cleanup();
          resolve(file);
        }
      };
      image.onerror = function () {
        cleanup();
        resolve(file);
      };
      image.src = objectUrl;
    });
  }

  uploadBtn.addEventListener("click", function () {
    var file = fileInput.files && fileInput.files[0];
    if (!file) {
      setStatus("请先选择一张图片", "error");
      return;
    }
    uploadBtn.disabled = true;
    setStatus("处理图片中…", "");
    prepareAvatarFile(file).then(function (ready) {
      setStatus("上传中…", "");
      var form = new FormData();
      form.append("file", ready, ready.name || "avatar");
      return fetch("/api/tutorial/avatar", {
        method: "POST",
        credentials: "same-origin",
        body: form
      });
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (res.status === 401) {
          window.location.href = "/tutorial/login";
          throw new Error("登录已过期，请重新获取登录链接");
        }
        if (!res.ok || data.ok === false) throw new Error(data.error || ("上传失败（" + res.status + "）"));
        return data;
      });
    }).then(function (data) {
      PROFILE.avatarUrl = data.avatarUrl;
      renderAvatarNode(data.avatarUrl);
      fileInput.value = "";
      setStatus("头像已更新", "ok");
      if (!resetBtn) {
        resetBtn = document.createElement("button");
        resetBtn.type = "button";
        resetBtn.id = "avatar-reset-btn";
        resetBtn.className = "btn";
        resetBtn.textContent = "恢复默认头像";
        uploadBtn.parentNode.insertBefore(resetBtn, statusEl);
        bindReset();
      }
    }).catch(function (err) {
      setStatus((err && err.message) || "上传失败", "error");
    }).then(function () {
      uploadBtn.disabled = false;
    });
  });

  bindReset();
})();
</script>`;

  return renderLayout({
    title: "个人中心 - 缺氧教程",
    body,
    isAdmin: options.isAdmin,
    unreadMessages: options.unreadMessages,
    loggedIn: true,
  });
}

export interface TrashPageOptions {
  userId: string;
  displayName: string;
  avatarUrl?: string;
  items: TrashEntry[];
  retentionDays: number;
  unreadMessages?: number;
}

function formatRemaining(ms: number): string {
  const totalMinutes = Math.max(0, Math.ceil(ms / 60000));
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) return `${days} 天 ${hours} 小时`;
  if (hours > 0) return `${hours} 小时 ${minutes} 分钟`;
  return `${minutes} 分钟`;
}

/** 个人回收站：5 天内可恢复，过期自动清理 */
export function renderTrashPage(options: TrashPageOptions): string {
  const days = Math.max(1, Math.floor(Number(options.retentionDays) || 5));
  const items = options.items ?? [];
  const itemHtml = items
    .map(
      (item) => `<article class="trash-item" data-slug="${escapeHtml(item.slug)}">
  <div class="trash-main">
    <h2>${escapeHtml(item.title || "未命名教程")}</h2>
    <div class="trash-meta">
      <span>删除于 ${escapeHtml(formatWikiTime(new Date(item.deletedAt).toISOString()))}</span>
      <span>剩余 ${escapeHtml(formatRemaining(item.remainingMs))}</span>
      <span>最晚恢复到 ${escapeHtml(formatWikiTime(new Date(item.expiresAt).toISOString()))}</span>
    </div>
  </div>
  <button type="button" class="btn primary trash-restore-btn" data-slug="${escapeHtml(item.slug)}" data-title="${escapeHtml(item.title || "未命名教程")}">恢复教程</button>
</article>`,
    )
    .join("\n");

  const body = `<section class="guide-card trash-card">
  <a class="breadcrumb" href="/tutorial/edit">← 返回教程编辑器</a>
  <h1>个人回收站</h1>
  <p class="lead">删除的教程会在这里保留 <strong>${days} 天</strong>，期间可以随时恢复；超过 ${days} 天会自动永久删除（包括图片和历史版本）。</p>
  <div id="trash-list" class="trash-list${items.length ? "" : " hidden"}">${itemHtml}</div>
  <div id="trash-empty" class="trash-empty${items.length ? " hidden" : ""}">
    <h2>回收站是空的</h2>
    <p>删除的教程会出现在这里，你可以在 ${days} 天内恢复。</p>
    <a class="btn primary" href="/tutorial/edit">返回编辑器</a>
  </div>
  <div id="trash-status" class="profile-status"></div>
  <div class="guide-actions" style="margin-top:18px">
    <a class="btn" href="/tutorial/edit">返回编辑器</a>
    <a class="btn" href="/tutorials">教程广场</a>
  </div>
</section>
<script>
(function () {
  "use strict";
  var statusEl = document.getElementById("trash-status");
  var listEl = document.getElementById("trash-list");
  var emptyEl = document.getElementById("trash-empty");

  function setStatus(text, kind) {
    statusEl.textContent = text || "";
    statusEl.className = "profile-status" + (kind ? " " + kind : "");
  }

  function bindRestore(btn) {
    btn.addEventListener("click", function () {
      var slug = btn.getAttribute("data-slug");
      var title = btn.getAttribute("data-title") || slug;
      btn.disabled = true;
      btn.textContent = "恢复中…";
      setStatus("正在恢复…", "");
      fetch("/api/tutorial/restore", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ slug: slug })
      }).then(function (res) {
        return res.json().catch(function () { return {}; }).then(function (data) {
          if (res.status === 401) {
            window.location.href = "/tutorial/login";
            throw new Error("登录已过期，请重新获取登录链接");
          }
          if (!res.ok || data.ok === false) throw new Error(data.error || ("恢复失败（" + res.status + "）"));
          return data;
        });
      }).then(function () {
        var item = btn.closest ? btn.closest(".trash-item") : btn.parentNode;
        if (item && item.parentNode) item.parentNode.removeChild(item);
        setStatus("已恢复《" + title + "》，可在编辑器中继续编辑。", "ok");
        if (listEl && !listEl.querySelector(".trash-item")) {
          listEl.classList.add("hidden");
          if (emptyEl) emptyEl.classList.remove("hidden");
        }
      }).catch(function (err) {
        btn.disabled = false;
        btn.textContent = "恢复教程";
        setStatus((err && err.message) || "恢复失败", "error");
      });
    });
  }

  var buttons = document.querySelectorAll(".trash-restore-btn");
  for (var i = 0; i < buttons.length; i++) bindRestore(buttons[i]);
})();
</script>`;

  return renderLayout({
    title: "个人回收站 - 缺氧教程",
    body,
    unreadMessages: options.unreadMessages,
    loggedIn: true,
  });
}

export interface AdminArticleItem {
  slug: string;
  title: string;
  author: string;
  authorName: string;
  published: boolean;
  updated: string;
  hasPendingTakedown: boolean;
}

export interface AdminUserItem {
  userId: string;
  displayName: string;
  articleCount: number;
  publishedCount: number;
  isAdmin: boolean;
  banned: BanRecord | null;
}

export interface AdminPageOptions {
  adminId: string;
  articles: AdminArticleItem[];
  users: AdminUserItem[];
  totalBanned: number;
  adminIds?: string[];
  unreadMessages?: number;
}

/** 管理员后台 `/tutorial/admin`：文章下架与用户封禁 */
export function renderAdminPage(options: AdminPageOptions): string {
  const articleRows = options.articles.length
    ? options.articles
        .map((item) => {
          const authorName = displayName(item.authorName || item.author);
          return `<div class="admin-row">
  <div class="admin-row-main">
    <div class="admin-row-title">${escapeHtml(item.title)} ${renderRoleBadge(item.author, options.adminIds)}</div>
    <div class="admin-row-meta">
      <span>作者：${escapeHtml(authorName)}（${escapeHtml(item.author)}）</span>
      <span>${escapeHtml(item.slug)}</span>
      <span>更新于 ${escapeHtml(formatDate(item.updated))}</span>
      <span class="role-badge ${item.published ? "admin-badge-published" : "admin-badge-draft"}">${item.published ? "已发布" : "草稿/已下架"}</span>
      ${item.hasPendingTakedown ? '<span class="role-badge admin-badge-banned">待作者确认下架原因</span>' : ""}
    </div>
  </div>
  <div class="admin-row-actions">
    ${item.published ? `<a class="btn small" href="/tutorials/${encodeURIComponent(item.slug)}" target="_blank" rel="noopener">查看 ↗</a>` : ""}
    <button type="button" class="btn small danger admin-unpublish-btn" data-slug="${escapeHtml(item.slug)}" data-title="${escapeHtml(item.title)}">下架文章</button>
  </div>
</div>`;
        })
        .join("\n")
    : `<div class="empty"><h2>还没有文章</h2><p>站内还没有任何教程文档。</p></div>`;

  const userRows = options.users.length
    ? options.users
        .map((user) => {
          const name = displayName(user.displayName || user.userId);
          return `<div class="admin-row">
  <div class="admin-row-main">
    <div class="admin-row-title">${escapeHtml(name)} ${user.isAdmin ? '<span class="role-badge admin">管理员</span>' : ""} ${user.banned ? '<span class="role-badge admin-badge-banned">已封禁</span>' : ""}</div>
    <div class="admin-row-meta">
      <span>ID：${escapeHtml(user.userId)}</span>
      <span>文档 ${user.articleCount} 篇（已发布 ${user.publishedCount}）</span>
      ${user.banned ? `<span>封禁原因：${escapeHtml(user.banned.reason)}</span>` : ""}
    </div>
  </div>
  <div class="admin-row-actions">
    ${user.banned ? `<a class="btn small" href="/tutorial/admin/banned">前往封禁页解封</a>` : ""}
    ${!user.isAdmin && !user.banned ? `<button type="button" class="btn small danger admin-ban-btn" data-user-id="${escapeHtml(user.userId)}" data-user-name="${escapeHtml(name)}">封禁用户</button>` : ""}
  </div>
</div>`;
        })
        .join("\n")
    : `<div class="empty"><h2>还没有用户</h2><p>暂无作者资料。</p></div>`;

  const body = `<section class="admin-card">
  <h1>管理后台</h1>
  <p class="muted">管理员：${escapeHtml(options.adminId)} · 共 ${options.articles.length} 篇文章 · ${options.users.length} 位用户 · ${options.totalBanned} 个封禁</p>
  <div class="admin-tabs">
    <a class="admin-tab active" href="/tutorial/admin">文章与用户</a>
    <a class="admin-tab" href="/tutorial/admin/banned">封禁用户（${options.totalBanned}）</a>
    <a class="admin-tab" href="/tutorial/admin/yuque">语雀导入</a>
    <a class="admin-tab" href="/tutorial/kbs">返回知识库广场</a>
  </div>
  <section class="admin-section">
    <h2>文章管理</h2>
    <div class="admin-list">${articleRows}</div>
  </section>
  <section class="admin-section">
    <h2>用户管理</h2>
    <div class="admin-row" style="margin-bottom:10px">
      <div class="admin-row-main">
        <div class="admin-row-title">按用户 ID 封禁</div>
        <div class="admin-row-meta">
          <input id="admin-ban-user-input" class="admin-input" type="text" placeholder="输入用户 ID（个人中心可查看）" autocomplete="off">
        </div>
      </div>
      <div class="admin-row-actions">
        <button type="button" class="btn small danger" id="admin-ban-user-btn">封禁</button>
      </div>
    </div>
    <div class="admin-list">${userRows}</div>
  </section>
</section>
<div id="admin-modal" class="admin-modal hidden" role="dialog" aria-modal="true" aria-labelledby="admin-modal-title">
  <div class="admin-modal-backdrop" id="admin-modal-backdrop"></div>
  <div class="admin-modal-card">
    <h2 id="admin-modal-title">管理员下架文章</h2>
    <p id="admin-modal-desc"></p>
    <textarea id="admin-modal-reason" maxlength="500" placeholder="请填写原因（必填）"></textarea>
    <div id="admin-modal-error" class="admin-modal-error"></div>
    <div class="admin-modal-actions">
      <button type="button" class="btn" id="admin-modal-cancel">取消</button>
      <button type="button" class="btn primary" id="admin-modal-confirm">确认</button>
    </div>
  </div>
</div>
<script>
(function () {
  "use strict";
  var modal = document.getElementById("admin-modal");
  var titleEl = document.getElementById("admin-modal-title");
  var descEl = document.getElementById("admin-modal-desc");
  var reasonEl = document.getElementById("admin-modal-reason");
  var errorEl = document.getElementById("admin-modal-error");
  var cancelBtn = document.getElementById("admin-modal-cancel");
  var confirmBtn = document.getElementById("admin-modal-confirm");
  var backdrop = document.getElementById("admin-modal-backdrop");
  if (!modal || !titleEl || !descEl || !reasonEl || !errorEl || !cancelBtn || !confirmBtn || !backdrop) return;
  var action = null;

  function reset() {
    errorEl.textContent = "";
    reasonEl.value = "";
    confirmBtn.disabled = false;
    cancelBtn.disabled = false;
    confirmBtn.textContent = "确认";
    action = null;
  }
  function close() { modal.classList.add("hidden"); reset(); }
  function open(config) {
    action = config;
    titleEl.textContent = config.title;
    descEl.textContent = config.desc;
    reasonEl.placeholder = config.placeholder;
    confirmBtn.textContent = config.confirmText;
    errorEl.textContent = "";
    reasonEl.value = "";
    confirmBtn.disabled = false;
    cancelBtn.disabled = false;
    modal.classList.remove("hidden");
    reasonEl.focus();
  }
  cancelBtn.addEventListener("click", close);
  backdrop.addEventListener("click", close);
  document.addEventListener("keydown", function (event) {
    if (event.key === "Escape" && !modal.classList.contains("hidden")) close();
  });

  var unpublishButtons = document.querySelectorAll(".admin-unpublish-btn");
  for (var i = 0; i < unpublishButtons.length; i++) {
    (function (btn) {
      btn.addEventListener("click", function () {
        var slug = btn.getAttribute("data-slug") || "";
        var title = btn.getAttribute("data-title") || slug;
        open({
          type: "unpublish",
          slug: slug,
          title: "管理员下架文章",
          desc: "将《" + title + "》下架为作者草稿；作者确认下架原因后才能重新发布。",
          placeholder: "请填写下架原因（作者可见，必填）",
          confirmText: "确认下架",
          url: "/api/tutorial/admin/unpublish",
          payload: function (reason) { return { slug: slug, reason: reason }; }
        });
      });
    })(unpublishButtons[i]);
  }

  function openBanDialog(userId, name) {
    open({
      type: "ban",
      userId: userId,
      title: "封禁用户",
      desc: "封禁「" + (name || userId) + "」后，该用户不能发布文章，已发布文章将锁定编辑；仍可创建和编辑草稿。",
      placeholder: "请填写封禁原因（用户可见，必填）",
      confirmText: "确认封禁",
      url: "/api/tutorial/admin/ban",
      payload: function (reason) { return { userId: userId, reason: reason }; }
    });
  }
  var banButtons = document.querySelectorAll(".admin-ban-btn");
  for (var j = 0; j < banButtons.length; j++) {
    (function (btn) {
      btn.addEventListener("click", function () {
        var userId = btn.getAttribute("data-user-id") || "";
        var name = btn.getAttribute("data-user-name") || userId;
        openBanDialog(userId, name);
      });
    })(banButtons[j]);
  }
  var banByIdBtn = document.getElementById("admin-ban-user-btn");
  var banByIdInput = document.getElementById("admin-ban-user-input");
  if (banByIdBtn && banByIdInput) {
    banByIdBtn.addEventListener("click", function () {
      var userId = banByIdInput.value.trim();
      if (!userId) {
        banByIdInput.focus();
        return;
      }
      openBanDialog(userId, userId);
    });
  }

  confirmBtn.addEventListener("click", function () {
    if (!action) return;
    var reason = reasonEl.value.trim();
    if (!reason) { errorEl.textContent = "请填写原因"; reasonEl.focus(); return; }
    confirmBtn.disabled = true;
    cancelBtn.disabled = true;
    confirmBtn.textContent = "提交中…";
    fetch(action.url, {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(action.payload(reason))
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (res.status === 401) { window.location.href = "/tutorial/login"; throw new Error("登录已过期"); }
        if (res.status === 403) throw new Error(data.error || "没有管理员权限");
        if (!res.ok || data.ok === false) throw new Error(data.error || ("操作失败（" + res.status + "）"));
        return data;
      });
    }).then(function () {
      window.location.reload();
    }).catch(function (err) {
      errorEl.textContent = (err && err.message) || "操作失败";
      confirmBtn.disabled = false;
      cancelBtn.disabled = false;
      confirmBtn.textContent = action ? action.confirmText : "确认";
    });
  });
})();
</script>`;

  return renderLayout({
    title: "管理后台 - 缺氧教程",
    body,
    isAdmin: true,
    unreadMessages: options.unreadMessages,
    loggedIn: true,
  });
}

export interface BannedPageOptions {
  adminId: string;
  items: BanRecord[];
  unreadMessages?: number;
}

/** 封禁用户列表 `/tutorial/admin/banned`：查看原因并解封 */
export function renderBannedPage(options: BannedPageOptions): string {
  const rows = options.items.length
    ? options.items
        .map(
          (item) => `<div class="admin-row banned-row" data-user-id="${escapeHtml(item.userId)}">
  <div class="admin-row-main">
    <div class="admin-row-title">${escapeHtml(item.displayName || item.userId)} <span class="role-badge admin-badge-banned">已封禁</span></div>
    <div class="admin-row-meta">
      <span>ID：${escapeHtml(item.userId)}</span>
      <span>封禁于 ${escapeHtml(formatWikiTime(item.bannedAt))}</span>
      <span>操作人：${escapeHtml(item.bannedBy || "未知")}</span>
    </div>
    <div class="admin-row-meta"><span>原因：${escapeHtml(item.reason)}</span></div>
  </div>
  <div class="admin-row-actions">
    <button type="button" class="btn small primary admin-unban-btn" data-user-id="${escapeHtml(item.userId)}">解封用户</button>
  </div>
</div>`,
        )
        .join("\n")
    : "";

  const body = `<section class="admin-card">
  <h1>封禁用户</h1>
  <p class="muted">管理员：${escapeHtml(options.adminId)} · 当前共 ${options.items.length} 个被封禁用户</p>
  <div class="admin-tabs">
    <a class="admin-tab" href="/tutorial/admin">文章与用户</a>
    <a class="admin-tab active" href="/tutorial/admin/banned">封禁用户（${options.items.length}）</a>
    <a class="admin-tab" href="/tutorial/admin/yuque">语雀导入</a>
    <a class="admin-tab" href="/tutorial/kbs">返回知识库广场</a>
  </div>
  <div id="ban-status" class="profile-status"></div>
  <div id="banned-list" class="admin-list${options.items.length ? "" : " hidden"}">${rows}</div>
  <div id="banned-empty" class="empty${options.items.length ? " hidden" : ""}">
    <h2>没有被封禁的用户</h2>
    <p>当前没有用户处于封禁状态。</p>
  </div>
</section>
<script>
(function () {
  "use strict";
  var statusEl = document.getElementById("ban-status");
  var listEl = document.getElementById("banned-list");
  var emptyEl = document.getElementById("banned-empty");
  function setStatus(text, kind) {
    if (!statusEl) return;
    statusEl.textContent = text || "";
    statusEl.className = "profile-status" + (kind ? " " + kind : "");
  }
  function bindUnban(btn) {
    btn.addEventListener("click", function () {
      var userId = btn.getAttribute("data-user-id") || "";
      if (!userId) return;
      btn.disabled = true;
      btn.textContent = "解封中…";
      setStatus("正在解封…", "");
      fetch("/api/tutorial/admin/unban", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId: userId })
      }).then(function (res) {
        return res.json().catch(function () { return {}; }).then(function (data) {
          if (res.status === 401) { window.location.href = "/tutorial/login"; throw new Error("登录已过期"); }
          if (res.status === 403) throw new Error(data.error || "没有管理员权限");
          if (!res.ok || data.ok === false) throw new Error(data.error || ("解封失败（" + res.status + "）"));
          return data;
        });
      }).then(function () {
        var row = btn.closest ? btn.closest(".banned-row") : btn.parentNode;
        if (row && row.parentNode) row.parentNode.removeChild(row);
        setStatus("已解封该用户", "ok");
        if (listEl && !listEl.querySelector(".banned-row")) {
          listEl.classList.add("hidden");
          if (emptyEl) emptyEl.classList.remove("hidden");
        }
      }).catch(function (err) {
        btn.disabled = false;
        btn.textContent = "解封用户";
        setStatus((err && err.message) || "解封失败", "error");
      });
    });
  }
  var buttons = document.querySelectorAll(".admin-unban-btn");
  for (var i = 0; i < buttons.length; i++) bindUnban(buttons[i]);
})();
</script>`;

  return renderLayout({
    title: "封禁用户 - 管理后台",
    body,
    isAdmin: true,
    unreadMessages: options.unreadMessages,
    loggedIn: true,
  });
}

export interface YuqueLibraryTarget {
  id: string;
  name: string;
  owner: string;
  ownerName: string;
  groups: Array<{ id: string; title: string; path: string }>;
}

export interface YuqueImportPageOptions {
  adminId: string;
  libraries: YuqueLibraryTarget[];
  defaultLibraryId?: string;
  defaultGroupTitle?: string;
  adminIds?: string[];
  unreadMessages?: number;
}

/** 管理员语雀导入页 `/tutorial/admin/yuque` */
export function renderYuqueImportPage(options: YuqueImportPageOptions): string {
  const body = `<section class="admin-card">
  <h1>语雀导入</h1>
  <p class="muted">管理员：${escapeHtml(options.adminId)} · 公开语雀知识库不需要浏览器和 token；导入的文章统一保存为草稿，设置转载声明与原网址，平铺追加到所选分组。</p>
  <div class="admin-tabs">
    <a class="admin-tab" href="/tutorial/admin">文章与用户</a>
    <a class="admin-tab" href="/tutorial/admin/banned">封禁用户</a>
    <a class="admin-tab active" href="/tutorial/admin/yuque">语雀导入</a>
    <a class="admin-tab" href="/tutorial/kbs">返回知识库广场</a>
  </div>
  <div class="yuque-form">
    <div class="yuque-row">
      <div class="yuque-field">
        <label for="yuque-library">目标知识库</label>
        <select id="yuque-library" class="select-input"></select>
      </div>
      <div class="yuque-field">
        <label for="yuque-group">目标分组（平铺追加到该分组）</label>
        <select id="yuque-group" class="select-input"></select>
      </div>
    </div>
    <div class="yuque-field">
      <label for="yuque-sources">语雀知识库地址（每行一个，可填写多个不同作者的知识库）</label>
      <textarea id="yuque-sources" class="yuque-textarea" placeholder="https://www.yuque.com/yuqueyonghu13r9wj/vtg04u"></textarea>
    </div>
    <div class="yuque-field">
      <label for="yuque-tag">默认标签（可选，统一加到导入的文章，留空则不加）</label>
      <input id="yuque-tag" class="select-input" type="text" maxlength="40" value="语雀" placeholder="例如：语雀">
    </div>
    <details class="yuque-cookie">
      <summary>可选：语雀 Cookie（公开知识库留空即可；请求频繁被 400/500 或登录可见源时填写，仅本次使用不保存）</summary>
      <div class="yuque-cookie-help">
        <p><strong>Chrome / Edge 获取方式：</strong>登录语雀后按 <code>F12</code> 打开开发者工具 → 切到「网络 / Network」→ 刷新任意语雀页面 → 点一个 <code>yuque.com</code> 请求 → 在「请求标头 / Request Headers」中复制整行 <code>Cookie</code> 的值，粘贴到下面。</p>
        <p>也可以：<code>F12</code> →「应用 / Application」→「Cookie」→ <code>https://www.yuque.com</code>，把所有 <code>name=value</code> 用分号连接复制。推荐用 Network 请求头方式，能包含 <code>HttpOnly</code> 的登录 / 风控 Cookie。</p>
        <p><strong>如果 Network 里提示“临时标头已显示”/ 请求来自 Service Worker：</strong>勾选「禁用缓存」后按 <code>Ctrl+F5</code> 刷新，再选一个不是 Service Worker 的请求；最快也可以在 Console 里执行 <code>copy(document.cookie)</code>，剪贴板会得到 <code>yuque_ctoken=...; lang=zh-cn; ssxmod_itna=...</code> 这样的 Cookie 串（不含 HttpOnly，但公开文档通常够用）。</p>
        <p>Cookie 只在本次导入请求中使用，不写入磁盘；导入完成后可直接清空输入框。</p>
      </div>
      <textarea id="yuque-cookies" class="yuque-textarea" placeholder="name1=value1; name2=value2; ..."></textarea>
    </details>
    <div class="yuque-actions">
      <button type="button" id="yuque-preview-btn" class="btn primary">1. 预览文档</button>
      <button type="button" id="yuque-import-btn" class="btn" disabled>2. 开始导入草稿</button>
      <button type="button" id="yuque-stop-btn" class="btn danger hidden">停止</button>
      <span id="yuque-status" class="yuque-status"></span>
    </div>
  </div>
  <div id="yuque-preview" class="yuque-preview hidden"></div>
  <div id="yuque-progress" class="yuque-progress hidden"></div>
  <div id="yuque-log" class="yuque-log hidden"></div>
</section>
<script>
(function () {
  "use strict";
  var TARGETS = ${safeJsonForScript(options.libraries)};
  var DEFAULT_LIBRARY = ${safeJsonForScript(options.defaultLibraryId || "")};
  var DEFAULT_GROUP_TITLE = ${safeJsonForScript(options.defaultGroupTitle || "转载文章")};
  var els = {
    library: document.getElementById("yuque-library"),
    group: document.getElementById("yuque-group"),
    sources: document.getElementById("yuque-sources"),
    tag: document.getElementById("yuque-tag"),
    cookies: document.getElementById("yuque-cookies"),
    previewBtn: document.getElementById("yuque-preview-btn"),
    importBtn: document.getElementById("yuque-import-btn"),
    stopBtn: document.getElementById("yuque-stop-btn"),
    status: document.getElementById("yuque-status"),
    preview: document.getElementById("yuque-preview"),
    progress: document.getElementById("yuque-progress"),
    log: document.getElementById("yuque-log")
  };
  if (!els.library || !els.group || !els.sources || !els.previewBtn || !els.importBtn || !els.status) return;
  var previewState = null;
  var importing = false;
  var stopRequested = false;

  function esc(value) {
    return String(value == null ? "" : value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function setStatus(text, kind) {
    els.status.textContent = text || "";
    els.status.className = "yuque-status" + (kind ? " " + kind : "");
  }

  function appendLog(text) {
    if (!els.log) return;
    els.log.classList.remove("hidden");
    els.log.textContent += (els.log.textContent ? "\\n" : "") + text;
    els.log.scrollTop = els.log.scrollHeight;
  }

  function libraryById(id) {
    for (var i = 0; i < TARGETS.length; i++) {
      if (TARGETS[i].id === id) return TARGETS[i];
    }
    return null;
  }

  function fillGroups(preferredTitle) {
    var library = libraryById(els.library.value);
    els.group.textContent = "";
    if (!library) return;
    var groups = library.groups || [];
    if (!groups.length) {
      var empty = document.createElement("option");
      empty.value = "";
      empty.textContent = "该知识库还没有分组，请先在编辑器中创建";
      els.group.appendChild(empty);
      return;
    }
    var preferredId = "";
    groups.forEach(function (group) {
      var opt = document.createElement("option");
      opt.value = group.id;
      opt.textContent = group.path || group.title;
      els.group.appendChild(opt);
      if (!preferredId && group.title === (preferredTitle || DEFAULT_GROUP_TITLE)) {
        preferredId = group.id;
      }
    });
    els.group.value = preferredId || groups[0].id;
  }

  function initTargets() {
    els.library.textContent = "";
    TARGETS.forEach(function (library) {
      var opt = document.createElement("option");
      opt.value = library.id;
      opt.textContent = library.name + "（" + library.id + "）";
      els.library.appendChild(opt);
    });
    if (!TARGETS.length) {
      var none = document.createElement("option");
      none.value = "";
      none.textContent = "暂无知识库";
      els.library.appendChild(none);
      return;
    }
    var hasDefault = DEFAULT_LIBRARY && libraryById(DEFAULT_LIBRARY);
    els.library.value = hasDefault ? DEFAULT_LIBRARY : TARGETS[0].id;
    fillGroups(DEFAULT_GROUP_TITLE);
  }

  function invalidatePreview() {
    previewState = null;
    els.importBtn.disabled = true;
    if (els.preview) {
      els.preview.classList.add("hidden");
      els.preview.textContent = "";
    }
    if (els.progress) {
      els.progress.classList.add("hidden");
      els.progress.textContent = "";
    }
    if (els.log) {
      els.log.classList.add("hidden");
      els.log.textContent = "";
    }
  }

  function getSources() {
    var seen = {};
    return String(els.sources.value || "")
      .split(/\\r?\\n/)
      .map(function (line) { return line.trim(); })
      .filter(function (line) {
        if (!line || line.startsWith("#") || seen[line]) return false;
        seen[line] = true;
        return true;
      });
  }

  function getCookies() {
    return els.cookies ? String(els.cookies.value || "").trim() : "";
  }

  function getDefaultTag() {
    return els.tag ? String(els.tag.value || "").replace(/\\s+/g, " ").trim().slice(0, 40) : "";
  }

  function requestJson(url, body) {
    return fetch(url, {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body)
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (res.status === 401) {
          window.location.href = "/tutorial/login";
          throw new Error("登录已过期");
        }
        if (res.status === 403) throw new Error(data.error || "需要管理员权限");
        if (!res.ok || data.ok === false) throw new Error(data.error || ("请求失败（" + res.status + "）"));
        return data;
      });
    });
  }

  function renderPreview(data) {
    var sources = data.sources || [];
    var total = 0;
    var importable = 0;
    var html = "";
    sources.forEach(function (source) {
      if (source.error) {
        html += '<div class="yuque-source-error">✗ ' + esc(source.url || "") + "：" + esc(source.error) + "</div>";
        return;
      }
      var docs = source.docs || [];
      html += '<div class="yuque-source-title">📚 ' + esc(source.bookName || source.url) + "（" + esc(source.sourceAuthor || source.namespace || "") + "）· " + docs.length + " 篇</div>";
      docs.forEach(function (doc) {
        total++;
        var statusText = "新建草稿";
        var statusClass = "admin-badge-draft";
        if (doc.existing && doc.existing.published) {
          statusText = "已发布，跳过";
          statusClass = "admin-badge-published";
        } else if (doc.existing) {
          statusText = "已有草稿，将更新";
          statusClass = "admin-badge-draft";
          importable++;
        } else {
          importable++;
        }
        html += '<div class="yuque-doc-row"><span class="yuque-doc-title" title="' + esc(doc.title) + '">' + esc(doc.title) + '</span><span class="yuque-doc-meta"><span class="role-badge ' + statusClass + '">' + statusText + "</span></span></div>";
      });
    });
    if (els.preview) {
      els.preview.innerHTML = html || '<div class="side-note">没有可预览的文档</div>';
      els.preview.classList.remove("hidden");
    }
    previewState = data;
    els.importBtn.disabled = importable === 0;
    setStatus("预览完成：共 " + total + " 篇，可导入 " + importable + " 篇", importable > 0 ? "ok" : "");
  }

  els.previewBtn.addEventListener("click", function () {
    if (importing) return;
    var sources = getSources();
    var libraryId = els.library.value;
    var groupId = els.group.value;
    if (!libraryId) {
      setStatus("请先选择目标知识库", "error");
      return;
    }
    if (!groupId) {
      setStatus("目标知识库没有分组，请先在编辑器中创建分组", "error");
      return;
    }
    if (!sources.length) {
      setStatus("请输入至少一个语雀知识库地址", "error");
      els.sources.focus();
      return;
    }
    invalidatePreview();
    els.previewBtn.disabled = true;
    setStatus("正在读取语雀目录…", "");
    requestJson("/api/tutorial/admin/yuque/preview", {
      sources: sources,
      libraryId: libraryId,
      groupId: groupId,
      cookies: getCookies()
    }).then(function (data) {
      renderPreview(data);
    }).catch(function (err) {
      setStatus((err && err.message) || "预览失败", "error");
    }).then(function () {
      els.previewBtn.disabled = false;
    });
  });

  els.importBtn.addEventListener("click", function () {
    if (!previewState || importing) return;
    var libraryId = els.library.value;
    var groupId = els.group.value;
    var cookies = getCookies();
    var defaultTag = getDefaultTag();
    var docs = [];
    (previewState.sources || []).forEach(function (source) {
      if (source.error) return;
      (source.docs || []).forEach(function (doc) {
        if (doc.existing && doc.existing.published) return;
        docs.push(doc);
      });
    });
    if (!docs.length) {
      setStatus("没有需要导入的文档", "");
      return;
    }
    importing = true;
    stopRequested = false;
    els.previewBtn.disabled = true;
    els.importBtn.disabled = true;
    els.stopBtn.classList.remove("hidden");
    els.stopBtn.disabled = false;
    els.log.textContent = "";
    els.log.classList.remove("hidden");
    if (els.progress) {
      els.progress.classList.remove("hidden");
      els.progress.textContent = "准备导入 0/" + docs.length;
    }
    var created = 0, updated = 0, skipped = 0, failed = 0;
    var index = 0;

    function finish() {
      importing = false;
      els.stopBtn.classList.add("hidden");
      els.previewBtn.disabled = false;
      els.importBtn.disabled = false;
      var summary = "导入结束：新建 " + created + " 篇，更新 " + updated + " 篇，跳过 " + skipped + " 篇，失败 " + failed + " 篇";
      if (els.progress) els.progress.textContent = summary;
      setStatus(stopRequested ? "已停止。" + summary : summary, failed > 0 ? "error" : "ok");
      appendLog("====== " + summary + " ======");
      if (els.log) els.log.scrollTop = els.log.scrollHeight;
    }

    function next() {
      if (stopRequested || index >= docs.length) {
        finish();
        return;
      }
      var doc = docs[index];
      var current = index + 1;
      if (els.progress) els.progress.textContent = "正在导入 " + current + "/" + docs.length + "：" + doc.title;
      setStatus("正在导入 " + current + "/" + docs.length + "：" + doc.title, "");
      appendLog("→ [" + current + "/" + docs.length + "] " + doc.title);
      requestJson("/api/tutorial/admin/yuque/import-doc", {
        doc: {
          namespace: doc.namespace,
          bookSlug: doc.bookSlug,
          bookId: doc.bookId,
          bookName: doc.bookName,
          sourceAuthor: doc.sourceAuthor,
          docSlug: doc.docSlug,
          title: doc.title,
          sourceUrl: doc.sourceUrl,
          existingSlug: doc.existing ? doc.existing.slug : ""
        },
        libraryId: libraryId,
        groupId: groupId,
        cookies: cookies,
        tag: defaultTag
      }).then(function (data) {
        if (data.action === "created") {
          created++;
          appendLog("   + 新建草稿 " + data.slug + "（" + (data.title || doc.title) + "）");
        } else if (data.action === "updated") {
          updated++;
          appendLog("   ↻ 更新草稿 " + data.slug + "（" + (data.title || doc.title) + "）");
        } else {
          skipped++;
          appendLog("   - 跳过 " + (data.slug || "") + "：" + (data.reason || "无需处理"));
        }
      }).catch(function (err) {
        failed++;
        appendLog("   ✗ 失败：" + ((err && err.message) || err));
      }).then(function () {
        index++;
        if (stopRequested || index >= docs.length) {
          finish();
        } else {
          // 语雀对高频请求敏感：逐篇间隔 1.8s 起并加随机抖动，服务端还有额外节流与重试
          setTimeout(next, 1800 + Math.floor(Math.random() * 600));
        }
      });
    }

    next();
  });

  els.stopBtn.addEventListener("click", function () {
    stopRequested = true;
    els.stopBtn.disabled = true;
    setStatus("正在停止（等待当前文档完成）…", "");
  });

  els.library.addEventListener("change", function () {
    fillGroups(DEFAULT_GROUP_TITLE);
    invalidatePreview();
    setStatus("", "");
  });
  els.group.addEventListener("change", function () {
    invalidatePreview();
    setStatus("", "");
  });
  els.sources.addEventListener("input", function () {
    invalidatePreview();
    setStatus("", "");
  });

  initTargets();
})();
</script>`;

  return renderLayout({
    title: "语雀导入 - 管理后台",
    description: "管理员语雀知识库导入",
    body,
    isAdmin: true,
    unreadMessages: options.unreadMessages,
    loggedIn: true,
  });
}
