import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { TutorialAuth } from "../src/plugins/tutorial/auth";
import {
  registerTutorialRoutes,
  type RouteContext,
  type RouterLike,
} from "../src/plugins/tutorial/router";
import { TutorialCatalog } from "../src/plugins/tutorial/search";
import { TutorialStorage } from "../src/plugins/tutorial/storage";

// 测试里不等待语雀真实节流/退避，必要时由单测显式传入选项
process.env.YUQUE_MIN_INTERVAL_MS = "0";
process.env.YUQUE_RETRY_BASE_MS = "0";

interface ResponseLike {
  status: number;
  headers: Record<string, string>;
  body: unknown;
  redirectTo?: string;
  set(name: string, value: string): void;
  redirect(url: string): void;
}

interface CallOptions {
  query?: Record<string, unknown>;
  params?: Record<string, string>;
  body?: unknown;
  files?: Record<string, unknown>;
  cookie?: string;
  headers?: Record<string, string>;
}

const dirs: string[] = [];

async function setup(options: { maxImageSize?: number; pageSize?: number; adminIds?: string[] } = {}) {
  const dir = await fs.mkdtemp(join(tmpdir(), "oni-tutorial-router-"));
  dirs.push(dir);
  const storage = new TutorialStorage(dir, undefined, options.maxImageSize);
  const auth = new TutorialAuth();
  const catalog = new TutorialCatalog(storage);
  const routes = new Map<string, (c: RouteContext) => unknown>();
  const router: RouterLike = {
    get(path, handler) {
      routes.set(`GET ${path}`, handler);
    },
    post(path, handler) {
      routes.set(`POST ${path}`, handler);
    },
  };
  registerTutorialRoutes(
    { router } as any,
    {
      domain: "klei.test",
      tutorialBaseUrl: "https://tutorial.test",
      tutorialDir: storage.dir,
      tutorialMaxFileSize: storage.maxBytes,
      tutorialMaxImageSize: storage.maxImageBytes,
      tutorialPageSize: options.pageSize ?? 8,
      tutorialAdminIds: options.adminIds ?? [],
    } as any,
    { storage, auth, catalog },
  );

  async function call(
    method: "GET" | "POST",
    path: string,
    callOptions: CallOptions = {},
  ): Promise<ResponseLike> {
    const handler = routes.get(`${method} ${path}`);
    assert.ok(handler, `未注册路由 ${method} ${path}`);
    const response: ResponseLike = {
      status: 200,
      headers: {},
      body: undefined,
      set(name, value) {
        this.headers[name.toLowerCase()] = value;
      },
      redirect(url) {
        this.redirectTo = url;
        this.status = 302;
      },
    };
    const headers: Record<string, string> = { ...(callOptions.headers ?? {}) };
    if (callOptions.cookie) headers.cookie = callOptions.cookie;
    const context = {
      params: callOptions.params ?? {},
      query: callOptions.query ?? {},
      headers,
      request: { body: callOptions.body, files: callOptions.files },
      method,
      set: response.set.bind(response),
      redirect: response.redirect.bind(response),
    };
    Object.defineProperty(context, "status", {
      get: () => response.status,
      set: (value: number) => { response.status = value; },
    });
    Object.defineProperty(context, "body", {
      get: () => response.body,
      set: (value: unknown) => { response.body = value; },
    });
    await handler(context as RouteContext);
    return response;
  }

  return { dir, storage, auth, catalog, routes, call };
}

type Harness = Awaited<ReturnType<typeof setup>>;

function cookiePair(setCookie: string): string {
  return setCookie.split(";")[0];
}

function codeFromHtml(html: string): string {
  const match = html.match(/确认登录 ([A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4})/);
  assert.ok(match, "登录页应包含确认登录指令");
  return match![1].replace("-", "");
}

/** 模拟完整设备码登录：打开登录页 → QQ 确认 → 页面轮询签发 session cookie */
async function login(ctx: Harness, userId: string, displayName?: string): Promise<string> {
  const page = await ctx.call("GET", "/tutorial/login");
  assert.equal(page.status, 200);
  const code = codeFromHtml(String(page.body));
  const browserSetCookie = page.headers["set-cookie"] || "";
  assert.ok(browserSetCookie.includes("oni_tutorial_login="));
  const browserCookie = cookiePair(browserSetCookie);

  assert.equal(ctx.auth.approveLoginCode(code, userId, displayName), "ok");
  const done = await ctx.call("GET", "/tutorial/login/status", {
    query: { code },
    cookie: browserCookie,
  });
  assert.equal(done.status, 200);
  const data = JSON.parse(String(done.body));
  assert.equal(data.confirmed, true);
  const sessionSetCookie = done.headers["set-cookie"];
  assert.ok(sessionSetCookie && sessionSetCookie.includes("oni_tutorial_session="));
  return cookiePair(sessionSetCookie!);
}

async function readStream(body: any): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of body) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

function pngBytes(text: string): Buffer {
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from(text),
  ]);
}

afterEach(async () => {
  while (dirs.length) {
    await fs.rm(dirs.pop()!, { recursive: true, force: true });
  }
});

describe("tutorial/router 公开博客", () => {
  it("首页只展示已发布文章，提供搜索 / 排序 / 标签筛选 / 分页", async () => {
    const ctx = await setup({ pageSize: 1 });
    await ctx.storage.save({
      slug: "alpha",
      author: "u1",
      authorName: "Dave",
      title: "电力系统入门",
      tags: ["新手", "电力"],
      body: "介绍电线与发电机",
    });
    await ctx.storage.setPublished("alpha", "u1", true);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await ctx.storage.save({
      slug: "beta",
      author: "u1",
      authorName: "Dave",
      title: "自动化入门",
      tags: ["自动化"],
      body: "使用逻辑门与传感器",
    });
    await ctx.storage.setPublished("beta", "u1", true);
    await ctx.storage.save({
      slug: "draft",
      author: "u2",
      authorName: "Other",
      title: "草稿教程",
      body: "不应出现",
    });

    const home = await ctx.call("GET", "/tutorial/articles");
    assert.equal(home.status, 200);
    const html = String(home.body);
    assert.ok(html.includes("缺氧教程"));
    assert.ok(html.includes("search-input"));
    assert.ok(html.includes('name="sort"'));
    assert.ok(html.includes("nav-secondary"), "移动端次要导航应可隐藏");
    assert.ok(html.includes("post-card-link"), "整张卡片应可点击");
    assert.ok(html.includes("自动化入门"), "最新更新的文章在第一页");
    assert.ok(!html.includes("草稿教程"));
    assert.ok(html.includes("标签"));
    assert.ok(html.includes("作者"));
    assert.ok(html.includes("page-link"), "应出现分页");
    assert.ok(html.includes("蜀ICP备2023018608号"), "全站页脚应展示备案号");
    assert.ok(html.includes('href="/tutorial/terms"'));
    assert.ok(html.includes('href="/tutorial/license"'));

    const page2 = await ctx.call("GET", "/tutorial/articles", { query: { page: "2" } });
    assert.ok(String(page2.body).includes("电力系统入门"));

    const searched = await ctx.call("GET", "/tutorial/articles", { query: { q: "dianli" } });
    const searchedHtml = String(searched.body);
    assert.ok(searchedHtml.includes("电力系统入门"));
    assert.ok(!searchedHtml.includes("自动化入门"));
    assert.ok(searchedHtml.includes("搜索「dianli」"));

    const byTag = await ctx.call("GET", "/tutorial/articles", { query: { tag: "自动化" } });
    assert.ok(String(byTag.body).includes("自动化入门"));
    assert.ok(!String(byTag.body).includes("电力系统入门"));

    const byAuthor = await ctx.call("GET", "/tutorial/articles", {
      query: { author: "Dave", sort: "title", order: "asc" },
    });
    assert.ok(String(byAuthor.body).includes("电力系统入门"));

    const sorted = await ctx.call("GET", "/tutorial/articles", {
      query: { sort: "updated", order: "asc" },
    });
    assert.ok(String(sorted.body).includes("电力系统入门"));
    const sortedPage2 = await ctx.call("GET", "/tutorial/articles", {
      query: { sort: "updated", order: "asc", page: "2" },
    });
    assert.ok(String(sortedPage2.body).includes("自动化入门"));

    // 首页恢复文章列表；知识库广场在 /tutorial/kbs
    const homeArticles = await ctx.call("GET", "/tutorials");
    assert.equal(homeArticles.status, 200);
    assert.ok(String(homeArticles.body).includes("post-card-link"));
    assert.ok(String(homeArticles.body).includes("自动化入门"));
    assert.ok(String(homeArticles.body).includes('action="/tutorials"'));
    const plaza = await ctx.call("GET", "/tutorial/kbs");
    assert.equal(plaza.status, 200);
    const plazaHtml = String(plaza.body);
    assert.ok(plazaHtml.includes("缺氧知识库"));
    assert.ok(plazaHtml.includes("Dave的知识库"));
    assert.ok(plazaHtml.includes("2 篇文档"));
    assert.ok(!plazaHtml.includes("Other的知识库"), "没有已发布文档的知识库不显示在广场");
    const kbMatch = plazaHtml.match(/href="\/tutorial\/kb\/([a-z0-9]+)"/);
    assert.ok(kbMatch, "知识库卡片应链接到知识库页面");
    const kbPage = await ctx.call("GET", "/tutorial/kb/:id", {
      params: { id: kbMatch![1] },
    });
    assert.equal(kbPage.status, 200);
    const kbHtml = String(kbPage.body);
    assert.ok(kbHtml.includes("Dave的知识库"));
    assert.ok(kbHtml.includes("自动化入门"));
    assert.ok(!kbHtml.includes("草稿教程"));
    const articleLink = await ctx.call("GET", "/tutorials/:slug", {
      params: { slug: "alpha" },
    });
    assert.ok(String(articleLink.body).includes('class="doc-shell"'), "文章页应展示知识库目录树");
    assert.ok(String(articleLink.body).includes('href="/tutorial/kb/' + kbMatch![1] + '"'));
  });

  it("文章页渲染 Markdown、目录、上下篇与相关教程，关闭原始 HTML", async () => {
    const ctx = await setup();
    await ctx.storage.save({
      slug: "p1",
      author: "u1",
      authorName: "Dave",
      title: "已发布 <教程>",
      tags: ["新手"],
      body: [
        "# 标题",
        "",
        "## 第一节",
        "",
        "**加粗**",
        "",
        "- [X] 已完成事项",
        "- [ ] 未完成事项",
        "",
        "```js",
        "// 注释",
        'function demo(x) { return "hi" + x; }',
        "```",
        "",
        "![示例图片](/tutorials/p1/assets/demo.png)",
        "",
        '<font style="background-color:#FBDE28;">高亮文字</font>',
        "",
        '<img src="/tutorials/p1/assets/raw.png" alt="raw" onerror="alert(1)">',
        "",
        '<a href="javascript:alert(1)">bad</a>',
        "",
        "<script>alert(1)</script>",
      ].join("\n"),
    });
    await ctx.storage.setPublished("p1", "u1", true);
    await ctx.storage.save({
      slug: "p2",
      author: "u1",
      authorName: "Dave",
      title: "相关教程",
      tags: ["新手"],
      body: "内容",
    });
    await ctx.storage.setPublished("p2", "u1", true);
    await ctx.storage.save({
      slug: "draft",
      author: "u1",
      title: "草稿教程",
      body: "不应出现",
    });

    const page = await ctx.call("GET", "/tutorials/:slug", {
      params: { slug: "p1" },
    });
    assert.equal(page.status, 200);
    const html = String(page.body);
    assert.ok(html.includes("<h1>标题</h1>"));
    assert.ok(html.includes("<h2 id=\"sec-1\">第一节</h2>"));
    assert.ok(html.includes("<strong>加粗</strong>"));
    assert.ok(html.includes("文章目录"));
    assert.ok(html.includes("相关教程"));
    assert.ok(html.includes('class="task-list-checkbox" type="checkbox" disabled checked'), "已勾选任务应渲染 checkbox");
    assert.ok(html.includes('class="task-list-checkbox" type="checkbox" disabled>'), "未勾选任务应渲染 checkbox");
    assert.ok(html.includes("contains-task-list"));
    assert.ok(!html.includes("contains-task-list contains-task-list"));
    assert.ok(!html.includes("[X]"));
    assert.ok(html.includes('class="hl-keyword">function'), "代码块应有语法高亮");
    assert.ok(html.includes('class="hl-comment">//'));
    assert.ok(html.includes('class="hl-string">'));
    assert.ok(html.includes('class="code-block"'));
    assert.ok(html.includes('class="code-lang">js'));
    assert.ok(html.includes('class="code-copy-btn"'));
    assert.ok(html.includes("post-nav"));
    assert.ok(html.includes('id="lightbox"'), "文章页应包含图片灯箱");
    assert.ok(html.includes('id="lightbox-img"'));
    assert.ok(html.includes('src="/tutorials/p1/assets/demo.png"'));
    assert.ok(html.includes('<font style="background-color: #FBDE28">高亮文字</font>'));
    assert.ok(html.includes('<img src="/tutorials/p1/assets/raw.png" alt="raw">'));
    assert.ok(!html.includes("onerror"));
    assert.ok(!html.includes("javascript:"));
    assert.ok(html.includes("原创声明"), "文章顶部应显示原创声明提示框");
    assert.ok(html.includes('class="license-notice"'));
    assert.ok(html.includes('href="/tutorial/license"'));
    const scripts = [...html.matchAll(/<script>\n([\s\S]*?)\n<\/script>/g)];
    assert.ok(scripts.length >= 1);
    assert.doesNotThrow(() => new Function(scripts[scripts.length - 1][1]), "图片灯箱脚本语法应正确");
    assert.ok(!html.includes("<script>alert(1)</script>"), "正文原始 HTML 必须被转义");
    assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));

    const draftPage = await ctx.call("GET", "/tutorials/:slug", {
      params: { slug: "draft" },
    });
    assert.equal(draftPage.status, 404);
    assert.ok(!String(draftPage.body).includes("不应出现"));

    const badSlug = await ctx.call("GET", "/tutorials/:slug", {
      params: { slug: "../x" },
    });
    assert.equal(badSlug.status, 404);
  });
});

