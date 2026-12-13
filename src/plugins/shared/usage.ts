import type { Session } from "koishi";

/**
 * 命令层的通用交互工具。
 *
 * 目标：任何一条命令在「缺参数 / 参数写错」时都能一眼看懂怎么补，
 * 而不是只回一句 `缺少参数` 或 `参数类型不对`。
 */

/** 用法提示：需要什么 + 可直接复制的完整示例 */
export function usageNotice(
  title: string,
  details: string[],
  example: string,
): string {
  return [
    `📖 用法：${title}`,
    "",
    ...details.map((line) => `· ${line}`),
    "",
    `直接发送：${example}`,
  ].join("\n");
}

/** 解析正整数：容忍 `22` / `#22` / `＃22` 与前后空格 */
export function parsePositiveInt(raw: unknown): number | undefined {
  const text = String(raw ?? "")
    .replace(/^[#＃]/, "")
    .trim();
  if (!text) return undefined;
  const value = Number(text);
  return Number.isInteger(value) && value > 0 ? value : undefined;
}

/**
 * 缺参时追问一句，把用户引导到正确的输入。
 *
 * 只有真实会话才有 `session.prompt`；测试桩 / 非交互场景返回空串，
 * 调用方照常走「用法提示」分支。
 */
export async function askOnce(
  session: Session | undefined,
  question: string,
): Promise<string> {
  const prompt = (session as { prompt?: unknown } | undefined)?.prompt;
  if (typeof prompt !== "function") return "";
  try {
    const answer = await prompt.call(session, question);
    return String(answer ?? "").trim();
  } catch {
    return "";
  }
}

/** 带默认值的文本参数：直接取到 trim 后的值，缺省为空串 */
export function textOf(value: unknown): string {
  return String(value ?? "").trim();
}
