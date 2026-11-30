<template>
  <k-layout>
    <el-scrollbar class="wiki-stats-page">
      <div class="wiki-stats">
        <header class="page-head">
          <div>
            <h2>Wiki 数据看板</h2>
            <p class="muted">
              最近 {{ days }} 天的查询热度与编辑贡献 · 数据缓存 5 分钟，避免频繁扫表
            </p>
          </div>
          <div class="page-tools">
            <el-select v-model="days" size="small" class="range-select">
              <el-option
                v-for="item in RANGE_OPTIONS"
                :key="item"
                :label="`最近 ${item} 天`"
                :value="item"
              />
            </el-select>
            <button class="btn" :disabled="loading" @click="reload(true)">
              <el-icon><Refresh /></el-icon>
              刷新
            </button>
          </div>
        </header>

        <div class="grid">
          <!-- ───────────────── 区块 A：查询关键字 Top 50 ───────────────── -->
          <section class="card">
            <header class="card-head">
              <h3>🔍 查询关键字 Top {{ limit }}</h3>
              <span class="muted">共 {{ keywordTotal }} 次查询</span>
            </header>

            <div v-if="keywords.length === 0" class="empty">
              <p>{{ loading ? "加载中…" : "暂无查询记录" }}</p>
              <p class="empty-sub">
                群友使用 x / 查wiki 查询后，这里会统计最常被查的词
              </p>
            </div>

            <template v-else>
              <div class="bar-list">
                <div
                  v-for="(row, index) in topKeywords"
                  :key="row.keyword"
                  class="bar-row"
                >
                  <span class="rank" :class="rankClass(index)">{{ index + 1 }}</span>
                  <span class="bar-label" :title="row.keyword">{{ row.keyword }}</span>
                  <span class="bar-track">
                    <span
                      class="bar-fill"
                      :style="{ width: barWidth(row.count, keywordMax) }"
                    />
                  </span>
                  <span class="bar-value">{{ row.count }}</span>
                </div>
              </div>

              <el-table
                :data="keywords"
                size="small"
                height="360"
                class="rank-table"
              >
                <el-table-column type="index" label="排名" width="64" />
                <el-table-column prop="keyword" label="关键字" show-overflow-tooltip />
                <el-table-column prop="count" label="查询次数" width="110" align="right" />
              </el-table>
            </template>
          </section>

          <!-- ───────────────── 区块 B：编辑排行榜 Top 50 ───────────────── -->
          <section class="card">
            <header class="card-head">
              <h3>✍️ 编辑排行榜 Top {{ limit }}</h3>
              <span class="muted">共 {{ editorTotal }} 次编辑</span>
            </header>

            <div v-if="editors.length === 0" class="empty">
              <p>{{ loading ? "加载中…" : "暂无编辑记录" }}</p>
              <p class="empty-sub">增量对账抓到原站编辑后，这里会统计贡献者</p>
            </div>

            <template v-else>
              <el-table
                :data="editors"
                size="small"
                height="432"
                class="rank-table"
              >
                <el-table-column type="index" label="排名" width="64" />
                <el-table-column prop="user" label="用户名" show-overflow-tooltip />
                <el-table-column prop="edits" label="编辑次数" width="100" align="right" />
                <el-table-column label="累计字节" width="120" align="right">
                  <template #default="{ row }">
                    <span :class="sizeClass(row.bytes)">{{ formatBytes(row.bytes) }}</span>
                  </template>
                </el-table-column>
              </el-table>
            </template>
          </section>
        </div>
      </div>
    </el-scrollbar>
  </k-layout>
</template>

<script lang="ts" setup>
import { computed, onMounted, ref, watch } from "vue";
import { Refresh } from "@element-plus/icons-vue";
import { call } from "../shared/rpc";
import type { EditorRankRow, KeywordRankRow, RankResult } from "./types";

/**
 * Wiki 数据看板。
 *
 * 两个区块各自独立加载，任一接口失败不影响另一块；
 * 后端已做 5 分钟缓存，切天数会换缓存键。
 */