describe("tutorial/router 教程入口跳转", () => {
  it("访问 /教程 或 /tutorial 时跳转到教程广场", async () => {
    const ctx = await setup();
    for (const path of ["/教程", "/tutorial", "/%E6%95%99%E7%A8%8B"]) {
      const res = await ctx.call("GET", path);
      assert.equal(res.status, 302, `${path} 应返回 302`);
      assert.equal(res.redirectTo, "/tutorials");
      assert.equal(res.headers["location"], "/tutorials");
    }
  });
});

describe("tutorial/router 协议页与文章声明", () => {
  it("用户协议、授权协议各自独立成页，并带全站备案页脚", async () => {
    const ctx = await setup();
    const terms = await ctx.call("GET", "/tutorial/terms");
    assert.equal(terms.status, 200);
    const termsHtml = String(terms.body);
    assert.ok(termsHtml.includes("用户协议"));
    assert.ok(termsHtml.includes("授权协议"));
    assert.ok(termsHtml.includes("蜀ICP备2023018608号"));
    assert.ok(termsHtml.includes('href="https://beian.miit.gov.cn/"'));

    const license = await ctx.call("GET", "/tutorial/license");
    assert.equal(license.status, 200);
    const licenseHtml = String(license.body);
    assert.ok(licenseHtml.includes("CC BY-NC 4.0"));
    assert.ok(licenseHtml.includes("署名-非商业性使用 4.0 国际"));
    assert.ok(licenseHtml.includes("非商业性使用"));
    assert.ok(licenseHtml.includes("署名"));
    assert.ok(licenseHtml.includes("蜀ICP备2023018608号"));

    const login = await ctx.call("GET", "/tutorial/login");
    assert.ok(String(login.body).includes("蜀ICP备2023018608号"));
    const edit = await ctx.call("GET", "/tutorial/edit");
    assert.ok(String(edit.body).includes("蜀ICP备2023018608号"));
  });

  it("原创发布需勾选协议，转载需 http/https 来源，文章顶部展示对应提示框", async () => {
    const ctx = await setup();
    const cookie = await login(ctx, "u1", "Dave");
    await ctx.call("POST", "/api/tutorial/save", {
      cookie,
      body: { slug: "decl-doc", title: "声明测试", body: "正文内容" },
    });

    const missing = await ctx.call("POST", "/api/tutorial/publish", {
      cookie,
      body: { slug: "decl-doc", published: true },
    });
    assert.equal(missing.status, 400);
    assert.ok(String(missing.body).includes("选择原创声明或转载来源"));

    const noAgreement = await ctx.call("POST", "/api/tutorial/publish", {
      cookie,
      body: { slug: "decl-doc", published: true, origin: "original", agreement: false },
    });
    assert.equal(noAgreement.status, 400);
    assert.ok(String(noAgreement.body).includes("授权协议"));

    const original = await ctx.call("POST", "/api/tutorial/publish", {
      cookie,
      body: { slug: "decl-doc", published: true, origin: "original", agreement: true },
    });
    assert.equal(original.status, 200);
    const originalData = JSON.parse(String(original.body));
    assert.equal(originalData.tutorial.origin, "original");
    assert.equal(originalData.tutorial.source, "");

    const originalPage = await ctx.call("GET", "/tutorials/:slug", {
      params: { slug: "decl-doc" },
    });
    const originalHtml = String(originalPage.body);
    assert.ok(originalHtml.includes("原创声明"));
    assert.ok(originalHtml.includes('class="license-notice"'));
    assert.ok(originalHtml.includes('href="/tutorial/license"'));
    assert.ok(!originalHtml.includes("本文为转载文章"));

    const badSource = await ctx.call("POST", "/api/tutorial/publish", {
      cookie,
      body: {
        slug: "decl-doc",
        published: true,
        origin: "reprint",
        source: "javascript:alert(1)",
      },
    });
    assert.equal(badSource.status, 400);
    assert.ok(String(badSource.body).includes("http://"));

    const ftpSource = await ctx.call("POST", "/api/tutorial/publish", {
      cookie,
      body: {
        slug: "decl-doc",
        published: true,
        origin: "reprint",
        source: "ftp://example.com/a",
      },
    });
    assert.equal(ftpSource.status, 400);

    const source = "https://example.com/post?a=1&b=2";
    const reprint = await ctx.call("POST", "/api/tutorial/publish", {
      cookie,
      body: { slug: "decl-doc", published: true, origin: "reprint", source },
    });
    assert.equal(reprint.status, 200);
    const reprintData = JSON.parse(String(reprint.body));
    assert.equal(reprintData.tutorial.origin, "reprint");
    assert.equal(reprintData.tutorial.source, source);

    const reprintPage = await ctx.call("GET", "/tutorials/:slug", {
      params: { slug: "decl-doc" },
    });
    const reprintHtml = String(reprintPage.body);
    assert.ok(reprintHtml.includes("本文为转载文章"));
    assert.ok(reprintHtml.includes("https://example.com/post?a=1&amp;b=2"));
    assert.ok(reprintHtml.includes('rel="noopener noreferrer"'));
    assert.ok(!reprintHtml.includes("原创声明"));
  });
});

describe("tutorial/router 小带宽优化", () => {
  it("HTML/JSON 文本响应按 Accept-Encoding 返回 gzip 压缩", async () => {
    const ctx = await setup();
    await ctx.storage.save({
      slug: "gzip-doc",
      author: "u1",
      authorName: "Dave",
      title: "gzip 压缩测试",
      body: "内容".repeat(500),
    });
    await ctx.storage.setPublished("gzip-doc", "u1", true);

    const compressed = await ctx.call("GET", "/tutorial/articles", {
      headers: { "accept-encoding": "gzip, deflate" },
    });
    assert.equal(compressed.status, 200);
    assert.equal(compressed.headers["content-encoding"], "gzip");
    assert.ok(String(compressed.headers["vary"]).includes("Accept-Encoding"));
    assert.ok(Buffer.isBuffer(compressed.body));
    const html = gunzipSync(compressed.body as Buffer).toString("utf8");
    assert.ok(html.includes("gzip 压缩测试"));

    const plain = await ctx.call("GET", "/tutorial/articles");
    assert.equal(plain.headers["content-encoding"], undefined);
    assert.equal(typeof plain.body, "string");
  });
});

