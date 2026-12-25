/**
 * 教程文章页使用的轻量代码高亮（不引入 highlight.js / shiki 等额外依赖）。
 *
 * - 纯服务端字符串处理，所有输入都会先做 HTML 转义；
 * - 支持常见语言的关键字 / 字符串 / 注释 / 数字 / 函数名；
 * - 超长代码块跳过着色，避免在小内存 / 小带宽环境里浪费 CPU。
 */

const MAX_HIGHLIGHT_LENGTH = 60_000;

export function escapeCode(value: unknown): string {
  return String(value ?? "").replace(/[&<>"']/g, (char) => {
    switch (char) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      case "'":
        return "&#39;";
      default:
        return char;
    }
  });
}

const ALIASES: Record<string, string> = {
  javascript: "js",
  jsx: "js",
  mjs: "js",
  cjs: "js",
  typescript: "ts",
  tsx: "ts",
  py: "python",
  bash: "sh",
  shell: "sh",
  zsh: "sh",
  console: "sh",
  jsonc: "json",
  json5: "json",
  html: "html",
  xml: "html",
  svg: "html",
  vue: "html",
  css: "css",
  scss: "css",
  less: "css",
  yml: "yaml",
  sql: "sql",
  md: "md",
  markdown: "md",
  text: "text",
  plaintext: "text",
  txt: "text",
};

const KEYWORDS: Record<string, string[]> = {
  js: [
    "const", "let", "var", "function", "return", "if", "else", "for", "while",
    "do", "switch", "case", "break", "continue", "new", "class", "extends",
    "super", "this", "throw", "try", "catch", "finally", "typeof", "instanceof",
    "in", "of", "async", "await", "import", "export", "default", "from", "yield",
    "delete", "void", "static", "get", "set", "with", "debugger",
  ],
  ts: [
    "const", "let", "var", "function", "return", "if", "else", "for", "while",
    "do", "switch", "case", "break", "continue", "new", "class", "extends",
    "super", "this", "throw", "try", "catch", "finally", "typeof", "instanceof",
    "in", "of", "async", "await", "import", "export", "default", "from", "yield",
    "delete", "void", "static", "get", "set", "with", "interface", "type",
    "enum", "implements", "public", "private", "protected", "readonly",
    "declare", "abstract", "namespace", "as", "is", "keyof", "infer", "never",
    "unknown", "any", "number", "string", "boolean", "object", "bigint", "symbol",
    "satisfies", "override",
  ],
  python: [
    "def", "class", "return", "if", "elif", "else", "for", "while", "in", "not",
    "and", "or", "is", "import", "from", "as", "with", "try", "except", "finally",
    "raise", "lambda", "yield", "pass", "break", "continue", "global", "nonlocal",
    "assert", "del", "async", "await", "match", "case",
  ],
  sh: [
    "if", "then", "else", "elif", "fi", "for", "do", "done", "while", "until",
    "case", "esac", "function", "in", "export", "local", "readonly", "return",
    "exit", "echo", "cd", "source", "alias", "sudo", "set", "unset", "shift",
    "trap",
  ],
  sql: [
    "select", "from", "where", "insert", "into", "values", "update", "set",
    "delete", "create", "table", "alter", "drop", "index", "join", "left",
    "right", "inner", "outer", "on", "group", "by", "order", "having", "limit",
    "offset", "as", "distinct", "union", "all", "and", "or", "not", "null", "is",
    "in", "like", "between", "case", "when", "then", "else", "end",
  ],
  css: [],
  json: [],
  yaml: [],
};

const LITERALS = [
  "true", "false", "null", "undefined", "None", "True", "False", "NaN", "Infinity",
];

const COMMENT_STYLES: Record<string, Array<{ pattern: string; }>> = {
  js: [{ pattern: "\\/\\*[\\s\\S]*?\\*\\/" }, { pattern: "\\/\\/[^\\n]*" }],
  ts: [{ pattern: "\\/\\*[\\s\\S]*?\\*\\/" }, { pattern: "\\/\\/[^\\n]*" }],
  python: [{ pattern: "#[^\\n]*" }],
  sh: [{ pattern: "#[^\\n]*" }],
  sql: [{ pattern: "--[^\\n]*" }, { pattern: "\\/\\*[\\s\\S]*?\\*\\/" }],
  css: [{ pattern: "\\/\\*[\\s\\S]*?\\*\\/" }],
  yaml: [{ pattern: "#[^\\n]*" }],
  json: [],
  html: [],
  md: [],
  text: [],
};

const STRING_PATTERN =
  "`(?:\\\\[\\s\\S]|[^`\\\\])*`|\"(?:\\\\.|[^\"\\\\\\n])*\"|'(?:\\\\.|[^'\\\\\\n])*'";
