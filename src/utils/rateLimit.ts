/**
 * 每分钟滑动窗口限流（纯逻辑，时间源可注入）。
 *
 * 用于 QQ 官方机器人的**主动消息**：官方限制单频道每分钟 5 条
 * （被动回复的 60 条/分钟不适用于主动推送），超出会被平台直接拒收 / 风控。
 */

export class MinuteRateLimiter {
  private readonly hits = new Map<string, number[]>();

  constructor(
    private readonly perMinute: number,
    private readonly now: () => number = Date.now,
  ) {}

  /** 距离下一次可发送还要等多少毫秒；0 表示现在就可以发 */
  delayFor(key: string): number {
    const windowMs = 60_000;
    const now = this.now();
    const hits = (this.hits.get(key) ?? []).filter((at) => now - at < windowMs);

    if (hits.length < Math.max(1, this.perMinute)) {
      this.hits.set(key, hits);
      return 0;
    }

    const wait = windowMs - (now - hits[0]) + 50;
    this.hits.set(key, hits);
    return Math.max(0, wait);
  }

  /** 记录一次真正发出的请求（重试也要计入配额） */
  record(key: string): void {
    const windowMs = 60_000;
    const now = this.now();
    const hits = (this.hits.get(key) ?? []).filter((at) => now - at < windowMs);
    hits.push(now);
    this.hits.set(key, hits);
  }
}