const RANGE_OPTIONS = [7, 30, 90] as const;
const limit = 50;

const days = ref<number>(30);
const loading = ref(false);
const keywords = ref<KeywordRankRow[]>([]);
const editors = ref<EditorRankRow[]>([]);
const keywordTotal = ref(0);
const editorTotal = ref(0);

/** 横向柱状图只画前 10 条，其余交给表格 */
const topKeywords = computed(() => keywords.value.slice(0, 10));
const keywordMax = computed(() =>
  Math.max(1, ...topKeywords.value.map((row) => row.count)),
);

function barWidth(value: number, max: number): string {
  return `${Math.max(4, Math.round((value / max) * 100))}%`;
}

function rankClass(index: number): string {
  if (index === 0) return "is-top1";
  if (index === 1) return "is-top2";
  if (index === 2) return "is-top3";
  return "";
}

function formatBytes(bytes: number): string {
  if (!bytes) return "±0";
  return bytes > 0 ? `+${bytes}` : `${bytes}`;
}

function sizeClass(bytes: number): string {
  if (bytes > 0) return "plus";
  if (bytes < 0) return "minus";
  return "zero";
}

async function reload(force = false): Promise<void> {
  if (loading.value) return;
  loading.value = true;

  const payload = { days: days.value, limit, refresh: force };
  const [keywordResult, editorResult] = await Promise.all([
    call<RankResult<KeywordRankRow>>("wiki/keyword-rank", payload),
    call<RankResult<EditorRankRow>>("wiki/editor-rank", payload),
  ]);

  loading.value = false;
  if (keywordResult) {
    keywords.value = keywordResult.entries;
    keywordTotal.value = keywordResult.total;
  }
  if (editorResult) {
    editors.value = editorResult.entries;
    editorTotal.value = editorResult.total;
  }
}

watch(days, () => void reload());
onMounted(() => void reload());
</script>

<style lang="scss" scoped>
@use "../shared/styles/drawer.scss" as *;

.wiki-stats-page {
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
  margin-bottom: 14px;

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

.range-select {
  width: 120px;
}

.grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(360px, 1fr));
  gap: 14px;
}

.card {
  display: flex;
  flex-direction: column;
  padding: 14px 16px;
  background: var(--el-bg-color);
  border: 1px solid var(--el-border-color-lighter);
  border-radius: 12px;
}

.card-head {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: baseline;
  justify-content: space-between;
  margin-bottom: 10px;

  h3 {
    margin: 0;
    font-size: 14px;
    font-weight: 600;
  }
}

.bar-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-bottom: 12px;
}

.bar-row {
  display: grid;
  grid-template-columns: 26px minmax(80px, 150px) 1fr 48px;
  gap: 8px;
  align-items: center;
  font-size: 12px;
}

.rank {
  font-variant-numeric: tabular-nums;
  color: var(--el-text-color-secondary);
  text-align: center;

  &.is-top1 {
    font-weight: 700;
    color: #d4a017;
  }

  &.is-top2 {
    font-weight: 700;
    color: #8c8c8c;
  }

  &.is-top3 {
    font-weight: 700;
    color: #b06a35;
  }
}

.bar-label {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.bar-track {
  height: 8px;
  overflow: hidden;
  background: var(--el-fill-color-light);
  border-radius: 4px;
}

.bar-fill {
  display: block;
  height: 100%;
  background: linear-gradient(
    90deg,
    var(--el-color-primary-light-5),
    var(--el-color-primary)
  );
  border-radius: 4px;
}

.bar-value {
  font-variant-numeric: tabular-nums;
  color: var(--el-text-color-regular);
  text-align: right;
}

.rank-table {
  :deep(.el-table__cell) {
    font-size: 12px;
  }
}

.plus {
  color: var(--el-color-success);
}

.minus {
  color: var(--el-color-danger);
}

.zero {
  color: var(--el-text-color-secondary);
}

@media (max-width: 768px) {
  .wiki-stats-page {
    padding: 10px;
  }

  .grid {
    grid-template-columns: 1fr;
  }
}
</style>