const NUMBER_PATTERN = "\\b(?:0x[\\da-fA-F]+|\\d+(?:\\.\\d+)?(?:[eE][+-]?\\d+)?)\\b";
const FUNCTION_PATTERN = "\\b[A-Za-z_$][\\w$]*(?=\\s*\\()";
const PROPERTY_PATTERN = "\\b[-a-zA-Z_][\\w-]*(?=\\s*:)";

interface CompiledLanguage {
  regex: RegExp | null;
  classes: string[];
}

const compiledCache = new Map<string, CompiledLanguage>();

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function compileLanguage(lang: string): CompiledLanguage {
  if (compiledCache.has(lang)) return compiledCache.get(lang)!;

  const classes: string[] = [];
  const parts: string[] = [];
  const push = (cls: string, pattern: string) => {
    classes.push(cls);
    parts.push(`(${pattern})`);
  };

  const comments = COMMENT_STYLES[lang] ?? [];
  for (const comment of comments) push("comment", comment.pattern);

  push("string", STRING_PATTERN);

  const keywords = KEYWORDS[lang] ?? [];
  if (keywords.length > 0) {
    push(
      "keyword",
      `\\b(?:${keywords.map((word) => escapeRegex(word)).join("|")})\\b`,
    );
  }
  if (lang === "python" || lang === "json" || lang === "yaml" || lang === "js" || lang === "ts" || lang === "sh") {
    push(
      "literal",
      `\\b(?:${LITERALS.map((word) => escapeRegex(word)).join("|")})\\b`,
    );
  }
  if (lang === "css" || lang === "yaml") {
    push("attr", PROPERTY_PATTERN);
  }
  push("number", NUMBER_PATTERN);
  if (lang === "js" || lang === "ts" || lang === "python" || lang === "sql") {
    push("function", FUNCTION_PATTERN);
  }

  const regex = parts.length
    ? new RegExp(parts.join("|"), "gi")
    : null;
  const compiled = { regex, classes };
  compiledCache.set(lang, compiled);
  return compiled;
}

function highlightHtml(code: string): string {
  const regex =
    /<!--[\s\S]*?-->|<!DOCTYPE[^>]*>|<\/?[A-Za-z][\w:-]*(?:[^>"']|"[^"]*"|'[^']*')*\/?>|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/gi;
  let out = "";
  let last = 0;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(code)) !== null) {
    if (match.index > last) out += escapeCode(code.slice(last, match.index));
    const text = match[0];
    if (text.startsWith("<!--") || text.startsWith("<!DOCTYPE")) {
      out += `<span class="hl-comment">${escapeCode(text)}</span>`;
    } else if (text.startsWith("<")) {
      const tagMatch = /^<\/?[A-Za-z][\w:-]*/.exec(text);
      const tag = tagMatch ? tagMatch[0] : "";
      const rest = text.slice(tag.length);
      let restHtml = "";
      const attrRe = /"[^"]*"|'[^']*'|[^"']+/g;
      let attrMatch: RegExpExecArray | null;
      while ((attrMatch = attrRe.exec(rest)) !== null) {
        const piece = attrMatch[0];
        if (piece.startsWith('"') || piece.startsWith("'")) {
          restHtml += `<span class="hl-string">${escapeCode(piece)}</span>`;
        } else {
          restHtml += escapeCode(piece);
        }
      }
      out += `<span class="hl-tag">${escapeCode(tag)}</span>${restHtml}`;
    } else {
      out += `<span class="hl-string">${escapeCode(text)}</span>`;
    }
    last = regex.lastIndex;
  }
  if (last < code.length) out += escapeCode(code.slice(last));
  return out;
}

/** 对代码做轻量语法高亮，返回可直接插入 HTML 的安全片段 */
export function highlightCode(codeInput: string, langInput: string): string {
  const raw = String(codeInput ?? "");
  const langKey = String(langInput ?? "").toLowerCase();
  const lang = ALIASES[langKey] ?? langKey;
  if (!lang || lang === "text" || lang === "md" || raw.length > MAX_HIGHLIGHT_LENGTH) {
    return escapeCode(raw);
  }
  if (lang === "html") return highlightHtml(raw);

  const compiled = compileLanguage(lang);
  if (!compiled.regex) return escapeCode(raw);

  const regex = new RegExp(compiled.regex.source, compiled.regex.flags);
  let out = "";
  let last = 0;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(raw)) !== null) {
    if (match.index > last) out += escapeCode(raw.slice(last, match.index));
    let cls = "function";
    for (let i = 0; i < compiled.classes.length; i++) {
      if (match[i + 1] !== undefined && match[i + 1] !== "") {
        cls = compiled.classes[i];
        break;
      }
    }
    out += `<span class="hl-${cls}">${escapeCode(match[0])}</span>`;
    last = regex.lastIndex;
    if (match[0].length === 0) regex.lastIndex++;
  }
  if (last < raw.length) out += escapeCode(raw.slice(last));
  return out;
}
