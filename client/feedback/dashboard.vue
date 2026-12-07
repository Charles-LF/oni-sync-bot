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
          <el-table :data="entries" size="small" height="460" class="feedback-table">
            <el-table-column prop="id" label="工单号" width="90">
              <template #default="{ row }">
                <span class="ticket">#{{ row.id }}</span>
              </template>
            </el-table-column>
            <el-table-column label="提交时间" width="150">
              <template #default="{ row }">{{ formatTime(row.createdAt) }}</template>
            </el-table-column>
            <el-table-column label="提交群组" width="180" show-overflow-tooltip>
              <template #default="{ row }">
                <span class="group">{{ row.channelId || "未知" }}</span>
              </template>
            </el-table-column>
            <el-table-column label="提交者" width="150" show-overflow-tooltip>
              <template #default="{ row }">
                <span class="muted">@{{ row.userName || "未知" }}</span>
              </template>
            </el-table-column>
            <el-table-column label="内容摘要" min-width="200" show-overflow-tooltip>
              <template #default="{ row }">{{ summarize(row.content, 40) }}</template>
            </el-table-column>
            <el-table-column label="状态" width="96" align="center">
              <template #default="{ row }">
                <span class="status" :class="`is-${row.status}`">
                  {{ row.status === "replied" ? "已回复" : "待处理" }}
                </span>
              </template>
            </el-table-column>
            <el-table-column label="操作" width="150" align="right">
              <template #default="{ row }">
                <button class="btn small" @click="openDetail(row)">查看</button>
                <button
                  v-if="row.status === 'pending'"
                  class="btn small primary"
                  @click="openReply(row)"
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

    <!-- ───────────────── 回复 / 详情弹窗 ───────────────── -->
    <transition name="fade">
      <div v-if="dialog" class="mask" @click.self="closeDialog">
        <div class="dialog">
          <header class="dialog-head">
            <h3>工单 #{{ active?.id }}</h3>
            <button class="btn icon" @click="closeDialog">
              <el-icon><Close /></el-icon>
            </button>
          </header>

          <div class="dialog-meta">
            <span>👤 {{ active?.userName || "未知" }}</span>
            <span>💬 {{ active?.channelId || "未知" }}</span>
            <span>⏱️ {{ formatTime(active?.createdAt) }}</span>
            <span class="status" :class="`is-${active?.status}`">
              {{ active?.status === "replied" ? "已回复" : "待处理" }}
            </span>
          </div>

          <label class="field-label">反馈内容</label>
          <div class="readonly-box">{{ active?.content }}</div>

          <template v-if="active?.status === 'replied'">
            <label class="field-label">
              管理员回复（{{ active?.repliedBy || "管理员" }} ·
              {{ formatTime(active?.repliedAt) }}）
            </label>
            <div class="readonly-box is-reply">{{ active?.replyContent }}</div>
          </template>

          <template v-else>
            <label class="field-label">回复内容（提交后会推送到该群聊）</label>
            <el-input
              v-model="replyText"
              type="textarea"
              :rows="4"
              maxlength="2000"
              show-word-limit
              placeholder="写点有帮助的答复…"
            />
            <label class="field-label">管理员标识（可选，记录到工单里）</label>
            <el-input v-model="adminId" size="small" placeholder="如 QQ 号或昵称" />
          </template>

          <footer class="dialog-foot">
            <button class="btn" @click="closeDialog">关闭</button>
            <button
              v-if="active?.status === 'pending'"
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
import { computed, onMounted, ref, watch } from "vue";
import { Close, Refresh, Search } from "@element-plus/icons-vue";
import { call } from "../shared/rpc";
import { formatDateTime as formatTime } from "../shared/time";
import type {
  FeedbackListPage,
  FeedbackReplyResult,
  FeedbackRow,
  FeedbackStatus,
} from "./types";

/**
 * 反馈工单页：列表（待处理 / 已回复）+ 回复弹窗。
 *
 * 回复落库 + 回推是同一个后端接口（`feedback/reply`），前端只负责提示结果。
 */
const PAGE_SIZE = 20;
const TABS: Array<{ key: FeedbackStatus; label: string }> = [
  { key: "pending", label: "待处理" },
  { key: "replied", label: "已回复" },
];

const tab = ref<FeedbackStatus>("pending");
const keyword = ref("");
const loading = ref(false);
const busy = ref(false);
const entries = ref<FeedbackRow[]>([]);
const total = ref(0);
const offset = ref(0);
const pendingTotal = ref(0);
const repliedTotal = ref(0);

const dialog = ref(false);
const active = ref<FeedbackRow | null>(null);
const replyText = ref("");
const adminId = ref("");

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
  replyText.value = "";
  dialog.value = true;
}

function openReply(row: FeedbackRow): void {
  active.value = row;
  replyText.value = "";
  dialog.value = true;
}

function closeDialog(): void {
  dialog.value = false;
  active.value = null;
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

onMounted(() => void reload(true));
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
  overflow: auto;
  background: var(--el-bg-color);
  border-radius: 14px;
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

  .filter-keyword {
    width: 140px;
  }
}
</style>
