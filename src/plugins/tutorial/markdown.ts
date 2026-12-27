import MarkdownIt from "markdown-it";
import { escapeCode, highlightCode } from "./highlight";
import { sanitizeHtml } from "./sanitize";

/**
 * 教程公开文章页使用的 Markdown 实例：
 * - 允许 Vditor 产生的安全 HTML（颜色高亮、图片、链接等），经白名单过滤；
 * - 任务清单 `- [ ]` / `- [x]` 渲染为禁用复选框；
 * - 代码块做轻量语法高亮，并附带语言栏与复制按钮。
 */
export function createTutorialMarkdown() {
  const md = new MarkdownIt({
    html: true,
    linkify: true,
    breaks: false,
  });

  md.renderer.rules.html_inline = (tokens: any[], idx: number) =>
    sanitizeHtml(tokens[idx].content);
  md.renderer.rules.html_block = (tokens: any[], idx: number) =>
    sanitizeHtml(tokens[idx].content);

  md.core.ruler.after("inline", "tutorial_task_list", (state: any) => {
    const tokens = state.tokens as any[];
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];
      if (
        token.type !== "inline" ||
        !Array.isArray(token.children) ||
        token.children.length === 0
      ) {
        continue;
      }
      const first = token.children[0];
      if (!first || first.type !== "text") continue;
      const match = /^\[([ xX])\]\s+/.exec(first.content);
      if (!match) continue;

      let listItemIndex = -1;
      if (
        tokens[i - 1]?.type === "paragraph_open" &&
        tokens[i - 2]?.type === "list_item_open"
      ) {
        listItemIndex = i - 2;
      } else if (tokens[i - 1]?.type === "list_item_open") {
        listItemIndex = i - 1;
      }
      if (listItemIndex < 0) continue;

      first.content = first.content.slice(match[0].length);
      const checkbox = new state.Token("task_checkbox", "", 0);
      checkbox.content = `<input class="task-list-checkbox" type="checkbox" disabled${
        match[1].toLowerCase() === "x" ? " checked" : ""
      }> `;
      token.children.unshift(checkbox);
      tokens[listItemIndex].attrJoin("class", "task-list-item");

      let depth = 0;
      for (let j = listItemIndex - 1; j >= 0; j--) {
        const type = tokens[j].type;
        if (type === "bullet_list_close" || type === "ordered_list_close") {
          depth++;
        } else if (
          type === "bullet_list_open" ||
          type === "ordered_list_open"
        ) {
          if (depth === 0) {
            const existing = tokens[j].attrGet("class") ?? "";
            if (!existing.split(/\s+/).includes("contains-task-list")) {
              tokens[j].attrJoin("class", "contains-task-list");
            }
            break;
          }
          depth--;
        }
      }
    }
  });

  md.renderer.rules.task_checkbox = (tokens: any[], idx: number) =>
    tokens[idx].content;

  // Markdown 图片语法：外链图片不发送 Referer（兼容语雀等防盗链图床）
  const defaultImageRule =
    md.renderer.rules.image ??
    ((tokens, idx, options, _env, self) =>
      self.renderToken(tokens, idx, options));
  md.renderer.rules.image = (tokens, idx, options, env, self) => {
    const token = tokens[idx];
    const src = String(token.attrGet("src") ?? "");
    if (/^https?:\/\//i.test(src)) {
      token.attrSet("referrerpolicy", "no-referrer");
    }
    return defaultImageRule(tokens, idx, options, env, self);
  };

  md.renderer.rules.fence = (tokens: any[], idx: number) => {
    const token = tokens[idx];
    const info = String(token.info ?? "").trim();
    const rawLang = (info.split(/\s+/)[0] ?? "").toLowerCase();
    const safeLang =
      rawLang.replace(/[^a-z0-9+#._-]/g, "") || "text";
    const label = safeLang === "text" ? "代码" : safeLang;
    const highlighted = highlightCode(String(token.content ?? ""), safeLang);
    return `<div class="code-block"><div class="code-head"><span class="code-lang">${escapeCode(
      label,
    )}</span><button type="button" class="code-copy-btn">复制</button></div><pre><code class="language-${escapeCode(
      safeLang,
    )}">${highlighted}</code></pre></div>\n`;
  };

  return md;
}
