import type { Config } from "../../config";
import type { ChangeItem } from "../database";
import type { WikiService } from "../wiki";
import { sleep } from "../../utils/async";
import {
  getErrorMessage,
  isPermanentApiError,
  logger,
} from "../../utils/tools";
import {
  formatBurstSummary,
  formatFeedbackClosed,
  formatFeedbackReply,
  formatPageChangeCard,
  formatWikiTime,
  normalizeChannelId,
  siteUrl,
  type FeedbackImageRef,
} from "../../utils/format";
import { MinuteRateLimiter } from "../../utils/rateLimit";
import {
  NotificationUnavailableError,
  type DirectMessageDispatchResult,
  type DirectMessageResult,
  type NotificationPayload,
  type NotificationSender,
  type OutboundMessage,
} from "./protocol";

// ------------------------------------------------------------ 常量

/** 推送队列上限，超出的丢弃最早的 */
const NOTIFY_QUEUE_MAX = 100;
/** 每条消息之后的限流间隔 */
const NOTIFY_INTERVAL_MS = 1500;
/** 普通失败退避 */
const NOTIFY_RETRY_DELAY_MS = 5000;
/** 命中 429 / 频率风控时的指数退避：15s → 45s（后续保持 45s） */
const NOTIFY_RATE_LIMIT_BACKOFF = [15_000, 45_000];
/** 最多重试 3 次 */
const NOTIFY_MAX_RETRIES = 3;
/** 降级汇总里展示多少条摘要 */
const NOTIFY_SUMMARY_ITEMS = 5;
/** 新建页面卡片里展示的摘要长度 */
const NEW_PAGE_PREVIEW_LENGTH = 500;

/**
 * 群推送子系统：卡片流 + 直发消息共用同一套限流 / 日配额 / 月额度 / 退避。
 *
 * 从 `SyncService` 拆出来只为了让它专注同步流程；队列、配额与发送重试
 * 都只依赖配置、Wiki 客户端和注入的 sender，不需要数据库或任务状态。
 */
export class NotificationService {
  private notificationSender?: NotificationSender;
  private readonly notificationChannels: string[];
  private readonly consoleUrl: string;
  private readonly notifyPerMinute: number;
  private readonly notifyDailyLimit: number;
  private readonly notifyMonthlyLimit: number;
  private readonly notifyBurstThreshold: number;
  private readonly notifyLimiter: MinuteRateLimiter;
  /** 单频道当日已发条数，跨天自动清零 */
  private readonly notifyDailyUsage = new Map<
    string,
    { day: string; count: number }
  >();
  /** 单频道当月已发条数（主动消息额度），跨月自动清零 */
  private readonly notifyMonthlyUsage = new Map<
    string,
    { month: string; count: number }
  >();
  private notificationQueue: ChangeItem[] = [];
  /** 直发消息队列（工单回复等），与卡片流共用限流 / 日配额 */
  private readonly messageQueue: OutboundMessage[] = [];
  private notificationDrain?: Promise<void>;
  /** sender 临时不可用时暂停本轮 drain，等待下次入队或重设 sender 再继续 */
  private drainBlocked = false;

  constructor(
    private readonly config: Config,
    private readonly wiki: WikiService,
  ) {
    this.consoleUrl =
      (config.notifyConsoleUrl ?? "").trim() || `${siteUrl(config.domain)}/`;
    // QQ 官方单群限制：20 条/分钟、1000 条/天，默认留一点余量
    this.notifyPerMinute = Math.max(1, config.notifyPerMinute ?? 20);
    this.notifyDailyLimit = Math.max(1, config.notifyDailyLimit ?? 990);
    this.notifyMonthlyLimit = Math.max(0, config.notifyMonthlyLimit ?? 0);
    this.notifyBurstThreshold = Math.max(1, config.notifyBurstThreshold ?? 10);
    this.notifyLimiter = new MinuteRateLimiter(this.notifyPerMinute);
    this.notificationChannels = [
      ...new Set(
        (config.notifyGroupIds ?? [])
          .map((id) => normalizeChannelId(String(id)))
          .filter(Boolean),
      ),
    ];
  }

