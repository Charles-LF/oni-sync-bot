import assert from "node:assert/strict";
import { createTutorialMarkdown } from "../src/plugins/tutorial/markdown";

describe("tutorial/公开页 HTML 白名单", () => {
  const md = createTutorialMarkdown();

  it("保留 Vditor 高亮颜色等安全 HTML，与编辑器预览一致", () => {
    const html = md.render(
      '<font style="background-color:#FBDE28;">作者：大叔追云彩</font>\n\n<span style="color: red;">红色文字</span>',
    );
    assert.ok(html.includes('<font style="background-color: #FBDE28">作者：大叔追云彩</font>'));
    assert.ok(html.includes('<span style="color: red">红色文字</span>'));
  });

  it("允许安全图片与链接，去掉事件属性与危险协议", () => {
    const html = md.render(
      [
        '<img src="/tutorials/a1/assets/pic.png" alt="图片" onerror="alert(1)">',
        "",
        '<a href="https://example.com/a?x=1&y=2">好链接</a>',
        "",
        '<a href="javascript:alert(1)">坏链接</a>',
        "",
        '<a href="java&#x73;cript:alert(1)">实体绕过</a>',
      ].join("\n"),
    );
    assert.ok(html.includes('<img src="/tutorials/a1/assets/pic.png" alt="图片">'));
    assert.ok(!html.includes("onerror"));
    assert.ok(html.includes('href="https://example.com/a?x=1&amp;y=2"'));
    assert.ok(!html.includes("javascript:"));
    assert.ok(!html.includes("java&#x73;cript"));
  });

  it("危险标签与样式被转义 / 过滤", () => {
    const html = md.render(
      [
        "<script>alert(1)</script>",
        "",
        '<iframe src="https://evil.com"></iframe>',
        "",
        '<div onclick="alert(1)" style="background-image:url(javascript:alert(1)); color: blue">安全</div>',
        "",
        '<img src="data:image/svg+xml,<svg onload=alert(1)>">',
      ].join("\n"),
    );
    assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
    assert.ok(html.includes("&lt;iframe"));
    assert.ok(!html.includes("<iframe"));
    assert.ok(!html.includes("onclick"));
    assert.ok(!html.includes("url("));
    assert.ok(html.includes("color: blue"));
    assert.ok(!html.includes("data:image"));
    assert.ok(!html.includes("onload"));
  });

  it("语雀 Markdown 的标题、高亮与外链图片可正常渲染，外链图片不发送 Referer", () => {
    const html = md.render(
      [
        '## <font style="color:#000000;background-color:#FBDE28;">作者：随心</font>',
        '#### <font style="background-color:#FBDE28;">发布日期：2025年10月26日</font>',
        "",
        '<font style="color:#000000;background-color:#F1A2AB;">新手慎用。</font>',
        "",
        '<img src="https://cdn.nlark.com/yuque/0/2026/png/demo.png" width="660.8" height="550" crop="0,0,1,1" class="ne-image">',
        "",
        "![Markdown 外链图片](https://cdn.nlark.com/yuque/0/2026/png/demo2.png)",
      ].join("\n"),
    );
    assert.ok(html.includes("<h2><font"));
    assert.ok(html.includes("<h4><font"));
    assert.ok(html.includes('<img src="https://cdn.nlark.com/yuque/0/2026/png/demo.png" width="661" height="550" referrerpolicy="no-referrer">'));
    assert.ok(html.includes('src="https://cdn.nlark.com/yuque/0/2026/png/demo2.png"'));
    assert.ok(html.includes('referrerpolicy="no-referrer"'));
  });

  it("任务清单与代码块高亮仍正常", () => {
    const html = md.render(
      ["- [x] 完成", "- [ ] 未完成", "", "```js", "const n = 1; // hi", "```"].join("\n"),
    );
    assert.ok(html.includes('class="task-list-checkbox" type="checkbox" disabled checked'));
    assert.ok(html.includes('class="task-list-checkbox" type="checkbox" disabled>'));
    assert.ok(html.includes('class="hl-keyword">const'));
    assert.ok(html.includes('class="code-block"'));
  });
});
