import assert from "node:assert/strict";
import { MinuteRateLimiter } from "../src/utils/rateLimit";

describe("主动消息每分钟限流", () => {
  it("perMinute=5：前 5 条立即发送，第 6 条必须等窗口滑动", () => {
    let now = 1_000;
    const limiter = new MinuteRateLimiter(5, () => now);

    for (let i = 0; i < 5; i++) {
      assert.equal(limiter.delayFor("group:1"), 0, `第 ${i + 1} 条应立即可发`);
      limiter.record("group:1");
    }

    const delay = limiter.delayFor("group:1");
    assert.ok(delay >= 59_000, `第 6 条应等待约 60s，实际 ${delay}ms`);

    now += delay;
    assert.equal(limiter.delayFor("group:1"), 0, "窗口滑过后恢复");
  });

  it("不同频道各自计数，互不阻塞", () => {
    let now = 0;
    const limiter = new MinuteRateLimiter(1, () => now);

    limiter.record("a");
    assert.ok(limiter.delayFor("a") > 0);
    assert.equal(limiter.delayFor("b"), 0, "b 频道不受 a 影响");
  });

  it("重试也占用配额（record 独立于 delayFor）", () => {
    let now = 0;
    const limiter = new MinuteRateLimiter(2, () => now);

    limiter.record("c");
    limiter.record("c");
    assert.ok(limiter.delayFor("c") > 0, "两次失败重试后同样进入限流");
  });

  it("窗口外的旧记录会被清理，不会永久卡住", () => {
    let now = 0;
    const limiter = new MinuteRateLimiter(1, () => now);

    limiter.record("d");
    now = 61_000;
    assert.equal(limiter.delayFor("d"), 0);
  });
});
