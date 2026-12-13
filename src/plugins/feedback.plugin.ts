import { Context, Session } from "koishi";
import type { Config } from "../config";
import type {
  FeedbackCommentRow,
  FeedbackRow,
} from "../services/DatabaseService";
import type { OutboundButton } from "../services/SyncService";
import type {
  WatchedChange,
  WatchKind,
} from "../services/sync/namespace-watch";
import { getErrorMessage, logger } from "../utils/tools";
import { TtlCache } from "../utils/cache";
import { cardElements } from "./shared/card";
import {
  askOnce,
  parsePositiveInt as parseTicketId,
  usageNotice,
} from "./shared/usage";
import {
  formatFeedbackAccepted,
  formatFeedbackComment,
  formatFeedbackDailyReport,
  formatFeedbackListCard,
  formatFeedbackReply,
  formatFeedbackTicket,
  formatFeedbackThread,
  formatWatchedChangeTicket,
  normalizeChannelId,
} from "../utils/format";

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
 * 反馈工单插件：接命令 → 调库 → 走 `ctx.oniSync.enqueueDirectMessage`
 * 的安全队列回推（限流 / 日配额 / 退避都由同步服务统一兜底）。
 */
export class FeedbackPlugin {
  static readonly inject = {
    oniDb: { required: true },
    oniSync: { required: true },
  };

  /** 群机器人主动消息开关缓存：5 分钟内复用，避免每条反馈都打一次 QQ OpenAPI */
  private readonly botStateCache = new TtlCache<boolean>(5 * 60_000);

  constructor(
    private readonly ctx: Context,
    private readonly config: Config,
  ) {
    this.registerCommands(ctx);
    this.registerDailyReport(ctx);
    this.setupWatchedReporting(ctx);
  }

  /**
   * 模块 / 模板变更：由 `NamespaceWatch` 检测出来，这里负责建工单 / 追加评论 / 推送。
   *
   * 放插件层而不是服务层，是因为「创建工单 + 通知管理员」属于反馈业务，
   * 同步服务只关心版本差异。
   */
  private setupWatchedReporting(ctx: Context): void {
    for (const kind of ["module", "template"] as const) {
      ctx.oniSync.setWatchedChangeReporter(kind, (changes) =>
        this.reportWatchedChanges(kind, changes),
      );
    }
  }

  /**
   * 把模块 / 模板变更写进工单并提醒管理员。
   *
   * 去重规则：同一时刻只保留一张未关闭的工单；已列过的条目（标题 + 版本）
   * 不再重复提醒，只有新出现的变更才追加一条系统评论。
   */
  private async reportWatchedChanges(
    kind: WatchKind,
    changes: WatchedChange[],
  ): Promise<void> {
    const ctx = this.ctx;
    const label = kind === "template" ? "模板" : "模块";
    const systemUser = `system:${kind}-sync`;
    const systemName = `${label}同步检测`;
    const channels = this.adminChannels();
    if (!channels.length) {
      logger.warn(`[${label}检测] 未配置管理员群，变更只入库、不生成工单`);
      return;
    }

    const state = ctx.oniSync.watchedTicketState(kind);
    const existing = state.ticketId
      ? await ctx.oniDb.getFeedback(state.ticketId)
      : undefined;
    // 上一张工单已关闭（或被清理）：重新开始计数，否则旧记录会压住新变更
    const openTicketId =
      existing && existing.status !== "closed" ? state.ticketId : undefined;
    let reported = openTicketId ? { ...state.reported } : {};

    const fresh = changes.filter(
      (change) => reported[change.title] !== change.version,
    );
    if (fresh.length === 0) return;

    const text = formatWatchedChangeTicket({ label, changes: fresh });
    const platform = this.config.notifyBotPlatform || "qq";
    let ticketId = openTicketId;

    if (openTicketId) {
      // 同一张工单只追加新变更，避免每小时刷一张新工单
      await ctx.oniDb.addFeedbackComment(openTicketId, {
        userId: systemUser,
        userName: systemName,
        role: "system",
        content: text,
      });
    } else {
      const row = await ctx.oniDb.createFeedback({
        userId: systemUser,
        userName: systemName,
        channelId: channels[0],
        platform,
        content: text,
      });
      ticketId = row.id;
      reported = {};
      ctx.oniSync.enqueueDirectMessage({
        channelId: channels[0],
        text: `🤖 ${label}同步检测：源站有 ${fresh.length} 个${label}需要处理，已生成工单 #${row.id}`,
        buttons: [
          {
            label: "🔍 查看工单",
            type: "input",
            text: `/反馈详情 ${row.id}`,
            primary: true,
          },
        ],
        label: `${label}变更 #${row.id}`,
      });
    }

    for (const change of changes) reported[change.title] = change.version;
    await ctx.oniSync.saveWatchedTicketState(kind, { ticketId, reported });
    logger.info(
      `[${label}检测] 记录 ${fresh.length} 个${label}变更（工单 #${ticketId}）`,
    );
  }

