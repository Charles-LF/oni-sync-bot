<template>
  <k-layout>
    <el-scrollbar class="ops-page">
      <div class="ops">
        <header class="page-head">
          <div>
            <h2>服务控制</h2>
            <p class="muted">
              管理 Koishi 与 Caddy 的 systemd 服务 · 仅 4 级及以上权限可用
            </p>
          </div>
          <div class="page-tools">
            <span v-if="checkedAt" class="updated muted">
              更新于 {{ formatClock(checkedAt) }}
            </span>
            <button class="btn" :disabled="loading" @click="reload()">
              <el-icon><Refresh /></el-icon>
              刷新
            </button>
          </div>
        </header>

        <transition name="fade">
          <p v-if="toast" class="toast" :class="`is-${toast.type}`">
            {{ toast.message }}
          </p>
        </transition>

        <p v-if="error" class="notice is-error">{{ error }}</p>
        <p v-else-if="status && !status.ok" class="notice is-warning">
          部分服务状态读取失败：{{ status.error }}
        </p>

        <section v-if="system" class="summary card">
          <div class="summary-item">
            <span class="summary-label">主机</span>
            <strong>{{ system.hostname }}</strong>
          </div>
          <div class="summary-item">
            <span class="summary-label">运行时长</span>
            <strong>{{ formatUptime(system.uptimeSeconds) }}</strong>
          </div>
          <div class="summary-item">
            <span class="summary-label">负载（1/5/15 分钟）</span>
            <strong>{{ system.loadAverage.join(" / ") }}</strong>
          </div>
          <div class="summary-item">
            <span class="summary-label">内存</span>
            <strong>
              可用 {{ formatBytes(system.freeMemory) }} / 共
              {{ formatBytes(system.totalMemory) }}
            </strong>
          </div>
          <div class="summary-item">
            <span class="summary-label">Node.js</span>
            <strong>{{ system.nodeVersion }}</strong>
          </div>
        </section>

        <p v-if="!status && loading" class="loading muted">正在读取服务状态…</p>

        <div v-if="status" class="service-grid">
          <section
            v-for="service in status.services"
            :key="service.key"
            class="service card"
          >
            <header class="service-head">
              <div>
                <h3>{{ service.label }}</h3>
                <code class="unit">{{ service.unit }}</code>
              </div>
              <span class="pill" :class="stateClass(service.activeState)">
                {{ stateLabel(service.activeState) }}
              </span>
            </header>

            <p v-if="service.error" class="notice is-error compact">
              {{ service.error }}
            </p>

            <dl class="meta">
              <div>
                <dt>详细状态</dt>
                <dd>{{ service.subState || "-" }}</dd>
              </div>
              <div>
                <dt>开机自启</dt>
                <dd>{{ enabledLabel(service.unitFileState) }}</dd>
              </div>
              <div>
                <dt>PID</dt>
                <dd>{{ service.mainPid ?? "-" }}</dd>
              </div>
              <div>
                <dt>内存占用</dt>
                <dd>
                  {{
                    service.memoryBytes && service.memoryBytes > 0
                      ? formatBytes(service.memoryBytes)
                      : "-"
                  }}
                </dd>
              </div>
              <div>
                <dt>本次启动</dt>
                <dd>{{ formatDateTime(service.activeSince ?? undefined) }}</dd>
              </div>
              <div>
                <dt>累计重启</dt>
                <dd>{{ service.restarts ?? "-" }}</dd>
              </div>
            </dl>

            <div class="actions">
              <button
                class="btn primary"
                :disabled="busy || service.activeState === 'active'"
                @click="run(service, 'start')"
              >
                启动
              </button>
              <button
                class="btn danger"
                :disabled="
                  busy ||
                  service.activeState === 'inactive' ||
                  service.activeState === 'unknown'
                "
                @click="run(service, 'stop')"
              >
                停止
              </button>
              <button
                class="btn"
                :disabled="busy || service.activeState === 'unknown'"
                @click="run(service, 'restart')"
              >
                重启
              </button>
              <button
                class="btn"
                :disabled="
                  busy ||
                  service.activeState === 'inactive' ||
                  service.activeState === 'unknown'
                "
                @click="run(service, 'reload')"
              >
                重载
              </button>
            </div>

            <p class="hint muted">
              <template v-if="service.key === 'koishi'">
                重载会走 systemd 的 reload-or-restart；Koishi 没有热重载，会回退为重启。
                停止后本控制台也会下线，需要 SSH 执行
                <code>systemctl start koishi</code> 恢复。
              </template>
              <template v-else>
                Caddy 的「重载」是零中断热加载配置；停止或重启会让 HTTPS
                站点短暂不可用，停止后将无法从本面板恢复，需要 SSH 执行
                <code>systemctl start caddy</code>。
              </template>
            </p>
          </section>
        </div>
      </div>
    </el-scrollbar>
  </k-layout>
