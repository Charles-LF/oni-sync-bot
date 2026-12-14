<template>
  <transition name="fade">
    <div v-if="open" class="mask" @click.self="close">
      <div class="drawer run-drawer">
        <header class="drawer-head">
          <div>
            <h3 class="drawer-title">{{ taskTitle }}</h3>
            <div class="drawer-meta">
              <span
                v-if="detail"
                class="state-pill"
                :class="`is-${detail.run.state}`"
              >
                {{ runStateLabel(detail.run.state) }}
              </span>
              <span v-if="detail">
                {{ formatTime(detail.run.startedAt) }} 开始
              </span>
              <span v-if="detail?.run.trigger">
                触发：{{ detail.run.trigger }}
              </span>
              <span v-if="isLive" class="live-badge">● 实时</span>
            </div>
          </div>
          <button class="btn icon" @click="close">
            <el-icon><Close /></el-icon>
          </button>
        </header>

        <p v-if="liveMessage" class="drawer-comment">{{ liveMessage }}</p>

        <div class="run-counters">
          <span class="ok">成功 {{ counters.synced }}</span>
          <span class="skip">跳过 {{ counters.skipped }}</span>
          <span class="bad">失败 {{ counters.failed }}</span>
          <span class="muted">
            总计 {{ counters.total }} · 日志 {{ logs.length }} 条
          </span>
        </div>

        <div class="run-tabs">
          <button
            v-for="item in tabs"
            :key="item.key"
            class="tab"
            :class="{ active: tab === item.key }"
            @click="tab = item.key"
          >
            {{ item.label }}
            <span class="tab-count">{{ item.count }}</span>
          </button>
        </div>

        <div v-if="loading" class="empty"><p>正在读取运行记录…</p></div>

        <div v-else-if="tab === 'logs'" ref="logBox" class="run-log">
          <div
            v-for="(line, index) in logViews"
            :key="index"
            class="log-line"
            :class="`lv-${line.level} is-${line.tone}`"
          >
            <span class="log-time">{{ formatClock(line.at) }}</span>
            <span class="log-message">{{ line.message }}</span>
          </div>
          <div v-if="logs.length === 0" class="empty">
            <p>暂无日志</p>
            <p class="empty-sub">任务开始后，条目级日志会实时出现在这里</p>
          </div>
        </div>

        <div v-else class="run-items">
          <div v-for="item in currentItems" :key="item.id" class="run-item">
            <span class="item-title" :title="item.title">{{ item.title }}</span>
            <span class="item-reason" :title="item.reason">
              {{ item.reason }}
            </span>
          </div>
          <div v-if="currentItems.length === 0" class="empty">
            <p>{{ emptyItemText }}</p>
          </div>
        </div>
      </div>
    </div>
  </transition>
</template>

<script lang="ts" setup>
import { computed, nextTick, onBeforeUnmount, ref, watch } from "vue";
import { Close } from "@element-plus/icons-vue";
import { useContext } from "@koishijs/client";
import { call } from "../../shared/rpc";
import { formatClock, formatTime, normalizeLogLine, runStateLabel } from "../format";
import type {
  RunTab,
  SyncLogEvent,
  SyncRunItemRow,
  SyncTaskDetail,
  TaskId,
  TaskSnapshot,
} from "../types";

/**
 * 任务详情抽屉：本次运行的成功 / 跳过 / 失败条目 + 完整日志流。
 *
 * 日志双通道：
 * - 打开时先拉 `sync/taskDetail`（库里已落盘的部分）；
 * - 之后订阅 `sync/log` 广播实时追加；
 * - 运行中的任务每 3 秒轮询一次：条目与「已落库的日志」一起合并进来。
 *   这样即使偶发漏掉广播（切页 / 断线 / 初始加载竞态），最迟 3 秒内也能补齐，
 *   不会出现「跑完了才看得见日志」。
 */
const props = defineProps<{ open: boolean; task: TaskSnapshot | null }>();
const emit = defineEmits<{ close: [] }>();

const MAX_LOGS = 600;
const POLL_MS = 3000;

const detail = ref<SyncTaskDetail | null>(null);
const loading = ref(false);
const tab = ref<RunTab>("logs");
const logs = ref<SyncLogEvent[]>([]);
const logBox = ref<HTMLElement | null>(null);

/** 当前展示的运行 id：用于过滤其它 run 的广播、识别新一轮运行 */
let currentRunId: string | undefined;
/** 已收录日志的去重键（广播与轮询落库后的同一条日志会重复到达） */
const logKeys = new Set<string>();
let refreshTimer: number | undefined;
let requestSeq = 0;

const taskTitle = computed(() => props.task?.label ?? "任务详情");
const isLive = computed(() => detail.value?.run.state === "running");
const taskIsActive = computed(() => {
  const state = props.task?.state;
  return state === "reconciling" || state === "syncing" || state === "paused";
});

/** 运行中的任务优先显示实时进度计数，结束后显示落库结果 */
const counters = computed(() => {
  if (isLive.value && props.task) {
    const { synced, skipped, failed, total } = props.task.progress;
    return { synced, skipped, failed, total };
  }
  const run = detail.value?.run;
  return {
    synced: run?.synced ?? 0,
    skipped: run?.skipped ?? 0,
    failed: run?.failed ?? 0,
    total: run?.total ?? 0,
  };
});

