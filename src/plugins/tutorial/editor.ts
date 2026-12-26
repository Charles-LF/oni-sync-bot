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
    <a class="brand" href="/tutorials">缺氧<span>教程</span></a>
    <button type="button" id="sidebar-toggle" class="btn tiny mobile-only" aria-label="打开我的教程列表" aria-expanded="false">☰ 教程</button>
    <span class="crumb">教程编辑器</span>
  </div>
  <div class="topbar-right">
    <a class="nav-link" href="/tutorials" target="_blank" rel="noopener">教程广场 ↗</a>
    <a class="user-chip" href="/tutorial/me" title="个人中心：查看 ID / 修改头像">
      <span class="avatar" id="user-avatar"></span>
      <span id="user-name"></span>
    </a>
  </div>
</header>
<div class="editor-layout">
  <aside class="sidebar" id="sidebar">
    <div class="side-head">
      <input id="list-search" class="search-input" type="search" placeholder="搜索我的教程…" autocomplete="off">
      <select id="list-sort" class="select-input" aria-label="文章列表排序">
        <option value="updated">最近更新</option>
        <option value="created">最近创建</option>
        <option value="title">标题 A-Z</option>
      </select>
      <button type="button" id="new-btn" class="btn primary block">＋ 新建教程</button>
    </div>
    <div id="article-list" class="article-list"></div>
    <div class="side-foot">
      <a href="/tutorial/trash">个人回收站</a> · <a href="/tutorials" target="_blank" rel="noopener">查看教程广场 ↗</a>
    </div>
  </aside>
  <div id="sidebar-backdrop" class="sidebar-backdrop"></div>
  <section class="main">
    <div id="empty-state" class="empty-state hidden">
      <h2 id="empty-title"></h2>
      <p id="empty-desc"></p>
      <button type="button" id="empty-new-btn" class="btn primary hidden">＋ 新建教程</button>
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
    maxImageSize: ${maxImageSize}
  };
  var USER_ID = window.__TUTORIAL_USER__.userId || "";
  var DISPLAY_NAME = window.__TUTORIAL_USER__.displayName || USER_ID || "匿名";
  var AVATAR_URL = window.__TUTORIAL_USER__.avatarUrl || "";
  var MAX_IMAGE_SIZE = window.__TUTORIAL_USER__.maxImageSize || (2 * 1024 * 1024);
  var VEDITOR_BASE = "${VEDITOR_BASE}";
  var VEDITOR_JS_SRI = "${VEDITOR_JS_SRI}";
  var IMAGE_ACCEPT = "image/png,image/jpeg,image/gif,image/webp,image/avif";

  var state = {
    list: [],
    listSearch: "",
    listSort: "updated",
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
    publishMode: "publish"
  };

  function $(id) { return document.getElementById(id); }
  var els = {
    userAvatar: $("user-avatar"),
    userName: $("user-name"),
    listSearch: $("list-search"),
    listSort: $("list-sort"),
    newBtn: $("new-btn"),
    list: $("article-list"),
    emptyState: $("empty-state"),
    emptyTitle: $("empty-title"),
    emptyDesc: $("empty-desc"),
    emptyLink: $("empty-link"),
    emptyNewBtn: $("empty-new-btn"),
    sidebar: $("sidebar"),
    sidebarToggle: $("sidebar-toggle"),
    sidebarBackdrop: $("sidebar-backdrop"),
    workspace: $("workspace"),
    title: $("title-input"),
    tags: $("tags-input"),
    slugLabel: $("slug-label"),
    copyLink: $("copy-link"),
    stats: $("stats"),
    status: $("save-status"),
    publicLink: $("public-link"),
    declareBtn: $("declare-btn"),
    deleteBtn: $("delete-btn"),
    publishBtn: $("publish-btn"),
    notice: $("notice"),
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
    publishModalConfirm: $("publish-modal-confirm")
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

  function showEmpty(title, desc, link, showCreate) {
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
          throw new Error(data.error || ("请求失败（" + res.status + "）"));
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

  function visibleList() {
    var keyword = state.listSearch.trim().toLowerCase();
    var items = state.list.filter(function (item) {
      if (!keyword) return true;
      var haystack = ((item.title || "") + " " + item.slug + " " + (item.tags || []).join(" ") + " " + (item.authorName || "")).toLowerCase();
      return haystack.indexOf(keyword) !== -1;
    });
    items.sort(function (a, b) {
      if (state.listSort === "title") return String(a.title || "").localeCompare(String(b.title || ""), "zh-Hans-CN");
      if (state.listSort === "created") return (Date.parse(b.created) || 0) - (Date.parse(a.created) || 0);
      return (Date.parse(b.updated) || 0) - (Date.parse(a.updated) || 0);
    });
    return items;
  }

  function renderList() {
    els.list.textContent = "";
    var items = visibleList();
    if (!items.length) {
      var hint = document.createElement("div");
      hint.className = "list-empty";
      hint.textContent = state.list.length ? "没有匹配的教程" : "还没有教程";
      els.list.appendChild(hint);
      return;
    }
    items.forEach(function (item) {
      var btn = document.createElement("button");
      btn.type = "button";
      btn.className = "article-item" + (state.current && state.current.slug === item.slug ? " active" : "");
      btn.setAttribute("data-slug", item.slug);
      btn.addEventListener("click", function () { closeSidebar(); void openArticle(item.slug); });

      var title = document.createElement("div");
      title.className = "item-title";
      title.textContent = item.title || item.slug;

      var meta = document.createElement("div");
      meta.className = "item-meta";
      var badge = document.createElement("span");
      badge.className = "badge " + (item.published ? "published" : "draft");
      badge.textContent = item.published ? "已发布" : "草稿";
      var time = document.createElement("span");
      time.textContent = formatShortTime(item.updated);
      meta.appendChild(badge);
      meta.appendChild(time);

      btn.appendChild(title);
      btn.appendChild(meta);
      els.list.appendChild(btn);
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
      created: tutorial.created,
      updated: tutorial.updated
    };
    state.uploadExtra.slug = tutorial.slug;
    state.dirty = !!restored;
    els.title.value = tutorial.title || "";
    els.tags.value = (tutorial.tags || []).join(", ");
    els.slugLabel.textContent = "/tutorials/" + tutorial.slug;
    setEditorBody(tutorial.body || "");
    updatePublishUi();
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
    els.newBtn.disabled = true;
    els.emptyNewBtn.disabled = true;
    var before = state.current && state.dirty ? saveNow(false) : Promise.resolve();
    before.then(function () {
      return api("/api/tutorial/create", { method: "POST", body: { title: "未命名教程", tags: [], body: "" } });
    }).then(function (data) {
      updateListFromTutorial(data.tutorial);
      return openArticle(data.tutorial.slug, data.tutorial);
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
      state.current.updated = data.tutorial.updated;
      updateListFromTutorial(data.tutorial);
      updatePublishUi();
      setStatus("saved", "已保存 " + formatClock(new Date()));
      closePublishModal();
      showNotice(wasPublished ? "发布声明已更新。" : "已发布，公开页现在可以访问了。");
    }).catch(function (err) {
      if (err && err.unauthorized) {
        closePublishModal();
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

  function togglePublish() {
    if (!state.current || state.unauthorized) return;
    if (!state.current.published) {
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
    els.publishBtn.disabled = true;
    before.then(function () {
      if (state.dirty) throw new Error("当前内容尚未保存成功，请稍后再试");
      return api("/api/tutorial/publish", {
        method: "POST",
        body: { slug: state.current.slug, published: false }
      });
    }).then(function (data) {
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
      renderList();
      var next = state.list[0];
      if (next) {
        return openArticle(next.slug).then(function () {
          showNotice("已删除《" + title + "》，5 天内可在个人回收站恢复。");
        });
      }
      showEmpty("还没有教程", "已删除《" + title + "》，5 天内可在个人回收站恢复；也可以点击下方按钮继续新建。", null, true);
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

  els.title.addEventListener("input", onInput);
  els.tags.addEventListener("input", onInput);
  els.fallback.addEventListener("input", onInput);
  els.newBtn.addEventListener("click", createNew);
  els.emptyNewBtn.addEventListener("click", createNew);
  if (els.sidebarToggle) els.sidebarToggle.addEventListener("click", toggleSidebar);
  if (els.sidebarBackdrop) els.sidebarBackdrop.addEventListener("click", closeSidebar);
  els.deleteBtn.addEventListener("click", deleteCurrent);
  els.publishBtn.addEventListener("click", togglePublish);
  els.declareBtn.addEventListener("click", function () { openPublishModal("declare"); });
  els.publishModalCancel.addEventListener("click", closePublishModal);
  els.publishModalBackdrop.addEventListener("click", closePublishModal);
  els.publishModalConfirm.addEventListener("click", confirmPublish);
  els.publishReprint.addEventListener("change", syncPublishOriginFields);
  els.copyLink.addEventListener("click", copyPublicLink);
  els.status.addEventListener("click", function () {
    if (state.current) void saveNow(true);
  });
  els.listSearch.addEventListener("input", function () {
    state.listSearch = els.listSearch.value || "";
    renderList();
  });
  els.listSort.addEventListener("change", function () {
    state.listSort = els.listSort.value || "updated";
    renderList();
  });
  window.addEventListener("beforeunload", beaconSave);
  window.addEventListener("pagehide", beaconSave);
  window.addEventListener("resize", function () {
    if (window.innerWidth > 900) closeSidebar();
  });
  window.addEventListener("keydown", function (event) {
    if (event.key === "Escape" && !els.publishModal.classList.contains("hidden")) {
      closePublishModal();
      return;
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
    renderList();
    var target = null;
    var hash = "";
    try { hash = decodeURIComponent((window.location.hash || "").replace(/^#/, "")); } catch (e) {}
    for (var i = 0; i < state.list.length; i++) {
      if (state.list[i].slug === hash) { target = state.list[i]; break; }
    }
    if (!target) target = state.list[0];
    if (target) {
      return openArticle(target.slug);
    }
    showEmpty("还没有教程", "点击「新建教程」创建你的第一篇教程。", null, true);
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
