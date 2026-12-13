<template>
  <k-layout>
    <el-scrollbar class="feedback-page">
      <div class="feedback">
        <header class="page-head">
          <div>
            <h2>反馈工单</h2>
            <p class="muted">
              群友用 feedback &lt;内容&gt; 提交，回复后会自动推送到他所在的群
            </p>
          </div>
          <div class="page-tools">
            <el-input
              v-model="keyword"
              size="small"
              class="filter-keyword"
              placeholder="搜索内容 / 昵称 / QQ / 群号"
              clearable
            >
              <template #prefix>
                <el-icon><Search /></el-icon>
              </template>
            </el-input>
            <button class="btn" :disabled="loading" @click="reload(true)">
              <el-icon><Refresh /></el-icon>
              刷新
            </button>
          </div>
        </header>

        <div class="tabs">
          <button
            v-for="item in TABS"
            :key="item.key"
            class="tab"
            :class="{ active: tab === item.key }"
            @click="switchTab(item.key)"
          >
            {{ item.label }}
            <span class="tab-count">{{ countOf(item.key) }}</span>
          </button>
        </div>

        <transition name="fade">
          <p v-if="toast" class="toast" :class="`is-${toast.type}`">{{ toast.message }}</p>
        </transition>

        <section class="card">
          <el-table
            :data="entries"
            size="small"
            height="460"
            class="feedback-table"
            @row-click="handleRowClick"
          >
            <el-table-column prop="id" label="工单号" :width="isMobile ? 64 : 90">
              <template #default="{ row }">
                <span class="ticket">#{{ row.id }}</span>
              </template>
            </el-table-column>
            <el-table-column label="提交时间" :width="isMobile ? 102 : 150">
              <template #default="{ row }">{{ formatTime(row.createdAt) }}</template>
            </el-table-column>
            <el-table-column
              v-if="!isMobile"
              label="提交群组"
              width="180"
              show-overflow-tooltip
            >
              <template #default="{ row }">
                <span class="group">{{ row.channelId || "未知" }}</span>
              </template>
            </el-table-column>
            <el-table-column
              v-if="!isMobile"
              label="提交者"
              width="150"
              show-overflow-tooltip
            >
              <template #default="{ row }">
                <span class="muted">@{{ row.userName || "未知" }}</span>
              </template>
            </el-table-column>
            <el-table-column
              v-if="!isMobile"
              label="内容摘要"
              min-width="200"
              show-overflow-tooltip
            >
              <template #default="{ row }">{{ summarize(row.content, 40) }}</template>
            </el-table-column>
            <el-table-column label="状态" :width="isMobile ? 64 : 96" align="center">
              <template #default="{ row }">
                <span class="status" :class="`is-${row.status}`">
                  {{ statusLabel(row.status) }}
                </span>
              </template>
            </el-table-column>
            <!-- 手机端整行可点开详情，操作列省掉；桌面保留按钮作为显式入口 -->
            <el-table-column v-if="!isMobile" label="操作" width="150" align="right">
              <template #default="{ row }">
                <button class="btn small" @click.stop="openDetail(row)">查看</button>
                <button
                  v-if="row.status !== 'closed'"
                  class="btn small primary"
                  @click.stop="openDetail(row)"
                >
                  回复
                </button>
              </template>
            </el-table-column>
          </el-table>

          <div class="pager">
            <span class="muted">共 {{ total }} 条</span>
            <button class="btn small" :disabled="offset === 0" @click="prevPage">
              上一页
            </button>
            <button
              class="btn small"
              :disabled="offset + entries.length >= total"
              @click="nextPage"
            >
              下一页
            </button>
          </div>
        </section>
      </div>
    </el-scrollbar>

    <!-- ───────────────── 详情 / 回复 / 关单弹窗 ───────────────── -->
    <transition name="fade">
      <div v-if="dialog" class="mask" @click.self="closeDialog">
        <div class="dialog">
          <header class="dialog-head">
            <h3>工单 #{{ active?.id }}</h3>
            <button class="btn icon" @click="closeDialog">
              <el-icon><Close /></el-icon>
            </button>
          </header>

          <div class="dialog-body">
            <div class="dialog-meta">
              <span>👤 {{ active?.userName || "未知" }}</span>
              <span>💬 {{ active?.channelId || "未知" }}</span>
              <span>⏱️ {{ formatTime(active?.createdAt) }}</span>
              <span class="status" :class="`is-${active?.status}`">
                {{ statusLabel(active?.status) }}
              </span>
            </div>

            <label class="field-label">反馈内容</label>
            <div class="readonly-box">{{ active?.content }}</div>

            <template v-if="comments.length">
              <label class="field-label">讨论（{{ comments.length }} 条）</label>
              <div class="thread">
                <div
                  v-for="comment in comments"
                  :key="comment.id"
                  class="thread-item"
                  :class="`is-${comment.role}`"
                >
                  <div class="thread-meta">
                    {{ roleLabel(comment.role) }} · {{ comment.userName || "未知" }} ·
                    {{ formatTime(comment.createdAt) }}
                  </div>
                  <div class="thread-content">{{ comment.content }}</div>
                </div>
              </div>
            </template>

            <template v-if="active?.status === 'closed'">
              <label class="field-label">关单信息</label>
              <div class="readonly-box">
                {{ active?.closedBy || "管理员" }} ·
                {{ formatTime(active?.closedAt) }}
                <template v-if="active?.closeReason">
                  · 理由：{{ active?.closeReason }}
                </template>
              </div>
            </template>

            <div v-else class="mode-area">
              <div class="mode-switch" role="tablist" aria-label="选择操作">
                <button
                  v-for="item in MODES"
                  :key="item.key"
                  class="mode"
                  :class="{ active: mode === item.key, 'is-close': item.key === 'close' }"
                  role="tab"
                  :aria-selected="mode === item.key"
                  @click="mode = item.key"
                >
                  {{ item.label }}
                </button>
              </div>

              <!-- 回复：只有回复内容框 -->
              <template v-if="mode === 'reply'">
                <label class="field-label">
                  回复内容（提交后会推送到该群聊，工单保持打开）
                </label>
                <el-input
                  v-model="replyText"
                  type="textarea"
                  :rows="4"
                  maxlength="2000"
                  show-word-limit
                  placeholder="写点有帮助的答复…"
                />
              </template>

              <!-- 关单：只有关单理由框（必填） -->
              <template v-else>
                <label class="field-label">关单理由（必填）</label>
                <el-input
                  v-model="closeReason"
                  size="small"
                  maxlength="200"
                  placeholder="如：已修复 / 重复反馈"
                />
                <p class="mode-hint">
                  关闭后工单不再接受补充，并通知提交者。关单即视为问题已处理。
                </p>
              </template>

              <label class="field-label">管理员标识（可选，记录到工单里）</label>
              <el-input v-model="adminId" size="small" placeholder="如 QQ 号或昵称" />
            </div>
          </div>

          <footer class="dialog-foot">
            <button class="btn" @click="closeDialog">关闭本窗口</button>
            <!-- 提交按钮跟着所选操作走：同一时刻只出现一个，避免点错 -->
            <button
              v-if="isOpen && mode === 'close'"
              class="btn danger"
              :disabled="busy || !closeReason.trim()"
              @click="submitClose"
            >
              {{ busy ? "提交中…" : "确认关闭工单" }}
            </button>
            <button
              v-if="isOpen && mode === 'reply'"
              class="btn primary"
              :disabled="busy || !replyText.trim()"
              @click="submitReply"
            >
              {{ busy ? "提交中…" : "提交回复" }}
            </button>
          </footer>
        </div>
      </div>
    </transition>
  </k-layout>