  setSender(sender: NotificationSender | undefined): void {
    this.notificationSender = sender;
    if (sender) {
      this.drainBlocked = false;
      if (
        this.notificationQueue.length > 0 ||
        this.messageQueue.length > 0
      ) {
        this.kickNotifications();
      }
    }
  }

  /** 插件卸载 / 重载时断开 sender，清空队列并结束等待中的调用 */
  dispose(): void {
    this.notificationSender = undefined;
    this.drainBlocked = true;
    this.notificationQueue.length = 0;
    const pending = this.messageQueue.splice(0);
    for (const message of pending) {
      try {
        message.onResult?.({
          status: "unavailable",
          error: "插件已卸载，通知未发送",
        });
      } catch {
        // 回调异常不影响卸载
      }
    }
  }

  // ------------------------------------------------------------ 推送队列

  /**
   * 最近更改推送：先入有界队列（>100 丢弃最早的），再串行发送。
   *
   * 两级策略：
   * - 队列 ≤ `notifyBurstThreshold`：逐条发 GitHub 风格卡片（每条间隔 1.5s）；
   * - 队列 > `notifyBurstThreshold`（原站大爆发）：**禁止逐条发**，
   *   只发一条汇总（前 5 条摘要 + 控制台按钮），其余详情仅入库。
   *
   * 另外每个频道还有「每分钟 N 条」滑动窗口与「每天 M 条」硬熔断，防封号。
   */
  enqueueNotifications(changes: ChangeItem[]): void {
    if (changes.length === 0) return;
    if (!this.notificationSender || this.notificationChannels.length === 0) {
      logger.debug("[通知] 未配置群号或通知发送器，跳过最近更改推送");
      return;
    }
    this.drainBlocked = false;

    this.notificationQueue.push(...changes);
    const dropped = this.trimNotificationQueue();
    if (dropped > 0) {
      logger.warn(
        `[通知] 推送队列超过 ${NOTIFY_QUEUE_MAX} 条，丢弃最早的 ${dropped} 条（详情仍已入库）`,
      );
    }

    this.kickNotifications();
  }

  /** 队列防溢出：超过上限时丢弃最早的，返回丢弃条数 */
  private trimNotificationQueue(): number {
    let dropped = 0;
    while (this.notificationQueue.length > NOTIFY_QUEUE_MAX) {
      this.notificationQueue.shift();
      dropped++;
    }
    return dropped;
  }

  // ------------------------------------------------------------ 直发消息（工单回复等）

  /**
   * 把一条普通消息塞进同一个安全队列。
   *
   * 复用最近更改推送的限流器 / 日配额 / 指数退避，所以工单回复也享受
   * 「每频道 20 条/分钟、990 条/天、429 自动退避」的保护，不会因为管理员连点被封号。
   */
  enqueueDirectMessage(message: OutboundMessage): boolean {
    if (!this.notificationSender) {
      logger.warn(`[通知] 未配置推送 bot，无法发送「${message.label}」`);
      return false;
    }
    // 主动消息月额度：先用完的频道直接拒收，调用方会给出「手动转达」提示
    if (!this.checkMonthlyQuota(message.channelId)) {
      logger.warn(
        `[通知] ${message.channelId} 本月主动消息额度已用尽，「${message.label}」未推送`,
      );
      return false;
    }

    this.messageQueue.push(message);
    this.trimDirectQueue();
    this.drainBlocked = false;
    this.kickNotifications();
    return true;
  }

  private trimDirectQueue(): void {
    while (this.messageQueue.length > NOTIFY_QUEUE_MAX) {
      const dropped = this.messageQueue.shift();
      logger.warn(`[通知] 直发队列超过 ${NOTIFY_QUEUE_MAX} 条，丢弃最早的一条`);
      try {
        dropped?.onResult?.({
          status: "failed",
          error: "直发队列已满，消息被丢弃",
        });
      } catch {
        // 回调异常不影响队列
      }
    }
  }

