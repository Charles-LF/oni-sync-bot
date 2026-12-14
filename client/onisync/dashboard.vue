<template>
  <div class="oni-sync">
    <!-- ───────────────────────── 概览 ───────────────────────── -->
    <section class="stats">
      <div
        v-for="item in stats"
        :key="item.label"
        class="stat"
        :class="{ clickable: Boolean(item.kind) }"
        @click="openStat(item.kind)"
      >
        <span class="stat-label">{{ item.label }}</span>
        <span class="stat-value" :class="item.tone">{{ item.value }}</span>
        <span v-if="item.hint" class="stat-hint">{{ item.hint }}</span>
      </div>
    </section>

    <!-- ───────────────────────── 任务卡片 ───────────────────────── -->
    <section class="tasks">
      <article
        v-for="task in status.tasks"
        :key="task.id"
        class="task"
        :class="`state-${task.state}`"
        @click="openTaskDetail(task)"
      >
        <header class="task-head">
          <span class="dot" :class="`is-${task.state}`" />
          <h3>{{ task.label }}</h3>
          <span v-if="!task.controllable" class="badge">自动</span>
          <span class="state-pill" :class="`is-${task.state}`">
            {{ stateLabel(task.state) }}
          </span>
        </header>

        <p class="task-desc">{{ task.description }}</p>

        <div class="task-body">
          <template v-if="isActive(task)">
            <div class="progress-line">
              <span class="phase">{{ task.progress.phase }}</span>
              <span class="counter">
                {{ task.progress.current }} / {{ task.progress.total || "?" }}
              </span>
            </div>
            <el-progress
              :percentage="percent(task)"
              :status="progressStatus(task)"
              :stroke-width="6"
              :show-text="false"
            />
            <div class="counters">
              <span class="cmp">比对 {{ task.progress.compared }}</span>
              <span class="diff">差异 {{ task.progress.diffs }}</span>
              <span class="ok">成功 {{ task.progress.synced }}</span>
              <span class="bad">失败 {{ task.progress.failed }}</span>
            </div>
            <p
              v-if="task.progress.message"
              class="task-message"
              :title="task.progress.message"
            >
              {{ task.progress.message }}
            </p>
          </template>

          <template v-else>
            <p class="task-message">
              {{ task.lastSummary || task.progress.message || "尚未运行" }}
            </p>
            <p v-if="task.lastError" class="task-error" :title="task.lastError">
              上次失败：{{ task.lastError }}
            </p>
            <p v-else-if="task.finishedAt" class="task-time">
              {{ formatTime(task.finishedAt) }} 结束
            </p>
          </template>
        </div>

        <footer v-if="task.controllable" class="task-actions" @click.stop>
          <button
            class="btn primary"
            :disabled="isActive(task) || status.locked"
            @click="control(task.id, 'start')"
          >
            <el-icon><VideoPlay /></el-icon>
            开始对账
          </button>
          <button
            v-if="task.state === 'paused'"
            class="btn"
            @click="control(task.id, 'resume')"
          >
            <el-icon><VideoPlay /></el-icon>
            继续
          </button>
          <button
            v-else
            class="btn"
            :disabled="task.state !== 'reconciling' && task.state !== 'syncing'"
            @click="control(task.id, 'pause')"
          >
            <el-icon><VideoPause /></el-icon>
            暂停
          </button>
          <button
            class="btn danger"
            :disabled="!isActive(task)"
            @click="control(task.id, 'stop')"
          >
            <el-icon><Close /></el-icon>
            停止
          </button>
        </footer>
      </article>
    </section>

    <transition name="fade">
      <p v-if="toast" class="toast" :class="`is-${toast.type}`">{{ toast.message }}</p>
    </transition>

    <!-- ───────────────────────── 最近更改 ───────────────────────── -->
    <section class="changes">
      <header class="changes-head">
        <div class="changes-title">
          <h3>最近更改</h3>
          <span class="muted">共 {{ total }} 条</span>
        </div>
        <div class="changes-tools">
          <el-input
            v-model="keyword"
            size="small"
            class="filter-keyword"
            placeholder="搜索标题 / 用户 / 摘要"
            clearable
          >
            <template #prefix>
              <el-icon><Search /></el-icon>
            </template>
          </el-input>
          <button class="btn" :disabled="loading" @click="reload()">
            <el-icon><Refresh /></el-icon>
            刷新
          </button>
        </div>
      </header>

      <div class="change-list">
        <button
          v-for="item in entries"
          :key="item.id"
          class="change-row"
          @click="openDetail(item)"
        >
          <span class="time">{{ formatISO(item.timestamp) }}</span>
          <span class="title" :title="item.title">{{ item.title }}</span>
          <span class="user" :title="item.user">@{{ item.user }}</span>
          <span class="size" :class="sizeClass(item.sizeDiff)">
            {{ formatSize(item.sizeDiff) }}
          </span>
          <span class="sync" :class="syncStatusClass(item.syncStatus)">
            {{ syncStatusLabel(item.syncStatus) }}
          </span>
          <span class="comment" :title="item.comment">{{ item.comment || "—" }}</span>
        </button>

        <button v-if="hasMore" class="load-more" :disabled="loadingMore" @click="loadMore">
          {{ loadingMore ? "加载中…" : `加载更早的更改（还有 ${total - entries.length} 条）` }}
        </button>

        <div v-if="entries.length === 0" class="empty">
          <p>{{ loading ? "加载中…" : "暂无更改记录" }}</p>
          <p class="empty-sub">增量对账运行后，这里按时间倒序展示原站编辑</p>
        </div>
      </div>
    </section>

    <!-- ───────────────────────── 抽屉 ───────────────────────── -->
    <ChangeDiffDrawer
      :open="diffOpen"
      :item="selectedChange"
      @close="diffOpen = false"
    />
    <TaskDetailDrawer
      :open="taskOpen"
      :task="openedTask"
      @close="taskOpen = false"
    />
    <SnapshotDrawer
      ref="snapshotDrawer"
      :open="snapshotOpen"
      :status="snapshotFilter"
      @close="snapshotOpen = false"
      @notify="notify"
      @changed="onSnapshotChanged"
    />
    <IgnoreDrawer
      ref="ignoreDrawer"
      :open="ignoreOpen"
      :reload-token="ignoreToken"
      @close="ignoreOpen = false"
      @notify="notify"
    />
  </div>