</template>

<script lang="ts" setup>
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { Close, Refresh, Search } from "@element-plus/icons-vue";
import { call } from "../shared/rpc";
import { formatDateTime as formatTime } from "../shared/time";
import type {
  FeedbackComment,
  FeedbackListPage,
  FeedbackReplyResult,
  FeedbackRow,
  FeedbackStatus,
} from "./types";

/**
 * 反馈工单页：列表（待处理 / 已回复 / 已关闭）+ 讨论 + 回复 / 关单弹窗。
 *
 * 回复与关单都走对应后端接口，前端只负责提示结果；「已回复」不等于结束，
 * 只有显式关单才会进入「已关闭」。
 *
 * 弹窗里回复和关单是两个互斥的子页：切换后只显示所选操作的输入框，
 * 底部也只留对应的提交按钮，避免填错位置或点错按钮。
 */
const PAGE_SIZE = 20;
const TABS: Array<{ key: FeedbackStatus; label: string }> = [
  { key: "pending", label: "待处理" },
  { key: "replied", label: "已回复" },
  { key: "closed", label: "已关闭" },
];

type DialogMode = "reply" | "close";
const MODES: Array<{ key: DialogMode; label: string }> = [
  { key: "reply", label: "回复" },
  { key: "close", label: "关闭工单" },
];

function statusLabel(status?: FeedbackStatus): string {
  if (status === "closed") return "已关闭";
  if (status === "replied") return "已回复";
  return "待处理";
}

