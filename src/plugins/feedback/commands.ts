import type { Context, Session } from "koishi";
import type { FeedbackPlugin } from "./index";
import { getErrorMessage, logger } from "../../utils/tools";
import type { OutboundButton } from "../../services/sync";
import { notifyAdmins, notifyComment } from "./notify";
import { cardElements } from "../../utils/card";
import { askOnce, parsePositiveInt as parseTicketId, usageNotice } from "../../utils/usage";
import { formatFeedbackAccepted, formatFeedbackListCard, formatFeedbackThread } from "../../utils/format";
import { resolveTutorialBaseUrl } from "../tutorial/router";
import {
  extractImageSources,
  formatImageRefs,
  stripImageMarkup,
} from "./images";

/**
 * 取一个能让人看懂的名字：优先 QQ 群名片，其次通用用户名。
 *
 * 适配器拿不到对应字段时会返回 undefined，这里逐级回落；
 * 两边都没有时固定用 Charles，避免卡片上出现一长串 openid。
 */
function resolveDisplayName(session?: Session): string {
  const candidates = [
    (session as any)?.qq?.d?.author?.member_nickname,
    session?.author?.name,
  ];
  for (const value of candidates) {
    const name = typeof value === "string" ? value.trim() : "";
    if (name) return name;
  }
  return "Charles";
}


/**
 * 工单命令的注册逻辑：`feedback` / 回复 / 补充 / 关单 / 列表 / 详情。
 *
 * 从 FeedbackPlugin 拆出，插件类只保留权限判断、推送与生命周期。
 */
/** 管理员工单权限（回复 / 查看他人） */
const ADMIN_AUTHORITY = 2;
const MAX_FEEDBACK_TEXT_LENGTH = 2000;
const MAX_FEEDBACK_CLOSE_REASON_LENGTH = 500;