</template>

<script lang="ts" setup>
import { onBeforeUnmount, onMounted, ref } from "vue";
import { Refresh } from "@element-plus/icons-vue";
import { send } from "@koishijs/client";
import { formatDateTime, formatClock } from "../shared/time";
import type {
  OpsAction,
  OpsActionResult,
  OpsServiceStatus,
  OpsStatusResult,
} from "./types";

/**
 * 服务运维面板（控制台 /admin）。
 *
 * 后端 listener 要求 authority >= 4，并且会再次检查登录态；页面只负责
 * 展示状态与发动作。停止 Koishi/Caddy 会让面板本身失联，因此危险动作
 * 都先二次确认，并明确提示恢复方式。
 */

type ToastType = "success" | "warning" | "error";

const REFRESH_INTERVAL_MS = 10_000;
const ACTION_LABELS: Record<OpsAction, string> = {
  start: "启动",
  stop: "停止",
  restart: "重启",
  reload: "重载",
};

const loading = ref(false);
const busy = ref(false);
const status = ref<OpsStatusResult | null>(null);
const checkedAt = ref(0);
const error = ref("");
const toast = ref<{ type: ToastType; message: string } | null>(null);
let toastTimer: number | undefined;
let refreshTimer: number | undefined;

const system = ref<OpsStatusResult["system"] | null>(null);

function showToast(type: ToastType, message: string, duration = 5000): void {
  toast.value = { type, message };
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    toast.value = null;
  }, duration);
}

function errorText(raw: unknown): string {
  const text =
    raw instanceof Error
      ? raw.message
      : typeof raw === "string"
        ? raw
        : (raw as { message?: string })?.message || String(raw ?? "");
  if (/unauthorized/i.test(text) || /权限/.test(text)) {
    return "需要登录控制台且权限等级达到 4 级";
  }
  return text || "请求失败";
}

async function invoke<T>(event: string, payload?: unknown): Promise<T> {
  try {
    return (await (send as any)(event, payload)) as T;
  } catch (raw) {
    throw new Error(errorText(raw));
  }
}

function stateLabel(state?: string): string {
  switch (state) {
    case "active":
      return "运行中";
    case "activating":
      return "启动中";
    case "deactivating":
      return "停止中";
    case "failed":
      return "启动失败";
    case "inactive":
      return "已停止";
    default:
      return state || "未知";
  }
}

function stateClass(state?: string): string {
  if (state === "active") return "is-running";
  if (state === "failed") return "is-failed";
  if (state === "activating" || state === "deactivating") return "is-pending";
  return "is-stopped";
}

function enabledLabel(value?: string): string {
  switch (value) {
    case "enabled":
    case "enabled-runtime":
      return "已启用";
    case "disabled":
      return "未启用";
    case "static":
      return "static";
    case "masked":
      return "已屏蔽";
    default:
      return value || "-";
  }
}

function formatBytes(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let size = value;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit++;
  }
  return `${size >= 10 || unit === 0 ? size.toFixed(0) : size.toFixed(1)} ${units[unit]}`;
}

function formatUptime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "-";
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (days > 0) return `${days} 天 ${hours} 小时`;
  if (hours > 0) return `${hours} 小时 ${minutes} 分钟`;
  return `${minutes} 分钟`;
}

async function reload(silent = false): Promise<void> {
  if (loading.value) return;
  loading.value = true;
  if (!silent) error.value = "";
  try {
    const result = await invoke<OpsStatusResult>("ops/status");
    status.value = result;
    system.value = result.system;
    checkedAt.value = result.checkedAt;
    error.value = "";
  } catch (raw) {
    const message = errorText(raw);
    error.value = message;
    if (!silent) showToast("error", message);
  } finally {
    loading.value = false;
  }
}

function confirmAction(service: OpsServiceStatus, action: OpsAction): boolean {
  const label = ACTION_LABELS[action];
  if (service.key === "koishi") {
    if (action === "stop") {
      return window.confirm(
        "停止 Koishi 后本控制台也会随之下线，需要 SSH 登录服务器执行 " +
          "systemctl start koishi 才能恢复。确定继续？",
      );
    }
    if (action === "restart" || action === "reload") {
      return window.confirm(
        `将${label} Koishi，控制台会短暂断开并自动重连。确定继续？`,
      );
    }
    return true;
  }

  if (action === "stop") {
    return window.confirm(
      "停止 Caddy 后 HTTPS 站点将无法访问（包括本面板），需要 SSH 登录服务器执行 " +
        "systemctl start caddy 才能恢复。确定继续？",
    );
  }
  if (action === "restart") {
    return window.confirm("重启 Caddy 会中断 HTTPS 连接几秒钟。确定继续？");
  }
  return true;
}