describe("tutorial/router 登录与编辑页", () => {
  it("GET /tutorial/login 展示设备登录码并设置浏览器绑定 cookie", async () => {
    const ctx = await setup();
    const page = await ctx.call("GET", "/tutorial/login");
    assert.equal(page.status, 200);
    const html = String(page.body);
    assert.ok(html.includes("确认登录"));
    assert.ok(html.includes("10 分钟"));
    assert.ok(html.includes("复制确认指令"));
    const code = codeFromHtml(html);
    assert.match(code, /^[A-HJ-NP-Z2-9]{8}$/);
    const setCookie = page.headers["set-cookie"] || "";
    assert.ok(setCookie.includes("oni_tutorial_login="));
    assert.ok(!setCookie.includes("oni_tutorial_session="), "确认前不能下发 session");
    assert.ok(setCookie.includes("HttpOnly"));
    assert.ok(setCookie.includes("SameSite=Lax"));
    const script = /<script>\n([\s\S]*?)\n<\/script>/.exec(html);
    assert.ok(script);
    assert.doesNotThrow(() => new Function(script![1]), "登录页脚本语法应正确");

    // 多人各自打开登录页，会得到互不相同的登录码
    const another = await ctx.call("GET", "/tutorial/login");
    assert.notEqual(codeFromHtml(String(another.body)), code);
  });

  it("设备码流程：未确认/错误浏览器不能拿 session，确认后按 QQ userId 签发 30 天 cookie", async () => {
    const ctx = await setup();
    const page = await ctx.call("GET", "/tutorial/login");
    const code = codeFromHtml(String(page.body));
    const browserCookie = cookiePair(page.headers["set-cookie"] || "");

    const pending = await ctx.call("GET", "/tutorial/login/status", {
      query: { code },
      cookie: browserCookie,
    });
    assert.equal(pending.status, 200);
    assert.equal(JSON.parse(String(pending.body)).pending, true);

    const noCookie = await ctx.call("GET", "/tutorial/login/status", {
      query: { code },
    });
    assert.equal(noCookie.status, 403);

    const otherBrowser = await ctx.call("GET", "/tutorial/login/status", {
      query: { code },
      cookie: "oni_tutorial_login=" + "f".repeat(32),
    });
    assert.equal(otherBrowser.status, 403);

    assert.equal(ctx.auth.approveLoginCode("00000000", "u1"), "not-found");
    assert.equal(
      ctx.auth.approveLoginCode(code, "u1", "Dave"),
      "ok",
    );
    assert.equal(ctx.auth.approveLoginCode(code, "u2", "Other"), "used");

    const otherAfterApprove = await ctx.call("GET", "/tutorial/login/status", {
      query: { code },
      cookie: "oni_tutorial_login=" + "f".repeat(32),
    });
    assert.equal(otherAfterApprove.status, 403);

    const done = await ctx.call("GET", "/tutorial/login/status", {
      query: { code },
      cookie: browserCookie,
    });
    assert.equal(done.status, 200);
    const doneJson = JSON.parse(String(done.body));
    assert.equal(doneJson.confirmed, true);
    assert.equal(doneJson.redirect, "/tutorial/edit");
    const sessionSetCookie = done.headers["set-cookie"];
    assert.ok(sessionSetCookie && sessionSetCookie.includes("oni_tutorial_session="));
    assert.ok(sessionSetCookie!.includes("HttpOnly"));
    assert.ok(sessionSetCookie!.includes("SameSite=Lax"));
    assert.ok(sessionSetCookie!.includes("Max-Age=2592000"));
    assert.ok(sessionSetCookie!.includes("Secure"), "https 配置下 cookie 应带 Secure");
    const sessionCookie = cookiePair(sessionSetCookie!);

    const edit = await ctx.call("GET", "/tutorial/edit", { cookie: sessionCookie });
    assert.equal(edit.status, 200);

    // 登录码确认后只能领取一次
    const afterClaim = await ctx.call("GET", "/tutorial/login/status", {
      query: { code },
      cookie: browserCookie,
    });
    assert.equal(afterClaim.status, 200);
    assert.equal(JSON.parse(String(afterClaim.body)).expired, true);
  });

  it("已登录状态下访问登录页会直接跳转编辑页", async () => {
    const ctx = await setup();
    const cookie = await login(ctx, "u1", "Dave");
    const res = await ctx.call("GET", "/tutorial/login", { cookie });
    assert.equal(res.status, 302);
    assert.equal(res.redirectTo, "/tutorial/edit");
  });

  it("未登录访问编辑页与 API 全部被拒绝，并给出 QQ 命令说明", async () => {
    const ctx = await setup();
    const edit = await ctx.call("GET", "/tutorial/edit");
    assert.equal(edit.status, 401);
    assert.ok(String(edit.body).includes("教程编辑"));

    for (const [method, path, body] of [
      ["GET", "/api/tutorial/list", undefined],
      ["GET", "/api/tutorial/get", undefined],
      ["POST", "/api/tutorial/create", {}],
      ["POST", "/api/tutorial/save", { slug: "a", title: "x", body: "x" }],
      ["POST", "/api/tutorial/publish", { slug: "a" }],
      ["POST", "/api/tutorial/delete", { slug: "a" }],
      ["POST", "/api/tutorial/restore", { slug: "a" }],
      ["GET", "/api/tutorial/trash", undefined],
      ["POST", "/api/tutorial/assets", { slug: "a" }],
    ] as const) {
      const res = await ctx.call(method, path, { body });
      assert.equal(res.status, 401, `${method} ${path} 应拒绝未登录`);
      assert.equal(JSON.parse(String(res.body)).ok, false);
    }
  });

  it("登录后可进入编辑页，页面包含 Vditor 上传配置、自动保存与 sendBeacon", async () => {
    const ctx = await setup();
    const cookie = await login(ctx, "u1", "Dave");
    const res = await ctx.call("GET", "/tutorial/edit", { cookie });
    assert.equal(res.status, 200);
    const html = String(res.body);
    assert.ok(html.includes("vditor"));
    assert.ok(html.includes("/api/tutorial/create"));
    assert.ok(html.includes("/api/tutorial/save"));
    assert.ok(html.includes("/api/tutorial/assets"));
    assert.ok(html.includes("upload:"));
    assert.ok(html.includes("sendBeacon"));
    assert.ok(html.includes("beforeunload"));
    assert.ok(html.includes("sidebar-toggle"), "移动端应有教程列表抽屉开关");
    assert.ok(html.includes("sidebar-backdrop"));
    assert.ok(html.includes("empty-new-btn"));
    assert.ok(html.includes("请先修改默认标题"));
    assert.ok(html.includes("正文还是空的"));
    assert.ok(html.includes("delete-btn"));
    assert.ok(html.includes("declare-btn"), "已发布文章应有声明设置入口");
    assert.ok(html.includes("publish-modal"), "发布前应弹出声明设置弹窗");
    assert.ok(html.includes("publish-agreement"), "原创发布需勾选授权协议");
    assert.ok(html.includes("publish-reprint"), "应提供是否转载选项");
    assert.ok(html.includes("publish-source"), "转载需填写来源地址");
    assert.ok(html.includes("蜀ICP备2023018608号"), "编辑器页脚应展示备案号");
    assert.ok(html.includes("/api/tutorial/delete"));
    assert.ok(html.includes('href="/tutorial/trash"'));
    assert.ok(html.includes("toolbar: ["), "应显式配置工具栏");
    assert.ok(!html.includes('name: "more"'), "应去掉默认「更多」菜单");
    assert.ok(html.includes("syncToolbarTitles"), "应给工具栏按钮补充悬停提示");
    assert.ok(html.includes('name="referrer" content="no-referrer"'), "编辑器外链图片不发送 Referer");
    assert.ok(html.includes("handleMarkdownPaste"), "应拦截 Markdown 粘贴并按 Markdown 解析");
    assert.ok(html.includes("looksLikeMarkdown"));
    assert.ok(html.includes("insertMD"));
    assert.ok(html.includes(".vditor-toolbar .vditor-tooltipped::after"), "工具栏提示不应再被裁剪");
    assert.ok(html.includes('mode: "wysiwyg"'), "编辑器默认应为所见即所得模式");
    assert.ok(!html.includes('mode: "ir"'));
    assert.ok(html.includes('"edit-mode"'), "保留编辑模式切换（所见即所得 / 分屏预览）");
    assert.ok(html.includes("configureEditModeMenu"), "应移除即时渲染菜单项");
    assert.ok(html.includes('button[data-mode="ir"]'));
    assert.ok(!html.includes("window.prompt"), "新建教程不应再让用户填 slug");
    const script = /<script>\n([\s\S]*?)\n<\/script>/.exec(html);
    assert.ok(script, "编辑页应包含内联脚本");
    assert.doesNotThrow(() => new Function(script![1]), "编辑页内联 JS 必须语法正确");
  });
});

describe("tutorial/router 编辑 API 与权限", () => {
  it("系统生成短 id 新建草稿，author 与 authorName 固定为当前登录用户", async () => {
    const ctx = await setup();
    const cookie = await login(ctx, "u1", "Dave");
    const res = await ctx.call("POST", "/api/tutorial/create", {
      cookie,
      body: { author: "u2", title: "新教程", tags: ["标签"], body: "内容" },
    });
    assert.equal(res.status, 200);
    const data = JSON.parse(String(res.body));
    assert.match(data.tutorial.slug, /^[a-z0-9]{7}$/);
    assert.equal(data.tutorial.author, "u1");
    assert.equal(data.tutorial.authorName, "Dave");
    assert.equal(data.tutorial.published, false);

    const onDisk = await fs.stat(
      join(ctx.dir, "Dave", data.tutorial.slug, "index.md"),
    );
    assert.ok(onDisk.isFile());
  });

  it("只能看到 / 修改自己的文章", async () => {
    const ctx = await setup();
    await ctx.storage.save({
      slug: "u1-doc",
      author: "u1",
      authorName: "Dave",
      title: "u1 的文章",
      body: "u1",
    });
    await ctx.storage.save({
      slug: "u2-doc",
      author: "u2",
      authorName: "Other",
      title: "u2 的文章",
      body: "u2",
    });

    const u1Cookie = await login(ctx, "u1", "Dave");
    const u2Cookie = await login(ctx, "u2", "Other");

    const list = await ctx.call("GET", "/api/tutorial/list", { cookie: u1Cookie });
    assert.equal(list.status, 200);
    const listed = JSON.parse(String(list.body));
    assert.deepEqual(listed.tutorials.map((t: any) => t.slug), ["u1-doc"]);
    assert.equal(listed.tutorials[0].body, undefined, "list 只返回元数据");
    assert.equal(listed.tutorials[0].authorName, "Dave");

    const getOwn = await ctx.call("GET", "/api/tutorial/get", {
      cookie: u1Cookie,
      query: { slug: "u1-doc" },
    });
    assert.equal(getOwn.status, 200);
    assert.equal(JSON.parse(String(getOwn.body)).tutorial.body, "u1");

    const getOther = await ctx.call("GET", "/api/tutorial/get", {
      cookie: u1Cookie,
      query: { slug: "u2-doc" },
    });
    assert.equal(getOther.status, 403);

    const overwriteOther = await ctx.call("POST", "/api/tutorial/save", {
      cookie: u1Cookie,
      body: { slug: "u2-doc", title: "篡改", body: "篡改" },
    });
    assert.equal(overwriteOther.status, 403);

    const publishOther = await ctx.call("POST", "/api/tutorial/publish", {
      cookie: u1Cookie,
      body: { slug: "u2-doc", published: true, origin: "original", agreement: true },
    });
    assert.equal(publishOther.status, 403);

    const save = await ctx.call("POST", "/api/tutorial/save", {
      cookie: u2Cookie,
      body: { slug: "new-doc", title: "新教程", body: "内容" },
    });
    assert.equal(save.status, 200);
    const saved = JSON.parse(String(save.body));
    assert.equal(saved.tutorial.author, "u2");
    assert.equal(saved.tutorial.authorName, "Other");
  });

  it("发布切换后公开页可见，取消发布后 404；非法 published 类型被拒绝", async () => {
    const ctx = await setup();
    const cookie = await login(ctx, "u1", "Dave");
    await ctx.call("POST", "/api/tutorial/save", {
      cookie,
      body: { slug: "hello", title: "Hello", body: "# 内容\n\n正文" },
    });

    const before = await ctx.call("GET", "/tutorials/:slug", {
      params: { slug: "hello" },
    });
    assert.equal(before.status, 404);

    const badPub = await ctx.call("POST", "/api/tutorial/publish", {
      cookie,
      body: { slug: "hello", published: "yes" },
    });
    assert.equal(badPub.status, 400);

    const noAgreement = await ctx.call("POST", "/api/tutorial/publish", {
      cookie,
      body: { slug: "hello", published: true, origin: "original" },
    });
    assert.equal(noAgreement.status, 400);
    assert.ok(String(noAgreement.body).includes("授权协议"));

    const pub = await ctx.call("POST", "/api/tutorial/publish", {
      cookie,
      body: { slug: "hello", published: true, origin: "original", agreement: true },
    });
    assert.equal(pub.status, 200);
    assert.equal(JSON.parse(String(pub.body)).tutorial.published, true);
    assert.equal(JSON.parse(String(pub.body)).tutorial.origin, "original");

    const after = await ctx.call("GET", "/tutorials/:slug", {
      params: { slug: "hello" },
    });
    assert.equal(after.status, 200);
    assert.ok(String(after.body).includes("正文"));

    const unpub = await ctx.call("POST", "/api/tutorial/publish", {
      cookie,
      body: { slug: "hello", published: false },
    });
    assert.equal(unpub.status, 200);
    const hidden = await ctx.call("GET", "/tutorials/:slug", {
      params: { slug: "hello" },
    });
    assert.equal(hidden.status, 404);
  });

  it("未改默认标题或正文为空的草稿不能发布", async () => {
    const ctx = await setup();
    const cookie = await login(ctx, "u1", "Dave");
    const created = JSON.parse(
      String(
        (
          await ctx.call("POST", "/api/tutorial/create", {
            cookie,
            body: { title: "未命名教程" },
          })
        ).body,
      ),
    );
    const slug = created.tutorial.slug;

    const empty = await ctx.call("POST", "/api/tutorial/publish", {
      cookie,
      body: { slug, published: true },
    });
    assert.equal(empty.status, 400);
    assert.ok(String(empty.body).includes("默认标题"));

    await ctx.call("POST", "/api/tutorial/save", {
      cookie,
      body: { slug, title: "正式标题", tags: [], body: "" },
    });
    const noBody = await ctx.call("POST", "/api/tutorial/publish", {
      cookie,
      body: { slug, published: true },
    });
    assert.equal(noBody.status, 400);
    assert.ok(String(noBody.body).includes("正文"));

    await ctx.call("POST", "/api/tutorial/save", {
      cookie,
      body: { slug, title: "正式标题", tags: [], body: "真正的正文内容" },
    });
    const ok = await ctx.call("POST", "/api/tutorial/publish", {
      cookie,
      body: { slug, published: true, origin: "original", agreement: true },
    });
    assert.equal(ok.status, 200);
    assert.equal(JSON.parse(String(ok.body)).tutorial.published, true);
  });

  it("拒绝非法 slug 与超大文件", async () => {
    const ctx = await setup();
    const cookie = await login(ctx, "u1", "Dave");
    const bad = await ctx.call("POST", "/api/tutorial/save", {
      cookie,
      body: { slug: "../evil", title: "x", body: "x" },
    });
    assert.equal(bad.status, 400);

    const big = await ctx.call("POST", "/api/tutorial/save", {
      cookie,
      body: { slug: "big", title: "x", body: "x".repeat(2 * 1024 * 1024 + 100) },
    });
    assert.equal(big.status, 413);
  });

  it("图片上传保存到文章 assets 目录，草稿图片仅作者可读，发布后公开可读", async () => {
    const ctx = await setup({ maxImageSize: 1024 * 1024 });
    const cookie = await login(ctx, "u1", "Dave");
    const created = JSON.parse(
      String(
        (
          await ctx.call("POST", "/api/tutorial/create", {
            cookie,
            body: { title: "带图教程" },
          })
        ).body,
      ),
    );
    const slug = created.tutorial.slug;
    await ctx.call("POST", "/api/tutorial/save", {
      cookie,
      body: { slug, title: "带图教程", tags: [], body: "# 带图教程\n\n正文内容" },
    });

    const tempDir = await fs.mkdtemp(join(tmpdir(), "oni-tutorial-upload-"));
    dirs.push(tempDir);
    const tempFile = join(tempDir, "pic.png");
    const imageBytes = pngBytes("PNG-DATA");
    await fs.writeFile(tempFile, imageBytes);

    const upload = await ctx.call("POST", "/api/tutorial/assets", {
      cookie,
      body: { slug },
      files: {
        file: {
          filepath: tempFile,
          originalFilename: "My Pic.PNG",
          mimetype: "image/png",
          size: imageBytes.length,
        },
      },
    });
    assert.equal(upload.status, 200);
    const uploaded = JSON.parse(String(upload.body));
    assert.equal(uploaded.ok, true);
    assert.match(uploaded.url, new RegExp(`^/tutorials/${slug}/assets/`));
    assert.match(uploaded.filename, /\.png$/);
    assert.equal(await fs.stat(tempFile).catch(() => null), null, "临时文件应清理");

    const assetPath = join(ctx.dir, "Dave", slug, "assets", uploaded.filename);
    assert.deepEqual(await fs.readFile(assetPath), imageBytes);

    const parts = String(uploaded.url).split("/");
    const filename = decodeURIComponent(parts[parts.length - 1]);
    const draftPublic = await ctx.call("GET", "/tutorials/:slug/assets/:filename", {
      params: { slug, filename },
    });
    assert.equal(draftPublic.status, 404, "草稿图片未登录不可访问");

    const draftOwner = await ctx.call("GET", "/tutorials/:slug/assets/:filename", {
      params: { slug, filename },
      cookie,
    });
    assert.equal(draftOwner.status, 200);
    assert.equal(draftOwner.headers["content-type"], "image/png");
    assert.deepEqual(await readStream(draftOwner.body), imageBytes);

    await ctx.call("POST", "/api/tutorial/publish", {
      cookie,
      body: { slug, published: true, origin: "original", agreement: true },
    });
    const publicAsset = await ctx.call("GET", "/tutorials/:slug/assets/:filename", {
      params: { slug, filename },
    });
    assert.equal(publicAsset.status, 200);
    assert.ok(String(publicAsset.headers["cache-control"]).includes("immutable"));

    const otherCookie = await login(ctx, "u2", "Other");
    const otherTemp = join(tempDir, "other.png");
    const otherBytes = pngBytes("OTHER");
    await fs.writeFile(otherTemp, otherBytes);
    const badUpload = await ctx.call("POST", "/api/tutorial/assets", {
      cookie: otherCookie,
      body: { slug },
      files: {
        file: {
          filepath: otherTemp,
          originalFilename: "x.png",
          mimetype: "image/png",
          size: otherBytes.length,
        },
      },
    });
    assert.equal(badUpload.status, 403);
  });
});