export function registerCommands(host: FeedbackPlugin, ctx: Context): void {
    ctx
      .command(
        "feedback [content:text]",
        "提交反馈 / 工单，管理员回复后会在此通知你",
      )
      .alias("反馈")
      .action(async ({ session }, content = "") => {
        const imageSources = extractImageSources(session);
        let text = stripImageMarkup(content);
        if (!text && imageSources.length === 0) {
          const answer = await askOnce(
            session,
            "请直接发送你的反馈内容（例如：页面 XX 的耗电数据不对）：",
          );
          for (const source of extractImageSources({ content: answer })) {
            if (!imageSources.some((item) => item.src === source.src)) {
              imageSources.push(source);
            }
          }
          text = stripImageMarkup(answer);
        }
        if (!text && imageSources.length === 0) {
          return usageNotice("提交反馈 / 工单", [
            "内容：你遇到的问题或建议，提交后会生成一张工单",
            "可以附带图片：直接和反馈内容一起发送截图即可，网页与 QQ 群都能查看",
            "管理员回复后会推送到本群；同一问题补充请用「补充反馈 <工单号> <内容>」",
          ], "反馈 页面 XX 的耗电数据不对");
        }
        if (!session?.channelId) {
          return "❌ 当前会话没有频道信息，无法提交反馈";
        }
        if (text.length > 2000) {
          return "❌ 反馈内容太长（上限 2000 字），请精简后重试";
        }

        // 防刷屏：同一用户冷却期内只受理一条（默认 10 分钟，配置可调）
        const cooldownMs =
          Math.max(0, host.config.feedbackCooldownMinutes ?? 10) * 60_000;
        const userId = String(session.userId ?? "");
        if (cooldownMs > 0 && userId) {
          try {
            const last = await ctx.oniDb.latestFeedbackOf(userId);
            const wait = last ? last.createdAt + cooldownMs - Date.now() : 0;
            if (wait > 0) {
              const minutes = Math.max(1, Math.ceil(wait / 60_000));
              return [
                `⏳ 你刚提交过工单 #${last!.id}，请 ${minutes} 分钟后再试。`,
                `如果是同一个问题的补充，用「补充反馈 ${last!.id} <内容>」直接追加。`,
              ].join("\n");
            }
          } catch (error) {
            // 冷却检查失败不该拦住正常提交
            logger.debug(`[反馈] 冷却检查失败：${getErrorMessage(error)}`);
          }
        }

        try {
          const savedImages =
            imageSources.length > 0
              ? await host.images.saveSources(ctx, imageSources)
              : { images: [], failed: 0, errors: [] };
          if (!text && savedImages.images.length === 0) {
            return "❌ 图片保存失败（可能是图片过大或格式不支持），请补充文字说明后重试";
          }
          const row = await ctx.oniDb.createFeedback({
            userId,
            userName: resolveDisplayName(session),
            channelId: String(session.channelId),
            platform: session.platform,
            content: text,
            images: savedImages.images,
          });
          logger.info(
            `[反馈] #${row.id} 来自 ${row.userName || row.userId || "未知"} @ ${row.channelId}`,
          );
          notifyAdmins(ctx, host.config, row);

          // 回推走的是主动消息：本群没开权限时，在被动回复里提前说明，
          // 并给出反馈页入口，避免用户以为被忽略了。
          const proactive = await host.proactiveState(session);
          if (proactive.known && !proactive.allowed) {
            const feedbackUrl = ctx.oniSync.feedbackPageUrl();
            const card = formatFeedbackAccepted({
              id: row.id,
              platform: session.platform,
              allowProactive: false,
              feedbackUrl,
              createdAt: row.createdAt,
            });
            logger.warn(
              `[反馈] #${row.id} 所在群 ${session.channelId} 未开启主动消息，已提示用户`,
            );
            return session.platform === "qq"
              ? cardElements(card, [
                  {
                    label: "📮 查看反馈页",
                    type: "link",
                    href: feedbackUrl,
                    primary: true,
                  },
                ])
              : card;
          }

          if (session.platform === "qq") {
            // 同样用卡片回执：底部按钮一键打开工单详情 / 网页
            const feedbackUrl = ctx.oniSync.feedbackPageUrl();
            const ticketUrl = feedbackUrl
              ? `${feedbackUrl.replace(/\/+$/, "")}/t/${row.id}`
              : "";
            const buttons: OutboundButton[] = [
              {
                label: "🔍 查看进度",
                type: "input",
                text: `/反馈详情 ${row.id}`,
                primary: true,
              },
            ];
            if (ticketUrl) {
              buttons.push({
                label: "🌐 网页查看",
                type: "link",
                href: ticketUrl,
              });
            }
            return cardElements(
              formatFeedbackAccepted({
                id: row.id,
                platform: "qq",
                allowProactive: true,
                feedbackUrl: ticketUrl,
                createdAt: row.createdAt,
              }),
              buttons,
            );
          }

          const feedbackUrl = ctx.oniSync.feedbackPageUrl();
          const ticketUrl = feedbackUrl
            ? `${feedbackUrl.replace(/\/+$/, "")}/t/${row.id}`
            : "";
          return [
            `✅ 反馈已提交，工单号：#${row.id}`,
            `管理员回复后会推送到本群；也可以随时用「反馈详情 ${row.id}」查看进度。`,
            ...(ticketUrl ? [`🌐 工单网页：${ticketUrl}`] : []),
          ].join("\n");
        } catch (error) {
          logger.error(`[反馈] 提交失败：${getErrorMessage(error)}`);
          return `❌ 提交失败：${getErrorMessage(error)}`;
        }
      });

    ctx
      .command(
        "feedback.reply [id:string] [content:text]",
        "回复指定工单，并把回复推送回提交者所在的群",
        { authority: 2 },
      )
      .alias("回复反馈")
      .action(async ({ session }, rawId, content = "") => {
        let feedbackId = parseTicketId(rawId);
        if (feedbackId === undefined && !String(rawId ?? "").trim()) {
          feedbackId = parseTicketId(
            await askOnce(
              session,
              "请发送要回复的工单号（例如 22；可先用「反馈列表」查看）：",
            ),
          );
        }
        if (feedbackId === undefined) {
          const bad = String(rawId ?? "").trim();
          return [
            bad ? `❌「${bad}」不是有效的工单号` : "",
            usageNotice("回复反馈 <工单号> <回复内容>", [
              "工单号：工单标题里的 #22，或「反馈列表」里的编号",
              "回复内容：会推送到提交者所在的群，工单保持打开",
            ], "回复反馈 22 已经修正，下个版本生效"),
          ]
            .filter(Boolean)
            .join("\n\n");
        }

        const imageSources = extractImageSources(session);
        let reply = stripImageMarkup(content);
        if (!reply && imageSources.length === 0) {
          const answer = await askOnce(
            session,
            `工单 #${feedbackId}：请发送回复内容：`,
          );
          for (const source of extractImageSources({ content: answer })) {
            if (!imageSources.some((item) => item.src === source.src)) {
              imageSources.push(source);
            }
          }
          reply = stripImageMarkup(answer);
        }
        if (!reply && imageSources.length === 0) {
          return usageNotice(`回复工单 #${feedbackId}（还缺回复内容）`, [
            "回复内容不能为空（也可以直接附带截图）",
          ], `回复反馈 ${feedbackId} 已经修正，下个版本生效`);
        }
        if (reply.length > MAX_FEEDBACK_TEXT_LENGTH) {
          return `❌ 回复内容太长（上限 ${MAX_FEEDBACK_TEXT_LENGTH} 字），请精简后重试`;
        }

        const savedImages =
          imageSources.length > 0
            ? await host.images.saveSources(ctx, imageSources)
            : { images: [], failed: 0, errors: [] as string[] };
        if (!reply && savedImages.images.length === 0) {
          return "❌ 图片保存失败（可能是图片过大或格式不支持），请补充文字说明后重试";
        }

        const result = await host.replyAndNotify(
          ctx,
          feedbackId,
          reply,
          resolveDisplayName(session),
          { userId: String(session?.userId ?? ""), images: savedImages.images },
        );
        return result.ok ? `✅ ${result.message}` : `⚠️ ${result.message}`;
      });

    ctx
      .command(
        "feedback.comment [id:string] [content:text]",
        "补充工单内容（提交者或有权限的管理员）",
      )
      .alias("补充反馈")
      .action(async ({ session }, rawId, content = "") => {
        let feedbackId = parseTicketId(rawId);
        if (feedbackId === undefined && !String(rawId ?? "").trim()) {
          feedbackId = parseTicketId(
            await askOnce(
              session,
              "请发送要补充的工单号（例如 22；可先用「反馈列表」查看）：",
            ),
          );
        }
        if (feedbackId === undefined) {
          const bad = String(rawId ?? "").trim();
          return [
            bad ? `❌「${bad}」不是有效的工单号` : "",
            usageNotice("补充反馈 <工单号> <补充内容>", [
              "工单号：工单标题里的 #22，或「反馈列表」里的编号",
              "补充内容：追加到工单讨论区，提交者和管理员都能看到",
            ], "补充反馈 22 我也遇到了同样的问题"),
          ]
            .filter(Boolean)
            .join("\n\n");
        }

        const imageSources = extractImageSources(session);
        let text = stripImageMarkup(content);
        if (!text && imageSources.length === 0) {
          const answer = await askOnce(
            session,
            `工单 #${feedbackId}：请发送要补充的内容：`,
          );
          for (const source of extractImageSources({ content: answer })) {
            if (!imageSources.some((item) => item.src === source.src)) {
              imageSources.push(source);
            }
          }
          text = stripImageMarkup(answer);
        }
        if (!text && imageSources.length === 0) {
          return usageNotice(`补充工单 #${feedbackId}（还缺内容）`, [
            "补充内容不能为空（也可以直接附带截图）",
          ], `补充反馈 ${feedbackId} 我也遇到了同样的问题`);
        }
        if (text.length > MAX_FEEDBACK_TEXT_LENGTH) {
          return `❌ 补充内容太长（上限 ${MAX_FEEDBACK_TEXT_LENGTH} 字），请精简后重试`;
        }

        const row = await ctx.oniDb.getFeedback(feedbackId);
        if (!row) {
          return `❌ 工单 #${feedbackId} 不存在；回复「反馈列表」查看未关闭工单号`;
        }
        if (row.status === "closed") {
          return `🔒 工单 #${feedbackId} 已关闭，无法继续补充。如需继续反馈，请用「反馈 <内容>」新建工单。`;
        }

        const authority = await host.authorityOf(session);
        const userId = String(session?.userId ?? "");
        const isSubmitter = Boolean(row.userId) && row.userId === userId;
        const isAdmin = authority >= ADMIN_AUTHORITY;
        if (!isSubmitter && !isAdmin) {
          return `❌ 只有提交者或管理员可以补充工单 #${feedbackId}。`;
        }

        try {
          const userName = resolveDisplayName(session);
          const savedImages =
            imageSources.length > 0
              ? await host.images.saveSources(ctx, imageSources)
              : { images: [], failed: 0, errors: [] };
          if (!text && savedImages.images.length === 0) {
            return "❌ 图片保存失败（可能是图片过大或格式不支持），请补充文字说明后重试";
          }
          const comment = await ctx.oniDb.addFeedbackComment(feedbackId, {
            userId,
            userName,
            role: isAdmin && !isSubmitter ? "admin" : "user",
            content: text,
            images: savedImages.images,
          });

          if (comment.role === "admin") {
            // 管理员通过「补充反馈」发言等价于回复：同样回推给提交者
            const baseUrl = resolveTutorialBaseUrl(ctx, host.config);
            const queued = ctx.oniSync.pushFeedbackReply({
              ...row,
              replyContent: comment.content,
              repliedBy: userName,
              repliedAt: comment.createdAt,
              replyImages: formatImageRefs(comment.images, baseUrl),
            });
            return queued
              ? `✅ 已回复工单 #${feedbackId}，通知正在推送`
              : `✅ 已回复工单 #${feedbackId}，但推送未发出（未配置推送 bot 或本月额度已用尽）`;
          }

          notifyComment(ctx, host.config, row, comment);
          return `✅ 已补充工单 #${feedbackId}，管理员会收到提醒`;
        } catch (error) {
          return `❌ 补充失败：${getErrorMessage(error)}`;
        }
      });

    ctx
      .command(
        "feedback.close [id:string] [reason:text]",
        "关闭工单（理由必填；只有管理员及以上的权限可以关单）",
        { authority: host.closeAuthority },
      )
      .alias("关闭工单")
      .action(async ({ session }, rawId, reason = "") => {
        let feedbackId = parseTicketId(rawId);
        if (feedbackId === undefined && !String(rawId ?? "").trim()) {
          feedbackId = parseTicketId(
            await askOnce(
              session,
              "请发送要关闭的工单号（例如 22；可先用「反馈列表」查看）：",
            ),
          );
        }
        if (feedbackId === undefined) {
          const bad = String(rawId ?? "").trim();
          return [
            bad ? `❌「${bad}」不是有效的工单号` : "",
            usageNotice("关闭工单 <工单号> <理由>（理由必填）", [
              "工单号：工单标题里的 #22，或「反馈列表」里的编号",
              "理由：必填，例如 已修复 / 重复反馈，会写进工单并通知提交者",
            ], "关闭工单 22 已修复"),
          ]
            .filter(Boolean)
            .join("\n\n");
        }

        let reasonText = stripImageMarkup(reason);
        if (!reasonText) {
          reasonText = stripImageMarkup(
            await askOnce(
              session,
              `工单 #${feedbackId}：请发送关单理由（例如 已修复）：`,
            ),
          );
        }
        if (reasonText.length > MAX_FEEDBACK_CLOSE_REASON_LENGTH) {
          return `❌ 关单理由太长（上限 ${MAX_FEEDBACK_CLOSE_REASON_LENGTH} 字），请精简后重试`;
        }

        try {
          const closedBy = resolveDisplayName(session);
          const outcome = await host.closeAndNotify(
            ctx,
            feedbackId,
            closedBy,
            reasonText,
          );
          if (!outcome.ok) {
            const message = outcome.message;
            if (message.includes("理由不能为空")) {
              return [
                `⚠️ ${message}`,
                "",
                `直接发送：关闭工单 ${feedbackId} 已修复`,
              ].join("\n");
            }
            return `⚠️ ${message}`;
          }
          return outcome.notified
            ? `🔒 ${outcome.message}\n已通知提交者。`
            : `🔒 ${outcome.message}`;
        } catch (error) {
          const message = getErrorMessage(error);
          // 缺理由时补一条可直接复制的示例，避免用户卡在同一个错误上
          if (message.includes("理由不能为空")) {
            return [
              `⚠️ ${message}`,
              "",
              `直接发送：关闭工单 ${feedbackId} 已修复`,
            ].join("\n");
          }
          return `⚠️ ${message}`;
        }
      });

    ctx
      .command("feedback.list", "查看未关闭的反馈工单", {
        authority: ADMIN_AUTHORITY,
      })
      .alias("反馈列表")
      .action(async ({ session }) => {
        try {
          const rows = await ctx.oniDb.listOpenFeedbacks(10);
          const digest = await ctx.oniDb.feedbackDigest(0, 1);
          const baseText = formatFeedbackListCard({
            platform: session?.platform,
            rows: rows.map((row) => ({
              id: row.id,
              userName: row.userName,
              createdAt: row.createdAt,
              status: row.status,
            })),
            total: digest.openTotal,
          });
          const pageUrl = ctx.oniSync.feedbackPageUrl();
          const text = pageUrl
            ? `${baseText}\n\n🌐 网页处理：${pageUrl}`
            : baseText;

          if (session?.platform !== "qq") return text;

          const buttons: OutboundButton[] = rows
            .slice(0, 5)
            .map((row, index) => ({
              label: `#${row.id} 详情`,
              type: "input",
              text: `/反馈详情 ${row.id}`,
              primary: index === 0,
            }));
          if (pageUrl) {
            buttons.push({
              label: "🌐 网页处理",
              type: "link",
              href: pageUrl,
            });
          }
          return cardElements(text, buttons);
        } catch (error) {
          return `❌ 读取反馈失败：${getErrorMessage(error)}`;
        }
      });

    ctx
      .command("feedback.view [id:string]", "查看工单详情与讨论")
      .alias("反馈详情")
      .action(async ({ session }, rawId) => {
        let feedbackId = parseTicketId(rawId);
        if (feedbackId === undefined && !String(rawId ?? "").trim()) {
          feedbackId = parseTicketId(
            await askOnce(
              session,
              "请发送要查看的工单号（例如 22；可先用「反馈列表」查看）：",
            ),
          );
        }
        if (feedbackId === undefined) {
          const bad = String(rawId ?? "").trim();
          return [
            bad ? `❌「${bad}」不是有效的工单号` : "",
            usageNotice("反馈详情 <工单号>", [
              "工单号：工单标题里的 #22，或「反馈列表」里的编号",
            ], "反馈详情 22"),
          ]
            .filter(Boolean)
            .join("\n\n");
        }

        const row = await ctx.oniDb.getFeedback(feedbackId);
        if (!row) {
          return `❌ 工单 #${feedbackId} 不存在；回复「反馈列表」查看未关闭工单号`;
        }

        const authority = await host.authorityOf(session);
        const userId = String(session?.userId ?? "");
        const isSubmitter = Boolean(row.userId) && row.userId === userId;
        if (!isSubmitter && authority < ADMIN_AUTHORITY) {
          return `❌ 没有权限查看工单 #${feedbackId}（只有提交者或管理员可以查看）。`;
        }

        const comments = await ctx.oniDb.listFeedbackComments(feedbackId);
        const baseUrl = resolveTutorialBaseUrl(ctx, host.config);
        const text = formatFeedbackThread({
          id: row.id,
          platform: session?.platform,
          status: row.status,
          userName: row.userName,
          channelId: row.channelId,
          content: row.content,
          createdAt: row.createdAt,
          images: formatImageRefs(row.images, baseUrl),
          entries: comments.map((comment) => ({
            role: comment.role,
            userName: comment.userName,
            content: comment.content,
            createdAt: comment.createdAt,
            images: formatImageRefs(comment.images, baseUrl),
          })),
          closedBy: row.closedBy,
          closedAt: row.closedAt,
          closeReason: row.closeReason,
        });

        if (session?.platform !== "qq") return text;

        const buttons: OutboundButton[] = [];
        if (row.status !== "closed") {
          buttons.push({
            label: "✏️ 补充内容",
            type: "input",
            text: `/补充反馈 ${row.id} `,
            primary: true,
          });
          if (authority >= host.closeAuthority) {
            buttons.push({
              label: "🔒 关闭工单",
              type: "input",
              text: `/关闭工单 ${row.id} `,
            });
          }
        }
        return cardElements(text, buttons);
      });

    ctx
      .command("工单网页", "获取反馈工单网页地址与登录方式")
      .alias("反馈网页")
      .action(async ({ session }) => {
        const baseUrl = resolveTutorialBaseUrl(ctx, host.config);
        const homeUrl = `${baseUrl}/feedback`;
        const loginUrl = `${baseUrl}/feedback/login`;
        const markdown = [
          "**🛠️ 缺氧工单网页**",
          "",
          "> 1. 打开工单网页查看未关闭工单",
          "> 2. 需要回复 / 关单时点击登录，复制页面上的「确认登录 XXXX-XXXX」",
          "> 3. 把确认指令发到 QQ 群或私聊，网页会自动登录",
          "> （登录状态与教程编辑器共用）",
          "",
          `[打开工单网页](${homeUrl})`,
          "",
          homeUrl,
          "",
          `登录页：${loginUrl}`,
        ].join("\n");
        return host.renderer.send(
          session,
          markdown,
          host.renderer.linkListKeyboard([
            { id: "feedback-home", label: "打开工单网页", url: homeUrl },
            { id: "feedback-login", label: "登录页", url: loginUrl },
          ]),
        );
      });
  }