const liveMessage = computed(() => {
  if (isLive.value && props.task?.progress.message) {
    return props.task.progress.message;
  }
  return detail.value?.run.message ?? "";
});

const tabs = computed(() => [
  {
    key: "synced" as const,
    label: "成功",
    count: detail.value?.items.synced.length ?? 0,
  },
  {
    key: "skipped" as const,
    label: "跳过",
    count: detail.value?.items.skipped.length ?? 0,
  },
  {
    key: "failed" as const,
    label: "失败",
    count: detail.value?.items.failed.length ?? 0,
  },
  { key: "logs" as const, label: "日志", count: logs.value.length },
]);

const currentItems = computed<SyncRunItemRow[]>(() => {
  const current = detail.value;
  const key = tab.value;
  if (!current || key === "logs") return [];
  return current.items[key] ?? [];
});

/** 日志行的展示态：纠偏「图片已是最新」这类假失败，统一成黄色 ⏭️ */
const logViews = computed(() =>
  logs.value.map((line) => ({ ...normalizeLogLine(line), at: line.at })),
);

const emptyItemText = computed(() => {
  switch (tab.value) {
    case "synced":
      return "本次没有成功同步的条目";
    case "skipped":
      return "本次没有跳过的条目";
    case "failed":
      return "本次没有失败的条目";
    default:
      return "暂无日志";
  }
});

function scrollLogs(): void {
  void nextTick(() => {
    const box = logBox.value;
    if (box) box.scrollTop = box.scrollHeight;
  });
}

function logKey(event: SyncLogEvent): string {
  return event.seq > 0
    ? `s:${event.seq}`
    : `t:${event.at}|${event.level}|${event.message}`;
}

function resetLogs(): void {
  logs.value = [];
  logKeys.clear();
}

function pushLog(event: SyncLogEvent): void {
  if (currentRunId && event.runId !== currentRunId) return;
  const key = logKey(event);
  if (logKeys.has(key)) return;
  logKeys.add(key);
  logs.value.push(event);
  if (logs.value.length > MAX_LOGS) {
    logs.value.splice(0, logs.value.length - MAX_LOGS);
  }
}

function orderLogs(): void {
  logs.value.sort((a, b) => a.at - b.at || a.seq - b.seq);
  if (logs.value.length > MAX_LOGS) {
    logs.value.splice(0, logs.value.length - MAX_LOGS);
  }
}

/** 切换到指定 run：首次拿到 run 时过滤掉加载前收到的其它 run 事件；换轮次则清空 */
function adoptRun(runId: string, resetIfChanged: boolean): void {
  if (currentRunId === runId) return;
  const changed = currentRunId !== undefined;
  currentRunId = runId;
  if (changed && resetIfChanged) {
    resetLogs();
    return;
  }
  const kept = logs.value.filter((event) => event.runId === runId);
  if (kept.length !== logs.value.length) {
    logs.value = kept;
    logKeys.clear();
    for (const event of kept) logKeys.add(logKey(event));
  }
}

function mergeDetail(next: SyncTaskDetail, reset: boolean): void {
  const task = props.task;
  if (!task) return;
  adoptRun(next.run.id, reset);
  const before = logKeys.size;
  for (const row of next.logs) {
    const seq = row.id
      ? Number(row.id.slice(row.id.lastIndexOf("#") + 1))
      : NaN;
    pushLog({
      runId: next.run.id,
      taskId: task.id as TaskId,
      level: row.level,
      message: row.message,
      at: row.at,
      seq: Number.isFinite(seq) ? seq : 0,
    });
  }
  // 没有新日志时不动列表：避免每 3 秒轮询都重排 / 重绘 / 强制滚动到底部
  if (logKeys.size !== before) {
    orderLogs();
    if (tab.value === "logs") scrollLogs();
  }
}

async function refresh(reset: boolean): Promise<void> {
  const task = props.task;
  if (!task) return;
  const seq = ++requestSeq;
  const showLoading = reset && !detail.value;
  if (showLoading) loading.value = true;
  let next: SyncTaskDetail | null | undefined;
  try {
    next = await call<SyncTaskDetail | null>("sync/taskDetail", {
      taskId: task.id,
      runId: reset ? undefined : (currentRunId ?? detail.value?.run.id),
    });
  } finally {
    if (seq === requestSeq && reset) loading.value = false;
  }
  if (!props.open || seq !== requestSeq || props.task?.id !== task.id) return;
  if (!next) return;

  detail.value = next;
  mergeDetail(next, reset);
}

function start(): void {
  detail.value = null;
  resetLogs();
  currentRunId = undefined;
  requestSeq++;
  tab.value = "logs";
  void refresh(true);
  stopTimer();
  refreshTimer = window.setInterval(tick, POLL_MS);
}