describe("tutorial/router 个人回收站", () => {
  it("只能删除自己的文章，删除后公开页 404，回收站可见并可恢复", async () => {
    const ctx = await setup();
    await ctx.storage.save({
      slug: "keep",
      author: "u1",
      authorName: "Dave",
      title: "待删除教程",
      body: "正文内容",
    });
    await ctx.storage.setPublished("keep", "u1", true);
    await ctx.storage.save({
      slug: "other",
      author: "u2",
      authorName: "Other",
      title: "别人的教程",
      body: "正文内容",
    });

    const cookie = await login(ctx, "u1", "Dave");
    const otherCookie = await login(ctx, "u2", "Other");

    const forbidden = await ctx.call("POST", "/api/tutorial/delete", {
      cookie: otherCookie,
      body: { slug: "keep" },
    });
    assert.equal(forbidden.status, 403);

    const deleted = await ctx.call("POST", "/api/tutorial/delete", {
      cookie,
      body: { slug: "keep" },
    });
    assert.equal(deleted.status, 200);
    const deletedJson = JSON.parse(String(deleted.body));
    assert.equal(deletedJson.retentionDays, 5);
    assert.ok(deletedJson.expiresAt > deletedJson.deletedAt);

    const publicPage = await ctx.call("GET", "/tutorials/:slug", {
      params: { slug: "keep" },
    });
    assert.equal(publicPage.status, 404);
    const ownList = await ctx.call("GET", "/api/tutorial/list", { cookie });
    assert.equal(JSON.parse(String(ownList.body)).tutorials.length, 0);

    const trash = await ctx.call("GET", "/api/tutorial/trash", { cookie });
    assert.equal(trash.status, 200);
    const trashJson = JSON.parse(String(trash.body));
    assert.equal(trashJson.retentionDays, 5);
    assert.equal(trashJson.items.length, 1);
    assert.equal(trashJson.items[0].slug, "keep");
    assert.equal(trashJson.items[0].title, "待删除教程");

    const otherTrash = await ctx.call("GET", "/api/tutorial/trash", {
      cookie: otherCookie,
    });
    assert.equal(JSON.parse(String(otherTrash.body)).items.length, 0);
    const otherRestore = await ctx.call("POST", "/api/tutorial/restore", {
      cookie: otherCookie,
      body: { slug: "keep" },
    });
    assert.equal(otherRestore.status, 403);

    const restored = await ctx.call("POST", "/api/tutorial/restore", {
      cookie,
      body: { slug: "keep" },
    });
    assert.equal(restored.status, 200);
    assert.equal(JSON.parse(String(restored.body)).tutorial.title, "待删除教程");
    const publicAgain = await ctx.call("GET", "/tutorials/:slug", {
      params: { slug: "keep" },
    });
    assert.equal(publicAgain.status, 200);
    assert.ok(String(publicAgain.body).includes("正文内容"));
  });

  it("回收站页面需要登录，展示自己的已删除文章与恢复按钮", async () => {
    const ctx = await setup();
    const unauth = await ctx.call("GET", "/tutorial/trash");
    assert.equal(unauth.status, 401);
    assert.ok(String(unauth.body).includes("个人回收站"));

    const cookie = await login(ctx, "u1", "Dave");
    await ctx.storage.save({
      slug: "gone",
      author: "u1",
      authorName: "Dave",
      title: "已删除教程",
      body: "内容",
    });
    await ctx.storage.deleteTutorial("gone", "u1");

    const page = await ctx.call("GET", "/tutorial/trash", { cookie });
    assert.equal(page.status, 200);
    const html = String(page.body);
    assert.ok(html.includes("已删除教程"));
    assert.ok(html.includes("5 天"));
    assert.ok(html.includes("/api/tutorial/restore"));
    assert.ok(html.includes('class="trash-empty hidden"'), "有内容时不应同时显示空状态");
    assert.ok(html.includes(".hidden { display: none !important; }"));
    const script = /<script>\n([\s\S]*?)\n<\/script>/.exec(html);
    assert.ok(script);
    assert.doesNotThrow(() => new Function(script![1]), "回收站脚本语法应正确");
  });
});

describe("tutorial/router 个人中心与头像", () => {
  it("未登录访问个人中心返回登录引导", async () => {
    const ctx = await setup();
    const res = await ctx.call("GET", "/tutorial/me");
    assert.equal(res.status, 401);
    assert.ok(String(res.body).includes("教程编辑"));
  });

  it("登录后可查看自己的 ID / 名称并上传、更换、恢复头像，头像同步到编辑页与公开页", async () => {
    const ctx = await setup();
    const cookie = await login(ctx, "u1", "Dave");

    const me = await ctx.call("GET", "/tutorial/me", { cookie });
    assert.equal(me.status, 200);
    const meHtml = String(me.body);
    assert.ok(meHtml.includes("u1"));
    assert.ok(meHtml.includes("Dave"));
    assert.ok(meHtml.includes("avatar-file"));
    assert.ok(meHtml.includes("上传新头像"));
    const profileScript = /<script>\n([\s\S]*?)\n<\/script>/.exec(meHtml);
    assert.ok(profileScript);
    assert.doesNotThrow(() => new Function(profileScript![1]), "个人中心内联 JS 必须语法正确");

    const tempDir = await fs.mkdtemp(join(tmpdir(), "oni-tutorial-avatar-"));
    dirs.push(tempDir);
    const tempFile = join(tempDir, "avatar.png");
    const avatarBytes = pngBytes("AVATAR-DATA");
    await fs.writeFile(tempFile, avatarBytes);
    const upload = await ctx.call("POST", "/api/tutorial/avatar", {
      cookie,
      files: {
        file: {
          filepath: tempFile,
          originalFilename: "avatar.png",
          mimetype: "image/png",
          size: avatarBytes.length,
        },
      },
    });
    assert.equal(upload.status, 200);
    const uploaded = JSON.parse(String(upload.body));
    assert.match(uploaded.avatarUrl, /^\/tutorial\/avatar\/[a-f0-9]{24}\.png$/);
    assert.equal(await fs.stat(tempFile).catch(() => null), null);

    const avatarFile = uploaded.avatarUrl.split("/").pop()!;
    const served = await ctx.call("GET", "/tutorial/avatar/:file", {
      params: { file: avatarFile },
    });
    assert.equal(served.status, 200);
    assert.equal(served.headers["content-type"], "image/png");
    assert.ok(String(served.headers["cache-control"]).includes("immutable"));
    assert.deepEqual(await readStream(served.body), avatarBytes);

    const meWithAvatar = await ctx.call("GET", "/tutorial/me", { cookie });
    assert.ok(String(meWithAvatar.body).includes(uploaded.avatarUrl));
    const editWithAvatar = await ctx.call("GET", "/tutorial/edit", { cookie });
    assert.ok(String(editWithAvatar.body).includes(uploaded.avatarUrl));

    const created = JSON.parse(
      String(
        (
          await ctx.call("POST", "/api/tutorial/create", {
            cookie,
            body: { title: "带头像的教程" },
          })
        ).body,
      ),
    );
    const slug = created.tutorial.slug;
    await ctx.call("POST", "/api/tutorial/save", {
      cookie,
      body: { slug, title: "带头像的教程", tags: [], body: "# 带头像\n\n正文内容" },
    });
    await ctx.call("POST", "/api/tutorial/publish", {
      cookie,
      body: { slug, published: true, origin: "original", agreement: true },
    });
    const list = await ctx.call("GET", "/tutorials");
    assert.ok(String(list.body).includes(uploaded.avatarUrl));
    const article = await ctx.call("GET", "/tutorials/:slug", {
      params: { slug },
    });
    assert.ok(String(article.body).includes(uploaded.avatarUrl));

    const reset = await ctx.call("POST", "/api/tutorial/avatar/reset", {
      cookie,
      body: {},
    });
    assert.equal(reset.status, 200);
    assert.equal(JSON.parse(String(reset.body)).ok, true);
    const oldFile = await ctx.call("GET", "/tutorial/avatar/:file", {
      params: { file: avatarFile },
    });
    assert.equal(oldFile.status, 404);
    const meAfterReset = await ctx.call("GET", "/tutorial/me", { cookie });
    assert.ok(!String(meAfterReset.body).includes(uploaded.avatarUrl));
  });

  it("拒绝伪造头像，未登录上传也会清理临时文件", async () => {
    const ctx = await setup();
    const cookie = await login(ctx, "u1", "Dave");
    const tempDir = await fs.mkdtemp(join(tmpdir(), "oni-tutorial-avatar-"));
    dirs.push(tempDir);

    const fake = join(tempDir, "fake.png");
    await fs.writeFile(fake, "not an image");
    const fakeRes = await ctx.call("POST", "/api/tutorial/avatar", {
      cookie,
      files: {
        file: {
          filepath: fake,
          originalFilename: "fake.png",
          mimetype: "image/png",
        },
      },
    });
    assert.equal(fakeRes.status, 400);

    const unauth = join(tempDir, "unauth.png");
    await fs.writeFile(unauth, pngBytes("X"));
    const unauthRes = await ctx.call("POST", "/api/tutorial/avatar", {
      files: {
        file: {
          filepath: unauth,
          originalFilename: "x.png",
          mimetype: "image/png",
        },
      },
    });
    assert.equal(unauthRes.status, 401);
    assert.equal(await fs.stat(unauth).catch(() => null), null, "未登录上传的临时文件应删除");
  });
});

