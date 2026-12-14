import type { SyncReporter } from "./protocol";

/**
 * 扫描阶段的进度日志节流器。
 *
 * 对账 / 增量扫描会处理成千上万条记录，逐条写日志既刷屏又拖慢任务；
 * 这里按时间窗口合并成「已处理 N 条，当前 xxx」的进度行，
 * 让控制台的实时日志流在扫描期间也持续有输出。
 */
export function createProgressLogger(
  recorder: SyncReporter | undefined,
  label: string,
  intervalMs = 3000,
): (message: string, force?: boolean) => void {
  let lastAt = 0;
  return (message, force = false) => {
    if (!recorder?.log) return;
    const now = Date.now();
    if (!force && lastAt > 0 && now - lastAt < intervalMs) return;
    lastAt = now;
    recorder.log("info", `[${label}] ${message}`);
  };
}