  /** 关单所需的最小权限（可配置，默认 2） */
  private get closeAuthority(): number {
    return Math.max(1, this.config.feedbackCloseAuthority ?? 2);
  }

  /** 会员（可回复 / 可查看他人工单）的最小权限：与 `feedback.reply` 一致 */
  private static readonly ADMIN_AUTHORITY = 2;

  /**
   * 取会话用户的 Koishi 权限等级。
   *
   * 命令链路里 Koishi 已经在 attach 阶段观察过 user；互动按钮等场景再兜底
   * 调一次 `observeUser`，拿不到就按 0 处理（拒绝敏感操作）。
   */
  private async authorityOf(session?: Session): Promise<number> {
    const cached = (session as any)?.user?.authority;
    if (cached !== undefined && cached !== null && cached !== "") {
      const value = Number(cached);
      if (Number.isFinite(value)) return value;
    }
    try {
      const observe = (session as any)?.observeUser;
      if (typeof observe === "function") {
        const user = await observe.call(session, ["authority"]);
        return Number((user as any)?.authority ?? 0) || 0;
      }
    } catch {
      // 读权限失败按最低权限处理
    }
    return 0;
  }

  /**
   * 本群机器人能否主动发消息（QQ 官方 `getGuildBotState.allow_proactive_msg`）。
   *
   * `known=false` 表示查询不可用 / 非 QQ：此时不打扰用户，按可用处理。
   */
  private async proactiveState(
    session?: Session,
  ): Promise<{ allowed: boolean; known: boolean }> {
    if (!session || session.platform !== "qq") {
      return { allowed: true, known: false };
    }
    const groupId = String(session.guildId || session.channelId || "").trim();
    if (!groupId) return { allowed: true, known: false };

    const bots = this.ctx?.bots ? [...this.ctx.bots] : [];
    const bot = bots.find((item) => item.platform === "qq" && item.isActive);
    const internal = (bot as any)?.internal;
    if (!internal || typeof internal.getGuildBotState !== "function") {
      return { allowed: true, known: false };
    }

    try {
      const allowed = await this.botStateCache.get(groupId, async () => {
        const state = await internal.getGuildBotState(groupId);
        return Boolean(state?.allow_proactive_msg);
      });
      return { allowed, known: true };
    } catch (error) {
      logger.debug(`[反馈] 查询主动消息权限失败：${getErrorMessage(error)}`);
      return { allowed: true, known: false };
    }
  }