  /**
   * 入队并等待真实发送结果（网页回复 / 关单需要判断是否真的发出主动消息）。
   *
   * `timeoutMs` 只是等待上限：超时后消息仍留在队列里继续发送，返回 timeout。
   */
  enqueueDirectMessageAndWait(
    message: OutboundMessage,
    timeoutMs = 12_000,
  ): Promise<DirectMessageDispatchResult> {
    if (!this.notificationSender) {
      logger.warn(`[通知] 未配置推送 bot，无法发送「${message.label}」`);
      return Promise.resolve({
        queued: false,
        status: "unavailable",
        error: "未配置推送 bot",
      });
    }
    if (!this.checkMonthlyQuota(message.channelId)) {
      logger.warn(
        `[通知] ${message.channelId} 本月主动消息额度已用尽，「${message.label}」未推送`,
      );
      return Promise.resolve({
        queued: false,
        status: "unavailable",
        error: "该频道本月主动消息额度已用尽",
      });
    }

    return new Promise((resolve) => {
      let settled = false;
      const finish = (result: DirectMessageDispatchResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      };
      const timer = setTimeout(() => {
        finish({
          queued: true,
          status: "timeout",
          error: "等待机器人发送通知超时",
        });
      }, Math.max(0, timeoutMs));
      timer.unref?.();

      const { onResult: _ignored, ...rest } = message;
      const queuedMessage: OutboundMessage = {
        ...rest,
        onResult: (result) => finish({ queued: true, ...result }),
      };
      this.messageQueue.push(queuedMessage);
      this.trimDirectQueue();
      this.drainBlocked = false;
      this.kickNotifications();
    });
  }

  /** 反馈工单网页地址（卡片按钮跳转用） */
  feedbackPageUrl(): string {
    const configuredBase = siteUrl(
      String((this.config as any).tutorialBaseUrl ?? "").trim() ||
        this.config.domain,
    );
    const base = configuredBase || this.consoleUrl.replace(/\/+$/, "");
    return `${base}/feedback`;
  }

  private buildFeedbackReplyMessage(row: {
    id: number;
    userId?: string;
    channelId: string;
    platform?: string;
    content: string;
    replyContent: string;
    repliedBy?: string;
    repliedAt?: number;
    replyImages?: FeedbackImageRef[];
  }): OutboundMessage {
    // 老工单可能没记 platform：回落到推送 bot 的平台，保证 @ 标签可用
    const platform =
      (row.platform || this.config.notifyBotPlatform || "qq").toLowerCase();

    return {
      channelId: row.channelId,
      text: formatFeedbackReply({
        ...row,
        platform,
        images: row.replyImages,
      }),
      buttons:
        platform === "qq"
          ? [
              {
                label: "✏️ 补充内容",
                type: "input",
                text: `/补充反馈 ${row.id} `,
                primary: true,
              },
              {
                label: "🔍 工单详情",
                type: "input",
                text: `/反馈详情 ${row.id}`,
              },
            ]
          : undefined,
      label: `工单 #${row.id} 回复`,
    };
  }

  /**
   * 工单回复回推：@提交者 + 原反馈摘要 + 回复内容，走同一个安全队列。
   * QQ 下附带「补充内容 / 工单详情」按钮，方便直接接着讨论。
   * 返回 false 表示推送队列不可用（未配置 bot）。
   */
  pushFeedbackReply(row: {
    id: number;
    userId?: string;
    channelId: string;
    platform?: string;
    content: string;
    replyContent: string;
    repliedBy?: string;
    repliedAt?: number;
    replyImages?: FeedbackImageRef[];
  }): boolean {
    return this.enqueueDirectMessage(this.buildFeedbackReplyMessage(row));
  }