describe("tutorial/router 知识库模式", () => {
  it("默认知识库、自定义知识库、目录树、文档归属与公开页", async () => {
    const ctx = await setup({ adminIds: ["admin-1"] });
    const cookie = await login(ctx, "u1", "Dave");

    const initial = await ctx.call("GET", "/api/tutorial/libraries", { cookie });
    assert.equal(initial.status, 200);
    const initialLibs = JSON.parse(String(initial.body)).libraries;
    assert.equal(initialLibs.length, 1);
    assert.equal(initialLibs[0].isDefault, true);
    const defaultLibId = initialLibs[0].id;

    const created = await ctx.call("POST", "/api/tutorial/libraries/create", {
      cookie,
      body: { name: "电力系统", description: "电力相关教程" },
    });
    assert.equal(created.status, 200);
    const library = JSON.parse(String(created.body)).library;
    assert.equal(library.name, "电力系统");

    const docA = JSON.parse(
      String(
        (
          await ctx.call("POST", "/api/tutorial/create", {
            cookie,
            body: { title: "基础电力", body: "A", library: library.id },
          })
        ).body,
      ),
    ).tutorial;
    await ctx.call("POST", "/api/tutorial/save", {
      cookie,
      body: { slug: docA.slug, title: "基础电力", body: "基础内容", library: library.id },
    });
    const pubA = await ctx.call("POST", "/api/tutorial/publish", {
      cookie,
      body: { slug: docA.slug, published: true, origin: "original", agreement: true },
    });
    assert.equal(pubA.status, 200);

    const docB = JSON.parse(
      String(
        (
          await ctx.call("POST", "/api/tutorial/create", {
            cookie,
            body: { title: "进阶电力", body: "B", library: library.id },
          })
        ).body,
      ),
    ).tutorial;
    await ctx.call("POST", "/api/tutorial/save", {
      cookie,
      body: { slug: docB.slug, title: "进阶电力", body: "进阶内容" },
    });
    await ctx.call("POST", "/api/tutorial/publish", {
      cookie,
      body: { slug: docB.slug, published: true, origin: "original", agreement: true },
    });

    const libNow = JSON.parse(
      String(
        (
          await ctx.call("GET", "/api/tutorial/libraries", { cookie })
        ).body,
      ),
    ).libraries.find((item: any) => item.id === library.id);
    const nodeA = libNow.toc.find((node: any) => node.type === "doc" && node.slug === docA.slug);
    const nodeB = libNow.toc.find((node: any) => node.type === "doc" && node.slug === docB.slug);
    assert.ok(nodeA && nodeB);

    const toc = [
      {
        id: "group-base",
        type: "group",
        title: "基础篇",
        children: [{ id: nodeA.id, type: "doc", slug: docA.slug }],
      },
      {
        id: "group-advanced",
        type: "group",
        title: "进阶篇",
        children: [{ id: nodeB.id, type: "doc", slug: docB.slug }],
      },
    ];
    const savedToc = await ctx.call("POST", "/api/tutorial/libraries/toc", {
      cookie,
      body: { id: library.id, toc },
    });
    assert.equal(savedToc.status, 200);
    assert.equal(JSON.parse(String(savedToc.body)).library.toc[0].title, "基础篇");

    const otherCookie = await login(ctx, "u2", "Other");
    const forbidden = await ctx.call("POST", "/api/tutorial/libraries/toc", {
      cookie: otherCookie,
      body: { id: library.id, toc: [] },
    });
    assert.equal(forbidden.status, 403);
    const forbiddenCreate = await ctx.call("POST", "/api/tutorial/create", {
      cookie: otherCookie,
      body: { title: "越权", library: library.id },
    });
    assert.equal(forbiddenCreate.status, 403);

    const plaza = await ctx.call("GET", "/tutorial/kbs");
    assert.equal(plaza.status, 200);
    const plazaHtml = String(plaza.body);
    assert.ok(plazaHtml.includes("电力系统"));
    assert.ok(plazaHtml.includes("2 篇文档"));
    assert.ok(plazaHtml.includes("Dave的知识库") === false, "空默认知识库不出现在广场");

    const kbPage = await ctx.call("GET", "/tutorial/kb/:id", {
      params: { id: library.id },
    });
    assert.equal(kbPage.status, 200);
    const kbHtml = String(kbPage.body);
    assert.ok(kbHtml.includes("电力系统"));
    assert.ok(kbHtml.includes("基础篇"));
    assert.ok(kbHtml.includes("进阶篇"));
    assert.ok(kbHtml.includes("基础电力"));
    assert.ok(kbHtml.includes("进阶电力"));
    assert.ok(kbHtml.includes('class="kb-tree-card"'), "左侧目录应使用独立滚动卡片");
    assert.ok(kbHtml.includes('id="kb-tree-toggle"'), "左侧目录应提供折叠按钮");
    assert.ok(kbHtml.includes("展开目录"));
    assert.ok(kbHtml.includes("overflow-y: auto"), "目录容器应独立纵向滚动");
    assert.ok(kbHtml.includes("(max-width: 960px)"), "移动端应检测窄屏并默认折叠");
    assert.ok(kbHtml.includes('href="/feedback"'), "教程页面应能跳回工单页");
    const kbScripts = [...kbHtml.matchAll(/<script>\n([\s\S]*?)\n<\/script>/g)];
    for (const script of kbScripts) {
      assert.doesNotThrow(() => new Function(script[1]), "知识库页脚本语法应正确");
    }

    const article = await ctx.call("GET", "/tutorials/:slug", {
      params: { slug: docA.slug },
    });
    const articleHtml = String(article.body);
    assert.ok(articleHtml.includes('class="doc-shell"'));
    assert.ok(articleHtml.includes("基础篇"));
    assert.ok(articleHtml.includes('href="/tutorial/kb/' + library.id + '"'));
    assert.ok(articleHtml.includes('id="kb-tree-toggle"'), "文档页目录同样支持折叠");
    assert.ok(articleHtml.includes('href="/feedback"'), "文档页应能跳回工单页");
    const articleScripts = [...articleHtml.matchAll(/<script>\n([\s\S]*?)\n<\/script>/g)];
    for (const script of articleScripts) {
      assert.doesNotThrow(() => new Function(script[1]), "文档页脚本语法应正确");
    }

    const moved = await ctx.call("POST", "/api/tutorial/libraries/move-doc", {
      cookie,
      body: { slug: docB.slug, libraryId: defaultLibId },
    });
    assert.equal(moved.status, 200);
    assert.equal(JSON.parse(String(moved.body)).tutorial.library, defaultLibId);

    const deleted = await ctx.call("POST", "/api/tutorial/libraries/delete", {
      cookie,
      body: { id: library.id },
    });
    assert.equal(deleted.status, 200);
    assert.equal(JSON.parse(String(deleted.body)).movedDocs, 1);

    const afterLibs = JSON.parse(
      String((await ctx.call("GET", "/api/tutorial/libraries", { cookie })).body),
    ).libraries;
    assert.equal(afterLibs.length, 1);
    assert.equal(
      afterLibs[0].toc.filter((node: any) => node.type === "doc").length,
      2,
    );

    const editor = await ctx.call("GET", "/tutorial/edit", { cookie });
    const editorHtml = String(editor.body);
    assert.ok(editorHtml.includes("kb-select"));
    assert.ok(editorHtml.includes("toc-tree"));
    assert.ok(editorHtml.includes("toc-edit-btn"));
    assert.ok(editorHtml.includes("kb-modal"));
    assert.ok(editorHtml.includes("group-modal"));
    assert.ok(editorHtml.includes("group-parent-select"), "新建分组可选择所属父分组");
    assert.ok(editorHtml.includes("onTocDragStart"), "目录整理应支持拖动");
    assert.ok(editorHtml.includes("toc-drag-handle"));
    assert.ok(editorHtml.includes("toc-root-drop"), "支持拖到最外层");
    assert.ok(editorHtml.includes('id="move-modal"'), "整理目录应提供移动到分组弹窗");
    assert.ok(editorHtml.includes("移动文档到分组"));
    assert.ok(editorHtml.includes("openMoveModal"));
    assert.ok(editorHtml.includes("moveTocNodeToGroup"));
    assert.ok(editorHtml.includes("移动到指定分组"));
    assert.ok(editorHtml.includes('href="/feedback"'), "编辑器应能跳回工单页");
    const editorScript = /<script>\n([\s\S]*?)\n<\/script>/.exec(editorHtml);
    assert.ok(editorScript);
    assert.doesNotThrow(() => new Function(editorScript![1]), "知识库编辑器脚本语法应正确");
  });
});