  /**
   * 每日工单提醒：默认每天 00:00 把待处理工单汇总推到管理员群。
   *
   * 复用 `SyncPlugin` 注册在 ctx 上的内置 cron（不依赖 koishi-plugin-cron）；
   * 推送走同步服务的安全队列，限流 / 配额 / 退避与其它通知一致。
   */
  private registerDailyReport(ctx: Context): void {
    const cron = ctx.get("oniCron");
    // 缺省（老配置没有这个键）跟随默认 00:00；显式留空才是关闭
    const rawCron = this.config.feedbackDailyReportCron;
    const expression = (
      rawCron === undefined ? "0 0 * * *" : String(rawCron)
    ).trim();
    if (!expression) {
      logger.debug("[反馈] 未配置每日提醒 cron，已关闭");
      return;
    }

    const attach = (target: Context): void => {
      const scheduled = target.get("oniCron");
      if (typeof scheduled !== "function") {
        logger.warn("[反馈] cron 调度器未就绪，每日工单提醒已跳过");
        return;
      }
      scheduled(
        expression,
        () => this.pushDailyReport(target),
        "每日工单提醒（待处理工单汇总）",
      );
    };

    // SyncPlugin 先于本插件加载，正常情况下 cron 已经就绪；
    // 若插件被单独重载导致顺序变化，则等 oniCron 服务注册后再挂。
    if (typeof cron === "function") {
      attach(ctx);
    } else if (typeof (ctx as { inject?: unknown }).inject === "function") {
      ctx.inject(["oniCron"], (inner) => attach(inner));
    } else {
      logger.warn("[反馈] cron 调度器未就绪，每日工单提醒已跳过");
    }
  }

  private async pushDailyReport(ctx: Context): Promise<void> {
    const channels = this.adminChannels();
    if (!channels.length) {
      logger.debug("[反馈] 未配置提醒群，跳过每日工单提醒");
      return;
    }

    const limit = Math.max(1, this.config.feedbackDailyReportLimit ?? 20);
    let digest: Awaited<ReturnType<typeof ctx.oniDb.feedbackDigest>>;
    try {
      digest = await ctx.oniDb.feedbackDigest(
        Date.now() - 24 * 3600_000,
        limit,
      );
    } catch (error) {
      logger.error(`[反馈] 每日工单提醒读取失败：${getErrorMessage(error)}`);
      return;
    }

    const text = formatFeedbackDailyReport({
      platform: this.config.notifyBotPlatform || "qq",
      openTotal: digest.openTotal,
      pendingTotal: digest.pendingTotal,
      recentTotal: digest.recentTotal,
      items: digest.entries,
    });

    let queued = 0;
    for (const channelId of channels) {
      if (
        ctx.oniSync.enqueueDirectMessage({
          channelId,
          text,
          buttons:
            this.config.notifyBotPlatform === "qq"
              ? [
                  {
                    label: "📋 反馈列表",
                    type: "input",
                    text: "/反馈列表",
                    primary: true,
                  },
                ]
              : undefined,
          label: "每日工单提醒",
        })
      ) {
        queued += 1;
      }
    }

    if (queued) {
      logger.info(
        `[反馈] 每日提醒已入队 ${queued} 个群（未关闭 ${digest.openTotal} 条）`,
      );
    } else {
      logger.warn(
        `[反馈] 每日提醒未入队（推送 bot 未就绪或额度用尽），未关闭 ${digest.openTotal} 条`,
      );
    }
  }

  /** 管理员群：`feedbackNotifyGroupIds` 优先，留空沿用 `notifyGroupIds` */
  private adminChannels(): string[] {
    const configured = (this.config.feedbackNotifyGroupIds ?? [])
      .map((id) => String(id ?? "").trim())
      .filter(Boolean);
    const targets = configured.length
      ? configured
      : (this.config.notifyGroupIds ?? [])
          .map((id) => String(id ?? "").trim())
          .filter(Boolean);
    return [...new Set(targets.map(normalizeChannelId))].filter(Boolean);
  }

