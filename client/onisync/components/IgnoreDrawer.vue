<template>
  <transition name="fade">
    <div v-if="open" class="mask" @click.self="close">
      <div class="drawer ignore-drawer">
        <header class="drawer-head">
          <div>
            <h3 class="drawer-title">忽略规则</h3>
            <div class="drawer-meta">
              <span>共 {{ rules.length }} 条</span>
              <span>名称支持 * 通配 · 被忽略的页面 / 图片 / 模块永不自动同步</span>
            </div>
          </div>
          <button class="btn icon" @click="close">
            <el-icon><Close /></el-icon>
          </button>
        </header>

        <div class="ignore-form">
          <el-select v-model="draft.type" size="small" class="ignore-type">
            <el-option label="页面" value="page" />
            <el-option label="图片" value="image" />
            <el-option label="模块" value="module" />
            <el-option label="模板" value="template" />
          </el-select>
          <el-input
            v-model="draft.name"
            size="small"
            class="ignore-name-input"
            placeholder="名称，如 教程 / File:Old.png"
            @keyup.enter="add"
          />
          <el-input
            v-model="draft.reason"
            size="small"
            class="ignore-reason-input"
            placeholder="原因（可选，会显示在任务详情里）"
            @keyup.enter="add"
          />
          <button
            class="btn primary"
            :disabled="busy || !draft.name.trim()"
            @click="add"
          >
            添加
          </button>
        </div>

        <div class="ignore-tools">
          <el-input
            v-model="keyword"
            size="small"
            class="ignore-filter"
            placeholder="搜索名称 / 原因"
            clearable
          >
            <template #prefix>
              <el-icon><Search /></el-icon>
            </template>
          </el-input>
          <button class="btn" :disabled="loading" @click="reload">
            <el-icon><Refresh /></el-icon>
            刷新
          </button>
        </div>

        <div class="ignore-list">
          <div v-if="loading && rules.length === 0" class="empty">
            <p>加载中…</p>
          </div>

          <div v-for="rule in filtered" :key="rule.id" class="ignore-row">
            <span class="ignore-tag" :class="`is-${rule.type}`">
              {{ typeLabel(rule.type) }}
            </span>
            <span class="ignore-name-text" :title="rule.name">{{ rule.name }}</span>
            <span class="ignore-reason-text" :title="rule.reason">
              {{ rule.reason || "—" }}
            </span>
            <button class="btn small danger" :disabled="busy" @click="remove(rule)">
              移除
            </button>
          </div>

          <div v-if="!loading && filtered.length === 0" class="empty">
            <p>{{ rules.length === 0 ? "暂无忽略规则" : "没有匹配的规则" }}</p>
            <p class="empty-sub">
              也可以直接用命令 sync.ignore.add 添加（权限 2）
            </p>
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
import type { IgnoreRuleView } from "../types";

/**
 * 忽略规则抽屉：增删都在这里完成（权限 2）。
 *
 * 之前是页面里的一块常驻面板，占纵向空间还容易和「最近更改」抢注意力，
 * 现在改成点「忽略规则」卡片弹出的抽屉。
 */
const props = defineProps<{ open: boolean; reloadToken?: number }>();
const emit = defineEmits<{
  close: [];
  notify: [payload: { type: "success" | "warning" | "error"; message: string }];
}>();

const rules = ref<IgnoreRuleView[]>([]);
const keyword = ref("");
const loading = ref(false);
const busy = ref(false);
const draft = ref({
  type: "page" as IgnoreRuleView["type"],
  name: "",
  reason: "",
});

const filtered = computed(() => {
  const key = keyword.value.trim().toLowerCase();
  if (!key) return rules.value;
  return rules.value.filter(
    (rule) =>
      rule.name.toLowerCase().includes(key) ||
      (rule.reason ?? "").toLowerCase().includes(key),
  );
});

async function load(): Promise<void> {
  if (loading.value) return;
  loading.value = true;
  const list = await call<IgnoreRuleView[]>("sync/ignore/list");
  loading.value = false;
  if (list) rules.value = list;
}

function reload(): void {
  void load();
}

async function add(): Promise<void> {
  const name = draft.value.name.trim();
  if (!name || busy.value) return;

  busy.value = true;
  const result = await call<{
    ok: boolean;
    message: string;
    rules: IgnoreRuleView[];
  }>("sync/ignore/add", {
    type: draft.value.type,
    name,
    reason: draft.value.reason.trim(),
  });
  busy.value = false;
  if (!result) return;

  rules.value = result.rules;
  emit("notify", {
    type: result.ok ? "success" : "warning",
    message: result.message,
  });
  if (result.ok) draft.value = { ...draft.value, name: "", reason: "" };
}

async function remove(rule: IgnoreRuleView): Promise<void> {
  if (busy.value) return;
  busy.value = true;
  const result = await call<{
    ok: boolean;
    message: string;
    rules: IgnoreRuleView[];
  }>("sync/ignore/remove", { type: rule.type, name: rule.name });
  busy.value = false;
  if (!result) return;

  rules.value = result.rules;
  emit("notify", {
    type: result.ok ? "success" : "warning",
    message: result.message,
  });
}

watch(
  () => props.open,
  (open) => {
    if (!open) return;
    keyword.value = "";
    void load();
  },
  { immediate: true },
);

// 从「已熔断」抽屉点「忽略」后自增 token，面板打开时刷新
watch(
  () => props.reloadToken,
  () => {
    if (props.open) void load();
  },
);

function close(): void {
  emit("close");
}

defineExpose({ reload });
</script>

<style lang="scss" scoped>
@use "../../shared/styles/drawer.scss" as *;

.ignore-drawer {
  width: min(820px, 96vw);
}

.ignore-form {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 12px;
}

.ignore-type {
  width: 100px;
}

.ignore-name-input {
  width: 240px;
}

.ignore-reason-input {
  flex: 1;
  min-width: 180px;
}

.ignore-tools {
  display: flex;
  gap: 8px;
  align-items: center;
  margin-top: 10px;
}

.ignore-filter {
  width: 240px;
}

.ignore-list {
  flex: 1;
  min-height: 0;
  margin-top: 10px;
  overflow: auto;
  border: 1px solid var(--el-border-color-lighter);
  border-radius: 8px;
}

.ignore-row {
  display: grid;
  grid-template-columns: 56px minmax(120px, 1fr) minmax(120px, 1.4fr) auto;
  gap: 10px;
  align-items: center;
  padding: 7px 10px;
  font-size: 12px;
  border-bottom: 1px solid var(--el-border-color-lighter);

  &:last-child {
    border-bottom: none;
  }
}

.ignore-tag {
  padding: 0 6px;
  font-size: 11px;
  line-height: 18px;
  text-align: center;
  border-radius: 9px;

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
}

.ignore-name-text,
.ignore-reason-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ignore-name-text {
  font-family: var(--el-font-family-mono, monospace);
  color: var(--el-text-color-regular);
}

.ignore-reason-text {
  color: var(--el-text-color-secondary);
}

.btn.small {
  padding: 2px 8px;
  font-size: 11px;
}

@media (max-width: 768px) {
  .ignore-form {
    flex-direction: column;
  }

  .ignore-type,
  .ignore-name-input,
  .ignore-reason-input,
  .ignore-filter {
    width: 100%;
  }

  .ignore-row {
    grid-template-columns: 56px 1fr auto;
  }

  .ignore-reason-text {
    display: none;
  }
}
</style>