  /** 工单回复回推并等待真实发送结果 */
  pushFeedbackReplyAwait(
    row: {
      id: number;
      userId?: string;
      channelId: string;
      platform?: string;
      content: string;
      replyContent: string;
      repliedBy?: string;
      repliedAt?: number;
      replyImages?: FeedbackImageRef[];
    },
    timeoutMs = 12_000,
  ): Promise<DirectMessageDispatchResult> {
    return this.enqueueDirectMessageAndWait(
      this.buildFeedbackReplyMessage(row),
      timeoutMs,
    );
  }

  private buildFeedbackClosedMessage(row: {
    id: number;
    /** 提交者（平台内的 userId），QQ 下用它生成官方 at 标签 */
    userId?: string;
    channelId: string;
    platform?: string;
    closedBy?: string;
    closeReason?: string;
    closedAt?: number;
  }): OutboundMessage {
    const platform =
      (row.platform || this.config.notifyBotPlatform || "qq").toLowerCase();
    return {
      channelId: row.channelId,
      text: formatFeedbackClosed({
        id: row.id,
        userId: row.userId,
        platform,
        closedBy: row.closedBy,
        reason: row.closeReason,
        closedAt: row.closedAt,
      }),
      label: `工单 #${row.id} 关闭`,
    };
  }

  /** 关单通知：@ 提交者，推到提交者所在群 */
  pushFeedbackClosed(row: {
    id: number;
    /** 提交者（平台内的 userId），QQ 下用它生成官方 at 标签 */
    userId?: string;
    channelId: string;
    platform?: string;
    closedBy?: string;
    closeReason?: string;
    closedAt?: number;
  }): boolean {
    return this.enqueueDirectMessage(this.buildFeedbackClosedMessage(row));
  }

  /** 关单通知并等待真实发送结果 */
  pushFeedbackClosedAwait(
    row: {
      id: number;
      userId?: string;
      channelId: string;
      platform?: string;
      closedBy?: string;
      closeReason?: string;
      closedAt?: number;
    },
    timeoutMs = 12_000,
  ): Promise<DirectMessageDispatchResult> {
    return this.enqueueDirectMessageAndWait(
      this.buildFeedbackClosedMessage(row),
      timeoutMs,
    );
  }

  /** 兼容旧调用：入队并等待本轮发送完成（测试与命令用） */
  async processNotificationQueue(changes: ChangeItem[]): Promise<void> {
    if (changes.length === 0) return;
    this.enqueueNotifications(changes);
    await this.notificationDrain;
  }

  /** 启动后台发送（已在发送中则复用同一个 Promise） */
  private kickNotifications(): void {
    if (this.notificationDrain) return;
    if (!this.notificationSender) return;
    if (this.drainBlocked) return;
    this.notificationDrain = (async () => {
      try {
        await this.drainNotifications();
      } finally {
        this.notificationDrain = undefined;
        // 发送结束时队列里还有新条目（并发入队），再补一轮
        if (
          this.notificationSender &&
          !this.drainBlocked &&
          (this.notificationQueue.length > 0 || this.messageQueue.length > 0)
        ) {
          this.kickNotifications();
        }
      }
    })();
  }