async function run(service: OpsServiceStatus, action: OpsAction): Promise<void> {
  if (busy.value) return;
  if (!confirmAction(service, action)) return;

  busy.value = true;
  try {
    const result = await invoke<OpsActionResult>("ops/action", {
      service: service.key,
      action,
    });
    showToast(
      result.ok ? "success" : "warning",
      result.message,
      service.key === "koishi" ? 8000 : 5000,
    );
    // 给 systemd 一点时间落状态；Koishi 重启时控制台会断线重连
    window.setTimeout(
      () => void reload(true),
      service.key === "koishi" && action !== "start" ? 3000 : 1200,
    );
  } catch (raw) {
    const message = errorText(raw);
    error.value = message;
    showToast("error", message);
  } finally {
    busy.value = false;
  }
}

onMounted(() => {
  void reload();
  refreshTimer = window.setInterval(() => void reload(true), REFRESH_INTERVAL_MS);
});

onBeforeUnmount(() => {
  window.clearInterval(refreshTimer);
  window.clearTimeout(toastTimer);
});
</script>

<style lang="scss" scoped>
@use "../shared/styles/drawer.scss" as *;

.ops-page {
  height: 100%;
  padding: 16px;
  color: var(--el-text-color-primary);
}

.ops {
  display: flex;
  flex-direction: column;
  gap: 12px;
  max-width: 1100px;
  margin: 0 auto;
}

.page-head {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  align-items: flex-end;
  justify-content: space-between;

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
  gap: 10px;
  align-items: center;
}

.updated {
  white-space: nowrap;
}

.card {
  padding: 14px 16px;
  background: var(--el-bg-color);
  border: 1px solid var(--el-border-color-lighter);
  border-radius: 12px;
}

.summary {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
  gap: 12px 18px;
}

.summary-item {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}

.summary-label {
  font-size: 11px;
  color: var(--el-text-color-secondary);
}

.summary-item strong {
  overflow: hidden;
  font-size: 13px;
  font-weight: 600;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.service-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(340px, 1fr));
  gap: 14px;
}

.service {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.service-head {
  display: flex;
  gap: 10px;
  align-items: flex-start;
  justify-content: space-between;

  h3 {
    margin: 0 0 4px;
    font-size: 16px;
  }
}

.unit {
  padding: 1px 6px;
  font-size: 11px;
  color: var(--el-text-color-secondary);
  background: var(--el-fill-color-light);
  border-radius: 5px;
}

.pill {
  flex: none;
  padding: 2px 9px;
  font-size: 11px;
  line-height: 18px;
  white-space: nowrap;
  border-radius: 10px;

  &.is-running {
    color: var(--el-color-success);
    background: color-mix(in srgb, var(--el-color-success) 14%, transparent);
  }

  &.is-stopped {
    color: var(--el-text-color-secondary);
    background: var(--el-fill-color);
  }

  &.is-pending {
    color: var(--el-color-warning);
    background: color-mix(in srgb, var(--el-color-warning) 16%, transparent);
  }

  &.is-failed {
    color: var(--el-color-danger);
    background: color-mix(in srgb, var(--el-color-danger) 14%, transparent);
  }
}

.meta {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px 14px;
  padding: 10px 12px;
  margin: 0;
  /* Koishi 暗色主题只覆盖了 --el-fill-color-light，未覆盖 -lighter（会变成白底白字） */
  background: var(--el-fill-color-light);
  border-radius: 9px;

  div {
    min-width: 0;
  }

  dt {
    margin-bottom: 2px;
    font-size: 11px;
    color: var(--el-text-color-secondary);
  }

  dd {
    margin: 0;
    overflow: hidden;
    font-size: 12px;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
}

.actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;

  .btn {
    flex: 1 1 auto;
    justify-content: center;
    padding: 7px 10px;
  }
}

.hint {
  margin: 0;
  line-height: 1.6;

  code {
    padding: 1px 5px;
    font-size: 11px;
    background: var(--el-fill-color);
    border-radius: 4px;
  }
}

.notice {
  padding: 8px 12px;
  margin: 0;
  font-size: 12px;
  line-height: 1.5;
  overflow-wrap: anywhere;
  border-radius: 8px;

  &.compact {
    padding: 6px 9px;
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

.toast {
  padding: 8px 12px;
  margin: 0;
  font-size: 12px;
  line-height: 1.5;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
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

.loading {
  padding: 30px 0;
  text-align: center;
}

.fade-enter-active,
.fade-leave-active {
  transition: opacity 0.18s;
}

.fade-enter-from,
.fade-leave-to {
  opacity: 0;
}

@media (max-width: 640px) {
  .ops-page {
    padding: 10px;
  }

  .service-grid {
    grid-template-columns: 1fr;
  }

  .summary {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
</style>