  private registerCommands(ctx: Context): void {
    ctx
      .command(
        "feedback [content:text]",
        "提交反馈 / 工单，管理员回复后会在此通知你",
      )
      .alias("反馈")
      .action(async ({ session }, content = "") => {
        let text = content.trim();
        if (!text) {
          text = await askOnce(
            session,
            "请直接发送你的反馈内容（例如：页面 XX 的耗电数据不对）：",
          );
        }
        if (!text) {
          return usageNotice("提交反馈 / 工单", [
            "内容：你遇到的问题或建议，提交后会生成一张工单",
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
          Math.max(0, this.config.feedbackCooldownMinutes ?? 10) * 60_000;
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
          const row = await ctx.oniDb.createFeedback({
            userId,
            userName: resolveDisplayName(session),
            channelId: String(session.channelId),
            platform: session.platform,
            content: text,
          });
          logger.info(
            `[反馈] #${row.id} 来自 ${row.userName || row.userId || "未知"} @ ${row.channelId}`,
          );
          this.notifyAdmins(ctx, row);

          // 回推走的是主动消息：本群没开权限时，在被动回复里提前说明，
          // 并给出反馈页入口，避免用户以为被忽略了。
          const proactive = await this.proactiveState(session);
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
            // 同样用卡片回执：底部按钮一键打开工单详情
            return cardElements(
              formatFeedbackAccepted({
                id: row.id,
                platform: "qq",
                allowProactive: true,
                createdAt: row.createdAt,
              }),
              [
                {
                  label: "🔍 查看进度",
                  type: "input",
                  text: `/反馈详情 ${row.id}`,
                  primary: true,
                },
              ],
            );
          }

          return [
            `✅ 反馈已提交，工单号：#${row.id}`,
            `管理员回复后会推送到本群；也可以随时用「反馈详情 ${row.id}」查看进度。`,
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

        let reply = content.trim();
        if (!reply) {
          reply = await askOnce(
            session,
            `工单 #${feedbackId}：请发送回复内容：`,
          );
        }
        if (!reply) {
          return usageNotice(`回复工单 #${feedbackId}（还缺回复内容）`, [
            "回复内容不能为空",
          ], `回复反馈 ${feedbackId} 已经修正，下个版本生效`);
        }

        const result = await this.replyAndNotify(
          ctx,
          feedbackId,
          reply,
          resolveDisplayName(session),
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

        let text = content.trim();
        if (!text) {
          text = await askOnce(
            session,
            `工单 #${feedbackId}：请发送要补充的内容：`,
          );
        }
        if (!text) {
          return usageNotice(`补充工单 #${feedbackId}（还缺内容）`, [
            "补充内容不能为空",
          ], `补充反馈 ${feedbackId} 我也遇到了同样的问题`);
        }

        const row = await ctx.oniDb.getFeedback(feedbackId);
        if (!row) {
          return `❌ 工单 #${feedbackId} 不存在；回复「反馈列表」查看未关闭工单号`;
        }
        if (row.status === "closed") {
          return `🔒 工单 #${feedbackId} 已关闭，无法继续补充。如需继续反馈，请用「反馈 <内容>」新建工单。`;
        }

        const authority = await this.authorityOf(session);
        const userId = String(session?.userId ?? "");
        const isSubmitter = Boolean(row.userId) && row.userId === userId;
        const isAdmin = authority >= FeedbackPlugin.ADMIN_AUTHORITY;
        if (!isSubmitter && !isAdmin) {
          return `❌ 只有提交者或管理员可以补充工单 #${feedbackId}。`;
        }

        try {
          const userName = resolveDisplayName(session);
          const comment = await ctx.oniDb.addFeedbackComment(feedbackId, {
            userId,
            userName,
            role: isAdmin && !isSubmitter ? "admin" : "user",
            content: text,
          });

          if (comment.role === "admin") {
            // 管理员通过「补充反馈」发言等价于回复：同样回推给提交者
            const queued = ctx.oniSync.pushFeedbackReply({
              ...row,
              replyContent: comment.content,
              repliedBy: userName,
              repliedAt: comment.createdAt,
            });
            return queued
              ? `✅ 已回复工单 #${feedbackId}，通知正在推送`
              : `✅ 已回复工单 #${feedbackId}，但推送未发出（未配置推送 bot 或本月额度已用尽）`;
          }

          this.notifyComment(ctx, row, comment);
          return `✅ 已补充工单 #${feedbackId}，管理员会收到提醒`;
        } catch (error) {
          return `❌ 补充失败：${getErrorMessage(error)}`;
        }
      });

    ctx
      .command(
        "feedback.close [id:string] [reason:text]",
        "关闭工单（理由必填；只有管理员及以上的权限可以关单）",
        { authority: this.closeAuthority },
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

        let reasonText = reason.trim();
        if (!reasonText) {
          reasonText = await askOnce(
            session,
            `工单 #${feedbackId}：请发送关单理由（例如 已修复）：`,
          );
        }

        try {
          const closedBy = resolveDisplayName(session);
          const row = await ctx.oniDb.closeFeedback(
            feedbackId,
            closedBy,
            reasonText,
          );
          // 关单 = 管理员确认源站与镜像站已同步：模块工单要推进已确认版本
          try {
            await ctx.oniSync.acknowledgeClosedTicket(feedbackId);
          } catch (error) {
            logger.warn(
              `[反馈] 关单后推进模块/模板版本失败：${getErrorMessage(error)}`,
            );
          }
          const queued = ctx.oniSync.pushFeedbackClosed(row);
          return [
            `🔒 工单 #${feedbackId} 已关闭${row.closeReason ? `：${row.closeReason}` : ""}`,
            queued
              ? "已通知提交者。"
              : "但通知未发出（未配置推送 bot 或额度已用尽）。",
          ].join("\n");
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
        authority: FeedbackPlugin.ADMIN_AUTHORITY,
      })
      .alias("反馈列表")
      .action(async ({ session }) => {
        try {
          const rows = await ctx.oniDb.listOpenFeedbacks(10);
          const digest = await ctx.oniDb.feedbackDigest(0, 1);
          const text = formatFeedbackListCard({
            platform: session?.platform,
            rows: rows.map((row) => ({
              id: row.id,
              userName: row.userName,
              createdAt: row.createdAt,
              status: row.status,
            })),
            total: digest.openTotal,
          });

          if (session?.platform !== "qq") return text;

          const buttons: OutboundButton[] = rows
            .slice(0, 5)
            .map((row, index) => ({
              label: `#${row.id} 详情`,
              type: "input",
              text: `/反馈详情 ${row.id}`,
              primary: index === 0,
            }));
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

        const authority = await this.authorityOf(session);
        const userId = String(session?.userId ?? "");
        const isSubmitter = Boolean(row.userId) && row.userId === userId;
        if (!isSubmitter && authority < FeedbackPlugin.ADMIN_AUTHORITY) {
          return `❌ 没有权限查看工单 #${feedbackId}（只有提交者或管理员可以查看）。`;
        }

        const comments = await ctx.oniDb.listFeedbackComments(feedbackId);
        const text = formatFeedbackThread({
          id: row.id,
          platform: session?.platform,
          status: row.status,
          userName: row.userName,
          channelId: row.channelId,
          content: row.content,
          createdAt: row.createdAt,
          entries: comments.map((comment) => ({
            role: comment.role,
            userName: comment.userName,
            content: comment.content,
            createdAt: comment.createdAt,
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
          if (authority >= this.closeAuthority) {
            buttons.push({
              label: "🔒 关闭工单",
              type: "input",
              text: `/关闭工单 ${row.id} `,
            });
          }
        }
        return cardElements(text, buttons);
      });
  }

  /**
   * 新工单 → 管理员群提醒。
   *
   * 目标是 `feedbackNotifyGroupIds`，留空则沿用 `notifyGroupIds`；
   * 走同步服务的安全队列（限流 / 日/月配额 / 退避统一兜底），
   * 提醒失败绝不影响用户侧提交结果。
   */
  private notifyAdmins(ctx: Context, row: FeedbackRow): void {
    try {
      const channels = this.adminChannels();
      if (!channels.length) {
        logger.debug("[反馈] 未配置提醒群，跳过新工单提醒");
        return;
      }

      const platform = this.config.notifyBotPlatform || "qq";
      const text = formatFeedbackTicket({
        id: row.id,
        userName: row.userName,
        platform,
        content: row.content,
        createdAt: row.createdAt,
        mentions: (this.config.feedbackNotifyUserIds ?? []).map((id) =>
          String(id ?? "").trim(),
        ),
      });

      let queued = 0;
      for (const channelId of channels) {
        if (
          ctx.oniSync.enqueueDirectMessage({
            channelId,
            text,
            // QQ 下底部的「处理」提示换成两个按钮：点击即把命令填进输入框
            buttons:
              platform === "qq"
                ? [
                    {
                      label: "💬 回复反馈",
                      type: "input",
                      text: `/回复反馈 ${row.id} `,
                      primary: true,
                    },
                    {
                      label: "📋 反馈列表",
                      type: "input",
                      text: "/反馈列表",
                    },
                  ]
                : undefined,
            label: `新工单 #${row.id}`,
          })
        ) {
          queued += 1;
        }
      }
      if (queued) {
        logger.info(
          `[反馈] #${row.id} 已提醒 ${queued} 个群：${channels.join(", ")}`,
        );
      } else {
        logger.warn(
          `[反馈] #${row.id} 提醒未入队（推送 bot 未就绪或额度用尽），可到控制台「反馈工单」查看`,
        );
      }
    } catch (error) {
      logger.error(`[反馈] 新工单提醒失败：${getErrorMessage(error)}`);
    }
  }

  /** 提交者补充内容 → 管理员群提醒（带「回复反馈 / 工单详情」按钮） */
  private notifyComment(
    ctx: Context,
    row: FeedbackRow,
    comment: FeedbackCommentRow,
  ): void {
    try {
      const channels = this.adminChannels();
      if (!channels.length) {
        logger.debug("[反馈] 未配置提醒群，跳过补充内容提醒");
        return;
      }

      const platform = this.config.notifyBotPlatform || "qq";
      const text = formatFeedbackComment({
        id: row.id,
        platform,
        userName: comment.userName,
        content: comment.content,
        createdAt: comment.createdAt,
      });

      for (const channelId of channels) {
        ctx.oniSync.enqueueDirectMessage({
          channelId,
          text,
          buttons:
            platform === "qq"
              ? [
                  {
                    label: "💬 回复反馈",
                    type: "input",
                    text: `/回复反馈 ${row.id} `,
                    primary: true,
                  },
                  {
                    label: "🔍 工单详情",
                    type: "input",
                    text: `/反馈详情 ${row.id}`,
                  },
                ]
              : undefined,
          label: `工单 #${row.id} 补充`,
        });
      }
    } catch (error) {
      logger.error(`[反馈] 补充内容提醒失败：${getErrorMessage(error)}`);
    }
  }

  /**
   * 写回复 + 回推。
   *
   * 命令与控制台共用这一条路径：先落库（状态置 replied，仍可继续讨论），
   * 再入安全队列推送；推送失败不会回滚状态，但会把失败原因带回去让管理员重试。
   */
  async replyAndNotify(
    ctx: Context,
    id: number,
    replyContent: string,
    adminId: string,
  ): Promise<{ ok: boolean; message: string; entry?: FeedbackRow }> {
    let row: FeedbackRow;
    try {
      row = await ctx.oniDb.replyFeedback(id, replyContent, adminId);
    } catch (error) {
      return { ok: false, message: getErrorMessage(error) };
    }

    const queued = ctx.oniSync.pushFeedbackReply(row);

    if (!queued) {
      return {
        ok: true,
        message:
          `工单 #${id} 已回复，但推送未发出（未配置推送 bot 或本月主动消息额度已用尽）；` +
          `可让管理员手动转达：\n${formatFeedbackReply({ ...row, platform: "text" })}`,
        entry: row,
      };
    }

    logger.info(
      `[反馈] #${row.id} 已由 ${adminId || "控制台"} 回复，推送排队 → ${row.channelId}`,
    );

    return {
      ok: true,
      message:
        `工单 #${id} 已回复（仍未关闭，可以继续讨论），通知正在推送；` +
        `确认解决后用「关闭工单 ${id} [理由]」结单`,
      entry: row,
    };
  }
}
