<template>
  <transition name="fade">
    <div v-if="open" class="mask" @click.self="close">
      <div class="drawer snapshot-drawer">
        <header class="drawer-head">
          <div>
            <h3 class="drawer-title">{{ title }}</h3>
            <div class="drawer-meta">
              <span>共 {{ total }} 条</span>
              <span v-if="status === 'error'">连续失败 3 次后自动熔断，可重试或加入忽略名单</span>
              <span v-else>页面 / 图片会自动处理；模块需点「立即同步」手动同步</span>
            </div>
          </div>
          <button class="btn icon" @click="close">
            <el-icon><Close /></el-icon>
          </button>
        </header>

        <div class="snapshot-tools">
          <el-input
            v-model="keyword"
            size="small"
            placeholder="搜索标题"
            clearable
          >
            <template #prefix>
              <el-icon><Search /></el-icon>
            </template>
          </el-input>
          <button class="btn" :disabled="loading" @click="load(true)">
            <el-icon><Refresh /></el-icon>
            刷新
          </button>
          <button
            v-if="status === 'error'"
            class="btn primary"
            :disabled="busy || total === 0"
            @click="retryAll"
          >
            全部重试
          </button>
        </div>

        <div class="snapshot-list">
          <div v-if="loading && entries.length === 0" class="empty">
            <p>加载中…</p>
          </div>

          <div v-for="row in entries" :key="row.snapshotId" class="snapshot-row">
            <span class="row-type" :class="`is-${row.type}`">{{ typeLabel(row.type) }}</span>
            <span class="row-title" :title="row.title">{{ row.title }}</span>
            <span class="row-meta">
              <span v-if="row.retryCount > 0" class="is-danger">失败 {{ row.retryCount }} 次</span>
              <span v-else-if="(row.type === 'module' || row.type === 'template')" class="is-manual">需手动同步</span>
              <span v-else>版本 {{ row.version || "—" }}</span>
            </span>
            <span class="row-actions">
              <button
                v-if="status === 'error'"
                class="btn small"
                :disabled="busy"
                @click="retryOne(row)"
              >
                重试
              </button>
              <button
                class="btn small primary"
                :disabled="busy"
                @click="syncOne(row)"
              >
                立即同步
              </button>
              <button
                class="btn small danger"
                :disabled="busy"
                @click="ignoreOne(row)"
              >
                忽略
              </button>
            </span>
          </div>

          <button
            v-if="entries.length < total"
            class="load-more"
            :disabled="loading"
            @click="load(false)"
          >
            {{ loading ? "加载中…" : `加载更多（还有 ${total - entries.length} 条）` }}
          </button>

          <div v-if="!loading && entries.length === 0" class="empty">
            <p>{{ status === "error" ? "没有熔断条目" : "没有待同步条目" }}</p>
            <p class="empty-sub">列表会随对账结果自动更新</p>
          </div>
        </div>
      </div>
    </div>
  </transition>
</template>

<script lang="ts" setup>
import { computed, ref, watch } from "vue";
import { Close, Refresh, Search } from "@element-plus/icons-vue";
import { call } from "../../shared/rpc";
import { typeLabel } from "../format";
import type {
  SnapshotActionResult,
  SnapshotFilter,
  SnapshotPage,
  SyncSnapshotView,
} from "../types";

/**
 * 待同步 / 已熔断明细抽屉。
 *
 * 所有操作都需要权限 2：
 * - 重试：把熔断条目重置为 pending；
 * - 立即同步：强制同步单条；
 * - 忽略：写入上方「忽略规则」面板，并把该条目标记为已处理。
 */
const props = defineProps<{ open: boolean; status: SnapshotFilter }>();
const emit = defineEmits<{
  close: [];
  notify: [payload: { type: "success" | "warning" | "error"; message: string }];
  changed: [kind: "retry" | "ignore" | "sync"];
}>();

const PAGE_SIZE = 50;

const entries = ref<SyncSnapshotView[]>([]);
const total = ref(0);
const keyword = ref("");
const loading = ref(false);
const busy = ref(false);

const title = computed(() =>
  props.status === "error" ? "已熔断条目" : "待同步条目",
);

async function load(reset: boolean): Promise<void> {
  if (loading.value) return;
  loading.value = true;

  const page = await call<SnapshotPage>("sync/snapshot/list", {
    status: props.status,
    offset: reset ? 0 : entries.value.length,
    limit: PAGE_SIZE,
    keyword: keyword.value.trim() || undefined,
  });

  loading.value = false;
  if (!page) return;
  entries.value = reset ? page.entries : [...entries.value, ...page.entries];
  total.value = page.total;
}