function roleLabel(role: FeedbackComment["role"]): string {
  if (role === "admin") return "管理员";
  if (role === "system") return "系统";
  return "提交者";
}

const tab = ref<FeedbackStatus>("pending");
const keyword = ref("");
/** 小屏（≤640px）下表格只保留关键列，详情里再做操作 */
const isMobile = ref(false);
let mobileQuery: MediaQueryList | undefined;

const loading = ref(false);
const busy = ref(false);
const entries = ref<FeedbackRow[]>([]);
const total = ref(0);
const offset = ref(0);
const pendingTotal = ref(0);
const repliedTotal = ref(0);
const closedTotal = ref(0);

const dialog = ref(false);
const active = ref<FeedbackRow | null>(null);
const mode = ref<DialogMode>("reply");
const comments = ref<FeedbackComment[]>([]);
const replyText = ref("");
const adminId = ref("");
const closeReason = ref("");

/** 当前工单还没关闭，才能回复 / 关单 */
const isOpen = computed(
  () => !!active.value && active.value.status !== "closed",
);

const toast = ref<{ type: "success" | "warning" | "error"; message: string } | null>(
  null,
);
let toastTimer: number | undefined;

function showToast(type: "success" | "warning" | "error", message: string): void {
  toast.value = { type, message };
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    toast.value = null;
  }, 4000);
}

function countOf(key: FeedbackStatus): number {
  if (key === "closed") return closedTotal.value;
  return key === "pending" ? pendingTotal.value : repliedTotal.value;
}