describe("tutorial/router 管理员与封禁", () => {
  it("管理员页面与下架流程：需原因、作者确认后才能重新发布", async () => {
    const ctx = await setup({ adminIds: ["admin-1"] });
    const adminCookie = await login(ctx, "admin-1", "Admin");
    const userCookie = await login(ctx, "u1", "Dave");

    const doc = JSON.parse(
      String(
        (
          await ctx.call("POST", "/api/tutorial/create", {
            cookie: userCookie,
            body: { title: "管理员测试文章", body: "正文" },
          })
        ).body,
      ),
    ).tutorial;
    await ctx.call("POST", "/api/tutorial/save", {
      cookie: userCookie,
      body: { slug: doc.slug, title: "管理员测试文章", body: "正文内容" },
    });
    await ctx.call("POST", "/api/tutorial/publish", {
      cookie: userCookie,
      body: { slug: doc.slug, published: true, origin: "original", agreement: true },
    });

    const deniedPage = await ctx.call("GET", "/tutorial/admin", { cookie: userCookie });
    assert.equal(deniedPage.status, 403);
    const anonPage = await ctx.call("GET", "/tutorial/admin");
    assert.equal(anonPage.status, 401);
    const deniedBanned = await ctx.call("GET", "/tutorial/admin/banned", {
      cookie: userCookie,
    });
    assert.equal(deniedBanned.status, 403);

    const adminPage = await ctx.call("GET", "/tutorial/admin", { cookie: adminCookie });
    assert.equal(adminPage.status, 200);
    const adminHtml = String(adminPage.body);
    assert.ok(adminHtml.includes("管理后台"));
    assert.ok(adminHtml.includes("管理员测试文章"));
    assert.ok(adminHtml.includes("Dave"));
    assert.ok(adminHtml.includes("admin-unpublish-btn"));
    assert.ok(adminHtml.includes("admin-ban-btn"));
    const adminScripts = [...adminHtml.matchAll(/<script>\n([\s\S]*?)\n<\/script>/g)];
    assert.ok(adminScripts.length >= 1);
    for (const script of adminScripts) {
      assert.doesNotThrow(() => new Function(script[1]), "管理后台脚本语法应正确");
    }

    const profile = await ctx.call("GET", "/tutorial/me", { cookie: adminCookie });
    assert.ok(String(profile.body).includes("管理员"));
    assert.ok(String(profile.body).includes("role-badge admin"));
    const editor = await ctx.call("GET", "/tutorial/edit", { cookie: adminCookie });
    assert.ok(String(editor.body).includes('href="/tutorial/admin"'));
    const userEditor = await ctx.call("GET", "/tutorial/edit", { cookie: userCookie });
    assert.ok(!String(userEditor.body).includes('href="/tutorial/admin"'));

    const publicArticle = await ctx.call("GET", "/tutorials/:slug", {
      params: { slug: doc.slug },
      cookie: adminCookie,
    });
    assert.ok(String(publicArticle.body).includes("admin-unpublish-btn"));
    assert.ok(String(publicArticle.body).includes("管理员下架"));
    const articleAdminScripts = [
      ...String(publicArticle.body).matchAll(/<script>\n([\s\S]*?)\n<\/script>/g),
    ];
    for (const script of articleAdminScripts) {
      assert.doesNotThrow(() => new Function(script[1]), "文章页管理员脚本语法应正确");
    }
    const publicArticleAnon = await ctx.call("GET", "/tutorials/:slug", {
      params: { slug: doc.slug },
    });
    assert.ok(!String(publicArticleAnon.body).includes("admin-unpublish-btn"));

    const forbiddenAction = await ctx.call("POST", "/api/tutorial/admin/unpublish", {
      cookie: userCookie,
      body: { slug: doc.slug, reason: "越权" },
    });
    assert.equal(forbiddenAction.status, 403);

    const noReason = await ctx.call("POST", "/api/tutorial/admin/unpublish", {
      cookie: adminCookie,
      body: { slug: doc.slug, reason: "  " },
    });
    assert.equal(noReason.status, 400);
    assert.ok(String(noReason.body).includes("下架原因"));

    const removed = await ctx.call("POST", "/api/tutorial/admin/unpublish", {
      cookie: adminCookie,
      body: { slug: doc.slug, reason: "内容需要修改" },
    });
    assert.equal(removed.status, 200);
    const removedData = JSON.parse(String(removed.body));
    assert.equal(removedData.tutorial.published, false);
    assert.equal(removedData.tutorial.takedown.reason, "内容需要修改");

    const hidden = await ctx.call("GET", "/tutorials/:slug", {
      params: { slug: doc.slug },
    });
    assert.equal(hidden.status, 404);

    const getOwn = await ctx.call("GET", "/api/tutorial/get", {
      cookie: userCookie,
      query: { slug: doc.slug },
    });
    const ownData = JSON.parse(String(getOwn.body)).tutorial;
    assert.equal(ownData.takedown.reason, "内容需要修改");
    assert.equal(ownData.takedown.acknowledgedAt, "");

    const blocked = await ctx.call("POST", "/api/tutorial/publish", {
      cookie: userCookie,
      body: { slug: doc.slug, published: true, origin: "original", agreement: true },
    });
    assert.equal(blocked.status, 400);
    assert.ok(String(blocked.body).includes("确认下架原因"));

    const ack = await ctx.call("POST", "/api/tutorial/takedown/ack", {
      cookie: userCookie,
      body: { slug: doc.slug },
    });
    assert.equal(ack.status, 200);
    assert.ok(JSON.parse(String(ack.body)).tutorial.takedown.acknowledgedAt);

    const republished = await ctx.call("POST", "/api/tutorial/publish", {
      cookie: userCookie,
      body: { slug: doc.slug, published: true, origin: "original", agreement: true },
    });
    assert.equal(republished.status, 200);
    assert.equal(JSON.parse(String(republished.body)).tutorial.published, true);
  });

  it("封禁与解封：封禁提示、锁定已发布编辑、草稿可编辑、封禁页解封", async () => {
    const ctx = await setup({ adminIds: ["admin-1"] });
    const adminCookie = await login(ctx, "admin-1", "Admin");
    const userCookie = await login(ctx, "u1", "Dave");

    const published = JSON.parse(
      String(
        (
          await ctx.call("POST", "/api/tutorial/create", {
            cookie: userCookie,
            body: { title: "已发布文章" },
          })
        ).body,
      ),
    ).tutorial;
    await ctx.call("POST", "/api/tutorial/save", {
      cookie: userCookie,
      body: { slug: published.slug, title: "已发布文章", body: "内容" },
    });
    await ctx.call("POST", "/api/tutorial/publish", {
      cookie: userCookie,
      body: { slug: published.slug, published: true, origin: "original", agreement: true },
    });
    const draft = JSON.parse(
      String(
        (
          await ctx.call("POST", "/api/tutorial/create", {
            cookie: userCookie,
            body: { title: "草稿文章" },
          })
        ).body,
      ),
    ).tutorial;
    await ctx.call("POST", "/api/tutorial/save", {
      cookie: userCookie,
      body: { slug: draft.slug, title: "草稿文章", body: "草稿内容" },
    });

    const forbiddenBan = await ctx.call("POST", "/api/tutorial/admin/ban", {
      cookie: userCookie,
      body: { userId: "u2", reason: "越权" },
    });
    assert.equal(forbiddenBan.status, 403);
    const noReason = await ctx.call("POST", "/api/tutorial/admin/ban", {
      cookie: adminCookie,
      body: { userId: "u1", reason: "" },
    });
    assert.equal(noReason.status, 400);
    assert.ok(String(noReason.body).includes("封禁原因"));
    const banAdmin = await ctx.call("POST", "/api/tutorial/admin/ban", {
      cookie: adminCookie,
      body: { userId: "admin-1", reason: "不能封管理员" },
    });
    assert.equal(banAdmin.status, 400);

    const banned = await ctx.call("POST", "/api/tutorial/admin/ban", {
      cookie: adminCookie,
      body: { userId: "u1", reason: "多次违规" },
    });
    assert.equal(banned.status, 200);
    assert.equal(JSON.parse(String(banned.body)).ban.reason, "多次违规");

    const bannedPage = await ctx.call("GET", "/tutorial/admin/banned", {
      cookie: adminCookie,
    });
    assert.equal(bannedPage.status, 200);
    const bannedHtml = String(bannedPage.body);
    assert.ok(bannedHtml.includes("多次违规"));
    assert.ok(bannedHtml.includes("Dave"));
    assert.ok(bannedHtml.includes("admin-unban-btn"));
    const bannedScripts = [...bannedHtml.matchAll(/<script>\n([\s\S]*?)\n<\/script>/g)];
    assert.ok(bannedScripts.length >= 1);
    for (const script of bannedScripts) {
      assert.doesNotThrow(() => new Function(script[1]), "封禁页脚本语法应正确");
    }
    const adminPage = await ctx.call("GET", "/tutorial/admin", { cookie: adminCookie });
    assert.ok(String(adminPage.body).includes("已封禁"));

    const editor = await ctx.call("GET", "/tutorial/edit", { cookie: userCookie });
    const editorHtml = String(editor.body);
    assert.ok(editorHtml.includes("多次违规"));
    assert.ok(editorHtml.includes("ban-banner"));
    assert.ok(editorHtml.includes("ban-modal"));
    const list = await ctx.call("GET", "/api/tutorial/list", { cookie: userCookie });
    assert.equal(JSON.parse(String(list.body)).banned.reason, "多次违规");

    const editPublished = await ctx.call("POST", "/api/tutorial/save", {
      cookie: userCookie,
      body: { slug: published.slug, title: "篡改", body: "篡改" },
    });
    assert.equal(editPublished.status, 403);
    assert.equal(JSON.parse(String(editPublished.body)).code, "banned");

    const editDraft = await ctx.call("POST", "/api/tutorial/save", {
      cookie: userCookie,
      body: { slug: draft.slug, title: "草稿可编辑", body: "继续编辑" },
    });
    assert.equal(editDraft.status, 200);
    const create = await ctx.call("POST", "/api/tutorial/create", {
      cookie: userCookie,
      body: { title: "封禁期间新草稿" },
    });
    assert.equal(create.status, 200);

    const publishBlocked = await ctx.call("POST", "/api/tutorial/publish", {
      cookie: userCookie,
      body: { slug: draft.slug, published: true, origin: "original", agreement: true },
    });
    assert.equal(publishBlocked.status, 403);
    const blockedJson = JSON.parse(String(publishBlocked.body));
    assert.equal(blockedJson.code, "banned");
    assert.ok(String(blockedJson.error).includes("多次违规"));

    // 可以先下架已发布文章，再编辑草稿
    const unpublish = await ctx.call("POST", "/api/tutorial/publish", {
      cookie: userCookie,
      body: { slug: published.slug, published: false },
    });
    assert.equal(unpublish.status, 200);
    const editUnpublished = await ctx.call("POST", "/api/tutorial/save", {
      cookie: userCookie,
      body: { slug: published.slug, title: "下架后可编辑", body: "修改" },
    });
    assert.equal(editUnpublished.status, 200);
    const republishBlocked = await ctx.call("POST", "/api/tutorial/publish", {
      cookie: userCookie,
      body: { slug: published.slug, published: true, origin: "original", agreement: true },
    });
    assert.equal(republishBlocked.status, 403);

    const unban = await ctx.call("POST", "/api/tutorial/admin/unban", {
      cookie: adminCookie,
      body: { userId: "u1" },
    });
    assert.equal(unban.status, 200);
    const bannedAfter = await ctx.call("GET", "/tutorial/admin/banned", {
      cookie: adminCookie,
    });
    assert.ok(!String(bannedAfter.body).includes("多次违规"));
    assert.ok(String(bannedAfter.body).includes("没有被封禁的用户"));

    const publishAgain = await ctx.call("POST", "/api/tutorial/publish", {
      cookie: userCookie,
      body: { slug: draft.slug, published: true, origin: "original", agreement: true },
    });
    assert.equal(publishAgain.status, 200);
    const unbanDenied = await ctx.call("POST", "/api/tutorial/admin/unban", {
      cookie: userCookie,
      body: { userId: "u1" },
    });
    assert.equal(unbanDenied.status, 403);
  });

  it("管理员标识出现在公开文章与知识库中，未登录访问新 API 被拒绝", async () => {
    const ctx = await setup({ adminIds: ["u-admin"] });
    const adminCookie = await login(ctx, "u-admin", "AdminUser");
    const doc = JSON.parse(
      String(
        (
          await ctx.call("POST", "/api/tutorial/create", {
            cookie: adminCookie,
            body: { title: "管理员写的文档" },
          })
        ).body,
      ),
    ).tutorial;
    await ctx.call("POST", "/api/tutorial/save", {
      cookie: adminCookie,
      body: { slug: doc.slug, title: "管理员写的文档", body: "内容" },
    });
    await ctx.call("POST", "/api/tutorial/publish", {
      cookie: adminCookie,
      body: { slug: doc.slug, published: true, origin: "original", agreement: true },
    });

    const articles = await ctx.call("GET", "/tutorial/articles");
    assert.ok(String(articles.body).includes("role-badge admin"));
    const article = await ctx.call("GET", "/tutorials/:slug", {
      params: { slug: doc.slug },
    });
    assert.ok(String(article.body).includes("管理员"));
    const plaza = await ctx.call("GET", "/tutorial/kbs");
    assert.ok(String(plaza.body).includes("role-badge admin"));

    for (const [method, path, body] of [
      ["GET", "/api/tutorial/libraries", undefined],
      ["POST", "/api/tutorial/libraries/create", { name: "x" }],
      ["POST", "/api/tutorial/takedown/ack", { slug: "x" }],
      ["POST", "/api/tutorial/admin/unpublish", { slug: "x", reason: "x" }],
      ["POST", "/api/tutorial/admin/ban", { userId: "x", reason: "x" }],
      ["POST", "/api/tutorial/admin/unban", { userId: "x" }],
    ] as const) {
      const res = await ctx.call(method, path, { body });
      assert.equal(res.status, 401, `${method} ${path} 应拒绝未登录`);
    }
  });

  it("站内信与评论：登录用户可评论和回复，作者/被回复者收到站内信并标为已读", async () => {
    const ctx = await setup({ adminIds: ["admin-1"] });
    const adminCookie = await login(ctx, "admin-1", "Admin");
    const authorCookie = await login(ctx, "u1", "Dave");
    const commenterCookie = await login(ctx, "u2", "Other");

    const doc = JSON.parse(
      String(
        (
          await ctx.call("POST", "/api/tutorial/create", {
            cookie: authorCookie,
            body: { title: "评论测试文章", body: "正文内容" },
          })
        ).body,
      ),
    ).tutorial;
    await ctx.call("POST", "/api/tutorial/save", {
      cookie: authorCookie,
      body: { slug: doc.slug, title: "评论测试文章", body: "正文内容" },
    });
    await ctx.call("POST", "/api/tutorial/publish", {
      cookie: authorCookie,
      body: { slug: doc.slug, published: true, origin: "original", agreement: true },
    });

    const anonArticle = await ctx.call("GET", "/tutorials/:slug", {
      params: { slug: doc.slug },
    });
    const anonHtml = String(anonArticle.body);
    assert.ok(anonHtml.includes("comments-section"));
    assert.ok(anonHtml.includes("登录后即可发表评论"));
    assert.ok(!anonHtml.includes('id="comment-form"'));

    const userArticle = await ctx.call("GET", "/tutorials/:slug", {
      params: { slug: doc.slug },
      cookie: commenterCookie,
    });
    assert.ok(String(userArticle.body).includes('id="comment-form"'));
    const scripts = [
      ...String(userArticle.body).matchAll(/<script>\n([\s\S]*?)\n<\/script>/g),
    ];
    for (const script of scripts) {
      assert.doesNotThrow(() => new Function(script[1]), "文章评论脚本语法应正确");
    }

    const unauthComment = await ctx.call("POST", "/api/tutorial/comments", {
      body: { slug: doc.slug, content: "未登录评论" },
    });
    assert.equal(unauthComment.status, 401);

    const emptyComment = await ctx.call("POST", "/api/tutorial/comments", {
      cookie: commenterCookie,
      body: { slug: doc.slug, content: "   " },
    });
    assert.equal(emptyComment.status, 400);
    assert.ok(String(emptyComment.body).includes("不能为空"));

    const tooLong = await ctx.call("POST", "/api/tutorial/comments", {
      cookie: commenterCookie,
      body: { slug: doc.slug, content: "x".repeat(2001) },
    });
    assert.equal(tooLong.status, 400);

    const commentRes = await ctx.call("POST", "/api/tutorial/comments", {
      cookie: commenterCookie,
      body: { slug: doc.slug, content: "<b>第一条评论</b>" },
    });
    assert.equal(commentRes.status, 200);
    const comment = JSON.parse(String(commentRes.body)).comment;
    assert.equal(comment.author, "u2");
    assert.equal(comment.parentId, null);

    const badParent = await ctx.call("POST", "/api/tutorial/comments", {
      cookie: authorCookie,
      body: { slug: doc.slug, content: "回复不存在", parentId: "not-exist" },
    });
    assert.equal(badParent.status, 400);

    const articleAfterComment = await ctx.call("GET", "/tutorials/:slug", {
      params: { slug: doc.slug },
    });
    const articleHtml = String(articleAfterComment.body);
    assert.ok(articleHtml.includes("&lt;b&gt;第一条评论&lt;/b&gt;"));
    assert.ok(!articleHtml.includes("<b>第一条评论</b>"));
    assert.ok(articleHtml.includes("1 条"));
    assert.ok(articleHtml.includes('class="comment-reply-btn"') === false, "未登录不显示回复按钮");

    // 文章作者收到新评论站内信
    const authorMessages = await ctx.call("GET", "/tutorial/messages", {
      cookie: authorCookie,
    });
    assert.equal(authorMessages.status, 200);
    const authorMsgHtml = String(authorMessages.body);
    assert.ok(authorMsgHtml.includes("文章收到新评论"));
    assert.ok(authorMsgHtml.includes("&lt;b&gt;第一条评论&lt;/b&gt;"));
    assert.ok(authorMsgHtml.includes('class="nav-badge"'));
    assert.ok(authorMsgHtml.includes("有 <strong>1</strong> 条未读"));
    const readLink = authorMsgHtml.match(/href="(\/tutorial\/messages\/read\?id=[a-f0-9]+)"/);
    assert.ok(readLink, "站内信应提供已读跳转链接");
    const readRes = await ctx.call("GET", "/tutorial/messages/read", {
      cookie: authorCookie,
      query: { id: readLink![1].split("id=")[1] },
    });
    assert.equal(readRes.status, 302);
    assert.equal(readRes.redirectTo, `/tutorials/${doc.slug}#comments`);
    const authorMessagesRead = await ctx.call("GET", "/tutorial/messages", {
      cookie: authorCookie,
    });
    assert.ok(String(authorMessagesRead.body).includes("全部已读"));
    assert.ok(!String(authorMessagesRead.body).includes('class="nav-badge"'));

    // 作者回复评论 -> 评论者收到回复站内信
    const replyRes = await ctx.call("POST", "/api/tutorial/comments", {
      cookie: authorCookie,
      body: { slug: doc.slug, content: "作者回复内容", parentId: comment.id },
    });
    assert.equal(replyRes.status, 200);
    const reply = JSON.parse(String(replyRes.body)).comment;
    assert.equal(reply.parentId, comment.id);

    const commenterArticle = await ctx.call("GET", "/tutorials/:slug", {
      params: { slug: doc.slug },
      cookie: commenterCookie,
    });
    const commenterHtml = String(commenterArticle.body);
    assert.ok(commenterHtml.includes("作者回复内容"));
    assert.ok(commenterHtml.includes('class="comment-reply-btn"'));
    assert.ok(commenterHtml.includes("comment-children"));

    const commenterMessages = await ctx.call("GET", "/tutorial/messages", {
      cookie: commenterCookie,
    });
    const commenterMsgHtml = String(commenterMessages.body);
    assert.ok(commenterMsgHtml.includes("收到新回复"));
    assert.ok(commenterMsgHtml.includes("《评论测试文章》"));
    assert.ok(commenterMsgHtml.includes("有 <strong>1</strong> 条未读"));

    // 全部标为已读
    const readAll = await ctx.call("GET", "/tutorial/messages/read", {
      cookie: commenterCookie,
      query: { all: "1" },
    });
    assert.equal(readAll.status, 302);
    assert.equal(readAll.redirectTo, "/tutorial/messages");
    const commenterAfter = await ctx.call("GET", "/tutorial/messages", {
      cookie: commenterCookie,
    });
    assert.ok(String(commenterAfter.body).includes("全部已读"));

    // 管理员可删除评论（含其下回复），普通用户不可删除
    const adminView = await ctx.call("GET", "/tutorials/:slug", {
      params: { slug: doc.slug },
      cookie: adminCookie,
    });
    assert.ok(String(adminView.body).includes("comment-delete-btn"));
    const deleteDenied = await ctx.call(
      "POST",
      "/api/tutorial/admin/comments/delete",
      {
        cookie: commenterCookie,
        body: { slug: doc.slug, commentId: comment.id },
      },
    );
    assert.equal(deleteDenied.status, 403);
    const deleteMissing = await ctx.call(
      "POST",
      "/api/tutorial/admin/comments/delete",
      {
        cookie: adminCookie,
        body: { slug: doc.slug, commentId: "not-exist" },
      },
    );
    assert.equal(deleteMissing.status, 404);
    const deletedComment = await ctx.call(
      "POST",
      "/api/tutorial/admin/comments/delete",
      {
        cookie: adminCookie,
        body: { slug: doc.slug, commentId: comment.id },
      },
    );
    assert.equal(deletedComment.status, 200);
    assert.equal(JSON.parse(String(deletedComment.body)).removed, 2);
    const afterDeleteArticle = await ctx.call("GET", "/tutorials/:slug", {
      params: { slug: doc.slug },
    });
    const afterDeleteHtml = String(afterDeleteArticle.body);
    assert.ok(!afterDeleteHtml.includes("第一条评论"));
    assert.ok(!afterDeleteHtml.includes("作者回复内容"));
    assert.ok(afterDeleteHtml.includes("0 条"));

    // 封禁用户不能评论，并收到封禁站内信
    const ban = await ctx.call("POST", "/api/tutorial/admin/ban", {
      cookie: adminCookie,
      body: { userId: "u2", reason: "评论违规" },
    });
    assert.equal(ban.status, 200);
    const bannedComment = await ctx.call("POST", "/api/tutorial/comments", {
      cookie: commenterCookie,
      body: { slug: doc.slug, content: "封禁后评论" },
    });
    assert.equal(bannedComment.status, 403);
    const bannedCommentJson = JSON.parse(String(bannedComment.body));
    assert.equal(bannedCommentJson.code, "banned");
    assert.ok(String(bannedCommentJson.error).includes("评论违规"));

    const bannedArticle = await ctx.call("GET", "/tutorials/:slug", {
      params: { slug: doc.slug },
      cookie: commenterCookie,
    });
    assert.ok(String(bannedArticle.body).includes("账号已被封禁，无法发表评论"));
    assert.ok(!String(bannedArticle.body).includes('id="comment-form"'));

    const bannedMessages = await ctx.call("GET", "/tutorial/messages", {
      cookie: commenterCookie,
    });
    const bannedMsgHtml = String(bannedMessages.body);
    assert.ok(bannedMsgHtml.includes("账号已被封禁"));
    assert.ok(bannedMsgHtml.includes("评论违规"));

    // 未登录访问站内信会跳到登录页
    const anonMessages = await ctx.call("GET", "/tutorial/messages");
    assert.equal(anonMessages.status, 401);
    assert.ok(String(anonMessages.body).includes("登录"));
  });

  it("退出登录：页面提供退出按钮，销毁服务端 session 并清除 cookie", async () => {
    const ctx = await setup();
    const cookie = await login(ctx, "u1", "Dave");

    const me = await ctx.call("GET", "/tutorial/me", { cookie });
    assert.equal(me.status, 200);
    const meHtml = String(me.body);
    assert.ok(meHtml.includes('action="/tutorial/logout"'));
    assert.ok(meHtml.includes("退出登录"));
    const edit = await ctx.call("GET", "/tutorial/edit", { cookie });
    assert.ok(String(edit.body).includes('action="/tutorial/logout"'));
    assert.ok(String(edit.body).includes("退出登录"));
    const home = await ctx.call("GET", "/tutorials", { cookie });
    assert.ok(String(home.body).includes('action="/tutorial/logout"'));

    const logout = await ctx.call("POST", "/tutorial/logout", { cookie });
    assert.equal(logout.status, 302);
    assert.equal(logout.redirectTo, "/tutorials");
    const setCookie = logout.headers["set-cookie"] || "";
    assert.ok(setCookie.includes("oni_tutorial_session=;"));
    assert.ok(setCookie.includes("Max-Age=0"));
    assert.ok(setCookie.includes("Path=/"));
    assert.ok(setCookie.includes("HttpOnly"));
    assert.ok(setCookie.includes("SameSite=Lax"));
    assert.ok(setCookie.includes("Secure"));

    const afterMe = await ctx.call("GET", "/tutorial/me", { cookie });
    assert.equal(afterMe.status, 401);
    const afterApi = await ctx.call("GET", "/api/tutorial/list", { cookie });
    assert.equal(afterApi.status, 401);
    const anonHome = await ctx.call("GET", "/tutorials");
    assert.ok(!String(anonHome.body).includes('action="/tutorial/logout"'));

    // 无 cookie 退出也正常跳转；重新登录可获取新的有效 session
    const logoutAgain = await ctx.call("POST", "/tutorial/logout");
    assert.equal(logoutAgain.status, 302);
    const newCookie = await login(ctx, "u1", "Dave");
    assert.notEqual(newCookie, cookie);
    const meAgain = await ctx.call("GET", "/tutorial/me", { cookie: newCookie });
    assert.equal(meAgain.status, 200);
  });
});