async function run(
  event: string,
  payload: Record<string, unknown>,
  kind: "retry" | "ignore" | "sync",
): Promise<void> {
  if (busy.value) return;
  busy.value = true;
  const result = await call<SnapshotActionResult>(event, payload);
  busy.value = false;
  if (!result) return;

  emit("notify", {
    type: result.ok ? "success" : "warning",
    message: result.message,
  });
  emit("changed", kind);
  await load(true);
}

function retryOne(row: SyncSnapshotView): void {
  void run("sync/snapshot/retry", { snapshotId: row.snapshotId }, "retry");
}

function syncOne(row: SyncSnapshotView): void {
  void run("sync/snapshot/sync", { snapshotId: row.snapshotId }, "sync");
}

function ignoreOne(row: SyncSnapshotView): void {
  void run(
    "sync/snapshot/ignore",
    { snapshotId: row.snapshotId, reason: "控制台手动忽略" },
    "ignore",
  );
}

function retryAll(): void {
  if (busy.value) return;
  busy.value = true;
  void (async () => {
    const result = await call<SnapshotActionResult>("sync/snapshot/retryAll");
    busy.value = false;
    if (!result) return;
    emit("notify", {
      type: result.ok ? "success" : "warning",
      message: result.message,
    });
    emit("changed", "retry");
    await load(true);
  })();
}

function close(): void {
  emit("close");
}

let debounce: number | undefined;
watch(keyword, () => {
  window.clearTimeout(debounce);
  debounce = window.setTimeout(() => void load(true), 300);
});

watch(
  () => [props.open, props.status] as const,
  ([open]) => {
    if (!open) return;
    entries.value = [];
    total.value = 0;
    void load(true);
  },
  { immediate: true },
);

defineExpose({ reload: () => load(true) });
</script>

<style lang="scss" scoped>
@use "../../shared/styles/drawer.scss" as *;

.snapshot-drawer {
  width: min(820px, 96vw);
}

.snapshot-tools {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 10px;

  :deep(.el-input) {
    width: 240px;
  }
}

.snapshot-list {
  flex: 1;
  min-height: 0;
  margin-top: 10px;
  overflow: auto;
  border: 1px solid var(--el-border-color-lighter);
  border-radius: 8px;
}

.snapshot-row {
  display: grid;
  grid-template-columns: 56px minmax(120px, 1fr) 110px auto;
  gap: 10px;
  align-items: center;
  padding: 7px 10px;
  font-size: 12px;
  border-bottom: 1px solid var(--el-border-color-lighter);

  &:last-child {
    border-bottom: none;
  }
}

.row-type {
  padding: 0 6px;
  font-size: 11px;
  line-height: 18px;
  text-align: center;
  border-radius: 8px;

  &.is-page {
    color: var(--el-color-primary);
    background: color-mix(in srgb, var(--el-color-primary) 16%, transparent);
  }

  &.is-image {
    color: var(--el-color-success);
    background: color-mix(in srgb, var(--el-color-success) 16%, transparent);
  }

  &.is-module {
    color: var(--el-color-warning);
    background: color-mix(in srgb, var(--el-color-warning) 16%, transparent);
  }

  &.is-template {
    color: var(--el-color-info);
    background: color-mix(in srgb, var(--el-color-info) 16%, transparent);
  }
}

.row-title {
  overflow: hidden;
  color: var(--el-text-color-primary);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.row-meta {
  overflow: hidden;
  color: var(--el-text-color-secondary);
  text-overflow: ellipsis;
  white-space: nowrap;

  .is-danger {
    color: var(--el-color-danger);
  }

  .is-manual {
    color: var(--el-color-warning);
  }
}

.row-actions {
  display: flex;
  gap: 6px;
  justify-content: flex-end;
}

.btn.small {
  padding: 2px 8px;
  font-size: 11px;
}

.load-more {
  width: 100%;
  padding: 9px;
  font-size: 12px;
  color: var(--el-color-primary);
  cursor: pointer;
  background: transparent;
  border: none;

  &:hover {
    background: var(--el-fill-color-light);
  }
}

@media (max-width: 768px) {
  .snapshot-drawer {
    width: 100vw;
    padding: 12px;
  }

  .snapshot-row {
    grid-template-columns: 48px 1fr;

    .row-meta {
      grid-column: 2;
    }

    .row-actions {
      grid-column: 1 / -1;
      justify-content: flex-start;
      padding-top: 4px;
    }
  }
}
</style>