function summarize(text: string, max = 40): string {
  const clean = (text ?? "").replace(/\s+/g, " ").trim();
  if (!clean) return "（空）";
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

async function reload(reset = false): Promise<void> {
  if (loading.value) return;
  if (reset) offset.value = 0;
  loading.value = true;

  const page = await call<FeedbackListPage>("feedback/list", {
    status: tab.value,
    offset: offset.value,
    limit: PAGE_SIZE,
    keyword: keyword.value.trim() || undefined,
  });

  loading.value = false;
  if (!page) return;
  entries.value = page.entries;
  total.value = page.total;
  pendingTotal.value = page.pendingTotal;
  repliedTotal.value = page.repliedTotal;
  closedTotal.value = page.closedTotal ?? 0;
}

function switchTab(key: FeedbackStatus): void {
  if (tab.value === key) return;
  tab.value = key;
  void reload(true);
}

function prevPage(): void {
  offset.value = Math.max(0, offset.value - PAGE_SIZE);
  void reload();
}

function nextPage(): void {
  offset.value += PAGE_SIZE;
  void reload();
}

function openDetail(row: FeedbackRow): void {
  active.value = row;
  // 每次打开都回到「回复」：关单必须显式切过去才会出现确认按钮
  mode.value = "reply";
  replyText.value = "";
  closeReason.value = "";
  comments.value = [];
  dialog.value = true;
  void loadComments(row.id);
}

/** 点行任意位置直接打开详情弹窗（操作列按钮已阻止冒泡，不会二次触发） */
function handleRowClick(row: FeedbackRow): void {
  openDetail(row);
}

function closeDialog(): void {
  dialog.value = false;
  active.value = null;
  comments.value = [];
}

async function loadComments(id: number): Promise<void> {
  const list = await call<FeedbackComment[]>("feedback/comments", { id });
  if (list && list.length > 0) {
    comments.value = list;
    return;
  }

  // 老工单没有讨论记录：把最后的 replyContent 当成一条管理员发言兜底展示
  const row = active.value;
  comments.value =
    row && row.replyContent
      ? [
          {
            id: 0,
            feedbackId: row.id,
            userId: "",
            userName: row.repliedBy || "管理员",
            role: "admin",
            content: row.replyContent,
            createdAt: row.repliedAt,
          },
        ]
      : [];
}

async function submitClose(): Promise<void> {
  const row = active.value;
  const reason = closeReason.value.trim();
  if (!row || !reason || busy.value) return;

  busy.value = true;
  const result = await call<FeedbackReplyResult>("feedback/close", {
    id: row.id,
    reason,
    adminId: adminId.value.trim() || undefined,
  });
  busy.value = false;

  if (!result) {
    showToast("error", "接口调用失败，请重试");
    return;
  }
  showToast(result.ok ? "success" : "warning", result.message);
  if (!result.ok) return;

  closeDialog();
  await reload(true);
}

async function submitReply(): Promise<void> {
  const row = active.value;
  const content = replyText.value.trim();
  if (!row || !content || busy.value) return;

  busy.value = true;
  const result = await call<FeedbackReplyResult>("feedback/reply", {
    id: row.id,
    replyContent: content,
    adminId: adminId.value.trim() || undefined,
  });
  busy.value = false;

  if (!result) {
    showToast("error", "接口调用失败，请重试");
    return;
  }
  showToast(result.ok ? "success" : "warning", result.message);
  if (!result.ok) return;

  closeDialog();
  await reload(true);
}

let debounce: number | undefined;
watch(keyword, () => {
  window.clearTimeout(debounce);
  debounce = window.setTimeout(() => void reload(true), 300);
});

function syncViewport(): void {
  isMobile.value = mobileQuery?.matches ?? window.innerWidth <= 640;
}

onMounted(() => {
  mobileQuery = window.matchMedia("(max-width: 640px)");
  syncViewport();
  mobileQuery.addEventListener("change", syncViewport);
  void reload(true);
});

onBeforeUnmount(() => {
  mobileQuery?.removeEventListener("change", syncViewport);
});
</script>

<style lang="scss" scoped>
@use "../shared/styles/drawer.scss" as *;

.feedback-page {
  height: 100%;
  padding: 16px;
  color: var(--el-text-color-primary);
}

.page-head {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  align-items: flex-end;
  justify-content: space-between;
  margin-bottom: 12px;

  h2 {
    margin: 0;
    font-size: 18px;
    font-weight: 600;
  }

  .muted {
    margin: 4px 0 0;
  }
}

.page-tools {
  display: flex;
  gap: 8px;
  align-items: center;
}

.filter-keyword {
  width: 220px;
}

.tabs {
  display: flex;
  gap: 6px;
  margin-bottom: 10px;
}

.tab {
  padding: 6px 14px;
  font-size: 13px;
  color: var(--el-text-color-regular);
  cursor: pointer;
  background: var(--el-fill-color-blank);
  border: 1px solid var(--el-border-color);
  border-radius: 8px;

  &.active {
    color: var(--el-color-primary);
    background: color-mix(in srgb, var(--el-color-primary) 12%, transparent);
    border-color: var(--el-color-primary-light-5);
  }
}

.tab-count {
  margin-left: 4px;
  font-size: 11px;
  color: var(--el-text-color-secondary);
}

.toast {
  padding: 8px 12px;
  margin: 0 0 10px;
  font-size: 12px;
  white-space: pre-wrap;
  border-radius: 8px;

  &.is-success {
    color: var(--el-color-success);
    background: color-mix(in srgb, var(--el-color-success) 12%, transparent);
  }

  &.is-warning {
    color: var(--el-color-warning);
    background: color-mix(in srgb, var(--el-color-warning) 12%, transparent);
  }

  &.is-error {
    color: var(--el-color-danger);
    background: color-mix(in srgb, var(--el-color-danger) 12%, transparent);
  }
}

.card {
  padding: 12px 14px;
  background: var(--el-bg-color);
  border: 1px solid var(--el-border-color-lighter);
  border-radius: 12px;
}

.feedback-table {
  :deep(.el-table__cell) {
    font-size: 12px;
  }

  /* 整行可点开详情：指针提示可点，悬停高亮由 el-table 自带 */
  :deep(.el-table__row) {
    cursor: pointer;
  }
}

.ticket {
  font-variant-numeric: tabular-nums;
  color: var(--el-color-primary);
}

.group {
  font-family: var(--el-font-family-mono, monospace);
}

.status {
  padding: 0 8px;
  font-size: 11px;
  line-height: 18px;
  white-space: nowrap;
  border-radius: 9px;

  &.is-pending {
    color: var(--el-color-warning);
    background: color-mix(in srgb, var(--el-color-warning) 16%, transparent);
  }

  &.is-replied {
    color: var(--el-color-success);
    background: color-mix(in srgb, var(--el-color-success) 16%, transparent);
  }

  &.is-closed {
    color: var(--el-text-color-secondary);
    background: var(--el-fill-color);
  }
}

.thread {
  display: flex;
  flex-direction: column;
  gap: 8px;
  max-height: 240px;
  padding-right: 4px;
  overflow: auto;
}

.thread-item {
  padding: 8px 10px;
  background: var(--el-fill-color-light);
  border-left: 3px solid var(--el-border-color);
  border-radius: 8px;

  &.is-admin {
    border-left-color: var(--el-color-success);
  }

  &.is-system {
    border-left-color: var(--el-color-info);
    opacity: 0.85;
  }
}

.thread-meta {
  font-size: 11px;
  color: var(--el-text-color-secondary);
}

.thread-content {
  margin-top: 2px;
  font-size: 12px;
  line-height: 1.6;
  white-space: pre-wrap;
  word-break: break-word;
}

.pager {
  display: flex;
  gap: 8px;
  align-items: center;
  justify-content: flex-end;
  margin-top: 10px;
}

.btn.small {
  padding: 2px 9px;
  margin-left: 6px;
  font-size: 11px;
}

.dialog {
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  gap: 8px;
  width: min(620px, 94vw);
  max-height: min(86vh, 760px);
  padding: 16px 18px;
  overflow: hidden;
  background: var(--el-bg-color);
  border-radius: 14px;
}

/* 中间内容独立滚动：头尾始终可见（手机端尤其重要） */
.dialog-body {
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  gap: 8px;
  min-height: 0;
  padding-right: 2px;
  overflow: auto;
}

.dialog-head {
  display: flex;
  align-items: center;
  justify-content: space-between;

  h3 {
    margin: 0;
    font-size: 16px;
  }
}

.dialog-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  font-size: 12px;
  color: var(--el-text-color-secondary);
}