  private async drainNotifications(): Promise<void> {
    if (!this.notificationSender) return;

    while (
      this.notificationQueue.length > 0 ||
      this.messageQueue.length > 0
    ) {
      // 直发消息（工单回复等）优先：它们是一次性的人工动作，不该排在卡片流后面
      const direct = this.messageQueue.shift();
      if (direct) {
        await this.sendDirectMessage(direct);
        continue;
      }

      // 所有频道当天配额都触顶：剩余推送直接放弃（详情已入库，不再空转）
      if (!this.notificationChannels.some((id) => this.checkDailyQuota(id))) {
        logger.warn(
          `[通知] 所有频道今日配额已用尽，放弃剩余 ${this.notificationQueue.length} 条推送（详情请到控制台查看）`,
        );
        this.notificationQueue.length = 0;
        return;
      }

      // 大爆发：一次性折叠成汇总，发完直接清空，剩余详情只留在数据库
      if (this.notificationQueue.length > this.notifyBurstThreshold) {
        await this.flushBurstSummary();
        continue;
      }

      const change = this.notificationQueue[0];
      let text: string;
      try {
        text = await this.buildGitHubStyleMessage(change);
      } catch (error) {
        logger.error(
          `[通知] 构建「${change.title}」的卡片失败：${getErrorMessage(error)}`,
        );
        this.notificationQueue.shift();
        continue;
      }

      const payload: NotificationPayload = {
        text,
        actions:
          change.type === "log"
            ? [{ label: "同步记录", url: this.consoleUrl }]
            : [
                {
                  label: "查看对比",
                  url: this.wiki.buildDiffUrl(
                    change.title,
                    change.parentid,
                    change.revid,
                  ),
                },
                { label: "同步记录", url: this.consoleUrl },
              ],
      };

      for (const channelId of this.notificationChannels) {
        if (
          !this.checkDailyQuota(channelId) ||
          !this.checkMonthlyQuota(channelId)
        ) {
          continue;
        }
        const result = await this.sendNotificationWithRetry(
          channelId,
          payload,
          change.title,
        );
        if (result === "unavailable") {
          // 保留当前条目，等 sender 恢复 / 下次入队再发送
          this.drainBlocked = true;
          return;
        }
        await sleep(NOTIFY_INTERVAL_MS);
      }
      this.notificationQueue.shift();
    }
  }

  /**
   * 直发一条普通消息（工单回复等）：单频道、单条，同样受限流与日配额保护。
   */
  private async sendDirectMessage(message: OutboundMessage): Promise<void> {
    const finish = (result: DirectMessageResult): void => {
      try {
        message.onResult?.(result);
      } catch {
        // 回调异常不影响队列
      }
    };
    if (!this.checkDailyQuota(message.channelId)) {
      finish({
        status: "failed",
        error: "该频道今日主动消息配额已用尽",
      });
      return;
    }
    if (!this.checkMonthlyQuota(message.channelId)) {
      finish({
        status: "failed",
        error: "该频道本月主动消息额度已用尽",
      });
      return;
    }

    let lastError = "";
    const result = await this.sendNotificationWithRetry(
      message.channelId,
      {
        text: message.text,
        actions: message.actions ?? [],
        buttons: message.buttons,
      },
      message.label,
      (errorMessage) => {
        lastError = errorMessage;
      },
    );
    finish({
      status: result,
      ...(result !== "sent" && lastError ? { error: lastError } : {}),
    });
    if (result !== "unavailable") await sleep(NOTIFY_INTERVAL_MS);
  }

  /**
   * 大爆发降级：只发一条汇总（前 5 条摘要），然后清空队列。
   *
   * 清空是刻意的——几百条逐条推送必然触发 QQ 风控甚至封号，
   * 剩余条目的详情已经写进 `sync_logs`，控制台随时可查。
   */
  private async flushBurstSummary(): Promise<void> {
    const batch = this.notificationQueue.slice();
    this.notificationQueue.length = 0;

    const total = batch.length;
    const shown = batch.slice(0, NOTIFY_SUMMARY_ITEMS);
    const text = formatBurstSummary({
      total,
      time: formatWikiTime(new Date().toISOString()),
      shown: shown.map((item) => ({
        title: item.title,
        sizeDiff: item.sizeDiff,
        user: item.user,
      })),
      remaining: total - shown.length,
    });
    const payload: NotificationPayload = {
      text,
      actions: [{ label: "同步记录", url: this.consoleUrl }],
    };

    logger.warn(
      `[通知] 待推送 ${total} 条（超过阈值 ${this.notifyBurstThreshold}），` +
        `已降级为一条汇总，剩余详情仅入库`,
    );

    for (const channelId of this.notificationChannels) {
      if (
        !this.checkDailyQuota(channelId) ||
        !this.checkMonthlyQuota(channelId)
      ) {
        continue;
      }
      const result = await this.sendNotificationWithRetry(
        channelId,
        payload,
        `批量汇总（${total} 条）`,
      );
      if (result === "unavailable") {
        this.drainBlocked = true;
        return;
      }
      await sleep(NOTIFY_INTERVAL_MS);
    }
  }

