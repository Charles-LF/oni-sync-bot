import { h } from "koishi";
import type { OutboundButton } from "../../services/SyncService";

/**
 * QQ 卡片 + 底部按钮。
 *
 * 官方适配器下 `qq:markdown` 与 `button-group` 会合并成同一条消息；
 * 指令按钮点击后把 `text` 填进输入框，跳转按钮直接打开 `href`。
 */
export function cardElements(
  text: string,
  buttons: OutboundButton[] = [],
): h[] {
  const elements: h[] = [h("qq:markdown", {}, text)];
  if (buttons.length > 0) {
    elements.push(
      h(
        "button-group",
        {},
        buttons.map((button, index) =>
          h(
            "button",
            {
              id: `cmd-${index}`,
              type: button.type === "input" ? "input" : "link",
              ...(button.type === "input"
                ? { text: button.text ?? "" }
                : { href: button.href ?? "" }),
              class: button.primary ? "primary" : undefined,
            },
            button.label,
          ),
        ),
      ),
    );
  }
  return elements;
}
