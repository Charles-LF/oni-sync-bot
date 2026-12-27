import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  extractSummary,
  isValidSlug,
  parseTutorial,
  serializeTutorial,
  TRASH_RETENTION_MS,
  TutorialError,
  TutorialStorage,
} from "../src/plugins/tutorial/storage";

const dirs: string[] = [];
const tmpFiles: string[] = [];

async function newStorage(maxFileSize?: number, maxImageSize?: number) {
  const dir = await fs.mkdtemp(join(tmpdir(), "oni-tutorial-storage-"));
  dirs.push(dir);
  return { dir, storage: new TutorialStorage(dir, maxFileSize, maxImageSize) };
}

async function tempImage(content: string | Buffer, name = "photo.png") {
  const dir = await fs.mkdtemp(join(tmpdir(), "oni-tutorial-upload-"));
  dirs.push(dir);
  const file = join(dir, name);
  await fs.writeFile(file, content);
  return file;
}

function pngBytes(text: string): Buffer {
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from(text),
  ]);
}

afterEach(async () => {
  while (tmpFiles.length) {
    await fs.rm(tmpFiles.pop()!, { force: true });
  }
  while (dirs.length) {
    const dir = dirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe("tutorial/storage 基础校验", () => {
  it("slug 只允许 [a-z0-9-]", () => {
    for (const slug of ["abc", "a-b", "123", "a1-b2-c3", "x".repeat(64)]) {
      assert.equal(isValidSlug(slug), true, slug);
    }
    for (const slug of ["", "ABC", "a_b", "a.b", "../x", "a/b", "a\\b", "中文", "x".repeat(65)]) {
      assert.equal(isValidSlug(slug), false, slug);
    }
  });

  it("路径穿越被拒绝", async () => {
    const { storage } = await newStorage();
    assert.throws(() => storage.filePath("../evil"), TutorialError);
    await assert.rejects(() => storage.readBySlug("../../etc/passwd"), TutorialError);
    await assert.rejects(
      () => storage.save({ slug: "../evil", author: "u1", body: "x" }),
      TutorialError,
    );
  });
});

describe("tutorial/storage frontmatter", () => {
  it("序列化后再解析保持字段一致", () => {
    const tutorial = {
      slug: "power-basics",
      title: '电力 "入门" 教程',
      author: "10001",
      authorName: "Dave",
      tags: ["新手", "电力, 基础", '带"引号"'],
      published: true,
      origin: "original" as const,
      source: "",
      library: "",
      takedown: null,
      created: "2026-01-01T00:00:00.000Z",
      updated: "2026-01-02T03:04:05.000Z",
      body: "# 标题\n\n正文第一行\n---\n还在正文里\n",
    };
    const raw = serializeTutorial(tutorial);
    const parsed = parseTutorial(raw, "power-basics");
    assert.deepEqual(parsed, tutorial);
  });

  it("转载文章保存 origin / source 并可解析回来", () => {
    const tutorial = {
      slug: "reprint-demo",
      title: "转载教程",
      author: "10001",
      authorName: "Dave",
      tags: [],
      published: true,
      origin: "reprint" as const,
      source: "https://example.com/posts/123",
      library: "",
      takedown: null,
      created: "2026-01-01T00:00:00.000Z",
      updated: "2026-01-02T03:04:05.000Z",
      body: "正文",
    };
    const raw = serializeTutorial(tutorial);
    assert.ok(raw.includes("origin: reprint"));
    assert.ok(raw.includes('source: "https://example.com/posts/123"'));
    const parsed = parseTutorial(raw, "reprint-demo");
    assert.equal(parsed.origin, "reprint");
    assert.equal(parsed.source, "https://example.com/posts/123");
    assert.equal(parseTutorial("---\ntitle: x\n---\n正文", "x").origin, "original");
  });

  it("缺省 slug 用文件名，published 默认 false，支持行内 tags 数组", () => {
    const raw = [
      "---",
      "title: 电池",
      'author: "u1"',
      'tags: ["供电", "基础"]',
      "---",
      "",
      "正文",
    ].join("\n");
    const parsed = parseTutorial(raw, "battery");
    assert.equal(parsed.slug, "battery");
    assert.equal(parsed.title, "电池");
    assert.equal(parsed.author, "u1");
    assert.equal(parsed.authorName, "u1");
    assert.deepEqual(parsed.tags, ["供电", "基础"]);
    assert.equal(parsed.published, false);
    assert.equal(parsed.body, "正文");
  });

  it("没有 frontmatter 时整篇当正文", () => {
    const parsed = parseTutorial("# 直接正文", "plain", "2026-01-01T00:00:00.000Z");
    assert.equal(parsed.slug, "plain");
    assert.equal(parsed.body, "# 直接正文");
    assert.equal(parsed.created, "2026-01-01T00:00:00.000Z");
  });

  it("摘要提取会去掉 Markdown 标记", () => {
    const summary = extractSummary(
      "# 标题\n\n这是 **加粗** 和 [链接](https://a.b) `代码`\n\n```js\nconst a = 1\n```\n> 引用",
      100,
    );
    assert.ok(!summary.includes("#"));
    assert.ok(!summary.includes("```"));
    assert.ok(summary.includes("标题"));
    assert.ok(summary.includes("链接"));
  });
});

describe("tutorial/storage 目录结构与写入权限", () => {
  it("保存到 作者目录/文章id/index.md，并写入 .author.json", async () => {
    const { dir, storage } = await newStorage();
    const created = await storage.save({
      slug: "power",
      author: "u1",
      authorName: "Dave",
      title: "电力",
      tags: ["新手"],
      body: "第一版",
    });
    assert.equal(created.created, true);
    assert.equal(created.tutorial.published, false);
    assert.equal(created.tutorial.authorName, "Dave");
    assert.equal(created.tutorial.created, created.tutorial.updated);

    const articleDir = join(dir, "Dave", "power");
    const raw = await fs.readFile(join(articleDir, "index.md"), "utf8");
    assert.ok(raw.includes('author: "u1"'));
    assert.ok(raw.includes('authorName: "Dave"'));
    assert.ok(raw.includes("第一版"));
    const profile = JSON.parse(await fs.readFile(join(dir, "Dave", ".author.json"), "utf8"));
    assert.equal(profile.userId, "u1");
    assert.equal(profile.authorName, "Dave");

    const updated = await storage.save({
      slug: "power",
      author: "u1",
      title: "电力 2",
      body: "第二版",
    });
    assert.equal(updated.created, false);
    assert.equal(updated.tutorial.title, "电力 2");
    assert.equal(updated.tutorial.body, "第二版");
    assert.deepEqual(updated.tutorial.tags, ["新手"]);

    const historyDir = join(dir, ".history", "power");
    const history = await fs.readdir(historyDir);
    assert.equal(history.length, 1);
    const old = await fs.readFile(join(historyDir, history[0]), "utf8");
    assert.ok(old.includes("第一版"));
  });

  it("系统生成短 id 新建草稿，同作者复用目录，重名作者目录自动区分", async () => {
    const { dir, storage } = await newStorage();
    const first = await storage.create({
      author: "u1",
      authorName: "Dave",
      title: "新教程",
      body: "内容",
    });
    assert.match(first.slug, /^[a-z0-9]{7}$/);
    assert.equal(first.published, false);
    assert.equal(first.authorName, "Dave");
    const file = join(dir, "Dave", first.slug, "index.md");
    assert.ok((await fs.stat(file)).isFile());

    const second = await storage.create({
      author: "u1",
      authorName: "Dave",
      title: "第二篇",
    });
    assert.notEqual(second.slug, first.slug);
    assert.ok(await fs.stat(join(dir, "Dave", second.slug, "index.md")));

    const other = await storage.create({
      author: "u2",
      authorName: "Dave",
      title: "另一个 Dave",
    });
    assert.notEqual(other.slug, first.slug);
    const entries = await fs.readdir(dir);
    const daveDirs = entries.filter((name) => name.startsWith("Dave"));
    assert.equal(daveDirs.length, 2, "同名作者应使用不同目录");
    assert.ok(await fs.stat(join(dir, "Dave", ".author.json")).catch(() => null));
  });

  it("内容未变化时不重复写入", async () => {
    const { dir, storage } = await newStorage();
    const first = await storage.save({
      slug: "same",
      author: "u1",
      title: "同名",
      body: "内容",
    });
    const file = join(dir, "u1", "same", "index.md");
    const before = (await fs.stat(file)).mtimeMs;
    const second = await storage.save({
      slug: "same",
      author: "u1",
      title: "同名",
      body: "内容",
    });
    assert.equal(second.created, false);
    assert.equal(second.tutorial.updated, first.tutorial.updated);
    const after = (await fs.stat(file)).mtimeMs;
    assert.equal(after, before);
    const history = await fs.readdir(join(dir, ".history", "same")).catch(() => []);
    assert.equal(history.length, 0);
  });

  it("其他用户不能保存 / 发布别人的文章", async () => {
    const { dir, storage } = await newStorage();
    await storage.save({
      slug: "mine",
      author: "u1",
      title: "我的",
      body: "原文",
    });

    await assert.rejects(
      () =>
        storage.save({
          slug: "mine",
          author: "u2",
          title: "篡改",
          body: "篡改",
        }),
      (error: any) => error instanceof TutorialError && error.code === "forbidden",
    );
    await assert.rejects(
      () => storage.setPublished("mine", "u2", true),
      (error: any) => error instanceof TutorialError && error.code === "forbidden",
    );

    const raw = await fs.readFile(join(dir, "u1", "mine", "index.md"), "utf8");
    assert.ok(raw.includes("原文"));
    assert.ok(!raw.includes("篡改"));
  });

  it("发布切换会更新 updated；idempotent 切换不写盘", async () => {
    const { storage } = await newStorage();
    await storage.save({ slug: "pub", author: "u1", title: "发布", body: "内容" });
    const published = await storage.setPublished("pub", "u1", true);
    assert.equal(published.published, true);
    assert.equal(published.origin, "original");
    const again = await storage.setPublished("pub", "u1", true);
    assert.equal(again.updated, published.updated);
    const unpublished = await storage.setPublished("pub", "u1");
    assert.equal(unpublished.published, false);
  });

  it("要求声明时必须原创勾选或提供合法转载来源", async () => {
    const { storage } = await newStorage();
    await storage.save({ slug: "decl", author: "u1", title: "声明", body: "内容" });

    await assert.rejects(
      () =>
        storage.setPublished("decl", "u1", true, {
          requireDeclaration: true,
          origin: "original",
          agreement: false,
        }),
      (error: any) =>
        error instanceof TutorialError && error.message.includes("授权协议"),
    );
    await assert.rejects(
      () =>
        storage.setPublished("decl", "u1", true, {
          requireDeclaration: true,
          origin: "reprint",
          source: "javascript:alert(1)",
        }),
      (error: any) =>
        error instanceof TutorialError && error.message.includes("http://"),
    );

    const original = await storage.setPublished("decl", "u1", true, {
      requireDeclaration: true,
      origin: "original",
      agreement: true,
    });
    assert.equal(original.origin, "original");
    assert.equal(original.source, "");

    const reprint = await storage.setPublished("decl", "u1", true, {
      requireDeclaration: true,
      origin: "reprint",
      source: "https://example.com/source",
    });
    assert.equal(reprint.origin, "reprint");
    assert.equal(reprint.source, "https://example.com/source");
  });

  it("空白 / 未改默认标题的草稿不能发布；已发布文章不能保存为空", async () => {
    const { storage } = await newStorage();
    const draft = await storage.create({ author: "u1", authorName: "Dave" });
    assert.equal(draft.title, "未命名教程");
    assert.equal(draft.body, "");

    await assert.rejects(
      () => storage.setPublished(draft.slug, "u1", true),
      (error: any) =>
        error instanceof TutorialError &&
        error.code === "invalid-input" &&
        error.message.includes("默认标题"),
    );

    await storage.save({
      slug: draft.slug,
      author: "u1",
      title: "正式标题",
      body: "",
    });
    await assert.rejects(
      () => storage.setPublished(draft.slug, "u1", true),
      (error: any) =>
        error instanceof TutorialError &&
        error.code === "invalid-input" &&
        error.message.includes("正文"),
    );

    await storage.save({
      slug: draft.slug,
      author: "u1",
      title: "正式标题",
      body: "真正的正文内容",
    });
    const published = await storage.setPublished(draft.slug, "u1", true);
    assert.equal(published.published, true);

    await assert.rejects(
      () =>
        storage.save({
          slug: draft.slug,
          author: "u1",
          title: "正式标题",
          body: "   ",
        }),
      (error: any) =>
        error instanceof TutorialError &&
        error.message.includes("已发布的教程不能保存为空"),
    );
    await assert.rejects(
      () =>
        storage.save({
          slug: draft.slug,
          author: "u1",
          title: "未命名教程",
          body: "有内容",
        }),
      (error: any) => error instanceof TutorialError,
    );

    await storage.setPublished(draft.slug, "u1", false);
    const cleared = await storage.save({
      slug: draft.slug,
      author: "u1",
      title: "未命名教程",
      body: "",
    });
    assert.equal(cleared.tutorial.published, false);
  });

  it("历史遗留的空白已发布文件按草稿处理，不出现在公开列表", async () => {
    const dir = await fs.mkdtemp(join(tmpdir(), "oni-tutorial-blank-"));
    dirs.push(dir);
    await fs.mkdir(join(dir, "Dave", "blank1"), { recursive: true });
    await fs.writeFile(
      join(dir, "Dave", "blank1", "index.md"),
      [
        "---",
        'title: "未命名教程"',
        'author: "Dave"',
        'authorName: "Dave"',
        "published: true",
        "created: 2026-01-01T00:00:00.000Z",
        "updated: 2026-01-02T00:00:00.000Z",
        'slug: "blank1"',
        "---",
        "",
        "",
      ].join("\n"),
    );
    const storage = new TutorialStorage(dir);
    assert.deepEqual(await storage.listPublished(), []);
    assert.equal(await storage.getPublishedBySlug("blank1"), null);
    const own = await storage.listByAuthor("Dave");
    assert.equal(own.length, 1);
    assert.equal(own[0].published, false, "空白已发布文章应视为草稿");
  });

  it("超过大小限制拒绝写入", async () => {
    const { dir, storage } = await newStorage(200);
    await assert.rejects(
      () =>
        storage.save({
          slug: "big",
          author: "u1",
          title: "大文件",
          body: "x".repeat(1000),
        }),
      (error: any) => error instanceof TutorialError && error.code === "too-large",
    );
    const entries = await fs.readdir(dir);
    assert.ok(!entries.some((name) => name.includes("big")));
  });

  it("同一 slug 并发保存串行化，最终文件完整且无临时文件残留", async () => {
    const { storage } = await newStorage();
    const tasks = Array.from({ length: 12 }, (_, i) =>
      storage.save({
        slug: "race",
        author: "u1",
        title: `版本 ${i}`,
        body: `正文 ${i} ${"内容".repeat(50)}`,
      }),
    );
    await Promise.all(tasks);
    const final = await storage.readBySlug("race");
    assert.ok(final);
    assert.equal(final!.title, "版本 11");
    assert.ok(final!.body.startsWith("正文 11"));

    const articleDir = join(storage.dir, "u1", "race");
    const files = await fs.readdir(articleDir);
    assert.ok(!files.some((name) => name.endsWith(".tmp")), "不应残留临时文件");
  });

  it("历史版本只保留最近 5 份", async () => {
    const { dir, storage } = await newStorage();
    await storage.save({ slug: "hist", author: "u1", title: "v0", body: "v0" });
    for (let i = 1; i <= 12; i++) {
      await storage.save({
        slug: "hist",
        author: "u1",
        title: `v${i}`,
        body: `body-${i}`,
      });
    }
    const entries = await fs.readdir(join(dir, ".history", "hist"));
    assert.equal(entries.length, 5);
    const kept = await Promise.all(
      entries.map((name) => fs.readFile(join(dir, ".history", "hist", name), "utf8")),
    );
    assert.ok(kept.some((raw) => raw.includes("body-11")));
    assert.ok(kept.some((raw) => raw.includes("body-7")));
    assert.ok(!kept.some((raw) => raw.includes("body-6")));
  });

  it("启动/首次访问时把已有历史版本裁剪到最近 5 份", async () => {
    const dir = await fs.mkdtemp(join(tmpdir(), "oni-tutorial-hist-trim-"));
    dirs.push(dir);
    const historyDir = join(dir, ".history", "trim1");
    await fs.mkdir(historyDir, { recursive: true });
    for (let i = 1; i <= 8; i++) {
      await fs.writeFile(
        join(historyDir, `2026-01-0${i}T00-00-00-000Z.md`),
        `old-${i}`,
      );
    }
    const storage = new TutorialStorage(dir);
    await storage.scanAll();
    const entries = (await fs.readdir(historyDir)).sort();
    assert.equal(entries.length, 5);
    assert.ok(!entries.includes("2026-01-01T00-00-00-000Z.md"));
    assert.ok(entries.includes("2026-01-08T00-00-00-000Z.md"));
  });
});

describe("tutorial/storage 旧数据迁移", () => {
  it("旧扁平 <slug>.md 自动迁移到作者目录，旧 URL 继续可读", async () => {
    const dir = await fs.mkdtemp(join(tmpdir(), "oni-tutorial-migrate-"));
    dirs.push(dir);
    const raw = [
      "---",
      'title: "旧教程"',
      'author: "Dave"',
      "published: true",
      "created: 2026-01-01T00:00:00.000Z",
      "updated: 2026-01-02T00:00:00.000Z",
      'slug: "legacy-1"',
      "---",
      "",
      "旧正文",
    ].join("\n");
    await fs.writeFile(join(dir, "legacy-1.md"), raw);

    const storage = new TutorialStorage(dir);
    const tutorial = await storage.readBySlug("legacy-1");
    assert.ok(tutorial);
    assert.equal(tutorial!.title, "旧教程");
    assert.equal(tutorial!.author, "Dave");

    const migrated = join(dir, "Dave", "legacy-1", "index.md");
    assert.ok((await fs.stat(migrated)).isFile());
    assert.equal(await fs.stat(join(dir, "legacy-1.md")).catch(() => null), null);

    const published = await storage.listPublished();
    assert.deepEqual(published.map((item) => item.slug), ["legacy-1"]);
  });
});

describe("tutorial/storage 图片", () => {
  it("图片保存到文章 assets 目录并可读取，其它用户不能上传", async () => {
    const { storage } = await newStorage(undefined, 1024 * 1024);
    const article = await storage.create({
      author: "u1",
      authorName: "Dave",
      title: "带图",
    });
    const content = pngBytes("PNG-DATA");
    const image = await tempImage(content, "My Photo.PNG");
    const stored = await storage.saveAsset(article.slug, "u1", {
      tempPath: image,
      originalName: "My Photo.PNG",
      mime: "image/png",
    });
    assert.match(stored.filename, /\.png$/);
    assert.equal(
      stored.url,
      `/tutorials/${article.slug}/assets/${encodeURIComponent(stored.filename)}`,
    );
    const file = join(storage.dir, "Dave", article.slug, "assets", stored.filename);
    assert.deepEqual(await fs.readFile(file), content);

    const info = await storage.getAsset(article.slug, stored.filename);
    assert.ok(info);
    assert.equal(info!.contentType, "image/png");
    assert.equal(info!.size, content.length);

    await assert.rejects(
      () =>
        storage.saveAsset(article.slug, "u2", {
          tempPath: image,
          originalName: "x.png",
          mime: "image/png",
        }),
      (error: any) => error instanceof TutorialError && error.code === "forbidden",
    );
  });

  it("拒绝 SVG / 非图片 / 非法文件名 / 过大图片", async () => {
    const { storage } = await newStorage(undefined, 100);
    const article = await storage.create({ author: "u1", authorName: "Dave", title: "x" });

    const svg = await tempImage("<svg></svg>", "x.svg");
    await assert.rejects(
      () =>
        storage.saveAsset(article.slug, "u1", {
          tempPath: svg,
          originalName: "x.svg",
          mime: "image/svg+xml",
        }),
      (error: any) => error instanceof TutorialError && error.code === "invalid-input",
    );

    const html = await tempImage("<html>", "x.png");
    await assert.rejects(
      () =>
        storage.saveAsset(article.slug, "u1", {
          tempPath: html,
          originalName: "x.png",
          mime: "text/html",
        }),
      (error: any) => error instanceof TutorialError && error.code === "invalid-input",
    );

    const huge = await tempImage("x".repeat(200), "big.png");
    await assert.rejects(
      () =>
        storage.saveAsset(article.slug, "u1", {
          tempPath: huge,
          originalName: "big.png",
          mime: "image/png",
        }),
      (error: any) => error instanceof TutorialError && error.code === "too-large",
    );

    assert.equal(await storage.getAsset(article.slug, "../index.md"), null);
    assert.equal(await storage.getAsset(article.slug, "nope.txt"), null);
    assert.equal(await storage.getAsset(article.slug, "nope.png"), null);
  });
});

describe("tutorial/storage 回收站", () => {
  it("软删除移入 .trash 并带走图片，5 天内可恢复", async () => {
    const { dir, storage } = await newStorage();
    const article = await storage.create({
      author: "u1",
      authorName: "Dave",
      title: "回收测试",
    });
    await storage.save({
      slug: article.slug,
      author: "u1",
      title: "回收测试",
      body: "正文内容",
    });
    await storage.setPublished(article.slug, "u1", true);
    const image = await tempImage(pngBytes("PIC"), "p.png");
    const stored = await storage.saveAsset(article.slug, "u1", {
      tempPath: image,
      originalName: "p.png",
      mime: "image/png",
    });

    const deleted = await storage.deleteTutorial(article.slug, "u1");
    assert.equal(deleted.expiresAt - deleted.deletedAt, TRASH_RETENTION_MS);

    assert.equal(await storage.readBySlug(article.slug), null);
    assert.equal(await storage.getPublishedBySlug(article.slug), null);
    assert.deepEqual(await storage.listPublished(), []);
    assert.equal(
      await fs.stat(join(dir, "Dave", article.slug)).catch(() => null),
      null,
      "原位置应已移走",
    );

    const trashDir = join(dir, ".trash", "Dave", article.slug);
    assert.ok((await fs.stat(join(trashDir, "index.md"))).isFile());
    assert.ok((await fs.stat(join(trashDir, "assets", stored.filename))).isFile());
    assert.ok((await fs.stat(join(trashDir, ".trash.json"))).isFile());

    assert.deepEqual(await storage.listTrash("u2"), [], "别人的回收站看不到");
    const items = await storage.listTrash("u1");
    assert.equal(items.length, 1);
    assert.equal(items[0].slug, article.slug);
    assert.equal(items[0].title, "回收测试");
    assert.ok(items[0].remainingMs > 0);

    await assert.rejects(
      () => storage.restoreTutorial(article.slug, "u2"),
      (error: any) => error instanceof TutorialError && error.code === "forbidden",
    );

    const restored = await storage.restoreTutorial(article.slug, "u1");
    assert.equal(restored.title, "回收测试");
    assert.equal(restored.published, true);
    assert.deepEqual(await storage.listTrash("u1"), []);
    assert.ok(await storage.getAsset(article.slug, stored.filename));
    assert.ok(await storage.getPublishedBySlug(article.slug));
  });

  it("不能删除他人文章；超过 5 天永久删除（含图片与历史版本）", async () => {
    const { dir, storage } = await newStorage();
    const article = await storage.create({
      author: "u1",
      authorName: "Dave",
      title: "过期测试",
    });
    await storage.save({
      slug: article.slug,
      author: "u1",
      title: "版本1",
      body: "内容1",
    });
    await storage.save({
      slug: article.slug,
      author: "u1",
      title: "版本2",
      body: "内容2",
    });
    const image = await tempImage(pngBytes("PIC"), "p.png");
    await storage.saveAsset(article.slug, "u1", {
      tempPath: image,
      originalName: "p.png",
      mime: "image/png",
    });

    await assert.rejects(
      () => storage.deleteTutorial(article.slug, "u2"),
      (error: any) => error instanceof TutorialError && error.code === "forbidden",
    );

    await storage.deleteTutorial(article.slug, "u1");
    const metaFile = join(dir, ".trash", "Dave", article.slug, ".trash.json");
    const meta = JSON.parse(await fs.readFile(metaFile, "utf8"));
    meta.expiresAt = Date.now() - 1;
    await fs.writeFile(metaFile, JSON.stringify(meta));

    const purged = await storage.purgeExpiredTrash();
    assert.equal(purged, 1);
    assert.equal(
      await fs.stat(join(dir, ".trash", "Dave", article.slug)).catch(() => null),
      null,
    );
    assert.equal(
      await fs.stat(join(dir, ".history", article.slug)).catch(() => null),
      null,
    );
    assert.deepEqual(await storage.listTrash("u1"), []);
    await assert.rejects(
      () => storage.restoreTutorial(article.slug, "u1"),
      (error: any) => error instanceof TutorialError && error.code === "not-found",
    );
  });
});

describe("tutorial/storage 头像", () => {
  it("保存头像、读取、更新替换旧文件、恢复默认", async () => {
    const { storage } = await newStorage();
    const content = pngBytes("AVATAR-1");
    const image = await tempImage(content, "avatar.png");
    const saved = await storage.saveAvatar("u1", "Dave", {
      tempPath: image,
      originalName: "avatar.png",
      mime: "image/png",
    });
    assert.match(saved.avatarUrl, /^\/tutorial\/avatar\/[a-f0-9]{24}\.png$/);
    assert.equal(saved.profile.authorName, "Dave");
    assert.equal(saved.profile.avatar?.ext, "png");

    const profile = await storage.getProfileByUser("u1");
    assert.equal(profile?.avatar?.key, saved.profile.avatar?.key);
    assert.equal((await storage.listAuthorProfiles()).length, 1);

    const filename = saved.avatarUrl.split("/").pop()!;
    const info = await storage.getAvatarFile(filename);
    assert.ok(info);
    assert.equal(info!.contentType, "image/png");
    assert.deepEqual(await fs.readFile(info!.path), content);

    const content2 = pngBytes("AVATAR-2");
    const image2 = await tempImage(content2, "avatar2.png");
    const saved2 = await storage.saveAvatar("u1", "Dave", {
      tempPath: image2,
      originalName: "avatar2.png",
      mime: "image/png",
    });
    assert.notEqual(saved2.avatarUrl, saved.avatarUrl);
    assert.equal(await storage.getAvatarFile(filename), null, "旧头像文件应被删除");
    assert.ok(await storage.getAvatarFile(saved2.avatarUrl.split("/").pop()!));

    assert.equal(await storage.removeAvatar("u1"), true);
    assert.equal((await storage.getProfileByUser("u1"))?.avatar, undefined);
    assert.equal(await storage.getAvatarFile(saved2.avatarUrl.split("/").pop()!), null);
    assert.equal(await storage.removeAvatar("u1"), false);
  });

  it("拒绝伪造图片与非法头像文件名", async () => {
    const { storage } = await newStorage();
    const fake = await tempImage("not an image", "fake.png");
    await assert.rejects(
      () =>
        storage.saveAvatar("u1", "Dave", {
          tempPath: fake,
          originalName: "fake.png",
          mime: "image/png",
        }),
      (error: any) => error instanceof TutorialError && error.code === "invalid-input",
    );
    assert.equal(await storage.getAvatarFile("../.auth.json"), null);
    assert.equal(await storage.getAvatarFile("abc.png"), null);
    assert.equal(await storage.getAvatarFile("0".repeat(24) + ".png"), null);
  });
});

describe("tutorial/storage 列表", () => {
  it("公开列表只包含已发布文章并按 updated 倒序", async () => {
    const { storage } = await newStorage();
    await storage.save({ slug: "draft", author: "u1", title: "草稿", body: "draft" });
    await storage.save({ slug: "old", author: "u1", title: "旧", body: "old" });
    await storage.save({ slug: "new", author: "u2", title: "新", body: "new" });
    await storage.setPublished("old", "u1", true);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await storage.setPublished("new", "u2", true);

    const published = await storage.listPublished();
    assert.deepEqual(published.map((item) => item.slug), ["new", "old"]);

    const byU1 = await storage.listByAuthor("u1");
    assert.deepEqual(byU1.map((item) => item.slug).sort(), ["draft", "old"]);
    assert.equal(await storage.getPublishedBySlug("draft"), null);
    assert.equal((await storage.getPublishedBySlug("old"))?.title, "旧");
  });
});

describe("tutorial/storage 知识库与目录树", () => {
  it("默认知识库自动创建，旧文章自动归入；支持自定义知识库与嵌套目录", async () => {
    const { storage } = await newStorage();
    const first = await storage.save({
      slug: "doc-a",
      author: "u1",
      authorName: "Dave",
      title: "文档 A",
      body: "A",
    });
    const libs = await storage.listLibrariesByOwner("u1");
    assert.equal(libs.length, 1);
    assert.equal(libs[0].isDefault, true);
    assert.equal(libs[0].name, "Dave的知识库");
    assert.equal(first.tutorial.library, libs[0].id);
    assert.equal(libs[0].toc.length, 1);
    assert.equal(libs[0].toc[0].type, "doc");

    const custom = await storage.createLibrary("u1", "Dave", {
      name: "  电力系统  ",
      description: "电力相关教程",
    });
    assert.equal(custom.name, "电力系统");
    assert.equal(custom.owner, "u1");
    assert.equal(custom.isDefault, false);

    const a = await storage.create({
      author: "u1",
      authorName: "Dave",
      title: "基础电力",
      body: "A",
      library: custom.id,
    });
    const b = await storage.create({
      author: "u1",
      authorName: "Dave",
      title: "进阶电力",
      body: "B",
      library: custom.id,
    });
    assert.equal(a.library, custom.id);
    let lib = await storage.getLibrary(custom.id);
    assert.ok(lib);
    assert.equal(lib!.toc.length, 2);
    const [nodeA, nodeB] = lib!.toc as any[];
    await storage.saveLibraryToc(custom.id, "u1", [
      {
        id: "group-1",
        type: "group",
        title: "基础篇",
        children: [{ id: nodeA.id, type: "doc", slug: a.slug }],
      },
      {
        id: "group-2",
        type: "group",
        title: "进阶篇",
        children: [{ id: "doc-b", type: "doc", slug: b.slug }],
      },
    ]);
    lib = await storage.getLibrary(custom.id);
    assert.equal((lib!.toc[0] as any).children[0].slug, a.slug);
    assert.equal((lib!.toc[1] as any).children[0].slug, b.slug);

    // 超过 4 层被拒绝
    await assert.rejects(
      () =>
        storage.saveLibraryToc(custom.id, "u1", [
          {
            id: "g1",
            type: "group",
            title: "1",
            children: [
              {
                id: "g2",
                type: "group",
                title: "2",
                children: [
                  {
                    id: "g3",
                    type: "group",
                    title: "3",
                    children: [
                      {
                        id: "g4",
                        type: "group",
                        title: "4",
                        children: [{ id: nodeA.id, type: "doc", slug: a.slug }],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ]),
      (error: any) =>
        error instanceof TutorialError && error.message.includes("最多支持 4 层"),
    );

    // 目录遗漏文档被拒绝
    await assert.rejects(
      () =>
        storage.saveLibraryToc(custom.id, "u1", [
          { id: "g1", type: "group", title: "只有 A", children: [{ id: "doc-a", type: "doc", slug: a.slug }] },
        ]),
      (error: any) => error instanceof TutorialError && error.message.includes("全部文档"),
    );

    // 移动文档到默认知识库
    const moved = await storage.moveTutorialToLibrary(
      b.slug,
      "u1",
      libs[0].id,
    );
    assert.equal(moved.library, libs[0].id);
    const customAfterMove = await storage.getLibrary(custom.id);
    assert.equal(
      JSON.stringify(customAfterMove!.toc).includes(b.slug),
      false,
    );
    const defaultAfterMove = await storage.getLibrary(libs[0].id);
    assert.ok(JSON.stringify(defaultAfterMove!.toc).includes(b.slug));

    // 删除自定义知识库时文档移动到默认知识库
    const removed = await storage.deleteLibrary(custom.id, "u1");
    assert.equal(removed.movedDocs, 1);
    assert.equal(await storage.getLibrary(custom.id), null);
    const aAfter = await storage.readBySlug(a.slug);
    assert.equal(aAfter?.library, libs[0].id);
  });

  it("单个知识库支持创建 30 个及以上分组（目录节点上限 500）", async () => {
    const { storage } = await newStorage();
    const lib = await storage.createLibrary("u1", "Dave", { name: "多分组" });
    const toc = Array.from({ length: 30 }, (_, index) => ({
      id: `group-${index}`,
      type: "group" as const,
      title: `分组 ${index + 1}`,
      children: [],
    }));
    const saved = await storage.saveLibraryToc(lib.id, "u1", toc);
    assert.equal(saved.toc.length, 30);
    assert.equal(saved.toc[29].type, "group");
    assert.equal(saved.toc[29].title, "分组 30");
  });

  it("用户只能管理自己的知识库，默认知识库不可删除", async () => {
    const { storage } = await newStorage();
    const own = await storage.ensureDefaultLibrary("u1", "Dave");
    assert.equal(await storage.getLibrary("not"), null);
    await assert.rejects(
      () => storage.updateLibrary(own.id, "u2", { name: "篡改" }),
      (error: any) => error instanceof TutorialError && error.code === "forbidden",
    );
    await assert.rejects(
      () => storage.deleteLibrary(own.id, "u1"),
      (error: any) => error instanceof TutorialError && error.message.includes("默认知识库"),
    );
    await assert.rejects(
      () =>
        storage.create({
          author: "u2",
          authorName: "Other",
          title: "越权",
          body: "x",
          library: own.id,
        }),
      (error: any) => error instanceof TutorialError && error.code === "forbidden",
    );
    const created = await storage.createLibrary("u1", "Dave", { name: "第二库" });
    const updated = await storage.updateLibrary(created.id, "u1", {
      name: "改名后",
      description: "新简介",
    });
    assert.equal(updated.name, "改名后");
    assert.equal(updated.description, "新简介");
  });

  it("旧版没有 library 字段的文章在扫描时自动归入默认知识库", async () => {
    const { dir, storage } = await newStorage();
    const raw = [
      "---",
      'title: "旧文章"',
      'author: "u1"',
      'authorName: "Dave"',
      'tags: []',
      "published: true",
      'created: "2026-01-01T00:00:00.000Z"',
      'updated: "2026-01-01T00:00:00.000Z"',
      'slug: "legacy-lib"',
      "---",
      "",
      "正文",
    ].join("\n");
    await fs.mkdir(join(dir, "Dave", "legacy-lib"), { recursive: true });
    await fs.writeFile(join(dir, "Dave", "legacy-lib", "index.md"), raw);
    await fs.writeFile(
      join(dir, "Dave", ".author.json"),
      JSON.stringify({ userId: "u1", authorName: "Dave" }),
    );
    const tutorial = await storage.readBySlug("legacy-lib");
    assert.ok(tutorial?.library);
    const lib = await storage.getLibrary(tutorial!.library);
    assert.equal(lib?.owner, "u1");
    assert.ok(JSON.stringify(lib!.toc).includes("legacy-lib"));
    const saved = await fs.readFile(join(dir, "Dave", "legacy-lib", "index.md"), "utf8");
    assert.ok(saved.includes(`library: "${tutorial!.library}"`));
  });
});

describe("tutorial/storage 管理员下架与封禁", () => {
  it("管理员下架记录原因，作者确认前不能重新发布，确认后可发布", async () => {
    const { storage } = await newStorage();
    const doc = await storage.create({
      author: "u1",
      authorName: "Dave",
      title: "待下架",
      body: "内容",
    });
    await storage.setPublished(doc.slug, "u1", true, {
      origin: "original",
      agreement: true,
      requireDeclaration: true,
    });
    await assert.rejects(
      () => storage.unpublishByAdmin(doc.slug, "admin-1", "  "),
      (error: any) => error instanceof TutorialError && error.message.includes("下架原因"),
    );
    const removed = await storage.unpublishByAdmin(
      doc.slug,
      "admin-1",
      "包含错误信息",
    );
    assert.equal(removed.published, false);
    assert.equal(removed.takedown?.reason, "包含错误信息");
    assert.equal(removed.takedown?.by, "admin-1");
    assert.equal(removed.takedown?.acknowledgedAt, "");
    assert.equal(await storage.getPublishedBySlug(doc.slug), null);
    const stored = await storage.readBySlug(doc.slug);
    assert.equal(stored?.takedown?.reason, "包含错误信息");

    await assert.rejects(
      () =>
        storage.setPublished(doc.slug, "u1", true, {
          origin: "original",
          agreement: true,
          requireDeclaration: true,
        }),
      (error: any) =>
        error instanceof TutorialError && error.message.includes("确认下架原因"),
    );
    // 作者可以编辑草稿，但下架通知保留
    const edited = await storage.save({
      slug: doc.slug,
      author: "u1",
      title: "修改后的标题",
      body: "修改后的内容",
    });
    assert.equal(edited.tutorial.takedown?.reason, "包含错误信息");

    await assert.rejects(
      () => storage.acknowledgeTakedown(doc.slug, "u2"),
      (error: any) => error instanceof TutorialError && error.code === "forbidden",
    );
    const acked = await storage.acknowledgeTakedown(doc.slug, "u1");
    assert.ok(acked.takedown?.acknowledgedAt);
    const republished = await storage.setPublished(doc.slug, "u1", true, {
      origin: "original",
      agreement: true,
      requireDeclaration: true,
    });
    assert.equal(republished.published, true);
  });

  it("封禁用户可创建、编辑草稿和下架已发布文章，但不能发布或编辑已发布文章", async () => {
    const { storage } = await newStorage();
    const published = await storage.create({
      author: "u1",
      authorName: "Dave",
      title: "已发布",
      body: "内容",
    });
    await storage.setPublished(published.slug, "u1", true, {
      origin: "original",
      agreement: true,
      requireDeclaration: true,
    });
    const draft = await storage.create({
      author: "u1",
      authorName: "Dave",
      title: "草稿",
      body: "草稿内容",
    });

    await assert.rejects(
      () => storage.banUser("admin-1", "u1", "", "Dave"),
      (error: any) => error instanceof TutorialError && error.message.includes("封禁原因"),
    );
    const ban = await storage.banUser("admin-1", "u1", "刷屏", "Dave");
    assert.equal(ban.reason, "刷屏");
    assert.equal((await storage.getBan("u1"))?.bannedBy, "admin-1");
    assert.equal((await storage.listBans()).length, 1);

    // 草稿仍可编辑和创建
    const editedDraft = await storage.save({
      slug: draft.slug,
      author: "u1",
      title: "草稿 2",
      body: "继续编辑",
    });
    assert.equal(editedDraft.tutorial.title, "草稿 2");
    const created = await storage.create({
      author: "u1",
      authorName: "Dave",
      title: "新草稿",
    });
    assert.equal(created.published, false);

    // 已发布文章锁定编辑
    await assert.rejects(
      () =>
        storage.save({
          slug: published.slug,
          author: "u1",
          title: "篡改已发布",
          body: "篡改",
        }),
      (error: any) => error instanceof TutorialError && error.code === "banned",
    );

    // 不能发布
    await assert.rejects(
      () =>
        storage.setPublished(draft.slug, "u1", true, {
          origin: "original",
          agreement: true,
          requireDeclaration: true,
        }),
      (error: any) =>
        error instanceof TutorialError &&
        error.code === "banned" &&
        error.message.includes("刷屏"),
    );

    // 可先下架已发布文章，再编辑草稿
    const unpublished = await storage.setPublished(published.slug, "u1", false);
    assert.equal(unpublished.published, false);
    const editedUnpublished = await storage.save({
      slug: published.slug,
      author: "u1",
      title: "下架后编辑",
      body: "修改",
    });
    assert.equal(editedUnpublished.tutorial.title, "下架后编辑");
    await assert.rejects(
      () =>
        storage.setPublished(published.slug, "u1", true, {
          origin: "original",
          agreement: true,
          requireDeclaration: true,
        }),
      (error: any) => error instanceof TutorialError && error.code === "banned",
    );

    // 解封后可编辑已发布文章（重新发布需按正常流程）
    assert.equal(await storage.unbanUser("u1"), true);
    assert.equal(await storage.getBan("u1"), null);
    const republished = await storage.setPublished(published.slug, "u1", true, {
      origin: "original",
      agreement: true,
      requireDeclaration: true,
    });
    assert.equal(republished.published, true);
    assert.equal(await storage.unbanUser("u1"), false);
  });
});
