/**
 * 教程编辑页 HTML（单页应用，无构建步骤），视觉与公开博客保持一致。
 *
 * - 新建教程直接由服务端生成短 id，不再让用户填 URL；
 * - 左侧是当前用户的教程列表（支持搜索 / 排序），右侧为编辑器；
 * - Vditor 通过 CDN 动态加载，支持图片上传（POST /api/tutorial/assets）；
 *   CDN 不可用时自动回退为原生 textarea；
 * - 输入防抖 2.5 秒自动保存，每 30 秒兜底保存，beforeunload / pagehide 用
 *   navigator.sendBeacon 兜底；同时写 localStorage 草稿，断网/误关后可恢复。
 */

import type { BanRecord } from "./storage";

const VEDITOR_VERSION = "3.10.9";
const VEDITOR_BASE = `https://cdn.jsdelivr.net/npm/vditor@${VEDITOR_VERSION}`;
const VEDITOR_JS_SRI =
  "sha384-eJNPL+l6x8h5j+uopxmlvvDeNRwWkSYtv5vIn4ksoqY3sgQ3vsDWLGQXwz1IU6j7";
const VEDITOR_CSS_SRI =
  "sha384-Y64ixq0sw4ASbzOXI0H86SHuTR4D9yoVMPq+2w/jVU3AOvf7l9pNZuWYmrAHVIhd";

export interface EditorPageOptions {
  userId: string;
  displayName?: string;
  avatarUrl?: string;
  maxImageSize?: number;
  isAdmin?: boolean;
  ban?: BanRecord | null;
  unreadMessages?: number;
}

function safeJson(value: unknown): string {
  return JSON.stringify(value).replace(/</g, "\\u003c");
}

