import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildLoginBrowserCookie,
  buildSessionCookie,
  formatLoginCode,
  LOGIN_BROWSER_COOKIE,
  normalizeLoginCode,
  parseCookie,
  SESSION_COOKIE,
  SESSION_TTL_MS,
  TutorialAuth,
} from "../src/plugins/tutorial/auth";

const dirs: string[] = [];
async function newDir(): Promise<string> {
  const dir = await fs.mkdtemp(join(tmpdir(), "oni-tutorial-auth-"));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (dirs.length) {
    await fs.rm(dirs.pop()!, { recursive: true, force: true });
  }
});

describe("tutorial/auth 登录码", () => {
  it("登录码格式、归一化与浏览器绑定", () => {
    const auth = new TutorialAuth();
    const created = auth.createLoginCode();
    assert.match(created.code, /^[A-HJ-NP-Z2-9]{8}$/);
    assert.equal(created.displayCode, formatLoginCode(created.code));
    assert.match(created.displayCode, /^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
    assert.match(created.browserId, /^[a-f0-9]{32}$/);
    assert.equal(normalizeLoginCode(created.displayCode), created.code);
    assert.equal(normalizeLoginCode(created.code.toLowerCase()), created.code);
    assert.equal(normalizeLoginCode("invalid"), "");

    const again = auth.createLoginCode(created.browserId);
    assert.equal(again.browserId, created.browserId);
    assert.notEqual(again.code, created.code);
    // 同一浏览器旧的未确认登录码被清掉
    assert.deepEqual(auth.claimLoginCode(created.code, created.browserId), {
      status: "not-found",
    });
  });

  it("未确认时轮询为 pending；确认后只有原浏览器能领取一次", () => {
    const auth = new TutorialAuth();
    const { code, browserId } = auth.createLoginCode();
    assert.deepEqual(auth.claimLoginCode(code, browserId), {
      status: "pending",
    });
    assert.deepEqual(auth.claimLoginCode(code, "f".repeat(32)), {
      status: "wrong-browser",
    });

    assert.equal(auth.approveLoginCode("0000000", "u1"), "not-found");
    assert.equal(auth.approveLoginCode(code, ""), "not-found");
    assert.equal(auth.approveLoginCode(code, "u1", "Dave"), "ok");
    assert.equal(auth.approveLoginCode(code, "u2", "Other"), "used");

    const claimed = auth.claimLoginCode(code, browserId);
    assert.equal(claimed.status, "confirmed");
    if (claimed.status === "confirmed") {
      assert.equal(claimed.record.userId, "u1");
      assert.equal(claimed.record.displayName, "Dave");
    }
    assert.deepEqual(auth.claimLoginCode(code, browserId), {
      status: "not-found",
    });
  });

  it("过期登录码在确认和领取时都会被拒绝并删除", () => {
    const auth = new TutorialAuth();
    const first = auth.createLoginCode();
    (auth as any).logins.get(first.code).expiresAt = Date.now() - 1;
    assert.equal(auth.approveLoginCode(first.code, "u1"), "expired");
    assert.equal(auth.claimLoginCode(first.code, first.browserId).status, "not-found");

    const second = auth.createLoginCode();
    (auth as any).logins.get(second.code).expiresAt = Date.now() - 1;
    assert.deepEqual(auth.claimLoginCode(second.code, second.browserId), {
      status: "expired",
    });
  });

  it("登录码与 session 可落盘并在重启后恢复", async () => {
    const dir = await newDir();
    const file = join(dir, ".auth.json");
    const auth = new TutorialAuth(file);
    const { code, browserId } = auth.createLoginCode();
    auth.approveLoginCode(code, "u1", "Dave");
    const session = auth.createSession("u2");
    await auth.flush();

    const reloaded = new TutorialAuth(file);
    const claimed = reloaded.claimLoginCode(code, browserId);
    assert.equal(claimed.status, "confirmed");
    if (claimed.status === "confirmed") {
      assert.equal(claimed.record.userId, "u1");
      assert.equal(claimed.record.displayName, "Dave");
    }
    assert.equal(reloaded.getSession(session.token)?.userId, "u2");
    auth.dispose();
    reloaded.dispose();
  });

  it("session 默认 30 天，过期后读取返回 null", () => {
    const auth = new TutorialAuth();
    const session = auth.createSession("u1");
    assert.equal(session.expiresAt - Date.now() > SESSION_TTL_MS - 5000, true);
    assert.equal(auth.getSession(session.token)?.userId, "u1");

    (auth as any).sessions.get(session.token).expiresAt = Date.now() - 1;
    assert.equal(auth.getSession(session.token), null);
  });

  it("cleanup 清理过期项；destroySession 主动删除", () => {
    const auth = new TutorialAuth();
    const code = auth.createLoginCode();
    const s1 = auth.createSession("u1");
    const s2 = auth.createSession("u2");
    (auth as any).logins.get(code.code).expiresAt = Date.now() - 1;
    (auth as any).sessions.get(s1.token).expiresAt = Date.now() - 1;

    auth.cleanup();
    assert.equal((auth as any).logins.has(code.code), false);
    assert.equal((auth as any).sessions.has(s1.token), false);
    assert.equal((auth as any).sessions.has(s2.token), true);

    auth.destroySession(s2.token);
    assert.equal(auth.getSession(s2.token), null);
  });

  it("cookie 解析与属性", () => {
    const header = buildSessionCookie("abc123", {
      secure: true,
      maxAgeMs: SESSION_TTL_MS,
    });
    assert.ok(header.includes(`${SESSION_COOKIE}=abc123`));
    assert.ok(header.includes("HttpOnly"));
    assert.ok(header.includes("SameSite=Lax"));
    assert.ok(header.includes("Path=/"));
    assert.ok(header.includes(`Max-Age=${SESSION_TTL_MS / 1000}`));
    assert.ok(header.includes("Secure"));

    assert.equal(
      parseCookie(`foo=1; ${SESSION_COOKIE}=abc%31%32; bar=2`, SESSION_COOKIE),
      "abc12",
    );
    assert.equal(parseCookie(undefined, SESSION_COOKIE), undefined);

    const insecure = buildSessionCookie("x", { secure: false });
    assert.ok(!insecure.includes("Secure"));

    const browserCookie = buildLoginBrowserCookie("deadbeef", { secure: true });
    assert.ok(browserCookie.includes(`${LOGIN_BROWSER_COOKIE}=deadbeef`));
    assert.ok(browserCookie.includes("HttpOnly"));
    assert.ok(browserCookie.includes("Max-Age=900"));
    assert.ok(browserCookie.includes("Secure"));
  });
});
