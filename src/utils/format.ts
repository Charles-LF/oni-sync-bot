/**
 * 纯文本格式化入口。
 *
 * 具体实现按领域拆在 ./format/ 下；这里只做转发，
 * 既有 `import { xxx } from "../utils/format"` 无需改动。
 */
export * from "./format/common";
export * from "./format/page";
export * from "./format/feedback";
export * from "./format/watched";