</template>

<script lang="ts" setup>
import { computed, nextTick, onMounted, ref, watch } from "vue";
import { store } from "@koishijs/client";
import {
  Close,
  Refresh,
  Search,
  VideoPause,
  VideoPlay,
} from "@element-plus/icons-vue";
import ChangeDiffDrawer from "./components/ChangeDiffDrawer.vue";
import IgnoreDrawer from "./components/IgnoreDrawer.vue";
import SnapshotDrawer from "./components/SnapshotDrawer.vue";
import TaskDetailDrawer from "./components/TaskDetailDrawer.vue";
import { call } from "../shared/rpc";
import {
  formatISO,
  formatSize,
  formatTime,
  sizeClass,
  stateLabel,
  syncStatusClass,
  syncStatusLabel,
} from "./format";
import type {
  ChangeItem,
  SnapshotFilter,
  SyncStatus,
  TaskId,
  TaskSnapshot,
} from "./types";

/** 同步运维首页：对账状态 + 忽略规则 + 最近更改；明细与任务详情各自独立成抽屉 */
const PAGE_SIZE = 50;

const EMPTY: SyncStatus = {
  tasks: [],
  version: 0,
  deltaCron: "",
  fallbackCron: "",
  logCount: 0,
  snapshotCount: 0,
  pendingCount: 0,
  errorCount: 0,
  ignoreCount: 0,
  locked: false,
};

const status = ref<SyncStatus>(EMPTY);
const entries = ref<ChangeItem[]>([]);
const total = ref(0);
const keyword = ref("");
const loading = ref(false);
const loadingMore = ref(false);
const toast = ref<{ type: "success" | "warning" | "error"; message: string } | null>(
  null,
);

/** 最近更改详情抽屉 */
const diffOpen = ref(false);
const selectedChange = ref<ChangeItem | null>(null);

/** 任务详情抽屉：按任务 id 关联实时状态，抽屉里的进度 / 计数器也会跟着刷新 */
const taskOpen = ref(false);
const openedTaskId = ref<TaskId | null>(null);
const openedTask = computed<TaskSnapshot | null>(() =>
  openedTaskId.value
    ? status.value.tasks.find((task) => task.id === openedTaskId.value) ?? null
    : null,
);

/** 待同步 / 已熔断明细抽屉 */
const snapshotOpen = ref(false);
const snapshotFilter = ref<SnapshotFilter>("pending");
const snapshotDrawer = ref<{ reload: () => Promise<void> } | null>(null);

/** 忽略规则抽屉 */
const ignoreOpen = ref(false);
const ignoreDrawer = ref<{ reload: () => void } | null>(null);
/** 在熔断抽屉里「忽略」后自增，抽屉下次打开时刷新 */
const ignoreToken = ref(0);

let toastTimer: number | undefined;
let debounceTimer: number | undefined;

const stats = computed<
  Array<{
    label: string;
    value: string;
    hint: string;
    tone: string;
    kind?: SnapshotFilter | "ignore";
  }>