export function renderEditorPage(options: EditorPageOptions): string {
  const userId = String(options.userId ?? "");
  const displayName = String(options.displayName || userId || "匿名");
  const avatarUrl = String(options.avatarUrl ?? "");
  const maxImageSize =
    Number.isFinite(Number(options.maxImageSize)) &&
    Number(options.maxImageSize) > 0
      ? Math.floor(Number(options.maxImageSize))
      : 2 * 1024 * 1024;

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>教程编辑器 - 缺氧教程</title>
<link rel="stylesheet" href="${VEDITOR_BASE}/dist/index.css" integrity="${VEDITOR_CSS_SRI}" crossorigin="anonymous">
<style>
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
  --radius: 14px;
  --radius-sm: 10px;
  --shadow: 0 8px 24px rgba(15, 23, 42, 0.06);
}
* { box-sizing: border-box; }
html, body { height: 100%; margin: 0; }
body {
  display: flex;
  flex-direction: column;
  background: var(--bg);
  color: var(--text);
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC",
    "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans SC", sans-serif;
  line-height: 1.65;
  font-size: 14px;
}
button, input, select, textarea { font: inherit; }
a { color: var(--accent); text-decoration: none; }
a:hover { text-decoration: underline; }
.hidden { display: none !important; }
.topbar {
  height: 62px;
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 0 22px;
  background: rgba(255, 255, 255, 0.94);
  border-bottom: 1px solid var(--border);
  backdrop-filter: blur(10px);
  position: sticky;
  top: 0;
  z-index: 20;
}
.brandline { display: flex; align-items: center; gap: 12px; }
.brand { font-weight: 800; font-size: 19px; color: var(--text); letter-spacing: -0.01em; }
.brand:hover { text-decoration: none; }
.brand span { color: var(--accent); }
.crumb { color: var(--muted); font-size: 13px; padding-left: 12px; border-left: 1px solid var(--border); }
.topbar-right { display: flex; align-items: center; gap: 16px; }
.topbar-right .nav-link { color: var(--text-soft); font-size: 13px; }
.user-chip { display: inline-flex; align-items: center; gap: 8px; font-size: 13px; color: var(--text-soft); min-width: 0; }
.user-chip:hover { color: var(--accent); text-decoration: none; }
.user-chip #user-name { max-width: 110px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.mobile-only { display: none; }
.sidebar-backdrop { display: none; }
.avatar {
  width: 28px;
  height: 28px;
  border-radius: 50%;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: linear-gradient(135deg, #60a5fa, #2563eb);
  color: #fff;
  font-size: 12px;
  font-weight: 700;
  flex: 0 0 auto;
  overflow: hidden;
}
.avatar img { width: 100%; height: 100%; object-fit: cover; display: block; }
.editor-layout { display: flex; flex: 1; min-height: 0; }
.sidebar {
  width: 300px;
  flex: 0 0 300px;
  display: flex;
  flex-direction: column;
  background: var(--card);
  border-right: 1px solid var(--border);
  min-height: 0;
}
.side-head { padding: 14px 14px 10px; display: grid; gap: 9px; }
.search-input, .select-input {
  width: 100%;
  height: 36px;
  padding: 0 11px;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: #fbfcfe;
  color: var(--text);
  outline: none;
  font-size: 13px;
}
.search-input:focus, .select-input:focus { border-color: var(--accent); background: var(--card); }
.select-input { appearance: auto; }
.btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 36px;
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
.btn:disabled { opacity: 0.6; cursor: not-allowed; }
.btn.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
.btn.primary:hover { background: var(--accent-dark); }
.btn.block { width: 100%; }
.btn.tiny { height: 28px; padding: 0 9px; border-radius: 8px; font-size: 12px; }
.btn.danger { color: var(--danger); border-color: #fecaca; }
.btn.danger:hover { background: var(--danger-soft); }
.article-list { flex: 1; min-height: 0; overflow-y: auto; padding: 0 10px 12px; }
.list-empty { padding: 24px 10px; color: var(--muted); font-size: 13px; text-align: center; }
.article-item {
  display: block;
  width: 100%;
  text-align: left;
  border: 1px solid transparent;
  background: transparent;
  border-radius: 11px;
  padding: 10px 12px;
  margin-bottom: 4px;
  cursor: pointer;
  color: var(--text);
}
.article-item:hover { background: var(--bg-soft); }
.article-item.active { background: var(--accent-soft); border-color: #cfe0ff; }
.item-title {
  font-size: 14px;
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  margin-bottom: 5px;
}
.item-meta { display: flex; align-items: center; gap: 8px; font-size: 11px; color: var(--muted); }
.badge { padding: 1px 6px; border-radius: 999px; font-size: 11px; line-height: 1.5; }
.badge.published { background: var(--ok-soft); color: var(--ok); }
.badge.draft { background: var(--warn-soft); color: var(--warn); }
.side-foot { padding: 12px 16px; border-top: 1px solid var(--border); font-size: 13px; }
.main { flex: 1; min-width: 0; min-height: 0; padding: 16px; display: flex; flex-direction: column; }
.empty-state {
  margin: auto;
  max-width: 480px;
  text-align: center;
  padding: 40px 24px;
  background: var(--card);
  border: 1px dashed var(--border-strong);
  border-radius: var(--radius);
}
.empty-state h2 { margin: 0 0 8px; font-size: 20px; }
.empty-state p { margin: 0 0 14px; color: var(--muted); }
.empty-state .btn { margin: 0 4px; }
.workspace { flex: 1; min-height: 0; display: flex; flex-direction: column; gap: 12px; }
.meta-card {
  background: var(--card);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 14px 18px;
  box-shadow: var(--shadow);
}
.title-input {
  width: 100%;
  border: 0;
  outline: none;
  font-size: 23px;
  font-weight: 700;
  padding: 2px 0;
  color: var(--text);
  background: transparent;
  letter-spacing: -0.01em;
}
.title-input::placeholder { color: #c0c6d0; }
.meta-row { display: flex; align-items: center; gap: 16px; margin-top: 10px; flex-wrap: wrap; }
.field { display: flex; align-items: center; gap: 7px; min-width: 0; }
.field label { font-size: 12px; color: var(--muted); white-space: nowrap; }
.field input {
  border: 0;
  border-bottom: 1px dashed var(--border);
  outline: none;
  padding: 2px 0;
  background: transparent;
  color: var(--text-soft);
  font-size: 13px;
  min-width: 0;
}
.field input:focus { border-bottom-color: var(--accent); color: var(--text); }
.tags-field { flex: 1; min-width: 220px; }
.tags-field input { width: 100%; }
.slug-field { margin-left: auto; }
.slug-text {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 12px;
  color: var(--muted);
  background: var(--bg-soft);
  padding: 2px 7px;
  border-radius: 6px;
}
.meta-row.bottom { justify-content: space-between; border-top: 1px solid var(--border); padding-top: 10px; margin-top: 12px; }
.stats { font-size: 12px; color: var(--muted); }
.actions { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; justify-content: flex-end; }
.status {
  font-size: 12px;
  padding: 4px 10px;
  border-radius: 999px;
  white-space: nowrap;
  cursor: pointer;
}
.status.saved { background: var(--ok-soft); color: var(--ok); }
.status.saving { background: var(--accent-soft); color: var(--accent); }
.status.dirty { background: var(--warn-soft); color: var(--warn); }
.status.error { background: var(--danger-soft); color: var(--danger); }
.link { font-size: 13px; white-space: nowrap; }
.notice {
  padding: 9px 13px;
  border-radius: 10px;
  background: var(--warn-soft);
  color: var(--warn);
  font-size: 13px;
}
.editor-card {
  flex: 1;
  min-height: 0;
  background: var(--card);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  box-shadow: var(--shadow);
  overflow: hidden;
  position: relative;
}
.vditor-host { height: 100%; }
.vditor-host .vditor { height: 100% !important; border: 0 !important; border-radius: 0 !important; }
.vditor-toolbar { border-bottom: 1px solid var(--border) !important; background: #fbfcfe !important; }
/* 工具栏提示改用按钮原生 title（JS 同步 aria-label），避免被编辑卡片圆角/滚动容器裁剪 */
.vditor-toolbar .vditor-tooltipped::before,
.vditor-toolbar .vditor-tooltipped::after { display: none !important; }
/* 只保留所见即所得与分屏预览，隐藏即时渲染入口 */
.vditor-hint button[data-mode="ir"] { display: none !important; }
.vditor-reset { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC",
    "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans SC", sans-serif !important; }
.fallback-editor {
  width: 100%;
  height: 100%;
  border: 0;
  outline: none;
  resize: none;
  padding: 22px 24px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, "PingFang SC",
    "Microsoft YaHei", monospace;
  font-size: 14px;
  line-height: 1.75;
  color: var(--text);
  background: var(--card);
}
/* 发布设置弹窗 */
.modal {
  position: fixed;
  inset: 0;
  z-index: 60;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 18px;
}
.modal-backdrop {
  position: absolute;
  inset: 0;
  background: rgba(15, 23, 42, 0.45);
}
.modal-card {
  position: relative;
  width: min(540px, 100%);
  max-height: calc(100dvh - 36px);
  overflow: auto;
  background: var(--card);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  box-shadow: 0 24px 60px rgba(15, 23, 42, 0.22);
  padding: 22px 22px 18px;
}
.modal-card h2 { margin: 0 0 6px; font-size: 19px; }
.modal-hint { margin: 0 0 16px; color: var(--muted); font-size: 13px; }
.check-row {
  display: flex;
  align-items: flex-start;
  gap: 9px;
  padding: 10px 12px;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: #fbfcfe;
  margin-bottom: 10px;
  font-size: 13px;
  line-height: 1.6;
  cursor: pointer;
}
.check-row input { margin-top: 3px; flex: 0 0 auto; }
.check-row.disabled { opacity: 0.55; cursor: not-allowed; }
.reprint-fields { margin: 4px 0 10px; display: grid; gap: 6px; }
.reprint-fields label { font-size: 12px; color: var(--muted); }
.reprint-fields input {
  width: 100%;
  height: 40px;
  padding: 0 11px;
  border: 1px solid var(--border);
  border-radius: 10px;
  outline: none;
  font-size: 13px;
  background: #fbfcfe;
  color: var(--text);
}
.reprint-fields input:focus { border-color: var(--accent); background: var(--card); }
.modal-error {
  margin-top: 8px;
  padding: 8px 11px;
  border-radius: 9px;
  background: var(--danger-soft);
  color: var(--danger);
  font-size: 13px;
}
.modal-actions { display: flex; justify-content: flex-end; gap: 10px; margin-top: 16px; }
.editor-footer {
  flex: 0 0 auto;
  padding: 8px 14px;
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 4px 10px;
  background: var(--card);
  border-top: 1px solid var(--border);
  color: var(--muted);
  font-size: 12px;
}
.editor-footer a { color: var(--muted); }
.editor-footer a:hover { color: var(--accent); }
/* 知识库 / 目录树 */
.user-role {
  padding: 1px 7px;
  border-radius: 999px;
  background: #fef3c7;
  color: #92400e;
  border: 1px solid #fde68a;
  font-size: 11px;
  font-weight: 600;
  white-space: nowrap;
}
.nav-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 16px;
  height: 16px;
  padding: 0 4px;
  margin-left: 3px;
  border-radius: 999px;
  background: var(--danger);
  color: #fff;
  font-size: 10px;
  font-weight: 700;
  line-height: 1;
  vertical-align: 1px;
}
.logout-form { display: inline-flex; margin: 0; }
.logout-btn {
  border: 0;
  background: transparent;
  padding: 0;
  color: var(--text-soft);
  font: inherit;
  font-size: 13px;
  cursor: pointer;
}
.logout-btn:hover { color: var(--danger); }
.side-logout { display: block; margin-top: 6px; }
.side-logout button {
  border: 0;
  background: transparent;
  padding: 0;
  color: var(--muted);
  font: inherit;
  font-size: 12px;
  cursor: pointer;
}
.side-logout button:hover { color: var(--danger); }
.kb-toolbar {
  display: flex;
  align-items: center;
  gap: 6px;
}
.kb-toolbar .select-input { flex: 1; min-width: 0; }
.kb-actions {
  display: grid;
  grid-template-columns: 1fr auto auto;
  gap: 6px;
}
.kb-actions .btn { padding: 0 10px; }
.kb-actions .btn.primary { grid-column: 1 / -1; }
.toc-tree { padding: 0 10px 12px; }
.toc-group { margin: 2px 0; }
.toc-group > summary {
  cursor: pointer;
  list-style: none;
  padding: 6px 8px;
  border-radius: 9px;
  color: var(--text-soft);
  font-size: 13px;
  font-weight: 600;
  user-select: none;
  display: flex;
  align-items: center;
  gap: 6px;
}
.toc-group > summary::-webkit-details-marker { display: none; }
.toc-group > summary::before {
  content: "▸";
  color: var(--muted);
  font-size: 11px;
  transition: transform 0.12s ease;
}
.toc-group[open] > summary::before { transform: rotate(90deg); }
.toc-group > summary:hover { background: var(--bg-soft); }
.toc-group-count { color: var(--muted); font-size: 11px; font-weight: 400; }
.toc-group-children {
  margin-left: 12px;
  padding-left: 8px;
  border-left: 1px dashed var(--border);
}
.toc-doc-item {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.toc-doc-main { min-width: 0; flex: 1; }
.toc-doc-item .item-title { margin-bottom: 3px; }
.toc-doc-badge {
  flex: 0 0 auto;
  font-size: 10px;
  padding: 1px 5px;
  border-radius: 999px;
  line-height: 1.5;
}
.toc-doc-badge.published { background: var(--ok-soft); color: var(--ok); }
.toc-doc-badge.draft { background: var(--warn-soft); color: var(--warn); }
.toc-doc-badge.takedown { background: var(--danger-soft); color: var(--danger); }
.toc-manage-hint {
  padding: 2px 6px 8px;
  color: var(--muted);
  font-size: 11px;
  line-height: 1.55;
}
.toc-manage-row {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 5px 6px;
  margin: 2px 0;
  border-radius: 8px;
  background: #fbfcfe;
  border: 1px solid var(--border);
  transition: background 0.12s ease, border-color 0.12s ease, box-shadow 0.12s ease;
}
.toc-manage-row[draggable="true"] { cursor: grab; }
.toc-manage-row.dragging { opacity: 0.45; }
.toc-manage-row.drop-before { box-shadow: 0 -2px 0 0 var(--accent); }
.toc-manage-row.drop-after { box-shadow: 0 2px 0 0 var(--accent); }
.toc-manage-row.drop-inside { border-color: var(--accent); background: var(--accent-soft); }
.toc-manage-row.group-row { background: #f8fafc; font-weight: 600; }
.toc-drag-handle {
  flex: 0 0 auto;
  color: var(--muted);
  font-size: 12px;
  line-height: 1;
  letter-spacing: -2px;
  padding: 0 2px;
  user-select: none;
  cursor: grab;
}
.toc-manage-icon { flex: 0 0 auto; font-size: 11px; opacity: 0.65; }
.toc-manage-title {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12px;
  color: var(--text);
}
.toc-manage-controls { display: flex; gap: 2px; flex: 0 0 auto; }
.toc-move-btn {
  width: 24px;
  height: 24px;
  padding: 0;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--card);
  color: var(--text-soft);
  font-size: 12px;
  line-height: 1;
  cursor: pointer;
}
.toc-move-btn:hover { border-color: var(--accent); color: var(--accent); }
.toc-move-btn.danger:hover { border-color: var(--danger); color: var(--danger); }
.toc-manage-children { margin-left: 13px; padding-left: 7px; border-left: 1px dashed var(--border); }
.toc-root-drop {
  margin-top: 8px;
  padding: 7px 8px;
  border: 1px dashed var(--border-strong);
  border-radius: 8px;
  color: var(--muted);
  font-size: 11px;
  text-align: center;
}
.toc-root-drop.drop-inside { border-color: var(--accent); background: var(--accent-soft); color: var(--accent-dark); }
.inline-select {
  height: 26px;
  max-width: 130px;
  padding: 0 6px;
  border: 1px solid var(--border);
  border-radius: 7px;
  background: #fbfcfe;
  color: var(--text-soft);
  font-size: 12px;
  outline: none;
}
.inline-select:focus { border-color: var(--accent); }
/* 下架 / 封禁提示 */
.moderation-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
  flex-wrap: wrap;
  padding: 11px 14px;
  border-radius: 11px;
  font-size: 13px;
  line-height: 1.6;
}
.moderation-banner strong { display: block; font-size: 14px; }
.moderation-banner p { margin: 3px 0 0; }
.moderation-banner.ban { background: var(--danger-soft); color: var(--danger); border: 1px solid #fecaca; }
.moderation-banner.takedown { background: var(--warn-soft); color: var(--warn); border: 1px solid #fde68a; }
.moderation-hint { color: inherit; opacity: 0.85; font-size: 12px; }
.modal-field { display: grid; gap: 5px; margin-bottom: 12px; }
.modal-field label { font-size: 12px; color: var(--muted); }
.modal-field input, .modal-field textarea {
  width: 100%;
  padding: 9px 11px;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: #fbfcfe;
  color: var(--text);
  font: inherit;
  outline: none;
}
.modal-field textarea { min-height: 88px; resize: vertical; }
.modal-field input:focus, .modal-field textarea:focus { border-color: var(--accent); background: var(--card); }
.modal-actions-spacer { flex: 1; }
.ban-reason-text { white-space: pre-wrap; word-break: break-word; }
@media (max-width: 900px) {
  .mobile-only { display: inline-flex; }
  .editor-layout { flex: 1; min-height: 0; }
  .sidebar {
    position: fixed;
    top: 62px;
    left: 0;
    bottom: 0;
    width: min(320px, 86vw);
    z-index: 30;
    max-height: none;
    transform: translateX(-105%);
    transition: transform 0.2s ease;
    box-shadow: 12px 0 30px rgba(15, 23, 42, 0.14);
  }
  .sidebar.open { transform: translateX(0); }
  .sidebar-backdrop {
    display: block;
    position: fixed;
    top: 62px;
    left: 0;
    right: 0;
    bottom: 0;
    z-index: 25;
    background: rgba(15, 23, 42, 0.38);
    opacity: 0;
    pointer-events: none;
    transition: opacity 0.2s ease;
  }
  .sidebar-backdrop.open { opacity: 1; pointer-events: auto; }
  .main { padding: 10px; min-height: 0; }
  .workspace { flex: 1; min-height: 0; }
  .meta-card { padding: 10px 12px; }
  .title-input { font-size: 20px; }
  .meta-row { align-items: flex-start; gap: 6px 10px; margin-top: 6px; }
  .meta-row.bottom { padding-top: 8px; margin-top: 8px; }
  .slug-field { margin-left: 0; }
  .stats { font-size: 11px; }
  .actions { gap: 6px; }
  .editor-card { flex: 1; min-height: 0; }
  .topbar { padding: 0 12px; gap: 8px; }
  .crumb { display: none; }
  .topbar-right { gap: 10px; }
  .topbar-right .nav-link { display: none; }
  .vditor-toolbar { flex-wrap: nowrap !important; overflow-x: auto !important; padding: 4px 6px !important; }
  .vditor-toolbar::-webkit-scrollbar { display: none; }
  .vditor-reset { padding: 12px !important; }
}
</style>
</head>
<body>
<header class="topbar">
  <div class="brandline">
    <a class="brand" href="/tutorials">缺氧<span>知识库</span></a>
    <button type="button" id="sidebar-toggle" class="btn tiny mobile-only" aria-label="打开知识库目录" aria-expanded="false">☰ 目录</button>
    <span class="crumb">知识库编辑器</span>
  </div>
  <div class="topbar-right">
    <a class="nav-link" href="/tutorial/kbs" target="_blank" rel="noopener">知识库广场 ↗</a>
    <a class="nav-link" href="/feedback" target="_blank" rel="noopener">工单 ↗</a>
    <a class="nav-link" href="/tutorial/messages">站内信${options.unreadMessages && options.unreadMessages > 0 ? ` <span class="nav-badge">${options.unreadMessages > 99 ? "99+" : options.unreadMessages}</span>` : ""}</a>
    ${options.isAdmin ? `<a class="nav-link" href="/tutorial/admin" target="_blank" rel="noopener">管理后台 ↗</a>` : ""}
    <form class="logout-form nav-link" method="post" action="/tutorial/logout"><button type="submit" class="logout-btn" title="退出当前账号">退出登录</button></form>
    <a class="user-chip" href="/tutorial/me" title="个人中心：查看 ID / 修改头像">
      <span class="avatar" id="user-avatar"></span>
      <span id="user-name"></span>
      <span id="user-role" class="user-role${options.isAdmin ? "" : " hidden"}">管理员</span>
    </a>
  </div>
</header>
<div class="editor-layout">
  <aside class="sidebar" id="sidebar">
    <div class="side-head">
      <div class="kb-toolbar">
        <select id="kb-select" class="select-input" aria-label="切换知识库"></select>
        <button type="button" id="kb-settings-btn" class="btn tiny" title="编辑当前知识库">设置</button>
        <button type="button" id="kb-new-btn" class="btn tiny primary" title="新建知识库">＋</button>
      </div>
      <div class="kb-actions">
        <button type="button" id="new-btn" class="btn primary block">＋ 新建文档</button>
        <button type="button" id="new-group-btn" class="btn">＋ 分组</button>
        <button type="button" id="toc-edit-btn" class="btn">整理目录</button>
      </div>
      <input id="list-search" class="search-input" type="search" placeholder="搜索当前知识库文档…" autocomplete="off">
    </div>
    <div id="toc-tree" class="article-list toc-tree"></div>
    <div class="side-foot">
      <a href="/tutorial/trash">个人回收站</a> · <a href="/feedback">工单</a> · <a href="/tutorial/kbs" target="_blank" rel="noopener">知识库广场 ↗</a>
      <form class="side-logout" method="post" action="/tutorial/logout"><button type="submit">退出登录</button></form>
    </div>
  </aside>
  <div id="sidebar-backdrop" class="sidebar-backdrop"></div>
  <section class="main">
    <div id="ban-banner" class="moderation-banner ban hidden">
      <div>
        <strong>账号已被封禁，暂时不能发布文章</strong>
        <p id="ban-banner-reason"></p>
        <p class="moderation-hint">你仍可以创建和编辑草稿；已发布文章已锁定编辑，可先自行下架后再编辑草稿（封禁期间仍不能重新发布）。</p>
      </div>
    </div>
    <div id="empty-state" class="empty-state hidden">
      <h2 id="empty-title"></h2>
      <p id="empty-desc"></p>
      <button type="button" id="empty-new-btn" class="btn primary hidden">＋ 新建文档</button>
      <button type="button" id="empty-kb-btn" class="btn hidden">＋ 新建知识库</button>
      <a id="empty-link" class="btn primary hidden" href="/tutorial/login">查看登录说明</a>
    </div>
    <div id="workspace" class="workspace hidden">
      <div class="meta-card">
        <input id="title-input" class="title-input" placeholder="教程标题" maxlength="200" autocomplete="off">
        <div class="meta-row">
          <div class="field tags-field">
            <label for="tags-input">标签</label>
            <input id="tags-input" type="text" placeholder="用逗号分隔，如：新手, 电力" autocomplete="off">
          </div>
          <div class="field kb-field">
            <label for="doc-library-select">知识库</label>
            <select id="doc-library-select" class="inline-select" aria-label="所属知识库"></select>
          </div>
          <div class="field slug-field">
            <label>链接</label>
            <span id="slug-label" class="slug-text"></span>
            <button type="button" id="copy-link" class="btn tiny" title="复制公开链接">复制</button>
          </div>
        </div>
        <div class="meta-row bottom">
          <span id="stats" class="stats">0 字 · 约 1 分钟</span>
          <div class="actions">
            <span id="save-status" class="status saved" title="点击立即保存">已保存</span>
            <a id="public-link" class="link hidden" target="_blank" rel="noopener">查看公开页 ↗</a>
            <button type="button" id="declare-btn" class="btn hidden">声明设置</button>
            <button type="button" id="delete-btn" class="btn danger">删除</button>
            <button type="button" id="publish-btn" class="btn">发布</button>
          </div>
        </div>
      </div>
      <div id="takedown-banner" class="moderation-banner takedown hidden">
        <div>
          <strong>文章已被管理员下架</strong>
          <p id="takedown-reason"></p>
          <p class="moderation-hint">请先阅读并确认下架原因，确认后才能重新发布。</p>
        </div>
        <button type="button" id="takedown-ack-btn" class="btn primary">我已阅读并确认</button>
      </div>
      <div id="notice" class="notice hidden"></div>
      <div class="editor-card">
        <div id="vditor" class="vditor-host hidden"></div>
        <textarea id="fallback-editor" class="fallback-editor" spellcheck="false" placeholder="开始编写教程…（支持 Markdown，可直接粘贴 / 拖拽图片）"></textarea>
      </div>
    </div>
  </section>
</div>
<div id="publish-modal" class="modal hidden" role="dialog" aria-modal="true" aria-labelledby="publish-modal-title">
  <div class="modal-backdrop" id="publish-modal-backdrop"></div>
  <div class="modal-card">
    <h2 id="publish-modal-title">发布设置</h2>
    <p class="modal-hint">请确认文章的原创或转载声明，声明会显示在公开文章顶部。</p>
    <label class="check-row" id="publish-agreement-row">
      <input type="checkbox" id="publish-agreement">
      <span>我确认本文为原创作品，并已阅读并同意 <a href="/tutorial/license" target="_blank" rel="noopener">《授权协议》</a>（署名-非商业性使用 4.0 国际 CC BY-NC 4.0）</span>
    </label>
    <label class="check-row" id="publish-reprint-row">
      <input type="checkbox" id="publish-reprint">
      <span>本文为转载文章</span>
    </label>
    <div id="reprint-fields" class="reprint-fields hidden">
      <label for="publish-source">转载来源地址（必须以 http:// 或 https:// 开头）</label>
      <input id="publish-source" type="url" placeholder="https://example.com/article" maxlength="2000" autocomplete="off">
    </div>
    <div id="publish-modal-error" class="modal-error hidden"></div>
    <div class="modal-actions">
      <button type="button" id="publish-modal-cancel" class="btn">取消</button>
      <button type="button" id="publish-modal-confirm" class="btn primary">确认发布</button>
    </div>
  </div>
</div>
<div id="ban-modal" class="modal hidden" role="dialog" aria-modal="true" aria-labelledby="ban-modal-title">
  <div class="modal-backdrop" id="ban-modal-backdrop"></div>
  <div class="modal-card">
    <h2 id="ban-modal-title">账号已被封禁</h2>
    <p class="modal-hint">封禁期间不能发布文章，但可以创建和编辑草稿；已发布文章已锁定编辑。</p>
    <div class="moderation-banner ban">
      <div><strong>封禁原因</strong><p id="ban-modal-reason" class="ban-reason-text"></p></div>
    </div>
    <div class="modal-actions">
      <button type="button" id="ban-modal-close" class="btn primary">我知道了</button>
    </div>
  </div>
</div>
<div id="kb-modal" class="modal hidden" role="dialog" aria-modal="true" aria-labelledby="kb-modal-title">
  <div class="modal-backdrop" id="kb-modal-backdrop"></div>
  <div class="modal-card">
    <h2 id="kb-modal-title">新建知识库</h2>
    <p class="modal-hint">知识库用于组织你的文档，可创建目录分组并手动整理顺序。</p>
    <div class="modal-field">
      <label for="kb-name-input">知识库名称</label>
      <input id="kb-name-input" type="text" maxlength="80" placeholder="例如：新手入门 / 电力系统" autocomplete="off">
    </div>
    <div class="modal-field">
      <label for="kb-desc-input">简介（可选）</label>
      <textarea id="kb-desc-input" maxlength="500" placeholder="简单介绍一下这个知识库的内容"></textarea>
    </div>
    <div id="kb-modal-error" class="modal-error hidden"></div>
    <div class="modal-actions">
      <button type="button" id="kb-modal-delete" class="btn danger hidden">删除知识库</button>
      <span class="modal-actions-spacer"></span>
      <button type="button" id="kb-modal-cancel" class="btn">取消</button>
      <button type="button" id="kb-modal-save" class="btn primary">保存</button>
    </div>
  </div>
</div>
<div id="group-modal" class="modal hidden" role="dialog" aria-modal="true" aria-labelledby="group-modal-title">
  <div class="modal-backdrop" id="group-modal-backdrop"></div>
  <div class="modal-card">
    <h2 id="group-modal-title">新建分组</h2>
    <p class="modal-hint">分组用于在目录树中归类文档，可在「整理目录」中拖动调整层级和顺序。</p>
    <div class="modal-field" id="group-parent-field">
      <label for="group-parent-select">所属分组</label>
      <select id="group-parent-select" class="select-input"></select>
    </div>
    <div class="modal-field">
      <label for="group-name-input">分组名称</label>
      <input id="group-name-input" type="text" maxlength="80" placeholder="例如：基础篇" autocomplete="off">
    </div>
    <div id="group-modal-error" class="modal-error hidden"></div>
    <div class="modal-actions">
      <button type="button" id="group-modal-cancel" class="btn">取消</button>
      <button type="button" id="group-modal-save" class="btn primary">保存</button>
    </div>
  </div>
</div>
<div id="move-modal" class="modal hidden" role="dialog" aria-modal="true" aria-labelledby="move-modal-title">
  <div class="modal-backdrop" id="move-modal-backdrop"></div>
  <div class="modal-card">
    <h2 id="move-modal-title">移动文档到分组</h2>
    <p class="modal-hint" id="move-modal-hint">选择目标分组，文档会移动到该分组的末尾；选择顶层目录表示移出分组。</p>
    <div class="modal-field">
      <label for="move-group-select">目标分组</label>
      <select id="move-group-select" class="select-input"></select>
    </div>
    <div id="move-modal-error" class="modal-error hidden"></div>
    <div class="modal-actions">
      <button type="button" id="move-modal-cancel" class="btn">取消</button>
      <button type="button" id="move-modal-save" class="btn primary">移动</button>
    </div>
  </div>
</div>
<footer class="editor-footer">
  <a href="/tutorial/terms" target="_blank" rel="noopener">用户协议</a>
  <span>·</span>
  <a href="/tutorial/license" target="_blank" rel="noopener">授权协议</a>
  <span>·</span>
  <a href="https://beian.miit.gov.cn/" target="_blank" rel="noopener">蜀ICP备2023018608号</a>
</footer>
<script>
(function () {
  "use strict";
  window.__TUTORIAL_USER__ = {
    userId: ${safeJson(userId)},
    displayName: ${safeJson(displayName)},
    avatarUrl: ${safeJson(avatarUrl)},
    maxImageSize: ${maxImageSize},
    isAdmin: ${options.isAdmin ? "true" : "false"},
    ban: ${safeJson(options.ban ?? null)}
  };
  var USER_ID = window.__TUTORIAL_USER__.userId || "";
  var DISPLAY_NAME = window.__TUTORIAL_USER__.displayName || USER_ID || "匿名";
  var AVATAR_URL = window.__TUTORIAL_USER__.avatarUrl || "";
  var MAX_IMAGE_SIZE = window.__TUTORIAL_USER__.maxImageSize || (2 * 1024 * 1024);
  var IS_ADMIN = !!window.__TUTORIAL_USER__.isAdmin;
  var INITIAL_BAN = window.__TUTORIAL_USER__.ban || null;
  var VEDITOR_BASE = "${VEDITOR_BASE}";
  var VEDITOR_JS_SRI = "${VEDITOR_JS_SRI}";
  var IMAGE_ACCEPT = "image/png,image/jpeg,image/gif,image/webp,image/avif";

  var state = {
    list: [],
    libraries: [],
    currentLibraryId: "",
    editingToc: false,
    tocDraft: null,
    tocSaving: false,
    tocDirty: false,
    collapsedGroups: {},
    listSearch: "",
    current: null,
    dirty: false,
    saving: false,
    saveAgain: false,
    savePromise: null,
    vditor: null,
    vditorLoadStarted: false,
    settingValue: false,
    debounceTimer: null,
    noticeTimer: null,
    statusKind: "saved",
    unauthorized: false,
    uploadExtra: { slug: "" },
    publishMode: "publish",
    kbModalMode: "create",
    kbModalEditId: "",
    groupModalMode: "create",
    groupModalId: "",
    groupModalParentId: "",
    moveModalNodeId: "",
    dragNodeId: "",
    ban: INITIAL_BAN
  };

  function $(id) { return document.getElementById(id); }
  var els = {
    userAvatar: $("user-avatar"),
    userName: $("user-name"),
    userRole: $("user-role"),
    kbSelect: $("kb-select"),
    kbSettingsBtn: $("kb-settings-btn"),
    kbNewBtn: $("kb-new-btn"),
    newBtn: $("new-btn"),
    newGroupBtn: $("new-group-btn"),
    tocEditBtn: $("toc-edit-btn"),
    listSearch: $("list-search"),
    list: $("toc-tree"),
    emptyState: $("empty-state"),
    emptyTitle: $("empty-title"),
    emptyDesc: $("empty-desc"),
    emptyLink: $("empty-link"),
    emptyNewBtn: $("empty-new-btn"),
    emptyKbBtn: $("empty-kb-btn"),
    sidebar: $("sidebar"),
    sidebarToggle: $("sidebar-toggle"),
    sidebarBackdrop: $("sidebar-backdrop"),
    workspace: $("workspace"),
    title: $("title-input"),
    tags: $("tags-input"),
    docLibrarySelect: $("doc-library-select"),
    slugLabel: $("slug-label"),
    copyLink: $("copy-link"),
    stats: $("stats"),
    status: $("save-status"),
    publicLink: $("public-link"),
    declareBtn: $("declare-btn"),
    deleteBtn: $("delete-btn"),
    publishBtn: $("publish-btn"),
    notice: $("notice"),
    takedownBanner: $("takedown-banner"),
    takedownReason: $("takedown-reason"),
    takedownAckBtn: $("takedown-ack-btn"),
    banBanner: $("ban-banner"),
    banBannerReason: $("ban-banner-reason"),
    vditorHost: $("vditor"),
    fallback: $("fallback-editor"),
    publishModal: $("publish-modal"),
    publishModalBackdrop: $("publish-modal-backdrop"),
    publishModalTitle: $("publish-modal-title"),
    publishAgreementRow: $("publish-agreement-row"),
    publishAgreement: $("publish-agreement"),
    publishReprint: $("publish-reprint"),
    reprintFields: $("reprint-fields"),
    publishSource: $("publish-source"),
    publishModalError: $("publish-modal-error"),
    publishModalCancel: $("publish-modal-cancel"),
    publishModalConfirm: $("publish-modal-confirm"),
    banModal: $("ban-modal"),
    banModalBackdrop: $("ban-modal-backdrop"),
    banModalReason: $("ban-modal-reason"),
    banModalClose: $("ban-modal-close"),
    kbModal: $("kb-modal"),
    kbModalBackdrop: $("kb-modal-backdrop"),
    kbModalTitle: $("kb-modal-title"),
    kbNameInput: $("kb-name-input"),
    kbDescInput: $("kb-desc-input"),
    kbModalError: $("kb-modal-error"),
    kbModalDelete: $("kb-modal-delete"),
    kbModalCancel: $("kb-modal-cancel"),
    kbModalSave: $("kb-modal-save"),
    groupModal: $("group-modal"),
    groupModalBackdrop: $("group-modal-backdrop"),
    groupModalTitle: $("group-modal-title"),
    groupParentField: $("group-parent-field"),
    groupParentSelect: $("group-parent-select"),
    groupNameInput: $("group-name-input"),
    groupModalError: $("group-modal-error"),
    groupModalCancel: $("group-modal-cancel"),
    groupModalSave: $("group-modal-save"),
    moveModal: $("move-modal"),
    moveModalBackdrop: $("move-modal-backdrop"),
    moveModalHint: $("move-modal-hint"),
    moveGroupSelect: $("move-group-select"),
    moveModalError: $("move-modal-error"),
    moveModalCancel: $("move-modal-cancel"),
    moveModalSave: $("move-modal-save")
  };

  els.userName.textContent = DISPLAY_NAME;
  if (AVATAR_URL) {
    var userAvatarImg = document.createElement("img");
    userAvatarImg.src = AVATAR_URL;
    userAvatarImg.alt = DISPLAY_NAME;
    els.userAvatar.appendChild(userAvatarImg);
  } else {
    els.userAvatar.textContent = Array.from(DISPLAY_NAME.trim())[0] || "匿";
  }

  function pad2(n) { return n < 10 ? "0" + n : String(n); }

  function formatShortTime(value) {
    var date = new Date(value);
    if (isNaN(date.getTime())) return String(value || "");
    return pad2(date.getMonth() + 1) + "-" + pad2(date.getDate()) + " " + pad2(date.getHours()) + ":" + pad2(date.getMinutes());
  }

  function formatClock(date) {
    return pad2(date.getHours()) + ":" + pad2(date.getMinutes());
  }

  function setStatus(kind, text) {
    state.statusKind = kind;
    els.status.className = "status " + kind;
    els.status.textContent = text;
    els.status.title = kind === "error" ? "保存失败，点击重试" : "点击立即保存";
  }

  function showNotice(text) {
    if (state.noticeTimer) { clearTimeout(state.noticeTimer); state.noticeTimer = null; }
    if (!text) { els.notice.classList.add("hidden"); els.notice.textContent = ""; return; }
    els.notice.textContent = text;
    els.notice.classList.remove("hidden");
    state.noticeTimer = setTimeout(function () {
      els.notice.classList.add("hidden");
      state.noticeTimer = null;
    }, 8000);
  }

  function showEmpty(title, desc, link, showCreate, showCreateKb) {
    els.emptyTitle.textContent = title;
    els.emptyDesc.textContent = desc;
    if (link && link.href) {
      els.emptyLink.textContent = link.text || "查看";
      els.emptyLink.href = link.href;
      els.emptyLink.classList.remove("hidden");
    } else {
      els.emptyLink.classList.add("hidden");
    }
    if (showCreate && !state.unauthorized) {
      els.emptyNewBtn.classList.remove("hidden");
    } else {
      els.emptyNewBtn.classList.add("hidden");
    }
    if (showCreateKb && !state.unauthorized) {
      els.emptyKbBtn.classList.remove("hidden");
    } else {
      els.emptyKbBtn.classList.add("hidden");
    }
    els.emptyState.classList.remove("hidden");
    els.workspace.classList.add("hidden");
  }

  function showWorkspace() {
    els.emptyState.classList.add("hidden");
    els.workspace.classList.remove("hidden");
    ensureVditorLoaded();
  }

  function closeSidebar() {
    if (!els.sidebar) return;
    els.sidebar.classList.remove("open");
    if (els.sidebarBackdrop) els.sidebarBackdrop.classList.remove("open");
    if (els.sidebarToggle) els.sidebarToggle.setAttribute("aria-expanded", "false");
  }

  function openSidebar() {
    if (!els.sidebar) return;
    els.sidebar.classList.add("open");
    if (els.sidebarBackdrop) els.sidebarBackdrop.classList.add("open");
    if (els.sidebarToggle) els.sidebarToggle.setAttribute("aria-expanded", "true");
  }

  function toggleSidebar() {
    if (!els.sidebar) return;
    if (els.sidebar.classList.contains("open")) closeSidebar();
    else openSidebar();
  }

  function showLoginExpired() {
    state.unauthorized = true;
    if (state.debounceTimer) { clearTimeout(state.debounceTimer); state.debounceTimer = null; }
    showEmpty("登录已过期", "请在 QQ 群或私聊里发送「教程编辑」，重新获取一次性登录链接。", {
      href: "/tutorial/login",
      text: "查看登录说明"
    });
  }

  function api(path, options) {
    options = options || {};
    var init = { method: options.method || "GET", credentials: "same-origin", headers: {} };
    if (options.body !== undefined) {
      init.headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(options.body);
    }
    return fetch(path, init).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (res.status === 401) {
          showLoginExpired();
          var err = new Error(data.error || "登录已过期");
          err.unauthorized = true;
          throw err;
        }
        if (!res.ok || data.ok === false) {
          var err = new Error(data.error || ("请求失败（" + res.status + "）"));
          err.code = data.code || "";
          throw err;
        }
        return data;
      });
    });
  }

  function draftKey(slug) { return "oni-tutorial-draft:" + slug; }

  function readDraft(slug) {
    try {
      var raw = localStorage.getItem(draftKey(slug));
      return raw ? JSON.parse(raw) : null;
    } catch (e) { return null; }
  }

  function persistDraft() {
    if (!state.current) return;
    try {
      var data = collect();
      localStorage.setItem(draftKey(state.current.slug), JSON.stringify({
        title: data.title,
        tags: data.tags,
        body: data.body,
        savedAt: Date.now()
      }));
    } catch (e) { /* localStorage 不可用时忽略 */ }
  }

  function clearDraft(slug) {
    try { localStorage.removeItem(draftKey(slug)); } catch (e) {}
  }

  function getBody() {
    if (state.vditor) {
      try { return state.vditor.getValue(); } catch (e) { return els.fallback.value; }
    }
    return els.fallback.value;
  }

  function setEditorBody(body) {
    var value = body || "";
    state.settingValue = true;
    try {
      els.fallback.value = value;
      if (state.vditor) state.vditor.setValue(value, true);
    } catch (e) {
      els.fallback.value = value;
    } finally {
      state.settingValue = false;
    }
  }

  function collect() {
    return {
      slug: state.current ? state.current.slug : "",
      title: els.title.value.trim(),
      tags: els.tags.value.split(/[,，]/).map(function (item) { return item.trim(); }).filter(Boolean),
      body: getBody()
    };
  }

  function looksLikeMarkdown(text) {
    var value = String(text || "");
    if (!value.trim()) return false;
    var lines = value.split(/\\r?\\n/);
    if (lines.length > 1) {
      for (var i = 0; i < lines.length; i++) {
        var line = lines[i].replace(/^\\s+/, "");
        if (/^#{1,6}\\s/.test(line) || /^[-*+]\\s/.test(line) || /^\\d+\\.\\s/.test(line) || /^>\\s/.test(line) || /^\\x60{3}/.test(line) || /^~~~/.test(line) || /^---\\s*$/.test(line)) return true;
      }
    }
    if (/!\\[[^\\]]*\\]\\([^)]+\\)/.test(value)) return true;
    if (/\\[[^\\]]+\\]\\(https?:[^)]+\\)/.test(value)) return true;
    if (/<(?:img|font|p|div|table|h[1-6])\\b/i.test(value)) return true;
    return false;
  }

  function handleMarkdownPaste(event) {
    if (!state.vditor) return;
    var clipboard = event.clipboardData;
    if (!clipboard) return;
    var files = clipboard.files;
    if (files && files.length > 0) return;
    var text = "";
    try {
      text = clipboard.getData("text/plain") || "";
    } catch (e) {
      return;
    }
    if (!looksLikeMarkdown(text)) return;
    event.preventDefault();
    event.stopPropagation();
    try {
      if (typeof state.vditor.insertMD === "function") {
        state.vditor.insertMD(text);
      } else if (typeof state.vditor.insertValue === "function") {
        state.vditor.insertValue(text);
      }
      setTimeout(function () {
        if (state.current) {
          state.dirty = true;
          onInput();
        }
      }, 0);
    } catch (err) {
      showNotice("粘贴 Markdown 失败：" + ((err && err.message) || "请重试"));
    }
  }

  function countWords(text) {
    var chinese = (String(text).match(/[\\u4e00-\\u9fff]/g) || []).length;
    var latin = (String(text).match(/[A-Za-z0-9_]+/g) || []).length;
    return chinese + latin;
  }

  function updateStats() {
    var words = countWords((els.title.value || "") + "\\n" + getBody());
    var minutes = Math.max(1, Math.ceil(words / 400));
    els.stats.textContent = words + " 字 · 约 " + minutes + " 分钟";
  }

  function cloneToc(toc) {
    try { return JSON.parse(JSON.stringify(toc || [])); } catch (e) { return []; }
  }

  function flattenTocDocs(toc) {
    var docs = [];
    function visit(nodes) {
      (nodes || []).forEach(function (node) {
        if (node.type === "doc") docs.push(node);
        else visit(node.children || []);
      });
    }
    visit(toc);
    return docs;
  }

  function countTocDocs(nodes) {
    var count = 0;
    function visit(list) {
      (list || []).forEach(function (node) {
        if (node.type === "doc") count++;
        else visit(node.children || []);
      });
    }
    visit(nodes);
    return count;
  }

  function maxTocDepth(toc) {
    var max = 0;
    function visit(nodes, depth) {
      (nodes || []).forEach(function (node) {
        if (depth > max) max = depth;
        if (node.type === "group") visit(node.children || [], depth + 1);
      });
    }
    visit(toc || [], 1);
    return max;
  }

  function tocDepthInvalid(toc) {
    var invalid = false;
    function visit(nodes, depth) {
      (nodes || []).forEach(function (node) {
        if (depth > 4) invalid = true;
        if (node.type === "group") {
          if (depth >= 4) invalid = true;
          visit(node.children || [], depth + 1);
        }
      });
    }
    visit(toc || [], 1);
    return invalid;
  }

  function makeNodeId() {
    return "n" + Date.now().toString(36) + Math.floor(Math.random() * 1e9).toString(36);
  }

  function findTocNode(nodes, id) {
    for (var i = 0; i < (nodes || []).length; i++) {
      var node = nodes[i];
      if (node.id === id) return node;
      if (node.type === "group") {
        var found = findTocNode(node.children || [], id);
        if (found) return found;
      }
    }
    return null;
  }

  function findTocPath(nodes, id, parentGroup, outerList, outerIndex) {
    for (var i = 0; i < (nodes || []).length; i++) {
      var node = nodes[i];
      if (node.id === id) {
        return {
          list: nodes,
          index: i,
          node: node,
          parentGroup: parentGroup || null,
          outerList: outerList || null,
          outerIndex: typeof outerIndex === "number" ? outerIndex : -1
        };
      }
      if (node.type === "group") {
        var found = findTocPath(node.children || [], id, node, nodes, i);
        if (found) return found;
      }
    }
    return null;
  }

  function findLibrary(id) {
    for (var i = 0; i < state.libraries.length; i++) {
      if (state.libraries[i].id === id) return state.libraries[i];
    }
    return null;
  }

  function currentLibrary() {
    return findLibrary(state.currentLibraryId) || state.libraries[0] || null;
  }

  function syncCurrentLibrary() {
    if (!findLibrary(state.currentLibraryId)) {
      state.currentLibraryId = state.libraries.length ? state.libraries[0].id : "";
    }
    var lib = currentLibrary();
    if (!state.editingToc) state.tocDraft = lib ? cloneToc(lib.toc) : null;
    return lib;
  }

  function docMatchesSearch(item, keyword) {
    var haystack = ((item.title || "") + " " + item.slug + " " + (item.tags || []).join(" ")).toLowerCase();
    return haystack.indexOf(keyword) !== -1;
  }

  function filterTocNodes(nodes, keyword, docsBySlug) {
    var result = [];
    (nodes || []).forEach(function (node) {
      if (node.type === "doc") {
        var item = docsBySlug[node.slug];
        if (item && docMatchesSearch(item, keyword)) result.push(node);
      } else {
        var children = filterTocNodes(node.children || [], keyword, docsBySlug);
        if (children.length > 0) {
          result.push({ id: node.id, type: "group", title: node.title, children: children });
        }
      }
    });
    return result;
  }

  function renderLibrarySelect() {
    els.kbSelect.textContent = "";
    state.libraries.forEach(function (lib) {
      var opt = document.createElement("option");
      opt.value = lib.id;
      opt.textContent = lib.name + (lib.isDefault ? "（默认）" : "");
      els.kbSelect.appendChild(opt);
    });
    if (currentLibrary()) els.kbSelect.value = state.currentLibraryId;
  }

  function renderDocLibrarySelect() {
    els.docLibrarySelect.textContent = "";
    state.libraries.forEach(function (lib) {
      var opt = document.createElement("option");
      opt.value = lib.id;
      opt.textContent = lib.name;
      els.docLibrarySelect.appendChild(opt);
    });
    if (state.current && findLibrary(state.current.library)) {
      els.docLibrarySelect.value = state.current.library;
    }
  }

  function renderDocItem(item) {
    var btn = document.createElement("button");
    btn.type = "button";
    btn.className = "article-item toc-doc-item" + (state.current && state.current.slug === item.slug ? " active" : "");
    btn.setAttribute("data-slug", item.slug);
    btn.addEventListener("click", function () { closeSidebar(); void openArticle(item.slug); });

    var main = document.createElement("div");
    main.className = "toc-doc-main";
    var title = document.createElement("div");
    title.className = "item-title";
    title.textContent = item.title || item.slug;

    var meta = document.createElement("div");
    meta.className = "item-meta";
    var badge = document.createElement("span");
    badge.className = "toc-doc-badge " + (item.published ? "published" : "draft");
    badge.textContent = item.published ? "已发布" : "草稿";
    var time = document.createElement("span");
    time.textContent = formatShortTime(item.updated);
    meta.appendChild(badge);
    if (item.takedown && !item.takedown.acknowledgedAt) {
      var td = document.createElement("span");
      td.className = "toc-doc-badge takedown";
      td.textContent = "待确认";
      meta.appendChild(td);
    }
    meta.appendChild(time);
    main.appendChild(title);
    main.appendChild(meta);
    btn.appendChild(main);
    return btn;
  }

  function renderNormalNodes(parent, nodes, keyword, docsBySlug) {
    (nodes || []).forEach(function (node) {
      if (node.type === "doc") {
        var item = docsBySlug[node.slug];
        if (item) parent.appendChild(renderDocItem(item));
        return;
      }
      var details = document.createElement("details");
      details.className = "toc-group";
      details.setAttribute("data-group-id", node.id);
      if (!state.collapsedGroups[node.id]) details.open = true;
      details.addEventListener("toggle", function () {
        state.collapsedGroups[node.id] = !details.open;
      });
      var summary = document.createElement("summary");
      var titleSpan = document.createElement("span");
      titleSpan.textContent = node.title;
      summary.appendChild(titleSpan);
      var countSpan = document.createElement("span");
      countSpan.className = "toc-group-count";
      countSpan.textContent = String(countTocDocs(node.children || []));
      summary.appendChild(countSpan);
      details.appendChild(summary);
      var childrenEl = document.createElement("div");
      childrenEl.className = "toc-group-children";
      renderNormalNodes(childrenEl, node.children || [], keyword, docsBySlug);
      details.appendChild(childrenEl);
      parent.appendChild(details);
    });
  }

  function makeMoveButton(text, title, onClick, danger) {
    var btn = document.createElement("button");
    btn.type = "button";
    btn.className = "toc-move-btn" + (danger ? " danger" : "");
    btn.textContent = text;
    btn.title = title;
    btn.draggable = false;
    btn.addEventListener("click", onClick);
    return btn;
  }

  function renderManageNodes(parent, nodes, docsBySlug) {
    (nodes || []).forEach(function (node) {
      var row = document.createElement("div");
      row.className = "toc-manage-row" + (node.type === "group" ? " group-row" : "");
      row.setAttribute("data-node-id", node.id);
      row.setAttribute("data-node-type", node.type);
      row.draggable = true;
      var handle = document.createElement("span");
      handle.className = "toc-drag-handle";
      handle.textContent = "⋮⋮";
      handle.title = "按住拖动排序，拖到分组上可移入";
      row.appendChild(handle);
      var icon = document.createElement("span");
      icon.className = "toc-manage-icon";
      icon.textContent = node.type === "group" ? "📁" : "📄";
      row.appendChild(icon);
      var title = document.createElement("span");
      title.className = "toc-manage-title";
      if (node.type === "group") {
        title.textContent = node.title;
        title.title = node.title;
      } else {
        var item = docsBySlug[node.slug];
        title.textContent = item ? (item.title || item.slug) : node.slug;
        title.title = title.textContent;
      }
      row.appendChild(title);
      var controls = document.createElement("span");
      controls.className = "toc-manage-controls";
      controls.appendChild(makeMoveButton("↑", "上移", function () { moveTocNode(node.id, -1); }));
      controls.appendChild(makeMoveButton("↓", "下移", function () { moveTocNode(node.id, 1); }));
      controls.appendChild(makeMoveButton("→", "移入上一个分组（降级）", function () { indentTocNode(node.id); }));
      controls.appendChild(makeMoveButton("←", "移出分组（升级）", function () { outdentTocNode(node.id); }));
      if (node.type === "group") {
        controls.appendChild(makeMoveButton("改", "重命名分组", function () { openGroupModal("rename", node.id); }));
        controls.appendChild(makeMoveButton("删", "删除分组（组内文档移到上一层）", function () { deleteTocGroup(node.id); }, true));
      } else {
        controls.appendChild(makeMoveButton("移", "移动到指定分组", function () {
          openMoveModal(node.id);
        }));
      }
      row.appendChild(controls);
      parent.appendChild(row);
      if (node.type === "group") {
        var childWrap = document.createElement("div");
        childWrap.className = "toc-manage-children";
        renderManageNodes(childWrap, node.children || [], docsBySlug);
        parent.appendChild(childWrap);
      }
    });
  }

  function renderTocEditButton() {
    els.tocEditBtn.textContent = state.editingToc ? "完成整理" : "整理目录";
    els.tocEditBtn.classList.toggle("primary", state.editingToc);
  }

  function renderTree() {
    els.list.textContent = "";
    var lib = currentLibrary();
    if (!lib) {
      var noLib = document.createElement("div");
      noLib.className = "list-empty";
      noLib.textContent = "还没有知识库";
      els.list.appendChild(noLib);
      return;
    }
    var docsBySlug = {};
    state.list.forEach(function (item) { docsBySlug[item.slug] = item; });
    if (state.editingToc) {
      if (!state.tocDraft) state.tocDraft = cloneToc(lib.toc);
      var manageHint = document.createElement("div");
      manageHint.className = "toc-manage-hint";
      manageHint.textContent = "按住 ⋮⋮ 拖动排序；拖到分组上移入，拖到底部移到最外层；也可以点「移」选择目标分组。";
      els.list.appendChild(manageHint);
      if (!state.tocDraft.length) {
        var emptyManage = document.createElement("div");
        emptyManage.className = "list-empty";
        emptyManage.textContent = "当前知识库还没有文档或分组";
        els.list.appendChild(emptyManage);
        return;
      }
      renderManageNodes(els.list, state.tocDraft, docsBySlug);
      var rootDrop = document.createElement("div");
      rootDrop.className = "toc-root-drop";
      rootDrop.setAttribute("data-root-drop", "1");
      rootDrop.textContent = "拖到这里移到最外层末尾";
      els.list.appendChild(rootDrop);
      return;
    }
    var keyword = state.listSearch.trim().toLowerCase();
    var toc = keyword ? filterTocNodes(lib.toc, keyword, docsBySlug) : (lib.toc || []);
    if (!toc.length) {
      var hint = document.createElement("div");
      hint.className = "list-empty";
      hint.textContent = keyword ? "没有匹配的文档" : "这个知识库还没有文档";
      els.list.appendChild(hint);
      return;
    }
    renderNormalNodes(els.list, toc, keyword, docsBySlug);
  }

  function renderList() {
    renderTree();
  }

  function persistTocDraft() {
    var lib = currentLibrary();
    if (!lib || !state.tocDraft) return;
    lib.toc = cloneToc(state.tocDraft);
    state.tocDirty = true;
    renderTree();
    flushTocSave();
  }

  function flushTocSave() {
    if (state.tocSaving || !state.tocDirty) return;
    var lib = currentLibrary();
    if (!lib) return;
    state.tocSaving = true;
    state.tocDirty = false;
    var snapshot = cloneToc(lib.toc);
    api("/api/tutorial/libraries/toc", {
      method: "POST",
      body: { id: lib.id, toc: snapshot }
    }).then(function (data) {
      if (data.library) lib.updatedAt = data.library.updatedAt;
    }).catch(function (err) {
      if (err && err.unauthorized) return;
      state.tocDirty = false;
      state.editingToc = false;
      renderTocEditButton();
      showNotice("目录保存失败：" + ((err && err.message) || "请重试"));
      void loadLibraries();
    }).then(function () {
      state.tocSaving = false;
      if (state.tocDirty) flushTocSave();
    });
  }

  function moveTocNode(id, delta) {
    if (!state.tocDraft) return;
    var path = findTocPath(state.tocDraft, id);
    if (!path) return;
    var target = path.index + delta;
    if (target < 0 || target >= path.list.length) return;
    var temp = path.list[path.index];
    path.list[path.index] = path.list[target];
    path.list[target] = temp;
    persistTocDraft();
  }

  function indentTocNode(id) {
    if (!state.tocDraft) return;
    var path = findTocPath(state.tocDraft, id);
    if (!path || path.index <= 0) {
      showNotice("前面没有分组可以移入");
      return;
    }
    var prev = path.list[path.index - 1];
    if (prev.type !== "group") {
      showNotice("只能移入前一个分组");
      return;
    }
    var node = path.list.splice(path.index, 1)[0];
    prev.children = prev.children || [];
    prev.children.push(node);
    if (tocDepthInvalid(state.tocDraft)) {
      prev.children.pop();
      path.list.splice(path.index, 0, node);
      showNotice("目录最多支持 4 层");
      return;
    }
    persistTocDraft();
  }

  function outdentTocNode(id) {
    if (!state.tocDraft) return;
    var path = findTocPath(state.tocDraft, id);
    if (!path || !path.parentGroup || !path.outerList) {
      showNotice("已经在最外层");
      return;
    }
    var node = path.list.splice(path.index, 1)[0];
    var parentIndex = path.outerList.indexOf(path.parentGroup);
    if (parentIndex < 0) parentIndex = path.outerIndex;
    path.outerList.splice(parentIndex + 1, 0, node);
    persistTocDraft();
  }

  function deleteTocGroup(id) {
    if (!state.tocDraft) return;
    var path = findTocPath(state.tocDraft, id);
    if (!path || path.node.type !== "group") return;
    if (!window.confirm("确定删除分组「" + path.node.title + "」吗？\\n组内文档会移到上一层目录，不会被删除。")) return;
    var children = path.node.children || [];
    path.list.splice.apply(path.list, [path.index, 1].concat(children));
    persistTocDraft();
  }

  function setKbModalError(text) {
    if (!text) {
      els.kbModalError.textContent = "";
      els.kbModalError.classList.add("hidden");
      return;
    }
    els.kbModalError.textContent = text;
    els.kbModalError.classList.remove("hidden");
  }

  function openKbModal(mode) {
    if (state.unauthorized) return;
    state.kbModalMode = mode;
    setKbModalError("");
    if (mode === "edit") {
      var lib = currentLibrary();
      if (!lib) return;
      state.kbModalEditId = lib.id;
      els.kbModalTitle.textContent = "编辑知识库";
      els.kbNameInput.value = lib.name || "";
      els.kbDescInput.value = lib.description || "";
      els.kbModalDelete.classList.toggle("hidden", !!lib.isDefault);
      els.kbModalDelete.title = lib.isDefault ? "默认知识库不能删除" : "";
    } else {
      state.kbModalEditId = "";
      els.kbModalTitle.textContent = "新建知识库";
      els.kbNameInput.value = "";
      els.kbDescInput.value = "";
      els.kbModalDelete.classList.add("hidden");
    }
    els.kbModal.classList.remove("hidden");
    setTimeout(function () { els.kbNameInput.focus(); }, 30);
  }

  function closeKbModal() {
    els.kbModal.classList.add("hidden");
    setKbModalError("");
  }

  function saveKbModal() {
    var name = els.kbNameInput.value.trim();
    var description = els.kbDescInput.value.trim();
    if (!name) {
      setKbModalError("请输入知识库名称");
      els.kbNameInput.focus();
      return;
    }
    var editing = state.kbModalMode === "edit";
    var payload = editing
      ? { id: state.kbModalEditId, name: name, description: description }
      : { name: name, description: description };
    els.kbModalSave.disabled = true;
    els.kbModalSave.textContent = "保存中…";
    api(editing ? "/api/tutorial/libraries/update" : "/api/tutorial/libraries/create", {
      method: "POST",
      body: payload
    }).then(function (data) {
      var lib = data.library;
      var found = false;
      for (var i = 0; i < state.libraries.length; i++) {
        if (state.libraries[i].id === lib.id) { state.libraries[i] = lib; found = true; break; }
      }
      if (!found) state.libraries.push(lib);
      if (!editing) {
        state.currentLibraryId = lib.id;
        state.current = null;
        state.dirty = false;
        renderLibrarySelect();
        renderDocLibrarySelect();
        renderTree();
        closeKbModal();
        showNotice("已创建知识库「" + lib.name + "」，现在可以新建文档了。");
        if (!state.editingToc) state.tocDraft = cloneToc(lib.toc);
        showEmpty("这个知识库还没有文档", "点击下方按钮新建第一篇文档，或先创建分组整理目录。", null, true, false);
      } else {
        state.currentLibraryId = lib.id;
        renderLibrarySelect();
        renderDocLibrarySelect();
        state.tocDraft = state.editingToc ? state.tocDraft : cloneToc(lib.toc);
        renderTree();
        closeKbModal();
        showNotice("知识库信息已更新。");
      }
    }).catch(function (err) {
      if (err && err.unauthorized) { closeKbModal(); return; }
      setKbModalError((err && err.message) || "保存失败");
    }).then(function () {
      els.kbModalSave.disabled = false;
      els.kbModalSave.textContent = "保存";
    });
  }

  function deleteCurrentLibrary() {
    var lib = currentLibrary();
    if (!lib) return;
    if (lib.isDefault) {
      setKbModalError("默认知识库不能删除");
      return;
    }
    if (!window.confirm("确定删除知识库「" + lib.name + "」吗？\\n其中的文档会移动到默认知识库，不会被删除。")) return;
    els.kbModalDelete.disabled = true;
    els.kbModalDelete.textContent = "删除中…";
    api("/api/tutorial/libraries/delete", { method: "POST", body: { id: lib.id } })
      .then(function () {
        closeKbModal();
        return refreshWorkspaceData();
      })
      .then(function () {
        state.current = null;
        state.dirty = false;
        var current = currentLibrary();
        var first = current ? flattenTocDocs(current.toc)[0] : null;
        if (first && docExists(first.slug)) {
          return openArticle(first.slug).then(function () {
            showNotice("已删除知识库「" + lib.name + "」，文档已移动到默认知识库。");
          });
        }
        showCurrentLibraryEmpty();
      })
      .catch(function (err) {
        if (err && err.unauthorized) { closeKbModal(); return; }
        setKbModalError((err && err.message) || "删除失败");
      })
      .then(function () {
        els.kbModalDelete.disabled = false;
        els.kbModalDelete.textContent = "删除知识库";
      });
  }

  function setGroupModalError(text) {
    if (!text) {
      els.groupModalError.textContent = "";
      els.groupModalError.classList.add("hidden");
      return;
    }
    els.groupModalError.textContent = text;
    els.groupModalError.classList.remove("hidden");
  }

  function collectGroupOptions(nodes, depth, out) {
    (nodes || []).forEach(function (node) {
      if (node.type !== "group") return;
      var indent = "";
      for (var i = 0; i < depth; i++) indent += "　";
      out.push({ id: node.id, label: indent + "📁 " + node.title, depth: depth });
      collectGroupOptions(node.children || [], depth + 1, out);
    });
  }

  function populateGroupParentSelect(selectedId) {
    els.groupParentSelect.textContent = "";
    var rootOpt = document.createElement("option");
    rootOpt.value = "";
    rootOpt.textContent = "顶层目录";
    els.groupParentSelect.appendChild(rootOpt);
    var options = [];
    collectGroupOptions(state.tocDraft || [], 0, options);
    options.forEach(function (opt) {
      var el = document.createElement("option");
      el.value = opt.id;
      el.textContent = opt.label;
      els.groupParentSelect.appendChild(el);
    });
    els.groupParentSelect.value = selectedId && findTocNode(state.tocDraft || [], selectedId) ? selectedId : "";
  }

  function openGroupModal(mode, id, parentId) {
    if (state.unauthorized) return;
    var lib = currentLibrary();
    if (!lib) return;
    if (!state.editingToc) state.tocDraft = cloneToc(lib.toc);
    state.groupModalMode = mode;
    state.groupModalId = id || "";
    state.groupModalParentId = parentId || "";
    setGroupModalError("");
    if (mode === "rename") {
      var node = state.tocDraft ? findTocNode(state.tocDraft, id) : null;
      if (!node || node.type !== "group") return;
      els.groupModalTitle.textContent = "重命名分组";
      els.groupNameInput.value = node.title || "";
      els.groupParentField.classList.add("hidden");
    } else {
      els.groupModalTitle.textContent = "新建分组";
      els.groupNameInput.value = "";
      els.groupParentField.classList.remove("hidden");
      populateGroupParentSelect(parentId || "");
    }
    els.groupModal.classList.remove("hidden");
    setTimeout(function () { els.groupNameInput.focus(); }, 30);
  }

  function closeGroupModal() {
    els.groupModal.classList.add("hidden");
    setGroupModalError("");
  }

  function saveGroupModal() {
    var lib = currentLibrary();
    if (!lib) return;
    var name = els.groupNameInput.value.trim();
    if (!name) {
      setGroupModalError("请输入分组名称");
      els.groupNameInput.focus();
      return;
    }
    if (!state.tocDraft) state.tocDraft = cloneToc(lib.toc);
    if (state.groupModalMode === "rename") {
      var node = findTocNode(state.tocDraft, state.groupModalId);
      if (!node || node.type !== "group") {
        setGroupModalError("分组不存在");
        return;
      }
      node.title = name;
    } else {
      var parentId = els.groupParentSelect ? els.groupParentSelect.value : "";
      var newGroup = { id: makeNodeId(), type: "group", title: name, children: [] };
      if (parentId) {
        var parent = findTocNode(state.tocDraft, parentId);
        if (!parent || parent.type !== "group") {
          setGroupModalError("所属分组不存在，请重新选择");
          return;
        }
        parent.children = parent.children || [];
        parent.children.push(newGroup);
        if (tocDepthInvalid(state.tocDraft)) {
          parent.children.pop();
          setGroupModalError("目录最多支持 4 层，不能继续嵌套分组");
          return;
        }
      } else {
        state.tocDraft.push(newGroup);
      }
    }
    closeGroupModal();
    persistTocDraft();
  }

  function setMoveModalError(text) {
    if (!text) {
      els.moveModalError.textContent = "";
      els.moveModalError.classList.add("hidden");
      return;
    }
    els.moveModalError.textContent = text;
    els.moveModalError.classList.remove("hidden");
  }

  function openMoveModal(nodeId) {
    if (state.unauthorized) return;
    var lib = currentLibrary();
    if (!lib) return;
    if (!state.editingToc) state.tocDraft = cloneToc(lib.toc);
    var node = findTocNode(state.tocDraft, nodeId);
    if (!node || node.type !== "doc") return;
    var path = findTocPath(state.tocDraft, nodeId);
    var currentParentId = path && path.parentGroup ? path.parentGroup.id : "";
    state.moveModalNodeId = nodeId;
    els.moveGroupSelect.textContent = "";
    var rootOpt = document.createElement("option");
    rootOpt.value = "";
    rootOpt.textContent = "顶层目录（移出分组）";
    els.moveGroupSelect.appendChild(rootOpt);
    var options = [];
    collectGroupOptions(state.tocDraft || [], 0, options);
    options.filter(function (opt) { return typeof opt.depth !== "number" || opt.depth <= 2; })
      .forEach(function (opt) {
        var el = document.createElement("option");
        el.value = opt.id;
        el.textContent = opt.label;
        els.moveGroupSelect.appendChild(el);
      });
    els.moveGroupSelect.value = currentParentId;
    var item = null;
    for (var i = 0; i < state.list.length; i++) {
      if (state.list[i].slug === node.slug) { item = state.list[i]; break; }
    }
    var title = item ? (item.title || node.slug) : node.slug;
    if (els.moveModalHint) {
      els.moveModalHint.textContent = "选择目标分组：文档「" + title + "」会移动到该分组末尾；选择顶层目录表示移出分组。";
    }
    setMoveModalError("");
    els.moveModal.classList.remove("hidden");
    setTimeout(function () { els.moveGroupSelect.focus(); }, 30);
  }

  function closeMoveModal() {
    els.moveModal.classList.add("hidden");
    state.moveModalNodeId = "";
    setMoveModalError("");
  }

  function moveTocNodeToGroup(nodeId, groupId) {
    if (!state.tocDraft) return false;
    var path = findTocPath(state.tocDraft, nodeId);
    if (!path) return false;
    var node = path.node;
    if (node.type === "group" && groupId && nodeContainsId(node, groupId)) {
      return false;
    }
    var backup = cloneToc(state.tocDraft);
    path.list.splice(path.index, 1);
    if (groupId) {
      var target = findTocNode(state.tocDraft, groupId);
      if (!target || target.type !== "group") {
        state.tocDraft = backup;
        return false;
      }
      target.children = target.children || [];
      target.children.push(node);
    } else {
      state.tocDraft.push(node);
    }
    if (tocDepthInvalid(state.tocDraft)) {
      state.tocDraft = backup;
      return false;
    }
    persistTocDraft();
    return true;
  }

  function saveMoveModal() {
    if (!state.tocDraft || !state.moveModalNodeId) return;
    var nodeId = state.moveModalNodeId;
    var targetGroupId = els.moveGroupSelect ? els.moveGroupSelect.value : "";
    var path = findTocPath(state.tocDraft, nodeId);
    if (!path) {
      setMoveModalError("文档不存在，请刷新后重试");
      return;
    }
    var currentParentId = path.parentGroup ? path.parentGroup.id : "";
    if (currentParentId === targetGroupId) {
      closeMoveModal();
      showNotice("文档已经在目标分组中。");
      return;
    }
    if (!moveTocNodeToGroup(nodeId, targetGroupId)) {
      setMoveModalError("无法移动到该分组（目录最多支持 4 层）");
      return;
    }
    closeMoveModal();
    showNotice("已移动到目标分组。");
  }

  function nodeContainsId(node, id) {
    if (!node || node.type !== "group") return false;
    var children = node.children || [];
    for (var i = 0; i < children.length; i++) {
      if (children[i].id === id || nodeContainsId(children[i], id)) return true;
    }
    return false;
  }

  function clearTocDropClasses() {
    var items = els.list.querySelectorAll(".toc-manage-row, .toc-root-drop");
    for (var i = 0; i < items.length; i++) {
      items[i].classList.remove("drop-before", "drop-after", "drop-inside");
    }
  }

  function dropTocNode(draggedId, targetId, position) {
    if (!state.tocDraft || !draggedId || !targetId || draggedId === targetId) return;
    var dragged = findTocNode(state.tocDraft, draggedId);
    var target = findTocNode(state.tocDraft, targetId);
    if (!dragged || !target) return;
    if (dragged.type === "group" && nodeContainsId(dragged, targetId)) {
      showNotice("不能移动到自己的子分组中");
      return;
    }
    if (position === "inside" && target.type !== "group") {
      showNotice("只能移入分组");
      return;
    }
    var backup = cloneToc(state.tocDraft);
    var sourcePath = findTocPath(state.tocDraft, draggedId);
    if (!sourcePath) return;
    sourcePath.list.splice(sourcePath.index, 1);
    var targetPath = findTocPath(state.tocDraft, targetId);
    if (!targetPath) {
      state.tocDraft = backup;
      renderTree();
      return;
    }
    if (position === "inside") {
      targetPath.node.children = targetPath.node.children || [];
      targetPath.node.children.push(dragged);
    } else {
      var insertIndex = targetPath.index + (position === "after" ? 1 : 0);
      targetPath.list.splice(insertIndex, 0, dragged);
    }
    if (tocDepthInvalid(state.tocDraft)) {
      state.tocDraft = backup;
      showNotice("目录最多支持 4 层");
      renderTree();
      return;
    }
    persistTocDraft();
  }

  function dropTocToRootEnd(draggedId) {
    if (!state.tocDraft || !draggedId) return;
    var path = findTocPath(state.tocDraft, draggedId);
    if (!path) return;
    var node = path.list.splice(path.index, 1)[0];
    state.tocDraft.push(node);
    persistTocDraft();
  }

  function onTocDragStart(event) {
    if (!state.editingToc) return;
    var row = event.target && event.target.closest ? event.target.closest(".toc-manage-row") : null;
    if (!row) return;
    var id = row.getAttribute("data-node-id") || "";
    if (!id || !findTocNode(state.tocDraft || [], id)) return;
    state.dragNodeId = id;
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = "move";
      try { event.dataTransfer.setData("text/plain", id); } catch (e) {}
    }
    setTimeout(function () {
      if (row.parentNode) row.classList.add("dragging");
    }, 0);
  }

  function onTocDragOver(event) {
    if (!state.editingToc || !state.dragNodeId) return;
    var el = event.target && event.target.closest ? event.target.closest(".toc-manage-row, .toc-root-drop") : null;
    if (!el) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
    clearTocDropClasses();
    if (el.classList.contains("toc-root-drop")) {
      el.classList.add("drop-inside");
      return;
    }
    var targetId = el.getAttribute("data-node-id") || "";
    if (!targetId || targetId === state.dragNodeId) return;
    var dragged = findTocNode(state.tocDraft || [], state.dragNodeId);
    if (dragged && dragged.type === "group" && nodeContainsId(dragged, targetId)) return;
    var target = findTocNode(state.tocDraft || [], targetId);
    if (!target) return;
    var rect = el.getBoundingClientRect();
    var ratio = rect.height > 0 ? (event.clientY - rect.top) / rect.height : 0.5;
    var position;
    if (target.type === "group") {
      if (ratio < 0.25) position = "before";
      else if (ratio > 0.75) position = "after";
      else position = "inside";
    } else {
      position = ratio < 0.5 ? "before" : "after";
    }
    el.classList.add(position === "inside" ? "drop-inside" : position === "before" ? "drop-before" : "drop-after");
  }

  function onTocDrop(event) {
    if (!state.editingToc || !state.dragNodeId) return;
    var el = event.target && event.target.closest ? event.target.closest(".toc-manage-row, .toc-root-drop") : null;
    if (!el) return;
    event.preventDefault();
    var draggedId = state.dragNodeId;
    if (el.classList.contains("toc-root-drop")) {
      dropTocToRootEnd(draggedId);
    } else {
      var targetId = el.getAttribute("data-node-id") || "";
      var position = el.classList.contains("drop-inside") ? "inside" : el.classList.contains("drop-before") ? "before" : el.classList.contains("drop-after") ? "after" : "";
      if (targetId && position) dropTocNode(draggedId, targetId, position);
    }
    state.dragNodeId = "";
    clearTocDropClasses();
  }

  function onTocDragEnd() {
    state.dragNodeId = "";
    clearTocDropClasses();
    var rows = els.list.querySelectorAll(".dragging");
    for (var i = 0; i < rows.length; i++) rows[i].classList.remove("dragging");
  }

  function showBanModal(customText) {
    var reason = state.ban ? (state.ban.reason || "未填写原因") : "";
    els.banModalReason.textContent = customText || reason;
    els.banModal.classList.remove("hidden");
  }

  function closeBanModal() {
    els.banModal.classList.add("hidden");
  }

  function renderBanState() {
    if (state.ban) {
      els.banBanner.classList.remove("hidden");
      els.banBannerReason.textContent = state.ban.reason || "未填写原因";
    } else {
      els.banBanner.classList.add("hidden");
    }
  }

  function renderTakedownState() {
    var takedown = state.current && state.current.takedown;
    if (takedown && !takedown.acknowledgedAt) {
      els.takedownBanner.classList.remove("hidden");
      els.takedownReason.textContent = takedown.reason || "未填写原因";
    } else {
      els.takedownBanner.classList.add("hidden");
    }
  }

  function acknowledgeTakedown() {
    if (!state.current || state.unauthorized) return;
    var slug = state.current.slug;
    els.takedownAckBtn.disabled = true;
    els.takedownAckBtn.textContent = "提交中…";
    api("/api/tutorial/takedown/ack", { method: "POST", body: { slug: slug } })
      .then(function (data) {
        if (!state.current || state.current.slug !== slug) return;
        state.current.takedown = data.tutorial.takedown || state.current.takedown;
        updateListFromTutorial(data.tutorial);
        renderTakedownState();
        showNotice("已确认下架原因，现在可以重新发布文章了。");
      })
      .catch(function (err) {
        if (err && err.unauthorized) return;
        showNotice("确认失败：" + ((err && err.message) || "请重试"));
      })
      .then(function () {
        els.takedownAckBtn.disabled = false;
        els.takedownAckBtn.textContent = "我已阅读并确认";
      });
  }

  function loadLibraries() {
    return api("/api/tutorial/libraries").then(function (data) {
      state.libraries = data.libraries || [];
      if (!findLibrary(state.currentLibraryId)) {
        if (state.current && findLibrary(state.current.library)) {
          state.currentLibraryId = state.current.library;
        } else {
          state.currentLibraryId = state.libraries.length ? state.libraries[0].id : "";
        }
      }
      syncCurrentLibrary();
      renderLibrarySelect();
      renderDocLibrarySelect();
      renderTree();
    });
  }

  function refreshWorkspaceData() {
    return Promise.all([
      api("/api/tutorial/list"),
      api("/api/tutorial/libraries")
    ]).then(function (results) {
      var listData = results[0];
      var libData = results[1];
      state.list = listData.tutorials || [];
      state.ban = listData.banned || null;
      renderBanState();
      state.libraries = libData.libraries || [];
      if (!findLibrary(state.currentLibraryId)) {
        if (state.current && findLibrary(state.current.library)) {
          state.currentLibraryId = state.current.library;
        } else {
          state.currentLibraryId = state.libraries.length ? state.libraries[0].id : "";
        }
      }
      state.editingToc = false;
      renderTocEditButton();
      syncCurrentLibrary();
      renderLibrarySelect();
      renderDocLibrarySelect();
      renderTree();
    });
  }

  function docExists(slug) {
    for (var i = 0; i < state.list.length; i++) {
      if (state.list[i].slug === slug) return state.list[i];
    }
    return null;
  }

  function showCurrentLibraryEmpty() {
    var lib = currentLibrary();
    state.current = null;
    state.dirty = false;
    renderDocLibrarySelect();
    renderTree();
    if (!lib) {
      showEmpty("还没有知识库", "点击下方按钮创建一个知识库，然后开始写文档。", null, false, true);
    } else {
      showEmpty(
        "这个知识库还没有文档",
        "点击下方按钮新建第一篇文档，或先创建分组整理目录。",
        null,
        true,
        false
      );
    }
  }

  function selectLibrary(id) {
    if (!findLibrary(id)) return;
    var finish = function () {
      state.currentLibraryId = id;
      state.editingToc = false;
      renderTocEditButton();
      syncCurrentLibrary();
      renderLibrarySelect();
      renderTree();
      var lib = currentLibrary();
      if (state.current && state.current.library === id) {
        renderDocLibrarySelect();
        return;
      }
      state.current = null;
      state.dirty = false;
      var first = lib ? flattenTocDocs(lib.toc)[0] : null;
      if (first && docExists(first.slug)) {
        return openArticle(first.slug);
      }
      showCurrentLibraryEmpty();
    };
    if (state.current && state.dirty) void saveNow(false).then(finish);
    else finish();
  }

  function moveCurrentDocToLibrary() {
    if (!state.current || state.unauthorized) return;
    var targetId = els.docLibrarySelect.value;
    if (!targetId || !findLibrary(targetId) || targetId === state.current.library) return;
    var slug = state.current.slug;
    var before = state.dirty ? saveNow(false) : Promise.resolve();
    before.then(function () {
      return api("/api/tutorial/libraries/move-doc", {
        method: "POST",
        body: { slug: slug, libraryId: targetId }
      });
    }).then(function (data) {
      if (state.current && state.current.slug === slug) {
        state.current.library = data.tutorial.library || targetId;
        state.current.updated = data.tutorial.updated || state.current.updated;
      }
      state.currentLibraryId = targetId;
      return refreshWorkspaceData();
    }).then(function () {
      renderDocLibrarySelect();
      showNotice("已移动到新的知识库。");
    }).catch(function (err) {
      if (err && err.unauthorized) return;
      alert("移动失败：" + ((err && err.message) || err));
      renderDocLibrarySelect();
    });
  }

  function metaOf(tutorial) {
    return {
      slug: tutorial.slug,
      title: tutorial.title,
      author: tutorial.author,
      authorName: tutorial.authorName || tutorial.author || DISPLAY_NAME,
      tags: tutorial.tags || [],
      published: !!tutorial.published,
      origin: tutorial.origin === "reprint" ? "reprint" : "original",
      source: tutorial.source || "",
      library: tutorial.library || "",
      takedown: tutorial.takedown || null,
      created: tutorial.created,
      updated: tutorial.updated
    };
  }

  function updateListFromTutorial(tutorial) {
    var meta = metaOf(tutorial);
    var found = false;
    for (var i = 0; i < state.list.length; i++) {
      if (state.list[i].slug === meta.slug) { state.list[i] = meta; found = true; break; }
    }
    if (!found) state.list.push(meta);
    renderList();
  }

  function updatePublishUi() {
    var published = !!(state.current && state.current.published);
    els.publishBtn.textContent = published ? "取消发布" : "发布";
    els.publishBtn.className = "btn" + (published ? "" : " primary");
    if (published && state.current) {
      els.publicLink.href = "/tutorials/" + encodeURIComponent(state.current.slug);
      els.publicLink.classList.remove("hidden");
      els.declareBtn.classList.remove("hidden");
    } else {
      els.publicLink.classList.add("hidden");
      els.declareBtn.classList.add("hidden");
    }
  }

  function scheduleSave() {
    if (state.debounceTimer) clearTimeout(state.debounceTimer);
    state.debounceTimer = setTimeout(function () {
      state.debounceTimer = null;
      void saveNow(false);
    }, 2500);
  }

  function onInput() {
    if (!state.current || state.unauthorized || state.settingValue) return;
    state.dirty = true;
    persistDraft();
    setStatus("dirty", "未保存");
    for (var i = 0; i < state.list.length; i++) {
      if (state.list[i].slug === state.current.slug) {
        state.list[i].title = els.title.value.trim() || state.current.slug;
        break;
      }
    }
    var active = els.list.querySelector(".article-item.active .item-title");
    if (active) active.textContent = els.title.value.trim() || state.current.slug;
    updateStats();
    scheduleSave();
  }

  function saveNow(force) {
    if (!state.current || state.unauthorized) return Promise.resolve();
    if (state.saving) { state.saveAgain = true; return state.savePromise || Promise.resolve(); }
    if (!state.dirty && !force) return Promise.resolve();

    var snapshot = collect();
    var snapshotKey = JSON.stringify(snapshot);
    state.saving = true;
    state.saveAgain = false;
    setStatus("saving", "保存中…");

    var promise = api("/api/tutorial/save", { method: "POST", body: snapshot }).then(function (data) {
      var tutorial = data.tutorial;
      if (!state.current || state.current.slug !== snapshot.slug) return;
      state.current.created = tutorial.created;
      state.current.updated = tutorial.updated;
      state.current.title = tutorial.title;
      state.current.tags = tutorial.tags || [];
      state.current.authorName = tutorial.authorName || state.current.authorName;
      state.current.origin = tutorial.origin === "reprint" ? "reprint" : "original";
      state.current.source = tutorial.source || "";
      state.current.library = tutorial.library || state.current.library;
      state.current.takedown = tutorial.takedown || null;
      var nowKey = JSON.stringify(collect());
      state.dirty = nowKey !== snapshotKey;
      updateListFromTutorial(tutorial);
      if (!state.dirty) {
        clearDraft(snapshot.slug);
        setStatus("saved", "已保存 " + formatClock(new Date()));
      } else {
        setStatus("dirty", "未保存");
        persistDraft();
        scheduleSave();
      }
    }).catch(function (err) {
      if (err && err.unauthorized) return;
      setStatus("error", "保存失败");
      if (err && err.message) showNotice(err.message);
      if (err && err.code === "banned") {
        state.ban = state.ban || { reason: err.message };
        renderBanState();
      }
      console.error("教程保存失败", err);
    }).then(function () {
      state.saving = false;
      state.savePromise = null;
      if (state.saveAgain && state.current) {
        state.saveAgain = false;
        void saveNow(false);
      }
    });
    state.savePromise = promise;
    return promise;
  }

  function applyCurrent(tutorial, restored) {
    state.current = {
      slug: tutorial.slug,
      title: tutorial.title,
      author: tutorial.author,
      authorName: tutorial.authorName || tutorial.author,
      tags: tutorial.tags || [],
      published: !!tutorial.published,
      origin: tutorial.origin === "reprint" ? "reprint" : "original",
      source: tutorial.source || "",
      library: tutorial.library || "",
      takedown: tutorial.takedown || null,
      created: tutorial.created,
      updated: tutorial.updated
    };
    state.uploadExtra.slug = tutorial.slug;
    state.dirty = !!restored;
    if (state.current.library && findLibrary(state.current.library)) {
      state.currentLibraryId = state.current.library;
    }
    state.editingToc = false;
    renderTocEditButton();
    syncCurrentLibrary();
    renderLibrarySelect();
    renderDocLibrarySelect();
    els.title.value = tutorial.title || "";
    els.tags.value = (tutorial.tags || []).join(", ");
    els.slugLabel.textContent = "/tutorials/" + tutorial.slug;
    setEditorBody(tutorial.body || "");
    updatePublishUi();
    renderTakedownState();
    updateStats();
    if (restored) {
      setStatus("dirty", "未保存");
      showNotice("已恢复上次未保存的本地草稿，正在同步到服务器…");
      scheduleSave();
    } else {
      setStatus("saved", "已保存");
      showNotice("");
    }
    renderList();
    showWorkspace();
    try {
      if (window.history && window.history.replaceState) {
        window.history.replaceState(null, "", "#" + encodeURIComponent(tutorial.slug));
      }
    } catch (e) {}
  }

  function openArticle(slug, preloaded) {
    if (!slug) return Promise.resolve();
    if (!preloaded && state.current && state.current.slug === slug) {
      return Promise.resolve();
    }
    var before = Promise.resolve();
    if (state.current && state.dirty && state.current.slug !== slug) before = saveNow(false);

    var load = preloaded
      ? Promise.resolve({ tutorial: preloaded })
      : api("/api/tutorial/get?slug=" + encodeURIComponent(slug));

    return before.then(function () { return load; }).then(function (data) {
      var tutorial = data.tutorial;
      var draft = readDraft(tutorial.slug);
      var restored = false;
      var probe = {
        slug: tutorial.slug,
        title: tutorial.title || "",
        tags: tutorial.tags || [],
        body: tutorial.body || ""
      };
      if (draft) {
        var sameTitle = (draft.title || "") === probe.title;
        var sameBody = (draft.body || "") === probe.body;
        var sameTags = JSON.stringify(draft.tags || []) === JSON.stringify(probe.tags);
        if (sameTitle && sameBody && sameTags) {
          clearDraft(tutorial.slug);
        } else {
          restored = true;
          tutorial.title = draft.title || tutorial.title || "";
          tutorial.tags = draft.tags || tutorial.tags || [];
          tutorial.body = draft.body || "";
        }
      }
      applyCurrent(tutorial, restored);
    }).catch(function (err) {
      if (!err || !err.unauthorized) {
        showEmpty("打开失败", (err && err.message) || "请刷新页面重试");
      }
    });
  }

  function createNew() {
    if (state.unauthorized) return;
    closeSidebar();
    if (!currentLibrary()) {
      openKbModal("create");
      return;
    }
    els.newBtn.disabled = true;
    els.emptyNewBtn.disabled = true;
    var before = state.current && state.dirty ? saveNow(false) : Promise.resolve();
    before.then(function () {
      return api("/api/tutorial/create", {
        method: "POST",
        body: {
          title: "未命名教程",
          tags: [],
          body: "",
          library: state.currentLibraryId
        }
      });
    }).then(function (data) {
      var tutorial = data.tutorial;
      updateListFromTutorial(tutorial);
      state.currentLibraryId = tutorial.library || state.currentLibraryId;
      return loadLibraries().then(function () {
        return openArticle(tutorial.slug, tutorial);
      });
    }).then(function () {
      els.title.focus();
      if (els.title.select) els.title.select();
    }).catch(function (err) {
      if (!err || !err.unauthorized) {
        alert("创建失败：" + ((err && err.message) || err));
      }
    }).then(function () {
      els.newBtn.disabled = false;
      els.emptyNewBtn.disabled = false;
    });
  }

  function isValidSourceUrl(value) {
    var text = String(value || "").trim();
    if (!text || text.length > 2000) return false;
    if (!/^https?:\\/\\//i.test(text)) return false;
    try {
      var url = new URL(text);
      return (url.protocol === "http:" || url.protocol === "https:") && !!url.hostname;
    } catch (e) {
      return false;
    }
  }

  function setPublishError(text) {
    if (!text) {
      els.publishModalError.textContent = "";
      els.publishModalError.classList.add("hidden");
      return;
    }
    els.publishModalError.textContent = text;
    els.publishModalError.classList.remove("hidden");
  }

  function syncPublishOriginFields() {
    var reprint = els.publishReprint.checked;
    els.reprintFields.classList.toggle("hidden", !reprint);
    els.publishAgreement.disabled = reprint;
    if (reprint) els.publishAgreement.checked = false;
    els.publishAgreementRow.classList.toggle("disabled", reprint);
  }

  function openPublishModal(mode) {
    if (!state.current || state.unauthorized) return;
    state.publishMode = mode;
    var declare = mode === "declare";
    els.publishModalTitle.textContent = declare ? "发布声明" : "发布设置";
    els.publishModalConfirm.textContent = declare ? "保存声明" : "确认发布";
    els.publishReprint.checked = state.current.origin === "reprint";
    els.publishSource.value = state.current.source || "";
    els.publishAgreement.checked = false;
    setPublishError("");
    syncPublishOriginFields();
    els.publishModal.classList.remove("hidden");
    setTimeout(function () {
      if (els.publishReprint.checked) els.publishSource.focus();
      else els.publishAgreement.focus();
    }, 30);
  }

  function closePublishModal() {
    els.publishModal.classList.add("hidden");
    setPublishError("");
  }

  function confirmPublish() {
    if (!state.current || state.unauthorized) return;
    var reprint = els.publishReprint.checked;
    var source = els.publishSource.value.trim();
    if (reprint) {
      if (!isValidSourceUrl(source)) {
        setPublishError("请填写以 http:// 或 https:// 开头的转载来源地址");
        els.publishSource.focus();
        return;
      }
    } else if (!els.publishAgreement.checked) {
      setPublishError("请先勾选原创声明并同意《授权协议》");
      els.publishAgreement.focus();
      return;
    }
    setPublishError("");
    var wasPublished = !!state.current.published;
    var slug = state.current.slug;
    var payload = {
      slug: slug,
      published: true,
      origin: reprint ? "reprint" : "original",
      source: reprint ? source : "",
      agreement: reprint ? false : true
    };
    if (state.debounceTimer) { clearTimeout(state.debounceTimer); state.debounceTimer = null; }
    els.publishModalConfirm.disabled = true;
    els.publishModalCancel.disabled = true;
    els.publishModalConfirm.textContent = "提交中…";
    var before = state.dirty ? saveNow(false) : Promise.resolve();
    before.then(function () {
      if (state.dirty) throw new Error("当前内容尚未保存成功，请稍后再试");
      return api("/api/tutorial/publish", { method: "POST", body: payload });
    }).then(function (data) {
      if (!state.current || state.current.slug !== slug) return;
      state.current.published = !!data.tutorial.published;
      state.current.origin = data.tutorial.origin === "reprint" ? "reprint" : "original";
      state.current.source = data.tutorial.source || "";
      state.current.library = data.tutorial.library || state.current.library;
      state.current.takedown = data.tutorial.takedown || state.current.takedown;
      state.current.updated = data.tutorial.updated;
      updateListFromTutorial(data.tutorial);
      updatePublishUi();
      renderTakedownState();
      setStatus("saved", "已保存 " + formatClock(new Date()));
      closePublishModal();
      showNotice(wasPublished ? "发布声明已更新。" : "已发布，公开页现在可以访问了。");
    }).catch(function (err) {
      if (err && err.unauthorized) {
        closePublishModal();
        return;
      }
      if (err && err.code === "banned") {
        closePublishModal();
        state.ban = state.ban || { reason: err.message || "未填写原因" };
        renderBanState();
        showBanModal(err.message);
        return;
      }
      setPublishError((err && err.message) || "发布失败，请稍后重试");
    }).then(function () {
      els.publishModalConfirm.disabled = false;
      els.publishModalCancel.disabled = false;
      if (!els.publishModal.classList.contains("hidden")) {
        els.publishModalConfirm.textContent = state.publishMode === "declare" ? "保存声明" : "确认发布";
      }
    });
  }

  function ensureCanRequestPublish() {
    if (!state.current || state.unauthorized) return false;
    if (state.ban) {
      showBanModal();
      return false;
    }
    if (state.current.takedown && !state.current.takedown.acknowledgedAt) {
      showNotice("文章已被管理员下架，请先阅读并确认下架原因后再重新发布。");
      if (els.takedownBanner.scrollIntoView) {
        els.takedownBanner.scrollIntoView({ behavior: "smooth", block: "center" });
      }
      return false;
    }
    return true;
  }

  function openDeclareModal() {
    if (!ensureCanRequestPublish()) return;
    openPublishModal("declare");
  }

  function togglePublish() {
    if (!state.current || state.unauthorized) return;
    if (!state.current.published) {
      if (!ensureCanRequestPublish()) return;
      var title = els.title.value.trim();
      var body = getBody();
      if (!title || title === "未命名教程") {
        showNotice("请先修改默认标题「未命名教程」再发布");
        els.title.focus();
        if (els.title.select) els.title.select();
        return;
      }
      if (!body || !body.trim()) {
        showNotice("正文还是空的，请先写点内容再发布");
        return;
      }
      openPublishModal("publish");
      return;
    }
    var before = state.dirty ? saveNow(false) : Promise.resolve();
    var unpublishSlug = state.current.slug;
    els.publishBtn.disabled = true;
    before.then(function () {
      if (state.dirty) throw new Error("当前内容尚未保存成功，请稍后再试");
      return api("/api/tutorial/publish", {
        method: "POST",
        body: { slug: unpublishSlug, published: false }
      });
    }).then(function (data) {
      if (!state.current || state.current.slug !== unpublishSlug) return;
      state.current.published = !!data.tutorial.published;
      state.current.updated = data.tutorial.updated;
      updateListFromTutorial(data.tutorial);
      updatePublishUi();
      setStatus("saved", "已保存 " + formatClock(new Date()));
      showNotice("已取消发布，公开页不再展示。");
    }).catch(function (err) {
      if (err && err.unauthorized) return;
      alert("发布状态更新失败：" + ((err && err.message) || err));
    }).then(function () {
      els.publishBtn.disabled = false;
    });
  }

  function deleteCurrent() {
    if (!state.current || state.unauthorized) return;
    if (state.debounceTimer) { clearTimeout(state.debounceTimer); state.debounceTimer = null; }
    var slug = state.current.slug;
    var title = els.title.value.trim() || state.current.title || slug;
    if (!window.confirm("确定删除《" + title + "》吗？\\n删除后会移入个人回收站，5 天内可以恢复，超过 5 天将永久删除。")) return;
    els.deleteBtn.disabled = true;
    var before = state.saving && state.savePromise ? state.savePromise : Promise.resolve();
    before.then(function () {
      return api("/api/tutorial/delete", { method: "POST", body: { slug: slug } });
    }).then(function () {
      state.list = state.list.filter(function (item) { return item.slug !== slug; });
      clearDraft(slug);
      state.current = null;
      state.dirty = false;
      state.editingToc = false;
      renderTocEditButton();
      return loadLibraries().then(function () {
        var lib = currentLibrary();
        var first = lib ? flattenTocDocs(lib.toc)[0] : null;
        if (first && docExists(first.slug)) {
          return openArticle(first.slug).then(function () {
            showNotice("已删除《" + title + "》，5 天内可在个人回收站恢复。");
          });
        }
        showCurrentLibraryEmpty();
        showNotice("已删除《" + title + "》，5 天内可在个人回收站恢复。");
      });
    }).catch(function (err) {
      if (!err || !err.unauthorized) {
        alert("删除失败：" + ((err && err.message) || err));
      }
    }).then(function () {
      els.deleteBtn.disabled = false;
    });
  }

  function copyPublicLink() {
    if (!state.current) return;
    var url = window.location.origin + "/tutorials/" + encodeURIComponent(state.current.slug);
    function done() { showNotice("已复制链接：" + url); }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(url).then(done).catch(function () { fallbackCopy(url, done); });
    } else {
      fallbackCopy(url, done);
    }
  }

  function fallbackCopy(text, done) {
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
    } catch (e) {
      showNotice("复制失败，请手动复制：" + text);
    }
  }

  function compressImageFile(file) {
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
          var maxSide = 1920;
          var longSide = Math.max(image.width, image.height);
          var scale = Math.min(1, maxSide / longSide);
          if (scale >= 1 && file.size <= 350 * 1024) {
            cleanup();
            resolve(file);
            return;
          }
          var canvas = document.createElement("canvas");
          canvas.width = Math.max(1, Math.round(image.width * scale));
          canvas.height = Math.max(1, Math.round(image.height * scale));
          var ctx = canvas.getContext("2d");
          if (!ctx || !canvas.toBlob) {
            cleanup();
            resolve(file);
            return;
          }
          if ((file.type || "").toLowerCase() === "image/jpeg") {
            ctx.fillStyle = "#ffffff";
            ctx.fillRect(0, 0, canvas.width, canvas.height);
          }
          ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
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
            var base = String(file.name || "image").replace(/\\.[^.]+$/, "");
            try {
              resolve(new File([blob], base + ext, { type: type }));
            } catch (e) {
              resolve(file);
            }
          }, "image/webp", 0.82);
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

  function prepareUploadFiles(files) {
    var list = Array.prototype.slice.call(files || []);
    return Promise.all(list.map(function (file) {
      return compressImageFile(file).catch(function () { return file; });
    })).then(function (result) { return result; });
  }

  function uploadFormat(files, responseText) {
    try {
      var res = JSON.parse(responseText);
      if (res && res.data && res.data.succMap) return responseText;
      if (res && res.ok && res.url) {
        var map = {};
        var name = res.filename || (files && files[0] && files[0].name) || "image.png";
        map[name] = res.url;
        return JSON.stringify({ msg: "", code: 0, data: { errFiles: [], succMap: map } });
      }
      var msg = (res && (res.error || res.msg)) || "图片上传失败";
      showNotice("图片上传失败：" + msg);
      return JSON.stringify({ msg: msg, code: 1, data: { errFiles: (files || []).map(function (f) { return f.name; }), succMap: {} } });
    } catch (e) {
      showNotice("图片上传失败：服务器返回无法解析");
      return JSON.stringify({ msg: "上传失败", code: 1, data: { errFiles: (files || []).map(function (f) { return f.name; }), succMap: {} } });
    }
  }

  function uploadError(responseText) {
    var msg = "图片上传失败";
    try {
      var res = JSON.parse(responseText);
      msg = res.error || res.msg || msg;
    } catch (e) {}
    showNotice("图片上传失败：" + msg);
  }

  function syncToolbarTitles() {
    var nodes = document.querySelectorAll(".vditor-toolbar [data-type]");
    for (var i = 0; i < nodes.length; i++) {
      var node = nodes[i];
      var label = node.getAttribute("aria-label") || node.getAttribute("data-type") || "";
      if (label) node.setAttribute("title", label);
    }
  }

  function configureEditModeMenu() {
    var buttons = document.querySelectorAll('.vditor-hint button[data-mode="ir"]');
    for (var i = 0; i < buttons.length; i++) {
      if (buttons[i].parentNode) buttons[i].parentNode.removeChild(buttons[i]);
    }
  }

  function loadVditor() {
    if (window.Vditor) { initVditor(); return; }
    var script = document.createElement("script");
    script.src = VEDITOR_BASE + "/dist/index.min.js";
    script.integrity = VEDITOR_JS_SRI;
    script.crossOrigin = "anonymous";
    script.async = true;
    script.onload = function () { initVditor(); };
    script.onerror = function () { /* 保持 textarea 回退 */ };
    document.head.appendChild(script);
  }

  function ensureVditorLoaded() {
    if (state.vditorLoadStarted) {
      if (window.Vditor) initVditor();
      return;
    }
    state.vditorLoadStarted = true;
    loadVditor();
  }

  function initVditor() {
    if (state.vditor || !window.Vditor) return;
    var host = els.vditorHost;
    var initial = els.fallback.value;
    host.classList.remove("hidden");
    els.fallback.classList.add("hidden");
    try {
      var instance = new window.Vditor("vditor", {
        width: "100%",
        height: "100%",
        mode: "wysiwyg",
        value: initial,
        cdn: VEDITOR_BASE,
        cache: { enable: false },
        counter: { enable: false },
        preview: { delay: 200 },
        // 显式工具栏：去掉默认「更多」菜单（其中的主题预览会破坏当前排版）
        toolbar: [
          "emoji", "headings", "bold", "italic", "strike", "link", "|",
          "list", "ordered-list", "check", "outdent", "indent", "|",
          "quote", "line", "code", "inline-code", "insert-before", "insert-after", "|",
          "upload", "record", "table", "|",
          "undo", "redo", "|", "fullscreen", "edit-mode"
        ],
        toolbarConfig: { pin: true },
        upload: {
          url: "/api/tutorial/assets",
          extraData: state.uploadExtra,
          fieldName: "file",
          accept: IMAGE_ACCEPT,
          multiple: true,
          max: MAX_IMAGE_SIZE,
          file: prepareUploadFiles,
          filename: function (name) { return name; },
          format: uploadFormat,
          error: uploadError
        },
        input: function () { onInput(); },
        after: function () {
          updateStats();
          syncToolbarTitles();
          configureEditModeMenu();
          setTimeout(function () {
            syncToolbarTitles();
            configureEditModeMenu();
          }, 100);
        }
      });
      state.vditor = instance;
    } catch (err) {
      console.warn("Vditor 初始化失败，使用纯文本编辑器", err);
      host.classList.add("hidden");
      els.fallback.classList.remove("hidden");
      state.vditor = null;
    }
  }

  function beaconSave() {
    if (!state.current || !state.dirty || state.unauthorized) return;
    try {
      var data = collect();
      var payload = JSON.stringify({
        slug: data.slug,
        title: data.title,
        tags: data.tags,
        body: data.body
      });
      var blob = new Blob([payload], { type: "application/json" });
      if (navigator.sendBeacon) {
        navigator.sendBeacon("/api/tutorial/save", blob);
      }
    } catch (e) { /* 忽略 */ }
  }

  function toggleTocEditing() {
    if (!currentLibrary()) return;
    state.editingToc = !state.editingToc;
    state.dragNodeId = "";
    clearTocDropClasses();
    if (state.editingToc) {
      state.tocDraft = cloneToc(currentLibrary().toc);
      els.listSearch.value = "";
      state.listSearch = "";
      showNotice("整理目录：可拖动排序，或使用 ↑ ↓ → ← 与「移」按钮选择目标分组。");
    } else {
      if (state.tocDirty) flushTocSave();
      syncCurrentLibrary();
    }
    renderTocEditButton();
    renderTree();
  }

  function closeTopModal() {
    if (!els.banModal.classList.contains("hidden")) { closeBanModal(); return true; }
    if (!els.kbModal.classList.contains("hidden")) { closeKbModal(); return true; }
    if (!els.groupModal.classList.contains("hidden")) { closeGroupModal(); return true; }
    if (!els.moveModal.classList.contains("hidden")) { closeMoveModal(); return true; }
    if (!els.publishModal.classList.contains("hidden")) { closePublishModal(); return true; }
    return false;
  }

  renderBanState();
  renderTocEditButton();
  if (els.vditorHost) {
    els.vditorHost.addEventListener("paste", handleMarkdownPaste, true);
  }
  els.title.addEventListener("input", onInput);
  els.tags.addEventListener("input", onInput);
  els.fallback.addEventListener("input", onInput);
  els.newBtn.addEventListener("click", createNew);
  els.emptyNewBtn.addEventListener("click", createNew);
  els.emptyKbBtn.addEventListener("click", function () { openKbModal("create"); });
  if (els.sidebarToggle) els.sidebarToggle.addEventListener("click", toggleSidebar);
  if (els.sidebarBackdrop) els.sidebarBackdrop.addEventListener("click", closeSidebar);
  els.deleteBtn.addEventListener("click", deleteCurrent);
  els.publishBtn.addEventListener("click", togglePublish);
  els.declareBtn.addEventListener("click", openDeclareModal);
  els.takedownAckBtn.addEventListener("click", acknowledgeTakedown);
  els.kbSelect.addEventListener("change", function () {
    selectLibrary(els.kbSelect.value);
  });
  els.kbNewBtn.addEventListener("click", function () { openKbModal("create"); });
  els.kbSettingsBtn.addEventListener("click", function () { openKbModal("edit"); });
  els.newGroupBtn.addEventListener("click", function () { openGroupModal("create"); });
  els.tocEditBtn.addEventListener("click", toggleTocEditing);
  els.docLibrarySelect.addEventListener("change", moveCurrentDocToLibrary);
  els.kbModalCancel.addEventListener("click", closeKbModal);
  els.kbModalBackdrop.addEventListener("click", closeKbModal);
  els.kbModalSave.addEventListener("click", saveKbModal);
  els.kbModalDelete.addEventListener("click", deleteCurrentLibrary);
  els.groupModalCancel.addEventListener("click", closeGroupModal);
  els.groupModalBackdrop.addEventListener("click", closeGroupModal);
  els.groupModalSave.addEventListener("click", saveGroupModal);
  els.moveModalCancel.addEventListener("click", closeMoveModal);
  els.moveModalBackdrop.addEventListener("click", closeMoveModal);
  els.moveModalSave.addEventListener("click", saveMoveModal);
  els.publishModalCancel.addEventListener("click", closePublishModal);
  els.publishModalBackdrop.addEventListener("click", closePublishModal);
  els.publishModalConfirm.addEventListener("click", confirmPublish);
  els.publishReprint.addEventListener("change", syncPublishOriginFields);
  els.banModalClose.addEventListener("click", closeBanModal);
  els.banModalBackdrop.addEventListener("click", closeBanModal);
  els.copyLink.addEventListener("click", copyPublicLink);
  els.status.addEventListener("click", function () {
    if (state.current) void saveNow(true);
  });
  els.listSearch.addEventListener("input", function () {
    state.listSearch = els.listSearch.value || "";
    renderTree();
  });
  els.list.addEventListener("dragstart", onTocDragStart);
  els.list.addEventListener("dragover", onTocDragOver);
  els.list.addEventListener("drop", onTocDrop);
  els.list.addEventListener("dragend", onTocDragEnd);
  window.addEventListener("beforeunload", beaconSave);
  window.addEventListener("pagehide", beaconSave);
  window.addEventListener("resize", function () {
    if (window.innerWidth > 900) closeSidebar();
  });
  window.addEventListener("keydown", function (event) {
    if (event.key === "Escape") {
      if (closeTopModal()) return;
    }
    if ((event.ctrlKey || event.metaKey) && (event.key === "s" || event.key === "S")) {
      event.preventDefault();
      if (state.current) void saveNow(true);
    }
  });

  setInterval(function () {
    if (state.current && !state.unauthorized && (state.dirty || state.saveAgain)) {
      void saveNow(true);
    }
  }, 30000);

  els.list.textContent = "";
  api("/api/tutorial/list").then(function (data) {
    state.list = data.tutorials || [];
    state.ban = data.banned || null;
    renderBanState();
    return api("/api/tutorial/libraries");
  }).then(function (libData) {
    state.libraries = libData.libraries || [];
    var queryKb = "";
    try {
      queryKb = new URLSearchParams(window.location.search).get("kb") || "";
    } catch (e) {}
    var hash = "";
    try { hash = decodeURIComponent((window.location.hash || "").replace(/^#/, "")); } catch (e) {}
    var hashDoc = docExists(hash);
    if (hashDoc && findLibrary(hashDoc.library)) {
      state.currentLibraryId = hashDoc.library;
    } else if (queryKb && findLibrary(queryKb)) {
      state.currentLibraryId = queryKb;
    } else {
      var defaultLib = null;
      for (var i = 0; i < state.libraries.length; i++) {
        if (state.libraries[i].isDefault) { defaultLib = state.libraries[i]; break; }
      }
      state.currentLibraryId = defaultLib
        ? defaultLib.id
        : (state.libraries.length ? state.libraries[0].id : "");
    }
    syncCurrentLibrary();
    renderLibrarySelect();
    renderDocLibrarySelect();
    renderTree();
    if (hashDoc) {
      return openArticle(hashDoc.slug);
    }
    var lib = currentLibrary();
    var first = lib ? flattenTocDocs(lib.toc)[0] : null;
    if (first && docExists(first.slug)) {
      return openArticle(first.slug);
    }
    showCurrentLibraryEmpty();
  }).catch(function (err) {
    if (!err || !err.unauthorized) {
      showEmpty("加载失败", (err && err.message) || "请刷新页面重试", null, false);
    }
  });
})();
</script>
</body>
</html>`;
}
