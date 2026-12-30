/**
 * 教程文章页的轻量 HTML 白名单过滤。
 *
 * Vditor 所见即所得 / 分屏模式会把高亮颜色保存为 `<font style="background-color:...">`
 * 或 `<span style="...">`，粘贴内容也可能带 `<img>` / `<a>` 等 HTML；公开页如果完全禁止
 * 原始 HTML，页面就会和编辑器不一致。这里只放行安全的排版标签与属性，脚本、事件属性、
 * javascript:/data: 链接、危险 CSS 等都会被移除或转义。
 */

const ALLOWED_TAGS = new Set([
  "a", "abbr", "b", "blockquote", "br", "caption", "code", "dd", "del",
  "details", "div", "dl", "dt", "em", "figcaption", "figure", "font",
  "h1", "h2", "h3", "h4", "h5", "h6", "hr", "i", "img", "ins", "kbd",
  "li", "mark", "ol", "p", "pre", "s", "small", "span", "strike",
  "strong", "sub", "summary", "sup", "table", "tbody", "td", "tfoot",
  "th", "thead", "tr", "u", "ul",
]);

const VOID_TAGS = new Set(["br", "hr", "img"]);

const GLOBAL_ATTRS = new Set(["style", "title"]);

const TAG_ATTRS: Record<string, Set<string>> = {
  a: new Set(["href"]),
  img: new Set(["src", "alt", "width", "height"]),
  font: new Set(["color"]),
  code: new Set(["class"]),
  pre: new Set(["class"]),
  td: new Set(["colspan", "rowspan", "align"]),
  th: new Set(["colspan", "rowspan", "align"]),
  p: new Set(["align"]),
  div: new Set(["align"]),
  table: new Set(["align"]),
  h1: new Set(["align"]),
  h2: new Set(["align"]),
  h3: new Set(["align"]),
  h4: new Set(["align"]),
  h5: new Set(["align"]),
  h6: new Set(["align"]),
};

const STYLE_PROPS = new Set([
  "color",
  "background-color",
  "background",
  "font-size",
  "font-weight",
  "font-style",
  "text-align",
  "text-decoration",
  "line-height",
]);

function escapeAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function escapeText(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function isSafeColor(value: string): boolean {
  const text = value.trim();
  if (!text || text.length > 80) return false;
  if (/^(?:#[0-9a-f]{3,8}|[a-z]{3,20})$/i.test(text)) return true;
  return /^(?:rgb|rgba|hsl|hsla)\([\d\s.,%/+-]+\)$/i.test(text);
}

function safeStyleValue(prop: string, value: string): string {
  const text = value.trim();
  if (!text || text.length > 80) return "";
  if (/url\s*\(|expression|javascript\s*:|@import|\\/i.test(text)) {
    return "";
  }
  if (prop === "color" || prop === "background-color" || prop === "background") {
    return isSafeColor(text) ? text : "";
  }
  if (prop === "font-size") {
    return /^\d+(?:\.\d+)?(?:px|em|rem|%|pt)$/i.test(text) ? text : "";
  }
  if (prop === "font-weight") {
    return /^(?:normal|bold|bolder|lighter|[1-9]00)$/i.test(text) ? text : "";
  }
  if (prop === "font-style") {
    return /^(?:normal|italic|oblique)$/i.test(text) ? text : "";
  }
  if (prop === "text-align") {
    return /^(?:left|right|center|justify)$/i.test(text) ? text : "";
  }
  if (prop === "text-decoration") {
    return /^(?:none|underline|line-through|overline)$/i.test(text)
      ? text
      : "";
  }
  if (prop === "line-height") {
    return /^\d+(?:\.\d+)?$/.test(text) ? text : "";
  }
  return "";
}

function sanitizeStyle(raw: string): string {
  const declarations: string[] = [];
  for (const part of raw.split(";")) {
    const index = part.indexOf(":");
    if (index <= 0) continue;
    const prop = part.slice(0, index).trim().toLowerCase();
    if (!STYLE_PROPS.has(prop)) continue;
    const value = safeStyleValue(prop, part.slice(index + 1));
    if (!value) continue;
    declarations.push(`${prop}: ${value}`);
  }
  return declarations.join("; ");
}

function decodeUrlEntities(raw: string): string {
  return raw
    .replace(/&#x([0-9a-f]+);?/gi, (_, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : "";
    })
    .replace(/&#(\d+);?/g, (_, dec) => {
      const code = parseInt(dec, 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : "";
    })
    .replace(/&colon;/gi, ":")
    .replace(/&tab;/gi, "\t")
    .replace(/&newline;/gi, "\n")
    .replace(/&amp;/gi, "&");
}

function sanitizeUrl(raw: string, allowMailto: boolean): string {
  const original = raw.trim();
  if (!original) return "";
  const normalized = decodeUrlEntities(original)
    .replace(/[\u0000-\u0020\u007f]+/g, "")
    .toLowerCase();
  if (!normalized) return "";
  if (/^(?:javascript|vbscript|data|file|blob):/i.test(normalized)) {
    return "";
  }
  if (/^[a-z][a-z0-9+.-]*:/.test(normalized)) {
    if (/^https?:/.test(normalized)) return original;
    if (allowMailto && /^mailto:/.test(normalized)) return original;
    return "";
  }
  // 反斜杠在浏览器 URL 解析中会被当成斜杠，统一拒绝以防止 \\evil.com 绕过
  if (normalized.includes("\\")) return "";
  // 协议相对地址（//evil.com）拒绝；站内根路径 / 相对路径允许
  if (normalized.startsWith("//")) return "";
  return original;
}

function sanitizeClass(tag: string, value: string): string {
  if (tag !== "code" && tag !== "pre") return "";
  const classes = value.trim().split(/\s+/).filter(Boolean);
  if (!classes.length) return "";
  for (const cls of classes) {
    if (!/^(?:language-[a-z0-9+#._-]+|hl-[a-z0-9_-]+)$/i.test(cls)) {
      return "";
    }
  }
  return classes.join(" ");
}

function findTagEnd(text: string, start: number): number {
  let quote = "";
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === ">") return i;
    if (ch === "<") return -1;
  }
  return -1;
}

function sanitizeTag(
  rawTag: string,
  inner: string,
): string {
  const closing = /^\s*\/\s*([a-zA-Z][\w-]*)\s*$/.exec(inner);
  if (closing) {
    const tag = closing[1].toLowerCase();
    if (ALLOWED_TAGS.has(tag)) {
      return VOID_TAGS.has(tag) ? "" : `</${tag}>`;
    }
    return escapeText(rawTag);
  }

  const opening = /^\s*([a-zA-Z][\w-]*)([\s\S]*)$/.exec(inner);
  if (!opening) return escapeText(rawTag);
  const tag = opening[1].toLowerCase();
  if (!ALLOWED_TAGS.has(tag)) return escapeText(rawTag);

  const attrText = opening[2].replace(/\/\s*$/, "");
  const attrs: string[] = [];
  const seen = new Set<string>();
  let imgSrc = "";
  const attrRe = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let match: RegExpExecArray | null;
  while ((match = attrRe.exec(attrText)) !== null) {
    const name = match[1].toLowerCase();
    if (seen.has(name)) continue;
    const allowed =
      GLOBAL_ATTRS.has(name) || Boolean(TAG_ATTRS[tag]?.has(name));
    if (!allowed) continue;
    const rawValue =
      match[2] !== undefined
        ? match[2]
        : match[3] !== undefined
          ? match[3]
          : match[4] !== undefined
            ? match[4]
            : "";

    let value = rawValue;
    if (name === "href") {
      value = sanitizeUrl(rawValue, true);
    } else if (name === "src") {
      value = sanitizeUrl(rawValue, false);
      if (tag === "img") imgSrc = value;
    } else if (name === "style") {
      value = sanitizeStyle(rawValue);
    } else if (name === "class") {
      value = sanitizeClass(tag, rawValue);
    } else if (name === "color") {
      value = isSafeColor(rawValue) ? rawValue.trim() : "";
    } else if (name === "width" || name === "height") {
      const raw = rawValue.trim();
      if (/^\d+(?:\.\d+)?%$/.test(raw)) {
        value = raw;
      } else if (/^\d+(?:\.\d+)?$/.test(raw)) {
        value = String(Math.max(0, Math.round(Number(raw))));
      } else {
        value = "";
      }
    } else if (name === "colspan" || name === "rowspan") {
      value = /^\d{1,3}$/.test(rawValue.trim()) ? rawValue.trim() : "";
    } else if (name === "align") {
      value = /^(?:left|center|right|justify)$/i.test(rawValue.trim())
        ? rawValue.trim().toLowerCase()
        : "";
    } else if (name === "title" || name === "alt") {
      value = rawValue.trim();
    }

    if (!value) continue;
    seen.add(name);
    attrs.push(`${name}="${escapeAttr(value)}"`);
  }
  // 语雀图床会按 Referer 防盗链拒绝外站引用；不发送 Referer 即可正常显示
  if (tag === "img" && /^https?:\/\//i.test(imgSrc)) {
    attrs.push('referrerpolicy="no-referrer"');
  }
  return `<${tag}${attrs.length ? ` ${attrs.join(" ")}` : ""}>`;
}

/** 过滤一段原始 HTML 片段；非法标签会被转义为普通文本。 */
export function sanitizeHtml(input: string): string {
  const text = String(input ?? "");
  let out = "";
  let index = 0;

  while (index < text.length) {
    const lt = text.indexOf("<", index);
    if (lt === -1) {
      out += text.slice(index);
      break;
    }
    if (lt > index) out += text.slice(index, lt);

    if (text.startsWith("<!--", lt)) {
      const end = text.indexOf("-->", lt + 4);
      index = end === -1 ? text.length : end + 3;
      continue;
    }
    if (text.startsWith("<![CDATA[", lt)) {
      const end = text.indexOf("]]>", lt);
      index = end === -1 ? text.length : end + 3;
      continue;
    }
    if (text.startsWith("<!", lt) || text.startsWith("<?", lt)) {
      const end = findTagEnd(text, lt + 2);
      if (end === -1) {
        out += escapeText(text.slice(lt));
        break;
      }
      index = end + 1;
      continue;
    }

    const end = findTagEnd(text, lt + 1);
    if (end === -1) {
      out += escapeText(text.slice(lt));
      break;
    }
    const rawTag = text.slice(lt, end + 1);
    const inner = text.slice(lt + 1, end);
    out += sanitizeTag(rawTag, inner);
    index = end + 1;
  }

  return out;
}