>(() => [
  {
    label: "本地快照",
    value: `${status.value.snapshotCount}`,
    hint: `已同步 ${Math.max(
      0,
      status.value.snapshotCount - status.value.pendingCount - status.value.errorCount,
    )} · 页面 / 图片 / 模块的已同步版本`,
    tone: "",
  },
  {
    label: "待同步",
    value: `${status.value.pendingCount}`,
    hint: "点击查看明细，可立即同步或忽略",
    tone: status.value.pendingCount > 0 ? "is-warn" : "",
    kind: "pending",
  },
  {
    label: "已熔断",
    value: `${status.value.errorCount}`,
    hint: "点击查看明细，可重试或忽略",
    tone: status.value.errorCount > 0 ? "is-danger" : "",
    kind: "error",
  },
  {
    label: "下次增量",
    value: status.value.nextDeltaAt ? formatTime(status.value.nextDeltaAt) : "未排期",
    hint: `按 ${status.value.deltaCron || "-"} 自动运行`,
    tone: "",
  },
  {
    label: "忽略规则",
    value: `${status.value.ignoreCount ?? 0}`,
    hint: "点击管理跳过名单",
    tone: "",
    kind: "ignore",
  },
]);

const hasMore = computed(() => entries.value.length < total.value);

type ToastPayload = { type: "success" | "warning" | "error"; message: string };

/** 既支持 `notify("success", "…")`，也支持子组件的 `@notify="notify"` 事件负载 */
function notify(type: ToastPayload["type"], message: string): void;
function notify(payload: ToastPayload): void;
function notify(payload: ToastPayload["type"] | ToastPayload, message?: string): void {
  const toastPayload: ToastPayload =
    typeof payload === "string"
      ? { type: payload, message: message ?? "" }
      : payload;
  toast.value = toastPayload;
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    toast.value = null;
  }, 4000);
}

function isActive(task: TaskSnapshot): boolean {
  return (
    task.state === "reconciling" ||
    task.state === "syncing" ||
    task.state === "paused"
  );
}

function percent(task: TaskSnapshot): number {
  const { current, total: all } = task.progress;
  if (!all) return isActive(task) ? 5 : 0;
  return Math.min(100, Math.round((current / all) * 100));
}

function progressStatus(
  task: TaskSnapshot,
): "" | "success" | "warning" | "exception" {
  if (task.state === "paused") return "warning";
  if (task.progress.failed > 0 && task.state === "idle") return "exception";
  if (task.state === "idle" && percent(task) >= 100) return "success";
  return "";
}

async function refreshStatus(): Promise<void> {
  const next = await call<SyncStatus>("sync/status");
  if (next) status.value = next;
}

async function reload(append = false): Promise<void> {
  if (append) {
    if (loadingMore.value || !hasMore.value) return;
    loadingMore.value = true;
  } else {
    if (loading.value) return;
    loading.value = true;
  }

  const page = await call<{
    entries: ChangeItem[];
    total: number;
    totalAll: number;
  }>("sync/logs", {
    offset: append ? entries.value.length : 0,
    limit: PAGE_SIZE,
    keyword: keyword.value.trim() || undefined,
  });

  if (append) loadingMore.value = false;
  else loading.value = false;
  if (!page) return;

  entries.value = append ? [...entries.value, ...page.entries] : page.entries;
  total.value = page.total;
}

function loadMore(): void {
  void reload(true);
}

async function control(
  taskId: TaskId,
  action: "start" | "pause" | "resume" | "stop",
): Promise<void> {
  const result = await call<{ ok: boolean; message: string; status: SyncStatus }>(
    "sync/control",
    { taskId, action },
  );
  if (!result) return;
  status.value = result.status;
  notify(result.ok ? "success" : "warning", result.message);
}

/** 点击「待同步 / 已熔断 / 忽略规则」卡片打开对应抽屉 */
function openStat(kind?: SnapshotFilter | "ignore"): void {
  if (!kind) return;
  if (kind === "ignore") {
    ignoreOpen.value = true;
    void nextTick(() => ignoreDrawer.value?.reload());
    return;
  }
  snapshotFilter.value = kind;
  snapshotOpen.value = true;
  void nextTick(() => void snapshotDrawer.value?.reload());
}

function onSnapshotChanged(kind: "retry" | "ignore" | "sync"): void {
  if (kind === "ignore") ignoreToken.value++;
  void refreshStatus();
  void reload();
}

function openDetail(item: ChangeItem): void {
  selectedChange.value = item;
  diffOpen.value = true;
}

function openTaskDetail(task: TaskSnapshot): void {
  openedTaskId.value = task.id;
  taskOpen.value = true;
}

watch(keyword, () => {
  window.clearTimeout(debounceTimer);
  debounceTimer = window.setTimeout(() => void reload(), 300);
});

// 任务结束后刷新列表（进度推送很频繁，不能每次都查库）
watch(
  () => status.value.tasks.map((task) => task.lastSummary).join("|"),
  () => {
    void reload();
  },
);

watch(
  () => ((store as any).onisync as SyncStatus | undefined)?.version,
  () => {
    const next = (store as any).onisync as SyncStatus | undefined;
    if (next) status.value = next;
  },
);

onMounted(() => {
  const initial = (store as any).onisync as SyncStatus | undefined;
  if (initial) status.value = initial;
  void refreshStatus();
  void reload();
});
</script>

<style lang="scss" scoped src="./dashboard.scss"></style>