describe("tutorial/router 管理员语雀导入", () => {
  it("管理员导入页可预览语雀目录并逐篇导入为草稿，重复导入更新、已发布跳过", async () => {
    const ctx = await setup({ adminIds: ["admin-1"] });
    const adminCookie = await login(ctx, "admin-1", "Admin");
    const userCookie = await login(ctx, "u1", "Dave");
    const library = await ctx.storage.createLibrary("admin-1", "Admin", {
      name: "Charles",
    });
    await ctx.storage.saveLibraryToc(library.id, "admin-1", [
      {
        id: "group-reprint",
        type: "group",
        title: "转载文章",
        children: [],
      },
    ]);

    const page = await ctx.call("GET", "/tutorial/admin/yuque", {
      cookie: adminCookie,
    });
    assert.equal(page.status, 200);
    const pageHtml = String(page.body);
    assert.ok(pageHtml.includes("语雀导入"));
    assert.ok(pageHtml.includes('id="yuque-library"'));
    assert.ok(pageHtml.includes('id="yuque-group"'));
    assert.ok(pageHtml.includes('id="yuque-sources"'));
    assert.ok(pageHtml.includes('id="yuque-tag"'), "语雀导入页应提供默认标签输入框");
    assert.ok(pageHtml.includes('value="语雀"'), "默认标签输入框预填语雀");
    assert.ok(pageHtml.includes("转载文章"));
    assert.ok(pageHtml.includes(library.id));
    const pageScripts = [...pageHtml.matchAll(/<script>\n([\s\S]*?)\n<\/script>/g)];
    assert.ok(pageScripts.length >= 1);
    for (const script of pageScripts) {
      assert.doesNotThrow(() => new Function(script[1]), "语雀导入页脚本语法应正确");
    }
    assert.equal(
      (await ctx.call("GET", "/tutorial/admin/yuque", { cookie: userCookie })).status,
      403,
    );
    assert.equal((await ctx.call("GET", "/tutorial/admin/yuque")).status, 401);

    const encodeAppData = (data: unknown) =>
      `<!doctype html><html><body><script>window.appData = JSON.parse(decodeURIComponent("${encodeURIComponent(
        JSON.stringify(data),
      )}"));</script></body></html>`;
    const kbHtml = encodeAppData({
      book: {
        id: 42098568,
        slug: "book1",
        name: "水星记",
        toc: [
          { type: "TITLE", title: "专题一" },
          { type: "DOC", title: "文档 A", url: "doc-a", level: 1 },
          { type: "DOC", title: "文档 B", url: "doc-b", level: 1 },
        ],
      },
    });
    const userHtml = encodeAppData({
      user: { name: "随心" },
      book: { id: 1, toc: [] },
    });
    let docABody = "## 文档 A\n\n正文 A <font style=\"background-color:#FBDE28;\">高亮</font>";
    const docB = "## 文档 B\n\n正文 B";
    const seenCookies: string[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: any, init: any) => {
      const url = String(input);
      const headers = { ...(init?.headers || {}) };
      if (headers.Cookie) seenCookies.push(String(headers.Cookie));
      if (url === "https://www.yuque.com/user1/book1") {
        return new Response(kbHtml, { status: 200 });
      }
      if (url === "https://www.yuque.com/user1") {
        return new Response(userHtml, { status: 200 });
      }
      if (url.startsWith("https://www.yuque.com/api/docs/doc-a?")) {
        return new Response(JSON.stringify({ data: { sourcecode: docABody } }), {
          status: 200,
        });
      }
      if (url.startsWith("https://www.yuque.com/api/docs/doc-b?")) {
        return new Response(JSON.stringify({ data: { sourcecode: docB } }), {
          status: 200,
        });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    try {
      const unauth = await ctx.call("POST", "/api/tutorial/admin/yuque/preview", {
        body: { sources: ["https://www.yuque.com/user1/book1"] },
      });
      assert.equal(unauth.status, 401);
      const forbidden = await ctx.call("POST", "/api/tutorial/admin/yuque/preview", {
        cookie: userCookie,
        body: { sources: ["https://www.yuque.com/user1/book1"] },
      });
      assert.equal(forbidden.status, 403);

      const noSources = await ctx.call("POST", "/api/tutorial/admin/yuque/preview", {
        cookie: adminCookie,
        body: { sources: [], libraryId: library.id, groupId: "group-reprint" },
      });
      assert.equal(noSources.status, 400);
      const badGroup = await ctx.call("POST", "/api/tutorial/admin/yuque/preview", {
        cookie: adminCookie,
        body: {
          sources: ["https://www.yuque.com/user1/book1"],
          libraryId: library.id,
          groupId: "missing-group",
        },
      });
      assert.equal(badGroup.status, 400);

      const preview = await ctx.call("POST", "/api/tutorial/admin/yuque/preview", {
        cookie: adminCookie,
        body: {
          sources: ["https://www.yuque.com/user1/book1"],
          libraryId: library.id,
          groupId: "group-reprint",
          cookies: "yuque=test-cookie",
        },
      });
      assert.equal(preview.status, 200);
      const previewData = JSON.parse(String(preview.body));
      assert.equal(previewData.totalDocs, 2);
      assert.equal(previewData.sources[0].bookName, "水星记");
      assert.equal(previewData.sources[0].sourceAuthor, "随心");
      assert.deepEqual(
        previewData.sources[0].docs.map((doc: any) => doc.docSlug),
        ["doc-a", "doc-b"],
      );
      assert.equal(previewData.sources[0].docs[0].existing, null);
      const docA = previewData.sources[0].docs[0];
      const docBItem = previewData.sources[0].docs[1];
      assert.ok(seenCookies.includes("yuque=test-cookie"));

      const created = await ctx.call("POST", "/api/tutorial/admin/yuque/import-doc", {
        cookie: adminCookie,
        body: {
          doc: { ...docA, existingSlug: "" },
          libraryId: library.id,
          groupId: "group-reprint",
          cookies: "yuque=test-cookie",
          tag: "  语雀   导入  ",
        },
      });
      assert.equal(created.status, 200);
      const createdData = JSON.parse(String(created.body));
      assert.equal(createdData.action, "created");
      const slugA = createdData.slug;
      assert.match(slugA, /^[a-z0-9]{7}$/);
      const tutorialA = await ctx.storage.readBySlug(slugA);
      assert.ok(tutorialA);
      assert.equal(tutorialA!.published, false);
      assert.equal(tutorialA!.origin, "reprint");
      assert.equal(tutorialA!.source, docA.sourceUrl);
      assert.equal(tutorialA!.library, library.id);
      assert.equal(tutorialA!.author, "admin-1");
      assert.deepEqual(tutorialA!.tags, ["语雀 导入"], "导入时应写入规范化后的默认标签");
      assert.equal(tutorialA!.title, "文档 A");
      assert.ok(tutorialA!.body.includes("正文 A"));
      assert.ok(tutorialA!.body.includes('<font style="background-color:#FBDE28;">高亮</font>'));
      let libNow = await ctx.storage.getLibrary(library.id);
      let group = libNow!.toc.find(
        (node: any) => node.type === "group" && node.id === "group-reprint",
      ) as any;
      assert.deepEqual(group.children.map((node: any) => node.slug), [slugA]);
      assert.equal(
        JSON.stringify(libNow!.toc).includes("TITLE") === false,
        true,
        "预览与导入目录都应是平铺文档",
      );

      // 修改正文后重新预览：识别已有草稿并更新，不重复创建
      docABody = "## 文档 A\n\n正文 A2";
      const previewAgain = JSON.parse(
        String(
          (
            await ctx.call("POST", "/api/tutorial/admin/yuque/preview", {
              cookie: adminCookie,
              body: {
                sources: ["https://www.yuque.com/user1/book1"],
                libraryId: library.id,
                groupId: "group-reprint",
              },
            })
          ).body,
        ),
      );
      assert.equal(previewAgain.sources[0].docs[0].existing.slug, slugA);
      assert.equal(previewAgain.sources[0].docs[0].existing.published, false);
      const updated = await ctx.call("POST", "/api/tutorial/admin/yuque/import-doc", {
        cookie: adminCookie,
        body: {
          doc: { ...previewAgain.sources[0].docs[0], existingSlug: slugA },
          libraryId: library.id,
          groupId: "group-reprint",
          tag: "语雀 导入",
        },
      });
      assert.equal(updated.status, 200);
      assert.equal(JSON.parse(String(updated.body)).action, "updated");
      const updatedA = await ctx.storage.readBySlug(slugA);
      assert.ok(updatedA!.body.includes("正文 A2"));
      assert.deepEqual(updatedA!.tags, ["语雀 导入"], "更新草稿时重复标签不重复追加");
      libNow = await ctx.storage.getLibrary(library.id);
      group = libNow!.toc.find(
        (node: any) => node.type === "group" && node.id === "group-reprint",
      ) as any;
      assert.equal(group.children.length, 1);

      // 已发布文章：预览标记已发布，导入时跳过
      await ctx.storage.setPublished(slugA, "admin-1", true, {
        origin: "reprint",
        source: docA.sourceUrl,
        requireDeclaration: true,
      });
      const previewPublished = JSON.parse(
        String(
          (
            await ctx.call("POST", "/api/tutorial/admin/yuque/preview", {
              cookie: adminCookie,
              body: {
                sources: ["https://www.yuque.com/user1/book1"],
                libraryId: library.id,
                groupId: "group-reprint",
              },
            })
          ).body,
        ),
      );
      assert.equal(previewPublished.sources[0].docs[0].existing.published, true);
      docABody = "## 文档 A\n\n不应覆盖已发布内容";
      const skipped = await ctx.call("POST", "/api/tutorial/admin/yuque/import-doc", {
        cookie: adminCookie,
        body: {
          doc: { ...previewPublished.sources[0].docs[0], existingSlug: slugA },
          libraryId: library.id,
          groupId: "group-reprint",
        },
      });
      assert.equal(skipped.status, 200);
      assert.equal(JSON.parse(String(skipped.body)).action, "skipped");
      assert.ok(!(await ctx.storage.readBySlug(slugA))!.body.includes("不应覆盖"));

      // 导入第二篇新文档
      const createdB = await ctx.call("POST", "/api/tutorial/admin/yuque/import-doc", {
        cookie: adminCookie,
        body: {
          doc: { ...docBItem, existingSlug: "" },
          libraryId: library.id,
          groupId: "group-reprint",
        },
      });
      assert.equal(createdB.status, 200);
      const createdBData = JSON.parse(String(createdB.body));
      assert.equal(createdBData.action, "created");
      assert.deepEqual(
        (await ctx.storage.readBySlug(createdBData.slug))!.tags,
        [],
        "未填写默认标签时不应添加标签",
      );
      libNow = await ctx.storage.getLibrary(library.id);
      group = libNow!.toc.find(
        (node: any) => node.type === "group" && node.id === "group-reprint",
      ) as any;
      assert.equal(group.children.length, 2);

      // 参数校验与语雀读取失败
      for (const badDoc of [
        { ...docA, docSlug: "bad slug", existingSlug: "" },
        { ...docA, bookId: "abc", existingSlug: "" },
        { ...docA, sourceUrl: "javascript:alert(1)", existingSlug: "" },
      ]) {
        const bad = await ctx.call("POST", "/api/tutorial/admin/yuque/import-doc", {
          cookie: adminCookie,
          body: { doc: badDoc, libraryId: library.id, groupId: "group-reprint" },
        });
        assert.equal(bad.status, 400);
      }
      const missingDoc = await ctx.call("POST", "/api/tutorial/admin/yuque/import-doc", {
        cookie: adminCookie,
        body: {
          doc: {
            namespace: "user1",
            bookSlug: "book1",
            bookId: "42098568",
            bookName: "水星记",
            sourceAuthor: "随心",
            docSlug: "doc-missing",
            title: "不存在",
            sourceUrl: "https://www.yuque.com/user1/book1/doc-missing",
            existingSlug: "",
          },
          libraryId: library.id,
          groupId: "group-reprint",
        },
      });
      assert.equal(missingDoc.status, 502);
      assert.ok(String(missingDoc.body).includes("读取语雀文档失败"));
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
