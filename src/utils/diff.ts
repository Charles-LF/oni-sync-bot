/**
 * 纯函数的行级 diff 兜底。
 *
 * 正常情况下使用 MediaWiki `action=compare&difftype=unified`；
 * 只有 compare 失败或返回空时才调用这里，保证通知卡片里仍然有 `+` / `-` 行。
 * 策略是「公共前缀 + 公共后缀」：对单点替换足够准确，也绝不会漏掉增删标记。
 */

function clampContext(lines: string[], from: number, to: number): string[] {
  return lines.slice(Math.max(0, from), Math.max(0, to)).map((line) => ` ${line}`);
}

export function simpleLineDiff(oldText: string, newText: string): string {
  const a = (oldText ?? "").replace(/\r\n/g, "\n").split("\n");
  const b = (newText ?? "").replace(/\r\n/g, "\n").split("\n");

  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) {
    start++;
  }

  let endA = a.length - 1;
  let endB = b.length - 1;
  while (endA >= start && endB >= start && a[endA] === b[endB]) {
    endA--;
    endB--;
  }

  if (start > endA && start > endB) return "";

  const removedCount = endA - start + 1;
  const addedCount = endB - start + 1;
  const header = `@@ -${start + 1},${removedCount} +${start + 1},${addedCount} @@`;

  const lines = [
    header,
    ...clampContext(a, start - 3, start),
    ...a.slice(start, endA + 1).map((line) => `-${line}`),
    ...b.slice(start, endB + 1).map((line) => `+${line}`),
    ...clampContext(a, endA + 1, endA + 4),
  ];

  return lines.join("\n");
}