/* 操作区：与上方只读信息（内容 / 讨论）用分隔线隔开 */
.mode-area {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding-top: 10px;
  border-top: 1px solid var(--el-border-color-lighter);
}

/* 回复 / 关单切换：分段控件，和页面顶部的状态 Tab 区分开 */
.mode-switch {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 4px;
  padding: 3px;
  background: var(--el-fill-color-light);
  border-radius: 8px;
}

.mode {
  padding: 6px 14px;
  font-size: 13px;
  color: var(--el-text-color-regular);
  cursor: pointer;
  background: transparent;
  border: 1px solid transparent;
  border-radius: 6px;

  &.active {
    color: var(--el-color-primary);
    background: var(--el-bg-color);
    border-color: var(--el-border-color);
  }

  /* 关单后不能再补充：选中时用警示色，和底部的确认按钮呼应 */
  &.is-close.active {
    color: var(--el-color-danger);
  }
}

.mode-hint {
  margin: 0;
  font-size: 12px;
  color: var(--el-text-color-secondary);
}

.field-label {
  margin-top: 4px;
  font-size: 12px;
  color: var(--el-text-color-regular);
}

.readonly-box {
  padding: 8px 10px;
  font-size: 12px;
  line-height: 1.7;
  white-space: pre-wrap;
  word-break: break-word;
  background: var(--el-fill-color-light);
  border-radius: 8px;

  &.is-reply {
    background: color-mix(in srgb, var(--el-color-success) 10%, transparent);
  }
}

.dialog-foot {
  display: flex;
  gap: 8px;
  justify-content: flex-end;
  margin-top: 6px;
}

.mask {
  align-items: center;
  justify-content: center;
}

@media (max-width: 768px) {
  .feedback-page {
    padding: 10px;
  }

  .page-head {
    align-items: flex-start;
  }

  .page-tools {
    width: 100%;
  }

  .filter-keyword {
    flex: 1;
    width: auto;
    min-width: 0;
  }

  /* 三个 Tab 在窄屏可能超宽：允许横向滑动而不是换行挤压 */
  .tabs {
    padding-bottom: 2px;
    overflow-x: auto;
    -webkit-overflow-scrolling: touch;
  }

  .tab {
    flex: 0 0 auto;
  }

  .card {
    padding: 10px;
  }
}

/* 手机（≤640px）：弹窗改成整屏面板，头尾固定、仅中间内容滚动 */
@media (max-width: 640px) {
  .mask {
    align-items: stretch;
  }

  .dialog {
    width: 100%;
    max-width: 100%;
    height: 100%;
    max-height: 100vh;
    max-height: 100dvh;
    padding: 0;
    border-radius: 0;
    gap: 0;
  }

  .dialog-head {
    padding: 12px 14px;
    border-bottom: 1px solid var(--el-border-color-lighter);
  }

  .dialog-body {
    gap: 10px;
    padding: 12px 14px;
  }

  .dialog-foot {
    flex-wrap: wrap;
    padding: 10px 14px calc(10px + env(safe-area-inset-bottom));
    border-top: 1px solid var(--el-border-color-lighter);
  }

  .dialog-foot .btn {
    flex: 1 1 auto;
    justify-content: center;
    padding: 8px 10px;
  }

  /* 讨论区不再嵌套滚动，跟着面板一起滚 */
  .thread {
    max-height: none;
  }

  .dialog-meta span {
    overflow-wrap: anywhere;
  }

  /* 手机上切换按钮更好点按 */
  .mode {
    padding: 9px 14px;
  }

  /* 长群号 / openid 不把行撑开 */
  .group {
    word-break: break-all;
  }

  .feedback-table :deep(.el-table__cell) {
    padding: 6px 0;
  }
}
</style>