  private async sendNotificationWithRetry(
    channelId: string,
    payload: NotificationPayload,
    label: string,
    onError?: (message: string) => void,
  ): Promise<"sent" | "failed" | "unavailable"> {
    const sender = this.notificationSender;
    if (!sender) {
      onError?.("没有可用的通知发送器");
      return "unavailable";
    }

    for (let attempt = 0; attempt <= NOTIFY_MAX_RETRIES; attempt++) {
      try {
        await this.waitForNotificationSlot(channelId);
        await sender(channelId, payload);
        this.recordDailySend(channelId);
        logger.info(
          `[通知] 已推送「${label}」到 ${channelId}` +
            (attempt > 0 ? `（第 ${attempt} 次重试成功）` : ""),
        );
        return "sent";
      } catch (error) {
        const detail = getErrorMessage(error);
        onError?.(detail);
        if (error instanceof NotificationUnavailableError) {
          logger.warn(`[通知] 跳过 ${channelId}：${detail}`);
          return "unavailable";
        }
        // 群 ID 失效、参数错误这类 4xx 重试也没用，直接把平台给的原因写进日志
        if (isPermanentApiError(error)) {
          logger.error(
            `[通知] 推送「${label}」到 ${channelId} 失败（不可恢复，已放弃重试）：` +
              detail,
          );
          return "failed";
        }
        if (attempt >= NOTIFY_MAX_RETRIES) {
          logger.error(
            `[通知] 推送「${label}」到 ${channelId} 失败（已重试 ${NOTIFY_MAX_RETRIES} 次）：` +
              detail,
          );
          return "failed";
        }
        const delay = this.retryDelayFor(error, attempt);
        logger.warn(
          `[通知] 推送「${label}」失败（${attempt + 1}/${NOTIFY_MAX_RETRIES}），` +
            `等待 ${Math.round(delay / 1000)}s 后重试：${detail}`,
        );
        await sleep(delay);
      }
    }

    onError?.("发送失败（已超过最大重试次数）");
    return "failed";
  }

  /**
   * 主动消息配额：每频道每分钟最多 `notifyPerMinute` 条。
   * 超出时等到窗口滑动出空位，避免平台 429 / 风控。
   */
  private async waitForNotificationSlot(channelId: string): Promise<void> {
    const delay = this.notifyLimiter.delayFor(channelId);
    if (delay > 0) {
      logger.info(
        `[通知] ${channelId} 已达 ${this.notifyPerMinute} 条/分钟上限，等待 ${Math.ceil(delay / 1000)}s`,
      );
      await sleep(delay);
    }
    // 重试同样占用配额，所以在这里（真正发出前）记录
    this.notifyLimiter.record(channelId);
  }

  // ------------------------------------------------------------ 日限额

  /** 本地日期键（YYYY-MM-DD），跨天即视为新配额 */
  private todayKey(now = new Date()): string {
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  }

  /** 当日已发条数；跨天自动清零 */
  private dailyUsed(channelId: string): number {
    const day = this.todayKey();
    const usage = this.notifyDailyUsage.get(channelId);
    if (!usage || usage.day !== day) {
      this.notifyDailyUsage.set(channelId, { day, count: 0 });
      return 0;
    }
    return usage.count;
  }

  private recordDailySend(channelId: string): void {
    const used = this.dailyUsed(channelId);
    this.notifyDailyUsage.set(channelId, {
      day: this.todayKey(),
      count: used + 1,
    });
    this.recordMonthlySend(channelId);
  }

