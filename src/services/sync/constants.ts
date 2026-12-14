import type { SnapshotType } from "../DatabaseService";

/** MediaWiki 命名空间号 */
export const MODULE_NAMESPACE = 828;
export const TEMPLATE_NAMESPACE = 10;
export const FILE_NAMESPACE = 6;

export function typeOfNamespace(ns: number | undefined): SnapshotType | undefined {
  if (ns === MODULE_NAMESPACE) return "module";
  if (ns === TEMPLATE_NAMESPACE) return "template";
  if (ns === FILE_NAMESPACE) return "image";
  if (ns === 0 || ns === undefined) return "page";
  return undefined;
}

/** 对账时每批处理的标题数 */
export const META_BATCH = 50;

/** 单条失败达到该次数即熔断（转 error，不再自动重试） */
export const MAX_RETRY = 3;

/** 每轮对账最多做正文校验的无标记页面数（避免把两边 API 打爆） */
export const PAGE_VERIFY_PER_RUN = 50;

/** 解析轮转游标：非法值一律按 0 处理 */
export function parseVerifyCursor(raw: string): number {
  const value = Number(raw);
  return Number.isInteger(value) && value > 0 ? value : 0;
}
