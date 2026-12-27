import assert from "node:assert/strict";
import {
  extractYuqueBookFromHtml,
  extractYuqueDocs,
  fetchYuqueAuthorName,
  fetchYuqueBook,
  fetchYuqueDocMarkdown,
  parseYuqueSourceUrl,
} from "../src/plugins/tutorial/yuque";

function yuqueHtml(appData: unknown): string {
  const encoded = encodeURIComponent(JSON.stringify(appData));
  return `<!doctype html><html><head><title>水星记 · 语雀</title></head><body><script nonce="x">
(function() {
  window.appData = JSON.parse(decodeURIComponent("${encoded}"));
})();
</script></body></html>`;
}

describe("tutorial/yuque 公开知识库解析", () => {
  it("解析知识库地址并拒绝非语雀或缺少路径的地址", () => {
    assert.deepEqual(parseYuqueSourceUrl("https://www.yuque.com/user1/book1/"), {
      namespace: "user1",
      bookSlug: "book1",
      kbUrl: "https://www.yuque.com/user1/book1",
    });
    assert.throws(() => parseYuqueSourceUrl("not-a-url"));
    assert.throws(() => parseYuqueSourceUrl("https://example.com/user/book"));
    assert.throws(() => parseYuqueSourceUrl("https://www.yuque.com/user1"));
  });

  it("从知识库页面解析目录、bookId 与作者名", () => {
    const html = yuqueHtml({
      book: {
        id: 42098568,
        slug: "book1",
        name: "水星记",
        user: { name: "随心" },
        toc: [
          { type: "TITLE", title: "基地专题", uuid: "t1" },
          { type: "DOC", title: "文档 A", url: "doc-a", level: 1 },
          { type: "DOC", title: "文档 B", url: "doc-b", level: 1 },
        ],
      },
    });
    const book = extractYuqueBookFromHtml(html);
    assert.equal(book.bookId, "42098568");
    assert.equal(book.bookName, "水星记");
    assert.equal(book.userName, "随心");
    const docs = extractYuqueDocs({
      source: parseYuqueSourceUrl("https://www.yuque.com/user1/book1"),
      toc: book.toc,
    });
    assert.deepEqual(docs.map((doc) => doc.docSlug), ["doc-a", "doc-b"]);
    assert.equal(docs[0].title, "文档 A");
    assert.equal(
      docs[0].sourceUrl,
      "https://www.yuque.com/user1/book1/doc-a",
    );
    assert.throws(() => extractYuqueBookFromHtml("<html>not yuque</html>"));
  });

  it("请求知识库 / 作者 / 文档接口时携带 Cookie，并读取 sourcecode", async () => {
    const calls: Array<{ url: string; headers: Record<string, string> }> = [];
    const fetchImpl = (async (input: any, init: any) => {
      const url = String(input);
      calls.push({ url, headers: { ...(init?.headers || {}) } });
      if (url === "https://www.yuque.com/user1/book1") {
        return new Response(
          yuqueHtml({
            book: {
              id: 123,
              slug: "book1",
              name: "测试库",
              toc: [{ type: "DOC", title: "文章", url: "abc" }],
            },
          }),
          { status: 200 },
        );
      }
      if (url === "https://www.yuque.com/user1") {
        return new Response(
          yuqueHtml({ user: { name: "原作者" }, book: { id: 1, toc: [] } }),
          { status: 200 },
        );
      }
      if (url.startsWith("https://www.yuque.com/api/docs/abc?")) {
        return new Response(
          JSON.stringify({ data: { sourcecode: "## 标题\r\n\r\n正文" } }),
          { status: 200 },
        );
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const opts = {
      cookies: "foo=bar",
      fetchImpl,
      minIntervalMs: 0,
      retryBaseMs: 0,
    };
    const book = await fetchYuqueBook("https://www.yuque.com/user1/book1", opts);
    assert.equal(book.bookId, "123");
    assert.equal(book.bookName, "测试库");
    assert.equal(await fetchYuqueAuthorName("user1", opts), "原作者");
    const md = await fetchYuqueDocMarkdown("123", "abc", opts);
    assert.equal(md, "## 标题\n\n正文");
    for (const call of calls) {
      assert.equal(call.headers.Cookie, "foo=bar");
    }
  });

  it("文档接口为空或非 JSON 时给出明确错误", async () => {
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ data: { sourcecode: "" } }), {
        status: 200,
      })) as typeof fetch;
    await assert.rejects(
      () =>
        fetchYuqueDocMarkdown("1", "abc", {
          fetchImpl,
          minIntervalMs: 0,
          retryBaseMs: 0,
        }),
      /没有返回 Markdown/,
    );
    const badJson = (async () => new Response("oops", { status: 200 })) as typeof fetch;
    await assert.rejects(
      () =>
        fetchYuqueDocMarkdown("1", "abc", {
          fetchImpl: badJson,
          minIntervalMs: 0,
          retryBaseMs: 0,
        }),
      /合法 JSON/,
    );
  });

  it("遇到 400/500 等状态自动退避重试，非重试状态不重试", async () => {
    let count = 0;
    const flaky = (async () => {
      count++;
      if (count === 1) return new Response("rate limited", { status: 400 });
      if (count === 2) return new Response("busy", { status: 429 });
      return new Response(
        JSON.stringify({ data: { sourcecode: "## 重试成功" } }),
        { status: 200 },
      );
    }) as typeof fetch;
    const md = await fetchYuqueDocMarkdown("1", "abc", {
      fetchImpl: flaky,
      minIntervalMs: 0,
      retryBaseMs: 0,
      maxRetries: 2,
    });
    assert.equal(md, "## 重试成功");
    assert.equal(count, 3);

    let failedCount = 0;
    const always500 = (async () => {
      failedCount++;
      return new Response("server error", { status: 500 });
    }) as typeof fetch;
    await assert.rejects(
      () =>
        fetchYuqueDocMarkdown("1", "abc", {
          fetchImpl: always500,
          minIntervalMs: 0,
          retryBaseMs: 0,
          maxRetries: 2,
        }),
      /HTTP 500.*server error/,
    );
    assert.equal(failedCount, 3);

    let notFoundCount = 0;
    const notFound = (async () => {
      notFoundCount++;
      return new Response("missing", { status: 404 });
    }) as typeof fetch;
    await assert.rejects(
      () =>
        fetchYuqueDocMarkdown("1", "abc", {
          fetchImpl: notFound,
          minIntervalMs: 0,
          retryBaseMs: 0,
        }),
      /HTTP 404/,
    );
    assert.equal(notFoundCount, 1);
  });
});