  /** 日限额熔断：超出后当天不再向该频道发送，并告警（每个频道只警告一次） */
  private checkDailyQuota(channelId: string): boolean {
    const used = this.dailyUsed(channelId);
    if (used < this.notifyDailyLimit) return true;

    if (used === this.notifyDailyLimit) {
      logger.error(
        `[通知] ${channelId} 今日已推送 ${used} 条，达到上限 ${this.notifyDailyLimit} 条，` +
          `暂停发送至次日 0 点（详情请到控制台查看）`,
      );
      // 记一条超额标记，避免同一天反复刷日志
      this.notifyDailyUsage.set(channelId, {
        day: this.todayKey(),
        count: used + 1,
      });
    }
    return false;
  }

  /** 本地月份键（YYYY-MM），跨月即视为新额度 */
  private monthKey(now = new Date()): string {
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${now.getFullYear()}-${pad(now.getMonth() + 1)}`;
  }

  /** 当月已发条数；跨月自动清零。`notifyMonthlyLimit = 0` 表示不限制 */
  private monthlyUsed(channelId: string): number {
    const month = this.monthKey();
    const usage = this.notifyMonthlyUsage.get(channelId);
    if (!usage || usage.month !== month) {
      this.notifyMonthlyUsage.set(channelId, { month, count: 0 });
      return 0;
    }
    return usage.count;
  }

  private recordMonthlySend(channelId: string): void {
    if (this.notifyMonthlyLimit <= 0) return;
    const used = this.monthlyUsed(channelId);
    this.notifyMonthlyUsage.set(channelId, {
      month: this.monthKey(),
      count: used + 1,
    });
  }

  /**
   * 主动消息月额度：管理员隔几小时回复工单，早已超出被动回复的有效期，
   * 平台按「主动消息」计月度额度。用尽后不再发，避免撞平台拒绝。
   */
  private checkMonthlyQuota(channelId: string): boolean {
    if (this.notifyMonthlyLimit <= 0) return true;
    const used = this.monthlyUsed(channelId);
    if (used < this.notifyMonthlyLimit) return true;

    if (used === this.notifyMonthlyLimit) {
      logger.error(
        `[通知] ${channelId} 本月主动消息已达上限 ${this.notifyMonthlyLimit} 条，` +
          `暂停发送至下月（可调高 notifyMonthlyLimit）`,
      );
      this.notifyMonthlyUsage.set(channelId, {
        month: this.monthKey(),
        count: used + 1,
      });
    }
    return false;
  }

  /**
   * 平台限流错误退避：429 / 频率类错误 15s → 45s 指数退避，
   * 其他网络抖动 5s 后重试。
   */
  private retryDelayFor(error: unknown, attempt = 0): number {
    const message = getErrorMessage(error);
    if (/429|22009|11244|频率|rate limit|too many/i.test(message)) {
      const index = Math.min(attempt, NOTIFY_RATE_LIMIT_BACKOFF.length - 1);
      return NOTIFY_RATE_LIMIT_BACKOFF[index];
    }
    return NOTIFY_RETRY_DELAY_MS;
  }

  /** 生成 GitHub 风格的单条页面变动卡片 */
  async buildGitHubStyleMessage(changeItem: ChangeItem): Promise<string> {
    const isNew =
      changeItem.type === "new" ||
      !changeItem.parentid ||
      changeItem.parentid === "0";

    let diffText: string;
    if (changeItem.type === "log") {
      diffText = `🗒️ 日志事件：${changeItem.comment || "无摘要"}`;
    } else if (isNew) {
      const preview = await this.wiki.getPagePreview(
        changeItem.title,
        NEW_PAGE_PREVIEW_LENGTH,
      );
      diffText = `🆕 这是一个新建页面。摘要：${preview || "（暂无内容）"}...`;
    } else {
      const diff = await this.wiki.getPageDiff(
        changeItem.parentid,
        changeItem.revid,
      );
      diffText = diff || "（源站未返回可显示的差异，请点击下方按钮查看）";
    }

    return formatPageChangeCard({
      title: changeItem.title,
      user: changeItem.user || "未知",
      time: formatWikiTime(changeItem.timestamp),
      sizeDiff: changeItem.sizeDiff,
      comment: changeItem.comment,
      diffText,
    });
  }
}