function tick(): void {
  if (!props.open) return;
  const current = detail.value;
  if (current?.run.state === "running") {
    void refresh(false);
    return;
  }
  // 还没有运行记录，或任务卡已开始新一轮：重新取最新 run
  if (!current || taskIsActive.value) {
    void refresh(true);
    return;
  }
  stopTimer();
}

function stopTimer(): void {
  window.clearInterval(refreshTimer);
  refreshTimer = undefined;
}

function close(): void {
  emit("close");
}

// 用原始值做 watch：运行中状态推送会不断替换 props.task 对象，
// 若监听返回数组 / 对象引用，每次推送都会触发一次 start()，导致抽屉反复清空闪烁。
// 关闭时统一返回空串，保证「关闭 → 再打开同一任务」也能触发切换。
watch(
  () => (props.open ? (props.task?.id ?? "") : ""),
  (key) => {
    if (!props.open || !key) {
      stopTimer();
      return;
    }
    start();
  },
  { immediate: true },
);

onBeforeUnmount(stopTimer);

const clientContext = useContext();
// 服务端用 console.broadcast 推送；useContext 会在组件卸载时自动解绑
(clientContext as any).on("sync/log", (event: SyncLogEvent) => {
  if (!props.open) return;
  if (event.taskId !== props.task?.id) return;
  if (currentRunId && event.runId !== currentRunId) return;
  const before = logs.value.length;
  pushLog(event);
  if (logs.value.length !== before && tab.value === "logs") scrollLogs();
});
</script>

<style lang="scss" scoped>
@use "../../shared/styles/drawer.scss" as *;

.run-drawer {
  width: min(880px, 96vw);
}

.live-badge {
  font-size: 11px;
  color: var(--el-color-success);
  animation: pulse 1.6s infinite;
}

@keyframes pulse {
  0%,
  100% {
    opacity: 1;
  }

  50% {
    opacity: 0.3;
  }
}

.run-counters {
  display: flex;
  flex-wrap: wrap;
  gap: 14px;
  align-items: center;
  padding: 10px 0 0;
  font-size: 12px;

  .ok {
    color: var(--el-color-success);
  }

  .skip {
    color: var(--el-text-color-secondary);
  }

  .bad {
    color: var(--el-color-danger);
  }
}

.run-tabs {
  display: flex;
  gap: 6px;
  margin-top: 12px;
  border-bottom: 1px solid var(--el-border-color-lighter);
}

.tab {
  padding: 6px 12px;
  font-size: 12px;
  color: var(--el-text-color-regular);
  cursor: pointer;
  background: transparent;
  border: none;
  border-bottom: 2px solid transparent;

  &:hover {
    color: var(--el-color-primary);
  }

  &.active {
    color: var(--el-color-primary);
    border-bottom-color: var(--el-color-primary);
  }
}

.tab-count {
  margin-left: 4px;
  font-size: 11px;
  color: var(--el-text-color-secondary);
}

.run-log {
  flex: 1;
  min-height: 0;
  margin-top: 10px;
  overflow: auto;
  font-family: var(--el-font-family-mono, monospace);
  font-size: 12px;
  line-height: 1.6;
  background: var(--el-fill-color-light);
  border: 1px solid var(--el-border-color-lighter);
  border-radius: 8px;
}

.log-line {
  display: flex;
  gap: 8px;
  min-width: 0;
  padding: 1px 10px;
  color: var(--el-text-color-regular);
  white-space: pre-wrap;
  border-left: 3px solid transparent;

  &.lv-warn,
  &.is-skip {
    color: var(--el-color-warning);
    background: color-mix(in srgb, var(--el-color-warning) 10%, transparent);
    border-left-color: var(--el-color-warning);
  }

  &.is-ok {
    color: var(--el-color-success);
    background: color-mix(in srgb, var(--el-color-success) 8%, transparent);
    border-left-color: var(--el-color-success);
  }

  &.lv-error,
  &.is-error {
    color: var(--el-color-danger);
    background: color-mix(in srgb, var(--el-color-danger) 10%, transparent);
    border-left-color: var(--el-color-danger);
  }
}

.log-time {
  flex: 0 0 auto;
  color: var(--el-text-color-placeholder);
}

.log-message {
  min-width: 0;
  overflow-wrap: anywhere;
  word-break: break-word;
}

.run-items {
  flex: 1;
  min-height: 0;
  margin-top: 10px;
  overflow: auto;
  border: 1px solid var(--el-border-color-lighter);
  border-radius: 8px;
}

.run-item {
  display: grid;
  grid-template-columns: minmax(120px, 1fr) minmax(140px, 1.4fr);
  gap: 10px;
  padding: 7px 10px;
  font-size: 12px;
  border-bottom: 1px solid var(--el-border-color-lighter);

  &:last-child {
    border-bottom: none;
  }
}

.item-title {
  overflow: hidden;
  color: var(--el-color-primary);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.item-reason {
  overflow: hidden;
  color: var(--el-text-color-secondary);
  text-overflow: ellipsis;
  white-space: nowrap;
}

@media (max-width: 768px) {
  .run-drawer {
    width: 100vw;
    padding: 12px;
  }

  .run-item {
    grid-template-columns: 1fr;

    .item-reason {
      white-space: normal;
    }
  }
}
</style>
