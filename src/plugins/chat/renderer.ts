import { Context, Session } from "koishi";
import type { MatchResult } from "../../utils/matcher";

export interface LinkButton {
  id: string;
  render_data: {
    label: string;
    visited_label: string;
    style: number;
  };
  action: {
    type: number;
    permission: { type: number };
    data: string;
  };
}

export interface Keyboard {
  content: {
    rows: Array<{ buttons: LinkButton[] }>;
  };
}

export interface RenderablePage {
  id: number;
  title: string;
  contributor?: string;
  change_time?: string;
}

interface QQSession {
  messageId: string;
  channelId: string;
  bot: {
    internal: {
      sendMessage(channelId: string, payload: unknown): Promise<unknown>;
    };
  };
}

const QQ_STYLE_ROW_SEPARATOR = "---\n";

/**
 * 把回复内容按平台渲染并发送。
 *
 * QQ 走 markdown + 按钮键盘；其它平台返回纯文本交给 Koishi 发送。
 */
export class MessageRenderer {
  /** 归一化后的短链域名：去掉可能误填的协议与尾斜杠，下面统一拼 `https://` */
  private readonly domain: string;

  constructor(
    private readonly ctx: Context,
    domain: string,
  ) {
    this.domain = String(domain ?? "")
      .trim()
      .replace(/^https?:\/\//i, "")
      .replace(/\/+$/, "");
  }

  isQQ(session?: Session): boolean {
    return session?.platform === "qq";
  }

  /** 归一化后的短链域名（`https://` 前缀由调用方自己拼） */
  get siteDomain(): string {
    return this.domain;
  }

  async send(
    session: Session | undefined,
    content: string,
    keyboard?: Keyboard,
  ): Promise<string | undefined> {
    if (!this.isQQ(session)) return content;

    try {
      const qq = session as unknown as QQSession;
      const payload: Record<string, unknown> = {
        msg_id: qq.messageId,
        msg_type: 2,
        markdown: { content },
      };
      if (keyboard) payload.keyboard = keyboard;
      await qq.bot.internal.sendMessage(qq.channelId, payload);
      return undefined;
    } catch (error) {
      this.ctx
        .logger("oni-sync-bot")
        .warn("QQ Markdown 发送失败，降级为纯文本:", error);
      return content;
    }
  }

  async usageMessage(session?: Session): Promise<string | undefined> {
    const example = `用法：\`x 电解器\`（或 \`/查wiki 电解器\`）—— 也支持全拼 / 首字母，如 \`x dianjieqi\`、\`x djq\``;
    if (this.isQQ(session)) {
      const markdown =
        "**以下是使用说明：**\n" +
        `> ${example}\n` +
        `> GG原站点: [https://${this.domain}/gg/88888888](https://${this.domain}/gg/88888888)\n` +
        `\n> bwiki: [https://${this.domain}/bw/88888888](https://${this.domain}/bw/88888888)\n`;
      return this.send(session, markdown);
    }
    return (
      `${example}\n以下是使用说明：\nGG原站点: https://${this.domain}/gg/88888888\n` +
      `\nbwiki: https://${this.domain}/bw/88888888`
    );
  }

  async resultMessage(
    session: Session | undefined,
    page: RenderablePage,
    prefix?: string,
  ): Promise<string | undefined> {
    const hasMeta = Boolean(page.contributor || page.change_time);

    if (this.isQQ(session)) {
      let markdown = "";
      if (prefix) markdown += `**${prefix}**\n`;
      markdown += `**📖 ${page.title}**\n\n`;

      if (hasMeta) {
        markdown += QQ_STYLE_ROW_SEPARATOR;
        if (page.contributor) {
          markdown += `> **👤 最后贡献者：** ${page.contributor}\n`;
        }
        if (page.change_time) {
          markdown += `> **🕐 最后修改：** ${page.change_time}\n`;
        }
        markdown += `惟知是信  至诚若天\n${QQ_STYLE_ROW_SEPARATOR}`;
      }

      return this.send(session, markdown, this.pageKeyboard(page));
    }

    let message = "";
    if (prefix) message += `${prefix}\n`;
    message += `📖 ${page.title}\n`;

    if (hasMeta) {
      message += "--------\n";
      if (page.contributor) message += `👤 最后贡献者：${page.contributor}\n`;
      if (page.change_time) message += `🕐 最后修改：${page.change_time}\n`;
    }
    message += "惟知是信  至诚若天\n";
    message += "--------\n";
    message += `🔗 GG原站点: \`https://${this.domain}/gg/${page.id}\`\n`;
    message += `📚 bwiki: \`https://${this.domain}/bw/${page.id}\``;
    return message;
  }

  matchListKeyboard(matches: MatchResult[]): Keyboard {
    const rows: Array<{ buttons: LinkButton[] }> = [];
    for (let i = 0; i < matches.length; i += 2) {
      const buttons = matches.slice(i, i + 2).map((item) => {
        const label =
          item.title.length > 10 ? item.title.slice(0, 10) : item.title;
        return this.linkButton(
          `${item.id}`,
          label,
          `https://${this.domain}/bw/${item.id}`,
        );
      });
      rows.push({ buttons });
    }
    return { content: { rows } };
  }

  /**
   * 通用链接按钮键盘：与 matchListKeyboard 相同的排版（每行最多 2 个、
   * 标签超过 10 字截断），供教程等非 Wiki 页面复用。
   */
  linkListKeyboard(
    items: Array<{ id: string; label: string; url: string }>,
  ): Keyboard {
    const rows: Array<{ buttons: LinkButton[] }> = [];
    for (let i = 0; i < items.length; i += 2) {
      const buttons = items.slice(i, i + 2).map((item) => {
        const label =
          item.label.length > 10 ? item.label.slice(0, 10) : item.label;
        return this.linkButton(item.id, label, item.url);
      });
      rows.push({ buttons });
    }
    return { content: { rows } };
  }

  pageKeyboard(page: RenderablePage): Keyboard {
    return {
      content: {
        rows: [
          {
            buttons: [
              this.linkButton(
                `gg-${page.id}`,
                "GG 原站",
                `https://${this.domain}/gg/${page.id}`,
              ),
            ],
          },
          {
            buttons: [
              this.linkButton(
                `bw-${page.id}`,
                "Bwiki 镜像",
                `https://${this.domain}/bw/${page.id}`,
              ),
            ],
          },
          {
            buttons: [
              this.linkButton(
                `wiki-${page.id}`,
                "GG直链",
                `https://oxygennotincluded.wiki.gg/zh/${encodeURIComponent(page.title)}`,
              ),
            ],
          },
        ],
      },
    };
  }

  private linkButton(idSuffix: string, label: string, url: string): LinkButton {
    return {
      id: `btn-${idSuffix}`,
      render_data: { label, visited_label: "已打开", style: 1 },
      action: { type: 0, permission: { type: 2 }, data: url },
    };
  }
}

