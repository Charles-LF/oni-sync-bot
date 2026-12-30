import { promises as fs } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { basename, dirname, join, resolve, sep } from "node:path";
import type { Context } from "koishi";
import { logger } from "../../utils/tools";
import {
  appendDocToToc,
  countTocDocs,
  filterPublicToc,
  flattenTocDocs,
  generateTocNodeId,
  isValidLibraryId,
  MAX_LIBRARIES_PER_USER,
  normalizeLibraryDescription,
  normalizeLibraryName,
  removeDocFromToc,
  sanitizeToc,
  tocHasDoc,
  type KnowledgeBase,
  type LibraryTocNode,
} from "./libraries";

/**
 * 教程文件存储（无数据库）：
 *
 *   data/tutorials/
 *     .auth.json
 *     .history/<articleId>/<timestamp>.md
 *     <authorDir>/                 # 作者目录（按昵称安全化，冲突时拼 userId hash）
 *       .author.json               # { userId, authorName }
 *       <articleId>/               # 系统生成的短 id（7 位小写字母数字）
 *         index.md                 # frontmatter + 正文
 *         assets/                  # 本文上传的图片
 *
 * 约定：
 * - articleId 仅允许 `[a-z0-9-]`，所有路径都会再做前缀校验，杜绝路径穿越；
 * - 写入一律「临时文件 + rename」原子替换；
 * - 同一 articleId 的写入用内存 Promise 队列串行化；
 * - 旧版扁平 `data/tutorials/<slug>.md` 首次读取时自动迁移进作者目录，旧 URL 继续可用；
 * - 图片只接受 png/jpg/jpeg/gif/webp/avif，单图大小有上限，SVG 一律拒绝。
 */

export const DEFAULT_MAX_FILE_SIZE = 2 * 1024 * 1024;
export const HARD_MAX_FILE_SIZE = 2 * 1024 * 1024;
export const DEFAULT_MAX_IMAGE_SIZE = 2 * 1024 * 1024;
export const HARD_MAX_IMAGE_SIZE = 50 * 1024 * 1024;
export const HISTORY_KEEP = 5;
export const MAX_SLUG_LENGTH = 64;
export const MAX_TITLE_LENGTH = 200;
export const DEFAULT_TITLE = "未命名教程";
export const TRASH_RETENTION_DAYS = 5;
export const TRASH_RETENTION_MS =
  TRASH_RETENTION_DAYS * 24 * 60 * 60 * 1000;
export const TRASH_CLEANUP_INTERVAL_MS = 60 * 60 * 1000;
export const MAX_TAGS = 20;
export const MAX_TAG_LENGTH = 40;
export const MAX_SOURCE_URL_LENGTH = 2000;
export const MAX_MODERATION_REASON_LENGTH = 500;
export const MAX_COMMENT_LENGTH = 2000;
export const MAX_COMMENTS_PER_ARTICLE = 1000;
export const MAX_MESSAGES_PER_USER = 300;
export const MAX_MESSAGE_TITLE_LENGTH = 100;
export const MAX_MESSAGE_CONTENT_LENGTH = 2000;
export const ARTICLE_ID_LENGTH = 7;

/** slug（文章 id）只允许小写字母、数字与连字符 */
const SLUG_RE = /^[a-z0-9-]+$/;
const ASSET_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/;
const AVATAR_KEY_RE = /^[a-f0-9]{16,64}$/;
const AVATAR_FILE_RE = /^([a-f0-9]{16,64})\.(png|jpg|jpeg|gif|webp|avif)$/i;
const ID_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";

export const IMAGE_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
};

const IMAGE_EXT_BY_MIME: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/avif": "avif",
};

export type TutorialErrorCode =
  | "invalid-slug"
  | "invalid-input"
  | "not-found"
  | "forbidden"
  | "too-large"
  | "banned";

export class TutorialError extends Error {
  constructor(
    public readonly code: TutorialErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "TutorialError";
  }
}

export type TutorialOrigin = "original" | "reprint";

export interface TakedownInfo {
  reason: string;
  by: string;
  at: string;
  acknowledgedAt: string;
}

export interface BanRecord {
  userId: string;
  displayName: string;
  reason: string;
  bannedBy: string;
  bannedAt: string;
}

export interface ArticleComment {
  id: string;
  parentId: string | null;
  author: string;
  authorName: string;
  content: string;
  createdAt: string;
}

export type SiteMessageType =
  | "comment"
  | "reply"
  | "ban"
  | "unban"
  | "takedown"
  | "system";

export interface SiteMessage {
  id: string;
  userId: string;
  type: SiteMessageType;
  title: string;
  content: string;
  link: string;
  createdAt: string;
  readAt: string;
}

export interface SiteMessageInput {
  type?: SiteMessageType;
  title: string;
  content: string;
  link?: string;
}

export interface TutorialMeta {
  slug: string;
  title: string;
  author: string;
  authorName: string;
  tags: string[];
  published: boolean;
  origin: TutorialOrigin;
  source: string;
  library: string;
  takedown: TakedownInfo | null;
  created: string;
  updated: string;
}

export interface Tutorial extends TutorialMeta {
  body: string;
}

export interface TutorialPublishOptions {
  origin?: unknown;
  source?: unknown;
  agreement?: unknown;
  /** 路由层发布时必须显式提交原创勾选或转载来源 */
  requireDeclaration?: boolean;
}

export interface TutorialSaveInput {
  slug: string;
  author: string;
  authorName?: string;
  title?: string;
  tags?: unknown;
  body?: string;
  origin?: unknown;
  source?: unknown;
}

export interface TutorialCreateInput {
  author: string;
  authorName?: string;
  title?: string;
  tags?: unknown;
  body?: string;
  library?: unknown;
  parentId?: unknown;
  origin?: unknown;
  source?: unknown;
}

export interface LibraryWithStats extends KnowledgeBase {
  docCount: number;
}

export interface AdminUserSummary {
  userId: string;
  displayName: string;
  articleCount: number;
  publishedCount: number;
  isAdmin: boolean;
  banned: BanRecord | null;
}

export interface UploadedImageInput {
  tempPath: string;
  originalName?: string;
  mime?: string;
  size?: number;
}

export interface StoredAsset {
  filename: string;
  url: string;
}

export interface AssetFileInfo {
  path: string;
  contentType: string;
  size: number;
}

export interface TrashEntry {
  slug: string;
  title: string;
  author: string;
  authorName: string;
  deletedAt: number;
  expiresAt: number;
  remainingMs: number;
}

interface TrashMeta {
  slug: string;
  title: string;
  author: string;
  authorName: string;
  deletedAt: number;
  expiresAt: number;
  authorDir: string;
}

interface ArticleLocation {
  slug: string;
  authorDir: string | null;
  articleDir: string;
  file: string;
  legacy: boolean;
}

interface LibraryLocation {
  id: string;
  file: string;
}

export interface AuthorAvatar {
  key: string;
  ext: string;
  updatedAt: number;
}

export interface AuthorProfile {
  userId: string;
  authorName: string;
  avatar?: AuthorAvatar;
}

/** 作者头像公开地址；未设置头像返回空串（前端回退到首字头像） */
export function buildAvatarUrl(
  profile: AuthorProfile | null | undefined,
): string {
  const avatar = profile?.avatar;
  return avatar ? `/tutorial/avatar/${avatar.key}.${avatar.ext}` : "";
}

export function isValidSlug(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_SLUG_LENGTH &&
    SLUG_RE.test(value)
  );
}

export function assertSlug(value: unknown): string {
  if (!isValidSlug(value)) {
    throw new TutorialError(
      "invalid-slug",
      `无效的文章标识：仅允许小写字母、数字和连字符（1-${MAX_SLUG_LENGTH} 位）`,
    );
  }
  return value;
}

export function isValidAssetName(value: unknown): value is string {
  return (
    typeof value === "string" &&
    ASSET_NAME_RE.test(value) &&
    !value.includes("..") &&
    Boolean(IMAGE_TYPES[value.slice(value.lastIndexOf(".") + 1).toLowerCase()])
  );
}

function normalizeTitle(value: unknown, fallback: string): string {
  const text =
    typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
  const title = text || fallback || DEFAULT_TITLE;
  return title.length > MAX_TITLE_LENGTH
    ? title.slice(0, MAX_TITLE_LENGTH)
    : title;
}

/** 转载来源必须是 http:// 或 https:// 开头的合法网址 */
export function isValidSourceUrl(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const text = value.trim();
  if (!text || text.length > MAX_SOURCE_URL_LENGTH) return false;
  if (!/^https?:\/\//i.test(text)) return false;
  try {
    const url = new URL(text);
    return (
      (url.protocol === "http:" || url.protocol === "https:") &&
      Boolean(url.hostname)
    );
  } catch {
    return false;
  }
}

function normalizeOrigin(value: unknown): TutorialOrigin {
  return value === "reprint" ? "reprint" : "original";
}

function normalizeSource(value: unknown): string {
  return typeof value === "string"
    ? value.trim().slice(0, MAX_SOURCE_URL_LENGTH)
    : "";
}

function parseDeclaration(
  originInput: unknown,
  sourceInput: unknown,
): { origin: TutorialOrigin; source: string } {
  let origin: TutorialOrigin;
  if (originInput === undefined || originInput === null || originInput === "") {
    origin = "original";
  } else if (originInput === "original" || originInput === "reprint") {
    origin = originInput;
  } else {
    throw new TutorialError("invalid-input", "文章声明只能是原创或转载");
  }
  if (origin === "original") return { origin, source: "" };
  if (!isValidSourceUrl(sourceInput)) {
    throw new TutorialError(
      "invalid-input",
      "转载来源地址必须以 http:// 或 https:// 开头",
    );
  }
  return { origin, source: normalizeSource(sourceInput) };
}

function basePublishBlockReason(
  tutorial: Pick<Tutorial, "title" | "body">,
): string {
  const title = String(tutorial.title ?? "").trim();
  if (!title || title === DEFAULT_TITLE) {
    return "请先修改默认标题「未命名教程」再发布";
  }
  if (!String(tutorial.body ?? "").trim()) {
    return "正文还是空的，请先写点内容再发布";
  }
  return "";
}

/** 是否满足发布条件：标题/正文有效，转载文章还需填写合法的来源地址 */
export function isPublishable(
  tutorial: Pick<Tutorial, "title" | "body"> &
    Partial<Pick<Tutorial, "origin" | "source">>,
): boolean {
  return publishBlockReason(tutorial) === "";
}

/** 给发布动作返回更具体的原因；可发布时返回空串 */
export function publishBlockReason(
  tutorial: Pick<Tutorial, "title" | "body"> &
    Partial<Pick<Tutorial, "origin" | "source">>,
): string {
  const base = basePublishBlockReason(tutorial);
  if (base) return base;
  if (
    tutorial.origin === "reprint" &&
    !isValidSourceUrl(tutorial.source)
  ) {
    return "转载文章需要填写以 http:// 或 https:// 开头的来源地址";
  }
  return "";
}

function normalizeAuthorName(value: unknown, fallback: string): string {
  const text =
    typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
  const name = text || String(fallback ?? "").trim();
  return name.length > 40 ? name.slice(0, 40) : name;
}

function requireAuthor(value: unknown): string {
  const author = String(value ?? "").trim();
  if (!author) throw new TutorialError("invalid-input", "缺少作者信息");
  return author;
}

export function normalizeTags(raw: unknown): string[] {
  let values: unknown[];
  if (Array.isArray(raw)) {
    values = raw;
  } else if (typeof raw === "string") {
    values = raw.split(/[,，\n]/);
  } else {
    values = [];
  }

  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    if (typeof value !== "string" && typeof value !== "number") continue;
    const tag = String(value).replace(/\s+/g, " ").trim();
    if (!tag) continue;
    if (tag.length > MAX_TAG_LENGTH) continue;
    if (seen.has(tag)) continue;
    seen.add(tag);
    result.push(tag);
    if (result.length >= MAX_TAGS) break;
  }
  return result;
}

/** YAML 双引号标量：直接借 JSON.stringify 保证转义合法 */
function yamlScalar(value: unknown): string {
  return JSON.stringify(String(value ?? ""));
}

function parseScalar(raw: string): string {
  const value = raw.trim();
  if (!value) return "";
  if (value.startsWith('"') && value.endsWith('"')) {
    try {
      return String(JSON.parse(value));
    } catch {
      return value.slice(1, -1);
    }
  }
  if (value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1).replace(/''/g, "'");
  }
  return value;
}

function parseInlineList(raw: string): string[] {
  const text = raw.trim().replace(/^\[/, "").replace(/\]$/, "");
  if (!text.trim()) return [];
  const items: string[] = [];
  let current = "";
  let quote: string | null = null;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      current += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\" && quote === '"') {
        escaped = true;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === ",") {
      items.push(parseScalar(current));
      current = "";
      continue;
    }
    current += ch;
  }
  if (current.trim()) items.push(parseScalar(current));
  return items.map((item) => item.trim()).filter(Boolean);
}

function parseBoolean(raw: string): boolean {
  return /^(true|yes|on|1)$/i.test(parseScalar(raw).trim());
}

function validIso(value: string, fallback: string): string {
  const trimmed = value.trim();
  if (!trimmed) return fallback;
  const time = Date.parse(trimmed);
  if (Number.isNaN(time)) return fallback;
  return trimmed;
}

interface SplitResult {
  yaml: string;
  body: string;
}

function splitFrontmatter(raw: string): SplitResult | null {
  const text = raw.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const lines = text.split("\n");
  if (lines.length === 0 || lines[0].trim() !== "---") return null;

  let end = -1;
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i].trim();
    if (line === "---" || line === "...") {
      end = i;
      break;
    }
  }
  if (end === -1) return null;

  const yaml = lines.slice(1, end).join("\n");
  const tail = lines.slice(end + 1).join("\n");
  return { yaml, body: tail.startsWith("\n") ? tail.slice(1) : tail };
}

/**
 * 解析 Markdown 文件为教程。
 *
 * 固定字段：title、author、tags、published、origin、source、library、created、updated、slug，
 * 以及可选的 authorName（展示用昵称）；缺省 slug 时用文件名。
 * origin 为 original（原创）或 reprint（转载），转载时 source 为来源地址；
 * library 为所属知识库 id；管理员下架时写入 takedown* 字段。
 */
export function parseTutorial(
  raw: string,
  fileSlug: string,
  fallbackTime = new Date().toISOString(),
): Tutorial {
  const split = splitFrontmatter(raw);
  const fields: Record<string, string> = {};
  let tags: string[] = [];

  if (split) {
    let currentArrayKey = "";
    for (const line of split.yaml.split("\n")) {
      if (!line.trim() || line.trim().startsWith("#")) continue;

      const listMatch = /^\s*-\s*(.*)$/.exec(line);
      if (currentArrayKey === "tags" && listMatch) {
        const value = parseScalar(listMatch[1]);
        if (value) tags.push(value);
        continue;
      }

      const keyMatch = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
      if (!keyMatch) continue;

      const key = keyMatch[1].toLowerCase();
      const value = keyMatch[2].trim();
      currentArrayKey = "";

      if (key === "tags") {
        if (value.startsWith("[") && value.endsWith("]")) {
          tags = parseInlineList(value);
        } else if (value) {
          tags = value
            .split(/[,，]/)
            .map((item) => parseScalar(item))
            .filter(Boolean);
        } else {
          currentArrayKey = "tags";
        }
        continue;
      }

      fields[key] = parseScalar(value);
    }
  }

  const body = split
    ? split.body
    : raw.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const frontmatterSlug = fields.slug?.trim();
  const slug = isValidSlug(frontmatterSlug) ? frontmatterSlug : fileSlug;
  const created = validIso(fields.created ?? "", fallbackTime);
  const updated = validIso(fields.updated ?? "", created);
  const author = String(fields.author ?? "").trim();
  const origin = normalizeOrigin(fields.origin);
  const source = origin === "reprint" ? normalizeSource(fields.source) : "";
  const rawLibrary = String(fields.library ?? "").trim();
  const library = isValidSlug(rawLibrary) ? rawLibrary : "";
  const takedownReason = String(fields.takedownreason ?? "").trim();
  const takedownAt = String(fields.takedownat ?? "").trim();
  const takedown =
    takedownReason || takedownAt
      ? {
          reason: takedownReason.slice(0, MAX_MODERATION_REASON_LENGTH),
          by: String(fields.takedownby ?? "").trim(),
          at: takedownAt,
          acknowledgedAt: String(fields.takedownackat ?? "").trim(),
        }
      : null;

  return {
    slug,
    title: normalizeTitle(fields.title, slug),
    author,
    authorName: normalizeAuthorName(fields.authorname, author),
    tags: normalizeTags(tags),
    published: parseBoolean(fields.published ?? ""),
    origin,
    source,
    library,
    takedown,
    created,
    updated,
    body,
  };
}

export function serializeTutorial(tutorial: Tutorial): string {
  const lines = [
    "---",
    `title: ${yamlScalar(tutorial.title)}`,
    `author: ${yamlScalar(tutorial.author)}`,
  ];
  const authorName = normalizeAuthorName(tutorial.authorName, "");
  if (authorName && authorName !== tutorial.author) {
    lines.push(`authorName: ${yamlScalar(authorName)}`);
  }
  if (tutorial.tags.length === 0) {
    lines.push("tags: []");
  } else {
    lines.push("tags:");
    for (const tag of tutorial.tags) {
      lines.push(`  - ${yamlScalar(tag)}`);
    }
  }
  lines.push(`published: ${tutorial.published ? "true" : "false"}`);
  const origin = normalizeOrigin(tutorial.origin);
  lines.push(`origin: ${origin}`);
  const source = origin === "reprint" ? normalizeSource(tutorial.source) : "";
  if (source) lines.push(`source: ${yamlScalar(source)}`);
  if (isValidSlug(tutorial.library)) {
    lines.push(`library: ${yamlScalar(tutorial.library)}`);
  }
  if (tutorial.takedown) {
    lines.push(
      `takedownReason: ${yamlScalar(
        String(tutorial.takedown.reason ?? "").slice(
          0,
          MAX_MODERATION_REASON_LENGTH,
        ),
      )}`,
    );
    lines.push(`takedownBy: ${yamlScalar(tutorial.takedown.by ?? "")}`);
    lines.push(`takedownAt: ${yamlScalar(tutorial.takedown.at ?? "")}`);
    if (tutorial.takedown.acknowledgedAt) {
      lines.push(
        `takedownAckAt: ${yamlScalar(tutorial.takedown.acknowledgedAt)}`,
      );
    }
  }
  lines.push(`created: ${yamlScalar(tutorial.created)}`);
  lines.push(`updated: ${yamlScalar(tutorial.updated)}`);
  lines.push(`slug: ${yamlScalar(tutorial.slug)}`);
  lines.push("---", "", tutorial.body ?? "");
  return lines.join("\n");
}

/** 从 Markdown 正文提取纯文本摘要（列表预览 / 模糊匹配用） */
export function extractSummary(markdown: string, maxLength = 200): string {
  const text = (markdown ?? "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/~~~[\s\S]*?~~~/g, " ")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/<[^>]+>/g, " ")
    .replace(/^\s{0,3}(?:#{1,6}|>|[-*+]|\d+\.)\s+/gm, " ")
    .replace(/[*_~|]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (maxLength > 0 && text.length > maxLength) {
    return text.slice(0, maxLength);
  }
  return text;
}

function sortByUpdatedDesc(a: Tutorial, b: Tutorial): number {
  const diff = (Date.parse(b.updated) || 0) - (Date.parse(a.updated) || 0);
  if (diff !== 0) return diff;
  return a.slug.localeCompare(b.slug);
}

export function toMeta(tutorial: Tutorial): TutorialMeta {
  const { body: _body, ...meta } = tutorial;
  return meta;
}

function shortHash(value: string): string {
  return createHash("sha1").update(String(value ?? "")).digest("hex").slice(0, 8);
}

function sanitizeAuthorDir(name: string, userId: string): string {
  let base = String(name || userId || "")
    .normalize("NFC")
    .trim();
  base = base
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, "-")
    .replace(/\s+/g, " ")
    .replace(/^[.\s]+|[.\s]+$/g, "");
  if (base.length > 40) base = base.slice(0, 40).trim();
  if (
    !base ||
    base === "." ||
    base === ".." ||
    /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(base)
  ) {
    base = `u-${shortHash(userId || "unknown")}`;
  }
  return base;
}

function generateArticleId(length = ARTICLE_ID_LENGTH): string {
  const bytes = randomBytes(length);
  let result = "";
  for (let i = 0; i < length; i++) {
    result += ID_ALPHABET[bytes[i] % ID_ALPHABET.length];
  }
  return result;
}

function detectImageExtension(originalName?: string, mime?: string): string {
  const name = String(originalName ?? "").trim();
  const extMatch = /\.([A-Za-z0-9]+)$/.exec(name);
  const rawExt = extMatch ? extMatch[1].toLowerCase() : "";
  const nameExt = IMAGE_TYPES[rawExt] ? (rawExt === "jpeg" ? "jpg" : rawExt) : "";
  const rawMime = String(mime ?? "").split(";")[0].trim().toLowerCase();
  const mimeExt = IMAGE_EXT_BY_MIME[rawMime] ?? "";
  if (!nameExt && !mimeExt) return "";
  if (rawMime && rawMime !== "application/octet-stream" && !mimeExt) {
    return "";
  }
  return mimeExt || nameExt;
}

function contentTypeForFilename(filename: string): string {
  const ext = filename.slice(filename.lastIndexOf(".") + 1).toLowerCase();
  return IMAGE_TYPES[ext] ?? "application/octet-stream";
}

/** 校验文件头签名，防止把 HTML/脚本改后缀伪装成图片 */
async function matchesImageSignature(
  filePath: string,
  ext: string,
): Promise<boolean> {
  let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
  try {
    handle = await fs.open(filePath, "r");
    const buffer = Buffer.alloc(32);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead < 4) return false;
    const bytes = buffer.subarray(0, bytesRead);
    const ascii = (start: number, end: number) =>
      bytes.subarray(start, end).toString("ascii");
    switch (ext) {
      case "png":
        return (
          bytes.length >= 8 &&
          bytes[0] === 0x89 &&
          bytes[1] === 0x50 &&
          bytes[2] === 0x4e &&
          bytes[3] === 0x47 &&
          bytes[4] === 0x0d &&
          bytes[5] === 0x0a &&
          bytes[6] === 0x1a &&
          bytes[7] === 0x0a
        );
      case "jpg":
        return (
          bytes.length >= 3 &&
          bytes[0] === 0xff &&
          bytes[1] === 0xd8 &&
          bytes[2] === 0xff
        );
      case "gif": {
        const head = ascii(0, 6);
        return head === "GIF87a" || head === "GIF89a";
      }
      case "webp":
        return (
          bytes.length >= 12 &&
          ascii(0, 4) === "RIFF" &&
          ascii(8, 12) === "WEBP"
        );
      case "avif":
        return bytes.length >= 12 && ascii(4, 8) === "ftyp";
      default:
        return false;
    }
  } catch {
    return false;
  } finally {
    if (handle) await handle.close().catch(() => undefined);
  }
}

function safeAssetBaseName(originalName?: string): string {
  const base = String(originalName ?? "")
    .replace(/\.[A-Za-z0-9]+$/, "")
    .replace(/[^A-Za-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32)
    .toLowerCase();
  return base || "image";
}

function sameTags(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((tag, index) => tag === b[index]);
}

export class TutorialStorage {
  readonly dir: string;
  private readonly maxFileSize: number;
  readonly maxImageBytes: number;
  private readonly queues = new Map<string, Promise<unknown>>();
  private revision = 0;
  private readyPromise?: Promise<void>;
  private locations?: { at: number; map: Map<string, ArticleLocation> };

  constructor(
    dir: string,
    maxFileSize = DEFAULT_MAX_FILE_SIZE,
    maxImageSize = DEFAULT_MAX_IMAGE_SIZE,
  ) {
    this.dir = resolve(dir);
    const configuredFile = Number(maxFileSize);
    this.maxFileSize =
      Number.isFinite(configuredFile) && configuredFile > 0
        ? Math.min(Math.floor(configuredFile), HARD_MAX_FILE_SIZE)
        : DEFAULT_MAX_FILE_SIZE;
    const configuredImage = Number(maxImageSize);
    this.maxImageBytes =
      Number.isFinite(configuredImage) && configuredImage > 0
        ? Math.min(Math.floor(configuredImage), HARD_MAX_IMAGE_SIZE)
        : DEFAULT_MAX_IMAGE_SIZE;
  }

  /** 每次写入自增，供查询/列表缓存判断是否需要重建 */
  get version(): number {
    return this.revision;
  }

  get maxBytes(): number {
    return this.maxFileSize;
  }

  private invalidateLocations(): void {
    this.locations = undefined;
  }

  private ensureReady(): Promise<void> {
    if (!this.readyPromise) {
      this.readyPromise = this.migrateLegacy()
        .catch((error) => {
          logger.warn(
            `[教程] 迁移旧版教程失败：${(error as Error).message}`,
          );
        })
        .then(() =>
          this.purgeExpiredTrashRaw().catch((error) => {
            logger.warn(
              `[教程] 清理回收站失败：${(error as Error).message}`,
            );
          }),
        )
        .then(() =>
          this.migrateArticlesToLibrariesRaw().catch((error) => {
            logger.warn(
              `[教程] 迁移知识库失败：${(error as Error).message}`,
            );
          }),
        )
        .then(() =>
          this.trimAllHistoryRaw().catch((error) => {
            logger.warn(
              `[教程] 清理多余历史版本失败：${(error as Error).message}`,
            );
          }),
        )
        .then(() => {
          this.invalidateLocations();
        });
    }
    return this.readyPromise;
  }

  /** 旧版扁平 `<slug>.md` 自动迁移到 `<authorDir>/<slug>/index.md` */
  private async migrateLegacy(): Promise<void> {
    try {
      await fs.mkdir(this.dir, { recursive: true });
    } catch {
      return;
    }
    let entries;
    try {
      entries = await fs.readdir(this.dir, { withFileTypes: true });
    } catch {
      return;
    }

    let migrated = 0;
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
      const slug = entry.name.slice(0, -3);
      if (!isValidSlug(slug)) continue;
      const source = join(this.dir, entry.name);
      try {
        const raw = await fs.readFile(source, "utf8");
        const parsed = parseTutorial(raw, slug);
        const author = parsed.author || "unknown";
        const authorDir = await this.resolveAuthorDirRaw(
          author,
          parsed.authorName || author,
        );
        const articleDir = join(this.dir, authorDir, slug);
        const target = join(articleDir, "index.md");
        await fs.mkdir(articleDir, { recursive: true });
        try {
          await fs.access(target);
          // 目标已存在（重复文件），保留旧文件不覆盖
          continue;
        } catch {
          // not exists
        }
        try {
          await fs.rename(source, target);
        } catch {
          await fs.copyFile(source, target);
          await fs.rm(source, { force: true });
        }
        migrated++;
      } catch (error) {
        logger.warn(
          `[教程] 迁移 ${entry.name} 失败：${(error as Error).message}`,
        );
      }
    }
    if (migrated > 0) {
      this.revision++;
      logger.info(`[教程] 已迁移 ${migrated} 篇旧版教程到作者目录`);
    }
  }

  // ------------------------------------------------------------ 知识库 / 目录树

  private librariesRoot(): string {
    return resolve(this.dir, ".libraries");
  }

  private libraryPath(id: string): string {
    if (!isValidLibraryId(id)) {
      throw new TutorialError("invalid-slug", "无效的知识库标识");
    }
    const root = this.librariesRoot();
    const target = resolve(root, `${id}.json`);
    if (dirname(target) !== root || !target.startsWith(root + sep)) {
      throw new TutorialError("invalid-slug", "非法的知识库路径");
    }
    return target;
  }

  private async readLibraryRaw(id: string): Promise<KnowledgeBase | null> {
    if (!isValidLibraryId(id)) return null;
    let raw = "";
    try {
      raw = await fs.readFile(this.libraryPath(id), "utf8");
    } catch {
      return null;
    }
    try {
      const data = JSON.parse(raw) as Record<string, unknown>;
      const owner = String(data.owner ?? "").trim();
      if (!owner) return null;
      const sanitized = sanitizeToc(data.toc ?? []);
      if (!sanitized.ok) {
        logger.warn(`[教程] 知识库 ${id} 的目录数据无效：${sanitized.error}`);
      }
      const now = new Date().toISOString();
      return {
        id,
        name: normalizeLibraryName(data.name) || "未命名知识库",
        description: normalizeLibraryDescription(data.description),
        owner,
        ownerName: normalizeAuthorName(data.ownerName, owner),
        isDefault: data.isDefault === true,
        createdAt:
          typeof data.createdAt === "string" && data.createdAt
            ? data.createdAt
            : now,
        updatedAt:
          typeof data.updatedAt === "string" && data.updatedAt
            ? data.updatedAt
            : now,
        toc: sanitized.ok ? sanitized.toc : [],
      };
    } catch (error) {
      logger.warn(
        `[教程] 读取知识库 ${id} 失败：${(error as Error).message}`,
      );
      return null;
    }
  }

  private async writeLibraryRaw(library: KnowledgeBase): Promise<void> {
    const file = this.libraryPath(library.id);
    await fs.mkdir(this.librariesRoot(), { recursive: true });
    await this.atomicWritePath(file, JSON.stringify(library, null, 2));
  }

  private async listLibrariesRaw(): Promise<KnowledgeBase[]> {
    const root = this.librariesRoot();
    let entries;
    try {
      entries = await fs.readdir(root, { withFileTypes: true });
    } catch {
      return [];
    }
    const libraries: KnowledgeBase[] = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      const id = entry.name.slice(0, -5);
      if (!isValidLibraryId(id)) continue;
      const library = await this.readLibraryRaw(id);
      if (library) libraries.push(library);
    }
    return libraries.sort(
      (a, b) =>
        (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0) ||
        a.name.localeCompare(b.name),
    );
  }

  private async generateUniqueLibraryIdRaw(): Promise<string> {
    for (let attempt = 0; attempt < 40; attempt++) {
      const id = generateArticleId();
      const exists = await fs
        .access(this.libraryPath(id))
        .then(() => true)
        .catch(() => false);
      if (!exists) return id;
    }
    throw new TutorialError("invalid-input", "无法生成唯一知识库 ID，请重试");
  }

  private async createDefaultLibraryRaw(
    owner: string,
    ownerName: string,
  ): Promise<KnowledgeBase> {
    const now = new Date().toISOString();
    const name = normalizeLibraryName(
      `${normalizeAuthorName(ownerName, owner) || owner}的知识库`,
    );
    const library: KnowledgeBase = {
      id: await this.generateUniqueLibraryIdRaw(),
      name: name || "我的知识库",
      description: "自动创建的知识库，用于整理你的教程",
      owner,
      ownerName: normalizeAuthorName(ownerName, owner),
      isDefault: true,
      createdAt: now,
      updatedAt: now,
      toc: [],
    };
    await this.writeLibraryRaw(library);
    return library;
  }

  /** 启动 / 首次访问时，把没有归属知识库的旧文章迁移到作者的默认知识库 */
  private async migrateArticlesToLibrariesRaw(): Promise<number> {
    const locations = await this.refreshLocations();
    if (locations.size === 0) return 0;

    const libraries = new Map<string, KnowledgeBase>();
    for (const lib of await this.listLibrariesRaw()) {
      libraries.set(lib.id, lib);
    }

    const tutorials: Tutorial[] = [];
    const locList = [...locations.values()];
    const BATCH = 8;
    for (let i = 0; i < locList.length; i += BATCH) {
      const batch = locList.slice(i, i + BATCH);
      const loaded = await Promise.all(
        batch.map(async (loc) => {
          try {
            const tutorial = await this.readLocation(loc);
            return tutorial ? { loc, tutorial } : null;
          } catch {
            return null;
          }
        }),
      );
      for (const item of loaded) {
        if (item) tutorials.push(item.tutorial);
      }
    }
    if (tutorials.length === 0) return 0;
    tutorials.sort(sortByUpdatedDesc);

    const changedLibraries = new Set<string>();
    let changedTutorials = 0;

    const ensureDefault = async (
      owner: string,
      ownerName: string,
    ): Promise<KnowledgeBase> => {
      for (const lib of libraries.values()) {
        if (lib.owner === owner && lib.isDefault) return lib;
      }
      const created = await this.createDefaultLibraryRaw(owner, ownerName);
      libraries.set(created.id, created);
      changedLibraries.add(created.id);
      return created;
    };

    for (const tutorial of tutorials) {
      const owner = tutorial.author || "unknown";
      const ownerName = tutorial.authorName || owner;
      let library =
        tutorial.library && libraries.has(tutorial.library)
          ? libraries.get(tutorial.library)!
          : null;
      if (library && library.owner && library.owner !== owner) {
        library = null;
      }
      if (!library) {
        library = await ensureDefault(owner, ownerName);
      }

      let tutorialChanged = false;
      if (tutorial.library !== library.id) {
        tutorial.library = library.id;
        tutorialChanged = true;
      }
      if (!tocHasDoc(library.toc, tutorial.slug)) {
        const nextToc = appendDocToToc(library.toc, tutorial.slug);
        if (nextToc) {
          library.toc = nextToc;
          library.updatedAt =
            Date.parse(library.updatedAt) >= Date.parse(tutorial.updated)
              ? library.updatedAt
              : tutorial.updated || new Date().toISOString();
          changedLibraries.add(library.id);
        }
      }
      if (tutorialChanged) {
        const loc = locations.get(tutorial.slug);
        if (loc) {
          await this.atomicWritePath(loc.file, serializeTutorial(tutorial));
          changedTutorials++;
        }
      }
    }

    for (const id of changedLibraries) {
      const library = libraries.get(id);
      if (library) await this.writeLibraryRaw(library);
    }
    if (changedTutorials > 0 || changedLibraries.size > 0) {
      this.revision++;
      logger.info(
        `[教程] 知识库迁移完成：归属 ${changedTutorials} 篇文章，整理 ${changedLibraries.size} 个知识库`,
      );
    }
    return changedTutorials;
  }

  async listLibraries(): Promise<KnowledgeBase[]> {
    await this.ensureReady();
    return this.listLibrariesRaw();
  }

  async listLibrariesWithStats(): Promise<LibraryWithStats[]> {
    const [libraries, tutorials] = await Promise.all([
      this.listLibraries(),
      this.scanAll(),
    ]);
    const counts = new Map<string, number>();
    for (const tutorial of tutorials) {
      if (!tutorial.library) continue;
      counts.set(tutorial.library, (counts.get(tutorial.library) ?? 0) + 1);
    }
    return libraries.map((library) => ({
      ...library,
      docCount: Math.max(
        counts.get(library.id) ?? 0,
        countTocDocs(library.toc),
      ),
    }));
  }

  async listLibrariesByOwner(owner: string): Promise<KnowledgeBase[]> {
    const userId = requireAuthor(owner);
    await this.ensureReady();
    const libraries = await this.listLibrariesRaw();
    return libraries.filter((library) => library.owner === userId);
  }

  async getLibrary(id: string): Promise<KnowledgeBase | null> {
    if (!isValidLibraryId(id)) return null;
    await this.ensureReady();
    return this.readLibraryRaw(id);
  }

  /** 用户的默认知识库；没有则自动创建 */
  async ensureDefaultLibrary(
    ownerInput: string,
    ownerName?: string,
  ): Promise<KnowledgeBase> {
    const owner = requireAuthor(ownerInput);
    await this.ensureReady();
    return this.enqueue(`default:${owner}`, async () => {
      const libraries = await this.listLibrariesRaw();
      const existing = libraries.find(
        (library) => library.owner === owner && library.isDefault,
      );
      if (existing) return existing;
      const created = await this.createDefaultLibraryRaw(
        owner,
        normalizeAuthorName(ownerName, owner),
      );
      this.revision++;
      return created;
    });
  }

  private async requireOwnedLibrary(
    idInput: unknown,
    owner: string,
  ): Promise<KnowledgeBase> {
    const id = typeof idInput === "string" ? idInput.trim() : "";
    if (!isValidLibraryId(id)) {
      throw new TutorialError("invalid-input", "无效的知识库标识");
    }
    const library = await this.readLibraryRaw(id);
    if (!library) throw new TutorialError("not-found", "知识库不存在");
    if (library.owner !== owner) {
      throw new TutorialError("forbidden", "无权修改他人的知识库");
    }
    return library;
  }

  async createLibrary(
    ownerInput: string,
    ownerName: string | undefined,
    input: { name?: unknown; description?: unknown },
  ): Promise<KnowledgeBase> {
    const owner = requireAuthor(ownerInput);
    const name = normalizeLibraryName(input.name);
    if (!name) {
      throw new TutorialError("invalid-input", "请输入知识库名称");
    }
    const description = normalizeLibraryDescription(input.description);
    await this.ensureReady();
    const owned = (await this.listLibrariesRaw()).filter(
      (library) => library.owner === owner,
    );
    if (owned.length >= MAX_LIBRARIES_PER_USER) {
      throw new TutorialError(
        "invalid-input",
        `每个用户最多创建 ${MAX_LIBRARIES_PER_USER} 个知识库`,
      );
    }
    const now = new Date().toISOString();
    const library: KnowledgeBase = {
      id: await this.generateUniqueLibraryIdRaw(),
      name,
      description,
      owner,
      ownerName: normalizeAuthorName(ownerName, owner),
      isDefault: false,
      createdAt: now,
      updatedAt: now,
      toc: [],
    };
    await this.writeLibraryRaw(library);
    this.revision++;
    return library;
  }

  async updateLibrary(
    idInput: string,
    ownerInput: string,
    input: { name?: unknown; description?: unknown },
  ): Promise<KnowledgeBase> {
    const owner = requireAuthor(ownerInput);
    await this.ensureReady();
    const library = await this.enqueue(`lib:${String(idInput ?? "")}`, async () => {
      const existing = await this.requireOwnedLibrary(idInput, owner);
      const hasName = input.name !== undefined;
      const name = hasName ? normalizeLibraryName(input.name) : existing.name;
      if (!name) {
        throw new TutorialError("invalid-input", "请输入知识库名称");
      }
      const description =
        input.description === undefined
          ? existing.description
          : normalizeLibraryDescription(input.description);
      if (name === existing.name && description === existing.description) {
        return existing;
      }
      const next: KnowledgeBase = {
        ...existing,
        name,
        description,
        updatedAt: new Date().toISOString(),
      };
      await this.writeLibraryRaw(next);
      this.revision++;
      return next;
    });
    return library;
  }

  async deleteLibrary(
    idInput: string,
    ownerInput: string,
  ): Promise<{ movedDocs: number }> {
    const owner = requireAuthor(ownerInput);
    await this.ensureReady();
    const id = typeof idInput === "string" ? idInput.trim() : "";
    const existing = await this.requireOwnedLibrary(id, owner);
    if (existing.isDefault) {
      throw new TutorialError("invalid-input", "默认知识库不能删除");
    }

    const all = await this.scanAll();
    const docs = all.filter((item) => item.library === existing.id);
    const defaultLib = await this.ensureDefaultLibrary(
      owner,
      existing.ownerName,
    );
    let defaultToc = defaultLib.toc;
    let defaultUpdated = defaultLib.updatedAt;
    for (const doc of docs) {
      if (doc.author !== owner) {
        throw new TutorialError(
          "invalid-input",
          `知识库中包含非本人文档《${doc.title}》，无法删除`,
        );
      }
      const nextTut: Tutorial = {
        ...doc,
        library: defaultLib.id,
        updated: new Date().toISOString(),
      };
      const loc = await this.locate(doc.slug);
      if (!loc) continue;
      await this.archiveVersion(doc.slug, await this.readRawFromPath(loc.file));
      await this.atomicWritePath(loc.file, serializeTutorial(nextTut));
      const nextToc = appendDocToToc(defaultToc, doc.slug);
      if (nextToc) defaultToc = nextToc;
      defaultUpdated = nextTut.updated;
    }
    await this.writeLibraryRaw({
      ...defaultLib,
      toc: defaultToc,
      updatedAt: defaultUpdated,
    });
    await fs.rm(this.libraryPath(existing.id), { force: true });
    this.invalidateLocations();
    this.revision++;
    return { movedDocs: docs.length };
  }

  async saveLibraryToc(
    idInput: string,
    ownerInput: string,
    rawToc: unknown,
  ): Promise<KnowledgeBase> {
    const owner = requireAuthor(ownerInput);
    await this.ensureReady();
    const id = typeof idInput === "string" ? idInput.trim() : "";
    const sanitized = sanitizeToc(rawToc);
    if (!sanitized.ok) {
      throw new TutorialError("invalid-input", sanitized.error);
    }
    return this.enqueue(`lib:${id}`, async () => {
      const existing = await this.requireOwnedLibrary(id, owner);
      const tocSlugs = flattenTocDocs(sanitized.toc).map((node) => node.slug);
      const ownedDocs = (await this.scanAll()).filter(
        (tutorial) =>
          tutorial.library === existing.id && tutorial.author === owner,
      );
      const ownedSlugs = new Set(ownedDocs.map((doc) => doc.slug));
      for (const slug of tocSlugs) {
        const loc = await this.locate(slug);
        if (!loc) {
          throw new TutorialError(
            "invalid-input",
            `目录中的文档不存在：${slug}`,
          );
        }
        const tutorial = await this.readLocation(loc);
        if (!tutorial) {
          throw new TutorialError(
            "invalid-input",
            `目录中的文档不存在：${slug}`,
          );
        }
        if (tutorial.author !== owner) {
          throw new TutorialError("forbidden", "目录中包含他人的文档");
        }
        if (tutorial.library !== existing.id) {
          throw new TutorialError(
            "invalid-input",
            `文档《${tutorial.title}》不属于当前知识库`,
          );
        }
      }
      const missing = [...ownedSlugs].filter(
        (slug) => !tocSlugs.includes(slug),
      );
      if (missing.length > 0) {
        throw new TutorialError(
          "invalid-input",
          "目录必须包含知识库中的全部文档，不能遗漏",
        );
      }
      const next: KnowledgeBase = {
        ...existing,
        toc: sanitized.toc,
        updatedAt: new Date().toISOString(),
      };
      await this.writeLibraryRaw(next);
      this.revision++;
      return next;
    });
  }

  private async addDocToLibraryTocRaw(
    libraryId: string,
    slug: string,
    parentId?: string,
  ): Promise<KnowledgeBase | null> {
    if (!isValidLibraryId(libraryId)) return null;
    return this.enqueue(`lib:${libraryId}`, async () => {
      const library = await this.readLibraryRaw(libraryId);
      if (!library) return null;
      if (tocHasDoc(library.toc, slug)) return library;
      const nextToc = appendDocToToc(library.toc, slug, parentId);
      if (!nextToc) return null;
      const next: KnowledgeBase = {
        ...library,
        toc: nextToc,
        updatedAt: new Date().toISOString(),
      };
      await this.writeLibraryRaw(next);
      this.revision++;
      return next;
    });
  }

  private async removeDocFromLibraryTocRaw(
    libraryId: string,
    slug: string,
  ): Promise<void> {
    if (!isValidLibraryId(libraryId)) return;
    await this.enqueue(`lib:${libraryId}`, async () => {
      const library = await this.readLibraryRaw(libraryId);
      if (!library || !tocHasDoc(library.toc, slug)) return;
      const next: KnowledgeBase = {
        ...library,
        toc: removeDocFromToc(library.toc, slug),
        updatedAt: new Date().toISOString(),
      };
      await this.writeLibraryRaw(next);
      this.revision++;
    });
  }

  async moveTutorialToLibrary(
    slugInput: string,
    authorInput: string,
    targetLibraryIdInput: unknown,
    parentIdInput?: unknown,
  ): Promise<Tutorial> {
    const slug = assertSlug(slugInput);
    const owner = requireAuthor(authorInput);
    const targetId =
      typeof targetLibraryIdInput === "string"
        ? targetLibraryIdInput.trim()
        : "";
    if (!isValidLibraryId(targetId)) {
      throw new TutorialError("invalid-input", "无效的目标知识库");
    }
    const parentId =
      typeof parentIdInput === "string" ? parentIdInput.trim() : "";
    await this.ensureReady();
    return this.enqueue(slug, async () => {
      await this.ensureReady();
      const loc = await this.locate(slug);
      if (!loc) throw new TutorialError("not-found", "教程不存在");
      const tutorial = await this.readLocation(loc);
      if (!tutorial) throw new TutorialError("not-found", "教程不存在");
      if (tutorial.author !== owner) {
        throw new TutorialError("forbidden", "无权修改他人的教程");
      }
      const target = await this.requireOwnedLibrary(targetId, owner);
      const oldLibraryId = tutorial.library;
      const baseToc =
        oldLibraryId === target.id
          ? removeDocFromToc(target.toc, slug)
          : target.toc;
      const nextTargetToc = appendDocToToc(
        baseToc,
        slug,
        parentId || undefined,
      );
      if (!nextTargetToc) {
        throw new TutorialError("invalid-input", "目标分组不存在");
      }
      const now = new Date().toISOString();
      await this.enqueue(`lib:${target.id}`, async () => {
        const latest = (await this.readLibraryRaw(target.id)) ?? target;
        const latestBase =
          oldLibraryId === target.id
            ? removeDocFromToc(latest.toc, slug)
            : latest.toc;
        const finalToc = appendDocToToc(
          latestBase,
          slug,
          parentId || undefined,
        );
        if (!finalToc) {
          throw new TutorialError("invalid-input", "目标分组不存在");
        }
        await this.writeLibraryRaw({
          ...latest,
          toc: finalToc,
          updatedAt: now,
        });
      });
      if (oldLibraryId && oldLibraryId !== target.id) {
        await this.removeDocFromLibraryTocRaw(oldLibraryId, slug);
      }
      const nextTutorial: Tutorial = {
        ...tutorial,
        library: target.id,
        updated: now,
      };
      const rawOld = await this.readRawFromPath(loc.file);
      await this.archiveVersion(slug, rawOld);
      await this.atomicWritePath(loc.file, serializeTutorial(nextTutorial));
      this.invalidateLocations();
      this.revision++;
      return nextTutorial;
    });
  }

  // ------------------------------------------------------------ 管理员封禁 / 下架

  private bansFile(): string {
    return resolve(this.dir, ".bans.json");
  }

  private async readBansRaw(): Promise<Record<string, BanRecord>> {
    try {
      const raw = await fs.readFile(this.bansFile(), "utf8");
      const data = JSON.parse(raw) as Record<string, unknown>;
      if (!data || typeof data !== "object" || Array.isArray(data)) return {};
      const result: Record<string, BanRecord> = {};
      for (const [userId, value] of Object.entries(data)) {
        if (!value || typeof value !== "object" || Array.isArray(value)) {
          continue;
        }
        const record = value as Record<string, unknown>;
        const id = String(record.userId ?? userId).trim();
        if (!id) continue;
        result[id] = {
          userId: id,
          displayName: String(record.displayName ?? id),
          reason: String(record.reason ?? ""),
          bannedBy: String(record.bannedBy ?? ""),
          bannedAt: String(record.bannedAt ?? ""),
        };
      }
      return result;
    } catch {
      return {};
    }
  }

  private async writeBansRaw(
    bans: Record<string, BanRecord>,
  ): Promise<void> {
    await fs.mkdir(this.dir, { recursive: true });
    await this.atomicWritePath(this.bansFile(), JSON.stringify(bans, null, 2));
  }

  async listBans(): Promise<BanRecord[]> {
    const bans = await this.readBansRaw();
    return Object.values(bans).sort(
      (a, b) => (Date.parse(b.bannedAt) || 0) - (Date.parse(a.bannedAt) || 0),
    );
  }

  async getBan(userIdInput: string): Promise<BanRecord | null> {
    const userId = String(userIdInput ?? "").trim();
    if (!userId) return null;
    const bans = await this.readBansRaw();
    return bans[userId] ?? null;
  }

  async banUser(
    adminIdInput: string,
    targetUserIdInput: string,
    reasonInput: unknown,
    displayName?: string,
  ): Promise<BanRecord> {
    const adminId = requireAuthor(adminIdInput);
    const targetUserId = String(targetUserIdInput ?? "").trim();
    if (!targetUserId) {
      throw new TutorialError("invalid-input", "缺少要封禁的用户 ID");
    }
    const reason =
      typeof reasonInput === "string"
        ? reasonInput.trim().slice(0, MAX_MODERATION_REASON_LENGTH)
        : "";
    if (!reason) {
      throw new TutorialError("invalid-input", "请填写封禁原因");
    }
    const bans = await this.readBansRaw();
    const existingName = bans[targetUserId]?.displayName;
    let resolvedName = String(displayName ?? "").trim() || existingName || "";
    if (!resolvedName) {
      const profile = await this.getProfileByUser(targetUserId).catch(() => null);
      if (profile?.authorName) resolvedName = profile.authorName;
    }
    const record: BanRecord = {
      userId: targetUserId,
      displayName: resolvedName || targetUserId,
      reason,
      bannedBy: adminId,
      bannedAt: new Date().toISOString(),
    };
    bans[targetUserId] = record;
    await this.writeBansRaw(bans);
    this.revision++;
    return record;
  }

  async unbanUser(targetUserIdInput: string): Promise<boolean> {
    const userId = String(targetUserIdInput ?? "").trim();
    if (!userId) return false;
    const bans = await this.readBansRaw();
    if (!bans[userId]) return false;
    delete bans[userId];
    await this.writeBansRaw(bans);
    this.revision++;
    return true;
  }

  /** 管理员下架：按作者自行下架处理，同时记录原因等待作者确认 */
  async unpublishByAdmin(
    slugInput: string,
    adminIdInput: string,
    reasonInput: unknown,
  ): Promise<Tutorial> {
    const slug = assertSlug(slugInput);
    const adminId = requireAuthor(adminIdInput);
    const reason =
      typeof reasonInput === "string"
        ? reasonInput.trim().slice(0, MAX_MODERATION_REASON_LENGTH)
        : "";
    if (!reason) {
      throw new TutorialError("invalid-input", "请填写下架原因");
    }
    await this.ensureReady();
    return this.enqueue(slug, async () => {
      await this.ensureReady();
      let loc = await this.locate(slug);
      if (!loc) throw new TutorialError("not-found", "教程不存在");
      let tutorial = await this.readLocation(loc);
      if (!tutorial) throw new TutorialError("not-found", "教程不存在");
      if (loc.legacy) {
        const migrated = await this.migrateLegacyLocation(loc, tutorial).catch(
          () => null,
        );
        if (migrated) {
          loc = migrated;
          this.invalidateLocations();
        }
      }
      const now = new Date().toISOString();
      const next: Tutorial = {
        ...tutorial,
        published: false,
        takedown: {
          reason,
          by: adminId,
          at: now,
          acknowledgedAt: "",
        },
        updated: now,
      };
      await this.archiveVersion(slug, await this.readRawFromPath(loc.file));
      await this.atomicWritePath(loc.file, serializeTutorial(next));
      this.invalidateLocations();
      this.revision++;
      return next;
    });
  }

  /** 作者确认已知晓下架原因后，才允许重新发布 */
  async acknowledgeTakedown(
    slugInput: string,
    authorInput: string,
  ): Promise<Tutorial> {
    const slug = assertSlug(slugInput);
    const owner = requireAuthor(authorInput);
    await this.ensureReady();
    return this.enqueue(slug, async () => {
      await this.ensureReady();
      const loc = await this.locate(slug);
      if (!loc) throw new TutorialError("not-found", "教程不存在");
      const tutorial = await this.readLocation(loc);
      if (!tutorial) throw new TutorialError("not-found", "教程不存在");
      if (tutorial.author !== owner) {
        throw new TutorialError("forbidden", "无权操作他人的教程");
      }
      if (!tutorial.takedown) {
        throw new TutorialError("invalid-input", "这篇文章没有管理员下架通知");
      }
      if (tutorial.takedown.acknowledgedAt) return tutorial;
      const next: Tutorial = {
        ...tutorial,
        takedown: {
          ...tutorial.takedown,
          acknowledgedAt: new Date().toISOString(),
        },
      };
      await this.atomicWritePath(loc.file, serializeTutorial(next));
      this.invalidateLocations();
      this.revision++;
      return next;
    });
  }

  // ------------------------------------------------------------ 文章评论

  private commentsFile(loc: ArticleLocation): string {
    return join(loc.articleDir, ".comments.json");
  }

  private async readCommentsFile(file: string): Promise<ArticleComment[]> {
    try {
      const raw = await fs.readFile(file, "utf8");
      const data = JSON.parse(raw) as unknown;
      const list = Array.isArray(data)
        ? data
        : data && typeof data === "object" && Array.isArray((data as any).comments)
          ? (data as any).comments
          : [];
      const comments: ArticleComment[] = [];
      for (const item of list) {
        if (!item || typeof item !== "object" || Array.isArray(item)) continue;
        const record = item as Record<string, unknown>;
        const id = typeof record.id === "string" ? record.id : "";
        const content = typeof record.content === "string" ? record.content : "";
        if (!id || !content) continue;
        comments.push({
          id,
          parentId:
            typeof record.parentId === "string" && record.parentId
              ? record.parentId
              : null,
          author: typeof record.author === "string" ? record.author : "",
          authorName:
            typeof record.authorName === "string" ? record.authorName : "",
          content,
          createdAt:
            typeof record.createdAt === "string" && record.createdAt
              ? record.createdAt
              : new Date().toISOString(),
        });
      }
      return comments;
    } catch {
      return [];
    }
  }

  private async writeCommentsFile(
    file: string,
    comments: ArticleComment[],
  ): Promise<void> {
    await this.atomicWritePath(file, JSON.stringify({ comments }, null, 2));
  }

  async listComments(slugInput: string): Promise<ArticleComment[]> {
    const slug = assertSlug(slugInput);
    await this.ensureReady();
    const loc = await this.locate(slug);
    if (!loc) return [];
    return this.readCommentsFile(this.commentsFile(loc));
  }

  async addComment(
    slugInput: string,
    authorInput: string,
    authorNameInput: string,
    contentInput: unknown,
    parentIdInput?: unknown,
  ): Promise<{
    comment: ArticleComment;
    tutorial: Tutorial;
    parent: ArticleComment | null;
  }> {
    const slug = assertSlug(slugInput);
    const author = requireAuthor(authorInput);
    const content =
      typeof contentInput === "string"
        ? contentInput.replace(/\r\n?/g, "\n").trim()
        : "";
    if (!content) {
      throw new TutorialError("invalid-input", "评论内容不能为空");
    }
    if (content.length > MAX_COMMENT_LENGTH) {
      throw new TutorialError(
        "invalid-input",
        `评论内容不能超过 ${MAX_COMMENT_LENGTH} 字`,
      );
    }
    const parentId =
      typeof parentIdInput === "string" ? parentIdInput.trim() : "";
    await this.ensureReady();
    return this.enqueue(`comments:${slug}`, async () => {
      await this.ensureReady();
      const ban = await this.getBan(author);
      if (ban) {
        throw new TutorialError(
          "banned",
          `账号已被封禁，无法发表评论：${ban.reason || "未填写原因"}`,
        );
      }
      const loc = await this.locate(slug);
      if (!loc) throw new TutorialError("not-found", "教程不存在");
      const tutorial = await this.readLocation(loc);
      if (!tutorial) throw new TutorialError("not-found", "教程不存在");
      if (!tutorial.published || !isPublishable(tutorial)) {
        throw new TutorialError("not-found", "教程不存在或尚未发布");
      }
      const file = this.commentsFile(loc);
      const comments = await this.readCommentsFile(file);
      let parent: ArticleComment | null = null;
      if (parentId) {
        parent = comments.find((item) => item.id === parentId) ?? null;
        if (!parent) {
          throw new TutorialError("invalid-input", "回复的评论不存在");
        }
      }
      if (comments.length >= MAX_COMMENTS_PER_ARTICLE) {
        throw new TutorialError("invalid-input", "这篇文章的评论数量已达上限");
      }
      const comment: ArticleComment = {
        id: randomBytes(6).toString("hex"),
        parentId: parent ? parent.id : null,
        author,
        authorName: normalizeAuthorName(authorNameInput, author),
        content,
        createdAt: new Date().toISOString(),
      };
      comments.push(comment);
      await this.writeCommentsFile(file, comments);
      return { comment, tutorial, parent };
    });
  }

  /** 管理员删除评论：连同其下所有回复一起删除 */
  async deleteComment(
    slugInput: string,
    commentIdInput: string,
  ): Promise<{ removed: number; tutorial: Tutorial }> {
    const slug = assertSlug(slugInput);
    const commentId = String(commentIdInput ?? "").trim();
    if (!commentId) {
      throw new TutorialError("invalid-input", "缺少评论 ID");
    }
    await this.ensureReady();
    return this.enqueue(`comments:${slug}`, async () => {
      await this.ensureReady();
      const loc = await this.locate(slug);
      if (!loc) throw new TutorialError("not-found", "教程不存在");
      const tutorial = await this.readLocation(loc);
      if (!tutorial) throw new TutorialError("not-found", "教程不存在");
      const file = this.commentsFile(loc);
      const comments = await this.readCommentsFile(file);
      if (!comments.some((item) => item.id === commentId)) {
        throw new TutorialError("not-found", "评论不存在");
      }
      const removeIds = new Set<string>([commentId]);
      let changed = true;
      while (changed) {
        changed = false;
        for (const comment of comments) {
          if (
            comment.parentId &&
            removeIds.has(comment.parentId) &&
            !removeIds.has(comment.id)
          ) {
            removeIds.add(comment.id);
            changed = true;
          }
        }
      }
      const kept = comments.filter((item) => !removeIds.has(item.id));
      await this.writeCommentsFile(file, kept);
      return { removed: comments.length - kept.length, tutorial };
    });
  }

  // ------------------------------------------------------------ 站内信

  private messagesRoot(): string {
    return resolve(this.dir, ".messages");
  }

  private messageFile(userId: string): string {
    const hash = createHash("sha256")
      .update(String(userId))
      .digest("hex")
      .slice(0, 32);
    return join(this.messagesRoot(), `${hash}.json`);
  }

  private async readMessagesRaw(userId: string): Promise<SiteMessage[]> {
    try {
      const raw = await fs.readFile(this.messageFile(userId), "utf8");
      const data = JSON.parse(raw) as any;
      const list = Array.isArray(data)
        ? data
        : Array.isArray(data?.messages)
          ? data.messages
          : [];
      const messages: SiteMessage[] = [];
      for (const item of list) {
        if (!item || typeof item !== "object" || Array.isArray(item)) continue;
        const record = item as Record<string, unknown>;
        const id = typeof record.id === "string" ? record.id : "";
        const title = typeof record.title === "string" ? record.title : "";
        if (!id || !title) continue;
        const type = [
          "comment",
          "reply",
          "ban",
          "unban",
          "takedown",
          "system",
        ].includes(String(record.type))
          ? (record.type as SiteMessageType)
          : "system";
        messages.push({
          id,
          userId:
            typeof record.userId === "string" ? record.userId : userId,
          type,
          title,
          content: typeof record.content === "string" ? record.content : "",
          link: typeof record.link === "string" ? record.link : "",
          createdAt:
            typeof record.createdAt === "string" && record.createdAt
              ? record.createdAt
              : new Date().toISOString(),
          readAt: typeof record.readAt === "string" ? record.readAt : "",
        });
      }
      return messages;
    } catch {
      return [];
    }
  }

  private async writeMessagesRaw(
    userId: string,
    messages: SiteMessage[],
  ): Promise<void> {
    await fs.mkdir(this.messagesRoot(), { recursive: true });
    await this.atomicWritePath(
      this.messageFile(userId),
      JSON.stringify({ userId, messages }, null, 2),
    );
  }

  async addMessage(
    userIdInput: string,
    input: SiteMessageInput,
  ): Promise<SiteMessage | null> {
    const userId = String(userIdInput ?? "").trim();
    if (!userId) return null;
    const title = String(input.title ?? "").trim().slice(0, MAX_MESSAGE_TITLE_LENGTH);
    const content = String(input.content ?? "")
      .trim()
      .slice(0, MAX_MESSAGE_CONTENT_LENGTH);
    if (!title || !content) return null;
    const allowedTypes: SiteMessageType[] = [
      "comment",
      "reply",
      "ban",
      "unban",
      "takedown",
      "system",
    ];
    const type = input.type && allowedTypes.includes(input.type)
      ? input.type
      : "system";
    const rawLink = String(input.link ?? "").trim();
    const link = /^\/(?!\/)/.test(rawLink) ? rawLink : "";
    return this.enqueue(`msg:${userId}`, async () => {
      const messages = await this.readMessagesRaw(userId);
      const message: SiteMessage = {
        id: randomBytes(6).toString("hex"),
        userId,
        type,
        title,
        content,
        link,
        createdAt: new Date().toISOString(),
        readAt: "",
      };
      messages.push(message);
      const kept =
        messages.length > MAX_MESSAGES_PER_USER
          ? messages.slice(messages.length - MAX_MESSAGES_PER_USER)
          : messages;
      await this.writeMessagesRaw(userId, kept);
      return message;
    });
  }

  async listMessages(
    userIdInput: string,
  ): Promise<{ items: SiteMessage[]; unread: number }> {
    const userId = String(userIdInput ?? "").trim();
    if (!userId) return { items: [], unread: 0 };
    const messages = await this.readMessagesRaw(userId);
    const sorted = [...messages].sort(
      (a, b) => (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0),
    );
    return {
      items: sorted,
      unread: sorted.filter((item) => !item.readAt).length,
    };
  }

  async getUnreadMessageCount(userIdInput: string): Promise<number> {
    const { unread } = await this.listMessages(userIdInput);
    return unread;
  }

  async markMessageRead(
    userIdInput: string,
    messageIdInput: string,
  ): Promise<SiteMessage | null> {
    const userId = String(userIdInput ?? "").trim();
    const messageId = String(messageIdInput ?? "").trim();
    if (!userId || !messageId) return null;
    return this.enqueue(`msg:${userId}`, async () => {
      const messages = await this.readMessagesRaw(userId);
      const target = messages.find((item) => item.id === messageId);
      if (!target) return null;
      if (!target.readAt) {
        target.readAt = new Date().toISOString();
        await this.writeMessagesRaw(userId, messages);
      }
      return target;
    });
  }

  async markAllMessagesRead(userIdInput: string): Promise<number> {
    const userId = String(userIdInput ?? "").trim();
    if (!userId) return 0;
    return this.enqueue(`msg:${userId}`, async () => {
      const messages = await this.readMessagesRaw(userId);
      const now = new Date().toISOString();
      let changed = 0;
      for (const message of messages) {
        if (!message.readAt) {
          message.readAt = now;
          changed++;
        }
      }
      if (changed > 0) await this.writeMessagesRaw(userId, messages);
      return changed;
    });
  }

  private async readAuthorProfile(
    authorDirAbs: string,
  ): Promise<AuthorProfile | null> {
    try {
      const raw = await fs.readFile(
        join(authorDirAbs, ".author.json"),
        "utf8",
      );
      const data = JSON.parse(raw) as Partial<AuthorProfile> & {
        avatar?: Partial<AuthorAvatar>;
      };
      if (typeof data.userId !== "string") return null;
      let avatar: AuthorAvatar | undefined;
      const rawAvatar = data.avatar;
      if (
        rawAvatar &&
        typeof rawAvatar === "object" &&
        typeof rawAvatar.key === "string" &&
        AVATAR_KEY_RE.test(rawAvatar.key) &&
        typeof rawAvatar.ext === "string"
      ) {
        const ext =
          rawAvatar.ext.toLowerCase() === "jpeg"
            ? "jpg"
            : rawAvatar.ext.toLowerCase();
        if (IMAGE_TYPES[ext]) {
          avatar = {
            key: rawAvatar.key,
            ext,
            updatedAt:
              typeof rawAvatar.updatedAt === "number"
                ? rawAvatar.updatedAt
                : 0,
          };
        }
      }
      return {
        userId: data.userId,
        authorName:
          typeof data.authorName === "string" ? data.authorName : data.userId,
        ...(avatar ? { avatar } : {}),
      };
    } catch {
      return null;
    }
  }

  private async writeAuthorProfile(
    authorDirAbs: string,
    profile: AuthorProfile,
  ): Promise<void> {
    await fs.mkdir(authorDirAbs, { recursive: true });
    await this.atomicWritePath(
      join(authorDirAbs, ".author.json"),
      JSON.stringify(profile),
    );
  }

  private async findAuthorDirByUser(userId: string): Promise<string | null> {
    let entries;
    try {
      entries = await fs.readdir(this.dir, { withFileTypes: true });
    } catch {
      return null;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      const profile = await this.readAuthorProfile(join(this.dir, entry.name));
      if (profile?.userId === userId) return entry.name;
    }
    return null;
  }

  /**
   * 解析作者目录：优先复用已有目录（按 userId 匹配 `.author.json`），
   * 否则用昵称/ID 生成安全目录名；重名时拼 userId 短 hash。
   */
  private async resolveAuthorDirRaw(
    author: string,
    authorName: string,
  ): Promise<string> {
    const existing = await this.findAuthorDirByUser(author);
    if (existing) return existing;

    await fs.mkdir(this.dir, { recursive: true });
    const base = sanitizeAuthorDir(authorName || author, author);
    let candidate = base;
    let counter = 0;
    while (counter < 50) {
      const abs = join(this.dir, candidate);
      const stat = await fs.stat(abs).catch(() => null);
      if (!stat) {
        const profile: AuthorProfile = {
          userId: author,
          authorName: normalizeAuthorName(authorName, author),
        };
        await this.writeAuthorProfile(abs, profile);
        return candidate;
      }
      if (stat.isDirectory()) {
        const profile = await this.readAuthorProfile(abs);
        if (profile?.userId === author) return candidate;
      }
      counter++;
      candidate = `${base}-${shortHash(author)}${counter > 1 ? `-${counter}` : ""}`;
    }
    throw new TutorialError("invalid-input", "无法创建作者目录");
  }

  private async refreshLocations(): Promise<Map<string, ArticleLocation>> {
    const map = new Map<string, ArticleLocation>();
    let entries;
    try {
      entries = await fs.readdir(this.dir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return map;
      throw error;
    }

    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const abs = join(this.dir, entry.name);

      // 兼容尚未迁移成功的旧版扁平文件
      if (entry.isFile() && entry.name.endsWith(".md")) {
        const slug = entry.name.slice(0, -3);
        if (isValidSlug(slug) && !map.has(slug)) {
          map.set(slug, {
            slug,
            authorDir: null,
            articleDir: this.dir,
            file: abs,
            legacy: true,
          });
        }
        continue;
      }

      if (!entry.isDirectory()) continue;
      let children;
      try {
        children = await fs.readdir(abs, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const child of children) {
        if (
          !child.isDirectory() ||
          child.name.startsWith(".") ||
          !isValidSlug(child.name)
        ) {
          continue;
        }
        const articleDir = join(abs, child.name);
        const file = join(articleDir, "index.md");
        try {
          const stat = await fs.stat(file);
          if (stat.isFile()) {
            map.set(child.name, {
              slug: child.name,
              authorDir: entry.name,
              articleDir,
              file,
              legacy: false,
            });
          }
        } catch {
          // 不是文章目录
        }
      }
    }
    return map;
  }

  private async getLocations(
    force = false,
  ): Promise<Map<string, ArticleLocation>> {
    const now = Date.now();
    if (!force && this.locations && now - this.locations.at < 3000) {
      return this.locations.map;
    }
    const map = await this.refreshLocations();
    this.locations = { at: now, map };
    return map;
  }

  private async locate(slug: string): Promise<ArticleLocation | null> {
    await this.ensureReady();
    if (!isValidSlug(slug)) return null;
    let map = await this.getLocations();
    let loc = map.get(slug);
    if (!loc) {
      map = await this.getLocations(true);
      loc = map.get(slug);
    }
    return loc ?? null;
  }

  private async readLocation(
    loc: ArticleLocation,
  ): Promise<Tutorial | null> {
    let stat;
    try {
      stat = await fs.stat(loc.file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
    if (!stat.isFile()) return null;
    if (stat.size > HARD_MAX_FILE_SIZE) {
      logger.warn(`[教程] 跳过超过 2MB 上限的文件：${loc.slug}`);
      return null;
    }
    const raw = await fs.readFile(loc.file, "utf8");
    const tutorial = parseTutorial(
      raw,
      loc.slug,
      new Date(stat.mtimeMs).toISOString(),
    );
    // 文件名/目录名是权威 id，避免 frontmatter 写着不同的 slug 导致链接打不开
    tutorial.slug = loc.slug;
    // 未确认的管理员下架通知存在时，绝不允许公开显示
    if (tutorial.takedown && !tutorial.takedown.acknowledgedAt) {
      tutorial.published = false;
    }
    // 历史遗留的空白“已发布”文章按草稿处理，避免出现在公开页
    tutorial.published = tutorial.published && isPublishable(tutorial);
    return tutorial;
  }

  private async migrateLegacyLocation(
    loc: ArticleLocation,
    parsed: Tutorial,
  ): Promise<ArticleLocation | null> {
    if (!loc.legacy) return loc;
    const author = parsed.author || "unknown";
    const authorDir = await this.resolveAuthorDirRaw(
      author,
      parsed.authorName || author,
    );
    const articleDir = join(this.dir, authorDir, loc.slug);
    const target = join(articleDir, "index.md");
    await fs.mkdir(articleDir, { recursive: true });
    const exists = await fs
      .stat(target)
      .then((stat) => stat.isFile())
      .catch(() => false);
    if (!exists) {
      try {
        await fs.rename(loc.file, target);
      } catch {
        await fs.copyFile(loc.file, target);
        await fs.rm(loc.file, { force: true });
      }
    }
    return {
      slug: loc.slug,
      authorDir,
      articleDir,
      file: target,
      legacy: false,
    };
  }

  async readBySlug(slug: string): Promise<Tutorial | null> {
    const safeSlug = assertSlug(slug);
    const loc = await this.locate(safeSlug);
    return loc ? this.readLocation(loc) : null;
  }

  /** 扫描全部文章（作者目录 + 兼容旧扁平文件） */
  async scanAll(): Promise<Tutorial[]> {
    await this.ensureReady();
    const map = await this.getLocations(true);
    const locations = [...map.values()].sort((a, b) =>
      a.slug.localeCompare(b.slug),
    );
    const tutorials: Array<Tutorial | null> = [];
    const BATCH_SIZE = 8;
    for (let i = 0; i < locations.length; i += BATCH_SIZE) {
      const batch = locations.slice(i, i + BATCH_SIZE);
      const loaded = await Promise.all(
        batch.map(async (loc) => {
          try {
            return await this.readLocation(loc);
          } catch (error) {
            logger.warn(
              `[教程] 读取 ${loc.slug} 失败，已跳过：${(error as Error).message}`,
            );
            return null;
          }
        }),
      );
      tutorials.push(...loaded);
    }
    return tutorials.filter((item): item is Tutorial => Boolean(item));
  }

  async listPublished(): Promise<Tutorial[]> {
    const all = await this.scanAll();
    return all
      .filter((item) => item.published && isPublishable(item))
      .sort(sortByUpdatedDesc);
  }

  async listByAuthor(author: string): Promise<Tutorial[]> {
    const all = await this.scanAll();
    return all.filter((item) => item.author === author).sort(sortByUpdatedDesc);
  }

  async getPublishedBySlug(slug: string): Promise<Tutorial | null> {
    if (!isValidSlug(slug)) return null;
    const tutorial = await this.readBySlug(slug);
    return tutorial?.published && isPublishable(tutorial) ? tutorial : null;
  }

  /** 当前用户资料（含头像信息）；尚未创建文章/头像时返回 null */
  async getProfileByUser(userId: string): Promise<AuthorProfile | null> {
    const owner = String(userId ?? "").trim();
    if (!owner) return null;
    await this.ensureReady();
    const authorDir = await this.findAuthorDirByUser(owner);
    if (!authorDir) return null;
    return this.readAuthorProfile(join(this.dir, authorDir));
  }

  async listAuthorProfiles(): Promise<AuthorProfile[]> {
    await this.ensureReady();
    let entries;
    try {
      entries = await fs.readdir(this.dir, { withFileTypes: true });
    } catch {
      return [];
    }
    const profiles: AuthorProfile[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      const profile = await this.readAuthorProfile(join(this.dir, entry.name));
      if (profile) profiles.push(profile);
    }
    return profiles;
  }

  /** 保存/更新头像：文件放隐藏目录 `.avatars/<随机key>.<ext>`，元数据写入 `.author.json` */
  async saveAvatar(
    author: string,
    authorName: string | undefined,
    upload: UploadedImageInput,
  ): Promise<{ avatarUrl: string; profile: AuthorProfile }> {
    const owner = requireAuthor(author);
    const { ext } = await this.prepareImageUpload(upload);
    await this.ensureReady();

    const dirName = await this.resolveAuthorDirRaw(
      owner,
      normalizeAuthorName(authorName, owner),
    );
    const dirAbs = join(this.dir, dirName);
    const existing = await this.readAuthorProfile(dirAbs);
    const providedName = normalizeAuthorName(authorName, "");
    const finalName =
      existing?.authorName && existing.authorName !== existing.userId
        ? existing.authorName
        : providedName || existing?.authorName || owner;

    const key = randomBytes(12).toString("hex");
    const avatarsDir = join(this.dir, ".avatars");
    await fs.mkdir(avatarsDir, { recursive: true });
    const filename = `${key}.${ext}`;
    const target = join(avatarsDir, filename);
    const tmp = join(
      avatarsDir,
      `.${filename}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`,
    );
    try {
      await fs.copyFile(upload.tempPath, tmp);
      await fs.rename(tmp, target);
    } catch (error) {
      await fs.rm(tmp, { force: true }).catch(() => undefined);
      throw error;
    }

    const profile: AuthorProfile = {
      userId: owner,
      authorName: finalName,
      avatar: { key, ext, updatedAt: Date.now() },
    };
    try {
      await this.writeAuthorProfile(dirAbs, profile);
    } catch (error) {
      await fs.rm(target, { force: true }).catch(() => undefined);
      throw error;
    }
    if (existing?.avatar) {
      const oldFile = join(
        avatarsDir,
        `${existing.avatar.key}.${existing.avatar.ext}`,
      );
      if (oldFile !== target) {
        await fs.rm(oldFile, { force: true }).catch(() => undefined);
      }
    }
    this.revision++;
    return { avatarUrl: buildAvatarUrl(profile), profile };
  }

  /** 恢复默认头像：删除文件并清掉 profile.avatar */
  async removeAvatar(author: string): Promise<boolean> {
    const owner = requireAuthor(author);
    await this.ensureReady();
    const dirName = await this.findAuthorDirByUser(owner);
    if (!dirName) return false;
    const dirAbs = join(this.dir, dirName);
    const profile = await this.readAuthorProfile(dirAbs);
    if (!profile?.avatar) return false;
    const next: AuthorProfile = {
      userId: profile.userId,
      authorName: profile.authorName,
    };
    await this.writeAuthorProfile(dirAbs, next);
    await fs
      .rm(
        join(
          this.dir,
          ".avatars",
          `${profile.avatar.key}.${profile.avatar.ext}`,
        ),
        { force: true },
      )
      .catch(() => undefined);
    this.revision++;
    return true;
  }

  /** 读取公开头像文件（随机 key 文件名，天然不可枚举且不可路径穿越） */
  async getAvatarFile(filename: string): Promise<AssetFileInfo | null> {
    const match = AVATAR_FILE_RE.exec(String(filename ?? ""));
    if (!match) return null;
    const ext =
      match[2].toLowerCase() === "jpeg" ? "jpg" : match[2].toLowerCase();
    const avatarsDir = resolve(this.dir, ".avatars");
    const target = resolve(avatarsDir, `${match[1]}.${ext}`);
    if (dirname(target) !== avatarsDir || !target.startsWith(avatarsDir + sep)) {
      return null;
    }
    const stat = await fs.stat(target).catch(() => null);
    if (!stat || !stat.isFile() || stat.size > HARD_MAX_IMAGE_SIZE) return null;
    return {
      path: target,
      contentType: contentTypeForFilename(`${match[1]}.${ext}`),
      size: stat.size,
    };
  }

  /** 新建空草稿：文章 id 由系统生成（7 位短 id） */
  async create(input: TutorialCreateInput): Promise<Tutorial> {
    const author = requireAuthor(input.author);
    if (
      input.title !== undefined &&
      input.title !== null &&
      typeof input.title !== "string"
    ) {
      throw new TutorialError("invalid-input", "标题必须是字符串");
    }
    if (input.body !== undefined && typeof input.body !== "string") {
      throw new TutorialError("invalid-input", "正文必须是字符串");
    }

    await this.ensureReady();
    const authorName = normalizeAuthorName(input.authorName, author);
    const declaration = parseDeclaration(input.origin, input.source);
    const authorDir = await this.resolveAuthorDirRaw(author, authorName);
    const existing = await this.getLocations(true);

    const requestedLibrary =
      typeof input.library === "string" ? input.library.trim() : "";
    let library: KnowledgeBase;
    if (requestedLibrary) {
      if (!isValidLibraryId(requestedLibrary)) {
        throw new TutorialError("invalid-input", "无效的知识库标识");
      }
      const found = await this.readLibraryRaw(requestedLibrary);
      if (!found) throw new TutorialError("not-found", "知识库不存在");
      if (found.owner !== author) {
        throw new TutorialError("forbidden", "无权在他人的知识库中创建文档");
      }
      library = found;
    } else {
      library = await this.ensureDefaultLibrary(author, authorName);
    }
    const parentId =
      typeof input.parentId === "string" ? input.parentId.trim() : "";
    if (
      parentId &&
      appendDocToToc(library.toc, "probe-doc", parentId) === null
    ) {
      throw new TutorialError("invalid-input", "目标分组不存在");
    }

    for (let attempt = 0; attempt < 30; attempt++) {
      const slug = generateArticleId();
      if (existing.has(slug)) continue;
      const articleDir = join(this.dir, authorDir, slug);
      try {
        await fs.mkdir(articleDir, { recursive: false });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
        throw error;
      }

      const now = new Date().toISOString();
      const tutorial: Tutorial = {
        slug,
        title: normalizeTitle(input.title, "未命名教程"),
        author,
        authorName,
        tags: normalizeTags(input.tags),
        published: false,
        origin: declaration.origin,
        source: declaration.source,
        library: library.id,
        takedown: null,
        created: now,
        updated: now,
        body: typeof input.body === "string" ? input.body : "",
      };
      const serialized = serializeTutorial(tutorial);
      const bytes = Buffer.byteLength(serialized, "utf8");
      if (bytes > this.maxFileSize) {
        await fs.rm(articleDir, { recursive: true, force: true }).catch(() => undefined);
        throw new TutorialError(
          "too-large",
          `教程文件超过大小限制（${bytes} 字节，上限 ${this.maxFileSize} 字节）`,
        );
      }
      await this.atomicWritePath(join(articleDir, "index.md"), serialized);
      const updatedLibrary = await this.addDocToLibraryTocRaw(
        library.id,
        slug,
        parentId || undefined,
      );
      if (!updatedLibrary) {
        await fs
          .rm(articleDir, { recursive: true, force: true })
          .catch(() => undefined);
        throw new TutorialError("invalid-input", "目标分组不存在");
      }
      this.invalidateLocations();
      this.revision++;
      return tutorial;
    }
    throw new TutorialError("invalid-input", "无法生成唯一文章 ID，请重试");
  }

  async save(
    input: TutorialSaveInput,
  ): Promise<{ tutorial: Tutorial; created: boolean }> {
    const slug = assertSlug(input.slug);
    const author = requireAuthor(input.author);
    if (input.body !== undefined && typeof input.body !== "string") {
      throw new TutorialError("invalid-input", "正文必须是字符串");
    }
    if (
      input.title !== undefined &&
      input.title !== null &&
      typeof input.title !== "string"
    ) {
      throw new TutorialError("invalid-input", "标题必须是字符串");
    }

    await this.ensureReady();
    return this.enqueue(slug, async () => {
      await this.ensureReady();
      let loc = await this.locate(slug);
      const existing = loc ? await this.readLocation(loc) : null;
      if (loc && !existing) {
        const stat = await fs.stat(loc.file).catch(() => null);
        if (stat) {
          throw new TutorialError(
            "forbidden",
            "目标教程文件无法读取，拒绝覆盖他人或损坏的文件",
          );
        }
      }
      if (existing && existing.author !== author) {
        throw new TutorialError("forbidden", "无权修改他人的教程");
      }
      const ban = await this.getBan(author);
      if (ban && existing?.published) {
        throw new TutorialError(
          "banned",
          `账号已被封禁，已发布文章已锁定编辑，请先下架后再编辑草稿：${ban.reason || "未填写原因"}`,
        );
      }
      if (loc?.legacy && existing) {
        const migrated = await this.migrateLegacyLocation(loc, existing).catch(
          () => null,
        );
        if (migrated) {
          loc = migrated;
          this.invalidateLocations();
        }
      }

      const now = new Date().toISOString();
      const title = normalizeTitle(
        input.title === undefined ? existing?.title : input.title,
        existing?.title ?? "未命名教程",
      );
      const tags =
        input.tags === undefined
          ? existing?.tags ?? []
          : normalizeTags(input.tags);
      const body =
        input.body === undefined ? existing?.body ?? "" : String(input.body);
      const providedName = normalizeAuthorName(input.authorName, "");
      const authorName =
        existing?.authorName && existing.authorName !== existing.author
          ? existing.authorName
          : providedName || existing?.authorName || author;
      const created = existing?.created ?? now;
      let origin = existing?.origin ?? "original";
      let source = existing?.source ?? "";
      if (input.origin !== undefined || input.source !== undefined) {
        if (existing?.published) {
          throw new TutorialError(
            "invalid-input",
            "已发布文章请通过发布设置修改原创/转载声明",
          );
        }
        const declaration = parseDeclaration(
          input.origin ?? existing?.origin ?? "original",
          input.source,
        );
        origin = declaration.origin;
        source = declaration.source;
      }
      const newLibrary = existing
        ? null
        : await this.ensureDefaultLibrary(author, authorName);

      if (
        existing &&
        existing.title === title &&
        sameTags(existing.tags, tags) &&
        existing.body === body &&
        existing.authorName === authorName &&
        existing.origin === origin &&
        existing.source === source
      ) {
        return { tutorial: existing, created: false };
      }

      const next: Tutorial = {
        slug,
        title,
        author,
        authorName,
        tags,
        published: existing?.published ?? false,
        origin,
        source,
        library: existing?.library ?? newLibrary?.id ?? "",
        takedown: existing?.takedown ?? null,
        created,
        updated: now,
        body,
      };

      // 已发布的文章不允许被保存成空标题/空正文；需要清空请先取消发布
      if (next.published && !isPublishable(next)) {
        throw new TutorialError(
          "invalid-input",
          `已发布的教程不能保存为空：${publishBlockReason(next)}。如需清空请先取消发布`,
        );
      }

      const serialized = serializeTutorial(next);
      const bytes = Buffer.byteLength(serialized, "utf8");
      if (bytes > this.maxFileSize) {
        throw new TutorialError(
          "too-large",
          `教程文件超过大小限制（${bytes} 字节，上限 ${this.maxFileSize} 字节）`,
        );
      }

      let rawOld = "";
      if (existing && loc) rawOld = await this.readRawFromPath(loc.file);

      if (!loc) {
        const authorDir = await this.resolveAuthorDirRaw(author, authorName);
        const articleDir = join(this.dir, authorDir, slug);
        await fs.mkdir(articleDir, { recursive: true });
        loc = {
          slug,
          authorDir,
          articleDir,
          file: join(articleDir, "index.md"),
          legacy: false,
        };
      }

      if (existing) await this.archiveVersion(slug, rawOld);
      await this.atomicWritePath(loc.file, serialized);
      if (newLibrary) {
        await this.addDocToLibraryTocRaw(newLibrary.id, slug).catch(
          () => null,
        );
      }
      this.invalidateLocations();
      this.revision++;
      return { tutorial: next, created: !existing };
    });
  }

  async setPublished(
    slugInput: string,
    author: string,
    published?: boolean,
    options: TutorialPublishOptions = {},
  ): Promise<Tutorial> {
    const slug = assertSlug(slugInput);
    const owner = requireAuthor(author);
    await this.ensureReady();

    return this.enqueue(slug, async () => {
      await this.ensureReady();
      let loc = await this.locate(slug);
      if (!loc) throw new TutorialError("not-found", "教程不存在");
      const existing = await this.readLocation(loc);
      if (!existing) throw new TutorialError("not-found", "教程不存在");
      if (existing.author !== owner) {
        throw new TutorialError("forbidden", "无权修改他人的教程");
      }
      if (loc.legacy) {
        const migrated = await this.migrateLegacyLocation(loc, existing).catch(
          () => null,
        );
        if (migrated) {
          loc = migrated;
          this.invalidateLocations();
        }
      }

      const target =
        typeof published === "boolean" ? published : !existing.published;
      let origin = existing.origin;
      let source = existing.source;

      if (target) {
        const ban = await this.getBan(owner);
        if (ban) {
          throw new TutorialError(
            "banned",
            `账号已被封禁，无法发布文章：${ban.reason || "未填写原因"}`,
          );
        }
        const baseReason = basePublishBlockReason(existing);
        if (baseReason) throw new TutorialError("invalid-input", baseReason);
        if (existing.takedown && !existing.takedown.acknowledgedAt) {
          throw new TutorialError(
            "invalid-input",
            `文章已被管理员下架：${existing.takedown.reason || "未填写原因"}。请先在编辑器确认下架原因后再重新发布`,
          );
        }
      }

      if (target && options.requireDeclaration) {
        if (options.origin !== "original" && options.origin !== "reprint") {
          throw new TutorialError(
            "invalid-input",
            "发布前请选择原创声明或转载来源",
          );
        }
        origin = options.origin;
        source =
          origin === "reprint" ? normalizeSource(options.source) : "";
        if (origin === "reprint") {
          if (!isValidSourceUrl(source)) {
            throw new TutorialError(
              "invalid-input",
              "转载来源地址必须以 http:// 或 https:// 开头",
            );
          }
        } else if (options.agreement !== true) {
          throw new TutorialError(
            "invalid-input",
            "原创文章发布前必须勾选并同意《授权协议》",
          );
        }
      } else if (target && options.origin !== undefined) {
        if (options.origin !== "original" && options.origin !== "reprint") {
          throw new TutorialError(
            "invalid-input",
            "请选择原创声明或转载来源",
          );
        }
        origin = options.origin;
        source =
          origin === "reprint" ? normalizeSource(options.source) : "";
        if (origin === "reprint" && !isValidSourceUrl(source)) {
          throw new TutorialError(
            "invalid-input",
            "转载来源地址必须以 http:// 或 https:// 开头",
          );
        }
      }

      if (target) {
        const reason = publishBlockReason({
          ...existing,
          origin,
          source,
        });
        if (reason) throw new TutorialError("invalid-input", reason);
      }
      if (
        existing.published === target &&
        existing.origin === origin &&
        existing.source === source
      ) {
        return existing;
      }

      const next: Tutorial = {
        ...existing,
        slug,
        authorName: existing.authorName || owner,
        published: target,
        origin,
        source,
        updated: new Date().toISOString(),
      };
      const serialized = serializeTutorial(next);
      const bytes = Buffer.byteLength(serialized, "utf8");
      if (bytes > this.maxFileSize) {
        throw new TutorialError(
          "too-large",
          `教程文件超过大小限制（${bytes} 字节，上限 ${this.maxFileSize} 字节）`,
        );
      }

      await this.archiveVersion(slug, await this.readRawFromPath(loc.file));
      await this.atomicWritePath(loc.file, serialized);
      this.invalidateLocations();
      this.revision++;
      return next;
    });
  }

  // ------------------------------------------------------------ 回收站（软删除 5 天）

  private trashRoot(): string {
    return resolve(this.dir, ".trash");
  }

  private assertAuthorDirName(name: string): string {
    if (
      !name ||
      name === "." ||
      name === ".." ||
      /[\\/]/.test(name) ||
      name.startsWith(".")
    ) {
      throw new TutorialError("invalid-input", "非法的作者目录");
    }
    return name;
  }

  private async readTrashMeta(
    entryDir: string,
    slug: string,
    authorDir: string,
  ): Promise<TrashMeta | null> {
    try {
      const raw = await fs.readFile(join(entryDir, ".trash.json"), "utf8");
      const data = JSON.parse(raw) as Partial<TrashMeta>;
      if (typeof data.deletedAt !== "number" || !data.deletedAt) {
        throw new Error("invalid trash meta");
      }
      return {
        slug:
          typeof data.slug === "string" && isValidSlug(data.slug)
            ? data.slug
            : slug,
        title:
          typeof data.title === "string" && data.title.trim()
            ? data.title
            : slug,
        author: typeof data.author === "string" ? data.author : "",
        authorName:
          typeof data.authorName === "string" ? data.authorName : "",
        deletedAt: data.deletedAt,
        expiresAt:
          typeof data.expiresAt === "number"
            ? data.expiresAt
            : data.deletedAt + TRASH_RETENTION_MS,
        authorDir,
      };
    } catch {
      // 兼容缺少 .trash.json 的异常残留：从 index.md / 目录时间兜底
      const indexFile = join(entryDir, "index.md");
      const stat = await fs
        .stat(indexFile)
        .catch(() => fs.stat(entryDir).catch(() => null));
      if (!stat) return null;
      const raw = await fs.readFile(indexFile, "utf8").catch(() => "");
      const tutorial = raw
        ? parseTutorial(raw, slug, new Date(stat.mtimeMs).toISOString())
        : null;
      const deletedAt = Math.floor(stat.mtimeMs) || Date.now();
      return {
        slug,
        title: tutorial?.title || slug,
        author: tutorial?.author || "",
        authorName: tutorial?.authorName || tutorial?.author || "",
        deletedAt,
        expiresAt: deletedAt + TRASH_RETENTION_MS,
        authorDir,
      };
    }
  }

  private async findTrashEntry(
    slug: string,
  ): Promise<{ dir: string; authorDir: string; meta: TrashMeta } | null> {
    const root = this.trashRoot();
    const authorDirs = await fs
      .readdir(root, { withFileTypes: true })
      .catch(() => []);
    for (const authorEntry of authorDirs) {
      if (!authorEntry.isDirectory() || authorEntry.name.startsWith(".")) {
        continue;
      }
      const dir = join(root, authorEntry.name, slug);
      const stat = await fs.stat(dir).catch(() => null);
      if (!stat || !stat.isDirectory()) continue;
      const meta = await this.readTrashMeta(dir, slug, authorEntry.name);
      if (!meta) continue;
      return { dir, authorDir: authorEntry.name, meta };
    }
    return null;
  }

  private async removeHistoryFor(slug: string): Promise<void> {
    try {
      await fs.rm(this.historyDir(slug), { recursive: true, force: true });
    } catch {
      // ignore
    }
  }

  private async cleanupTrashAuthorDir(authorDir: string): Promise<void> {
    try {
      const dir = join(this.trashRoot(), authorDir);
      const entries = await fs.readdir(dir);
      if (entries.length === 0) await fs.rmdir(dir);
    } catch {
      // ignore
    }
  }

  /** 扫描 `.trash/<作者>/<文章>` 目录，删除超过 5 天的文章（含图片与历史版本） */
  private async purgeExpiredTrashRaw(now = Date.now()): Promise<number> {
    const root = this.trashRoot();
    const authorDirs = await fs
      .readdir(root, { withFileTypes: true })
      .catch(() => []);
    let removed = 0;
    for (const authorEntry of authorDirs) {
      if (!authorEntry.isDirectory() || authorEntry.name.startsWith(".")) {
        continue;
      }
      const authorPath = join(root, authorEntry.name);
      const entries = await fs
        .readdir(authorPath, { withFileTypes: true })
        .catch(() => []);
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
        const slug = entry.name;
        const dir = join(authorPath, slug);
        const meta = isValidSlug(slug)
          ? await this.readTrashMeta(dir, slug, authorEntry.name)
          : null;
        let expiresAt: number;
        if (meta) {
          expiresAt = meta.expiresAt;
        } else {
          const stat = await fs.stat(dir).catch(() => null);
          if (!stat) continue;
          expiresAt = stat.mtimeMs + TRASH_RETENTION_MS;
        }
        if (expiresAt > now) continue;
        try {
          await fs.rm(dir, { recursive: true, force: true });
          if (isValidSlug(slug)) await this.removeHistoryFor(slug);
          removed++;
        } catch (error) {
          logger.warn(
            `[教程] 清理回收站 ${slug} 失败：${(error as Error).message}`,
          );
        }
      }
      await this.cleanupTrashAuthorDir(authorEntry.name);
    }
    if (removed > 0) this.revision++;
    return removed;
  }

  async purgeExpiredTrash(now = Date.now()): Promise<number> {
    await this.ensureReady();
    return this.purgeExpiredTrashRaw(now);
  }

  /** 定时清理超过 5 天的回收站内容，随插件停用自动停止 */
  startTrashCleanup(
    ctx: Context,
    intervalMs = TRASH_CLEANUP_INTERVAL_MS,
  ): void {
    const timer = setInterval(() => {
      void this.purgeExpiredTrash().catch((error) => {
        logger.warn(
          `[教程] 定时清理回收站失败：${(error as Error).message}`,
        );
      });
    }, intervalMs);
    timer.unref?.();
    ctx.on("dispose", () => clearInterval(timer));
  }

  /**
   * 软删除：把文章目录（含 assets）整体移动到
   * `.trash/<authorDir>/<slug>/`，保留 5 天。
   */
  async deleteTutorial(
    slugInput: string,
    author: string,
  ): Promise<{ tutorial: Tutorial; deletedAt: number; expiresAt: number }> {
    const slug = assertSlug(slugInput);
    const owner = requireAuthor(author);
    await this.ensureReady();

    return this.enqueue(slug, async () => {
      await this.ensureReady();
      let loc = await this.locate(slug);
      if (!loc) throw new TutorialError("not-found", "教程不存在");
      const tutorial = await this.readLocation(loc);
      if (!tutorial) throw new TutorialError("not-found", "教程不存在");
      if (tutorial.author !== owner) {
        throw new TutorialError("forbidden", "无权删除他人的教程");
      }
      if (loc.legacy) {
        const migrated = await this.migrateLegacyLocation(loc, tutorial).catch(
          () => null,
        );
        if (!migrated) {
          throw new TutorialError(
            "invalid-input",
            "旧格式教程暂时无法删除，请先保存一次后再试",
          );
        }
        loc = migrated;
        this.invalidateLocations();
      }

      const authorDir = this.assertAuthorDirName(loc.authorDir || "");
      const trashAuthorDir = join(this.trashRoot(), authorDir);
      const trashDir = join(trashAuthorDir, slug);
      if (await fs.stat(trashDir).catch(() => null)) {
        throw new TutorialError("invalid-input", "回收站中已存在同名文章");
      }
      await fs.mkdir(trashAuthorDir, { recursive: true });
      try {
        await fs.rename(loc.articleDir, trashDir);
      } catch (error) {
        try {
          await fs.cp(loc.articleDir, trashDir, { recursive: true });
          const moved = await fs
            .stat(join(trashDir, "index.md"))
            .catch(() => null);
          if (!moved) throw error;
          await fs.rm(loc.articleDir, { recursive: true, force: true });
        } catch {
          await fs
            .rm(trashDir, { recursive: true, force: true })
            .catch(() => undefined);
          throw error;
        }
      }

      const deletedAt = Date.now();
      const expiresAt = deletedAt + TRASH_RETENTION_MS;
      const meta: TrashMeta = {
        slug,
        title: tutorial.title,
        author: tutorial.author,
        authorName: tutorial.authorName,
        deletedAt,
        expiresAt,
        authorDir,
      };
      try {
        await this.atomicWritePath(
          join(trashDir, ".trash.json"),
          JSON.stringify(meta),
        );
      } catch (error) {
        // 元数据写失败则尽量把目录移回原处
        await fs.rename(trashDir, loc.articleDir).catch(async () => {
          await fs.cp(trashDir, loc.articleDir, { recursive: true }).catch(() => undefined);
          await fs.rm(trashDir, { recursive: true, force: true }).catch(() => undefined);
        });
        throw error;
      }
      await this.removeDocFromLibraryTocRaw(tutorial.library, slug).catch(
        (error) => {
          logger.warn(
            `[教程] 从知识库目录移除 ${slug} 失败：${(error as Error).message}`,
          );
        },
      );
      this.invalidateLocations();
      this.revision++;
      return { tutorial, deletedAt, expiresAt };
    });
  }

  /** 当前用户的回收站列表（按删除时间倒序） */
  async listTrash(author: string): Promise<TrashEntry[]> {
    const owner = requireAuthor(author);
    await this.ensureReady();
    await this.purgeExpiredTrashRaw().catch(() => 0);

    const root = this.trashRoot();
    const authorDirs = await fs
      .readdir(root, { withFileTypes: true })
      .catch(() => []);
    const now = Date.now();
    const items: TrashEntry[] = [];
    for (const authorEntry of authorDirs) {
      if (!authorEntry.isDirectory() || authorEntry.name.startsWith(".")) {
        continue;
      }
      const authorPath = join(root, authorEntry.name);
      const entries = await fs
        .readdir(authorPath, { withFileTypes: true })
        .catch(() => []);
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
        const slug = entry.name;
        if (!isValidSlug(slug)) continue;
        const meta = await this.readTrashMeta(
          join(authorPath, slug),
          slug,
          authorEntry.name,
        );
        if (!meta || meta.author !== owner) continue;
        items.push({
          slug: meta.slug,
          title: meta.title,
          author: meta.author,
          authorName: meta.authorName,
          deletedAt: meta.deletedAt,
          expiresAt: meta.expiresAt,
          remainingMs: Math.max(0, meta.expiresAt - now),
        });
      }
    }
    return items.sort((a, b) => b.deletedAt - a.deletedAt);
  }

  /** 从回收站恢复自己的文章（超过 5 天则失败并清理） */
  async restoreTutorial(slugInput: string, author: string): Promise<Tutorial> {
    const slug = assertSlug(slugInput);
    const owner = requireAuthor(author);
    await this.ensureReady();

    return this.enqueue(slug, async () => {
      await this.ensureReady();
      const found = await this.findTrashEntry(slug);
      if (!found) {
        throw new TutorialError("not-found", "回收站中没有这篇教程");
      }
      if (found.meta.author !== owner) {
        throw new TutorialError("forbidden", "无权恢复他人的教程");
      }
      if (found.meta.expiresAt <= Date.now()) {
        await fs
          .rm(found.dir, { recursive: true, force: true })
          .catch(() => undefined);
        await this.removeHistoryFor(slug);
        await this.cleanupTrashAuthorDir(found.authorDir);
        this.revision++;
        throw new TutorialError(
          "not-found",
          `这篇教程已超过 ${TRASH_RETENTION_DAYS} 天保存期，已被永久删除`,
        );
      }

      const authorDir = this.assertAuthorDirName(found.authorDir);
      const targetDir = join(this.dir, authorDir, slug);
      if (await fs.stat(targetDir).catch(() => null)) {
        throw new TutorialError(
          "invalid-input",
          "同一链接标识的教程已存在，无法恢复",
        );
      }
      await fs.mkdir(join(this.dir, authorDir), { recursive: true });
      try {
        await fs.rename(found.dir, targetDir);
      } catch (error) {
        try {
          await fs.cp(found.dir, targetDir, { recursive: true });
          const moved = await fs
            .stat(join(targetDir, "index.md"))
            .catch(() => null);
          if (!moved) throw error;
          await fs.rm(found.dir, { recursive: true, force: true });
        } catch {
          await fs
            .rm(targetDir, { recursive: true, force: true })
            .catch(() => undefined);
          throw error;
        }
      }
      await fs.rm(join(targetDir, ".trash.json"), { force: true }).catch(
        () => undefined,
      );
      await this.cleanupTrashAuthorDir(authorDir);
      this.invalidateLocations();
      this.revision++;
      const restored = await this.readBySlug(slug);
      if (!restored) {
        throw new TutorialError("not-found", "恢复失败，文件可能已损坏");
      }
      let library = restored.library
        ? await this.readLibraryRaw(restored.library)
        : null;
      let finalTutorial = restored;
      if (!library || (library.owner && library.owner !== restored.author)) {
        library = await this.ensureDefaultLibrary(
          restored.author,
          restored.authorName,
        );
        finalTutorial = { ...restored, library: library.id };
        const restoreLoc = await this.locate(slug);
        if (restoreLoc) {
          await this.atomicWritePath(
            restoreLoc.file,
            serializeTutorial(finalTutorial),
          );
        }
      }
      if (!tocHasDoc(library.toc, slug)) {
        await this.addDocToLibraryTocRaw(library.id, slug);
      }
      this.revision++;
      return finalTutorial;
    });
  }

  /** 校验上传图片：扩展名/MIME、非空、大小上限、文件头签名 */
  private async prepareImageUpload(
    upload: UploadedImageInput,
  ): Promise<{ ext: string; size: number }> {
    if (!upload || typeof upload.tempPath !== "string" || !upload.tempPath) {
      throw new TutorialError("invalid-input", "缺少上传文件");
    }
    const ext = detectImageExtension(upload.originalName, upload.mime);
    if (!ext) {
      throw new TutorialError(
        "invalid-input",
        "只支持 png / jpg / jpeg / gif / webp / avif 图片",
      );
    }
    const stat = await fs.stat(upload.tempPath).catch(() => null);
    if (!stat || !stat.isFile() || stat.size <= 0) {
      throw new TutorialError("invalid-input", "上传的图片为空");
    }
    if (stat.size > this.maxImageBytes) {
      throw new TutorialError(
        "too-large",
        `图片超过大小限制（上限 ${Math.max(1, Math.floor(this.maxImageBytes / 1024 / 1024))}MB）`,
      );
    }
    if (!(await matchesImageSignature(upload.tempPath, ext))) {
      throw new TutorialError(
        "invalid-input",
        "图片内容与格式不符（请上传真实的 png / jpg / gif / webp / avif 图片）",
      );
    }
    return { ext, size: stat.size };
  }

  /** 保存图片到 `<authorDir>/<articleId>/assets/`，返回公开访问地址 */
  async saveAsset(
    slugInput: string,
    author: string,
    upload: UploadedImageInput,
  ): Promise<StoredAsset> {
    const slug = assertSlug(slugInput);
    const owner = requireAuthor(author);
    const { ext } = await this.prepareImageUpload(upload);

    await this.ensureReady();
    let loc = await this.locate(slug);
    if (!loc) throw new TutorialError("not-found", "教程不存在");
    const tutorial = await this.readLocation(loc);
    if (!tutorial) throw new TutorialError("not-found", "教程不存在");
    if (tutorial.author !== owner) {
      throw new TutorialError("forbidden", "无权修改他人的教程");
    }
    if (loc.legacy) {
      const migrated = await this.migrateLegacyLocation(loc, tutorial).catch(
        () => null,
      );
      if (migrated) {
        loc = migrated;
        this.invalidateLocations();
      }
    }

    const assetsDir = join(loc.articleDir, "assets");
    await fs.mkdir(assetsDir, { recursive: true });
    const base = safeAssetBaseName(upload.originalName);
    const filename = `${Date.now().toString(36)}-${randomBytes(3).toString("hex")}-${base}.${ext}`;
    const target = join(assetsDir, filename);
    const tmp = join(
      assetsDir,
      `.${filename}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`,
    );
    try {
      await fs.copyFile(upload.tempPath, tmp);
      await fs.rename(tmp, target);
    } catch (error) {
      await fs.rm(tmp, { force: true }).catch(() => undefined);
      throw error;
    }
    this.revision++;
    return {
      filename,
      url: `/tutorials/${slug}/assets/${encodeURIComponent(filename)}`,
    };
  }

  /** 获取图片文件信息（路径 / MIME / 大小），带路径穿越校验 */
  async getAsset(
    slug: string,
    filename: string,
  ): Promise<AssetFileInfo | null> {
    if (!isValidSlug(slug) || !isValidAssetName(filename)) return null;
    const loc = await this.locate(slug);
    if (!loc) return null;

    const assetsDir = resolve(loc.articleDir, "assets");
    const target = resolve(assetsDir, filename);
    if (dirname(target) !== assetsDir || !target.startsWith(assetsDir + sep)) {
      return null;
    }
    const stat = await fs.stat(target).catch(() => null);
    if (!stat || !stat.isFile() || stat.size > HARD_MAX_IMAGE_SIZE) return null;
    return {
      path: target,
      contentType: contentTypeForFilename(filename),
      size: stat.size,
    };
  }

  /** 兼容旧调用：返回根目录扁平文件路径（仅用于校验/测试） */
  filePath(slug: string): string {
    const safeSlug = assertSlug(slug);
    const base = resolve(this.dir);
    const target = resolve(base, `${safeSlug}.md`);
    if (dirname(target) !== base || !target.startsWith(base + sep)) {
      throw new TutorialError("invalid-slug", "非法的教程路径");
    }
    return target;
  }

  private async readRawFromPath(file: string): Promise<string> {
    try {
      return await fs.readFile(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
      throw error;
    }
  }

  private enqueue<T>(slug: string, task: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(slug) ?? Promise.resolve();
    const result = previous.then(task, task);
    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    this.queues.set(slug, tail);
    void tail.then(() => {
      if (this.queues.get(slug) === tail) this.queues.delete(slug);
    });
    return result;
  }

  private async atomicWritePath(file: string, content: string): Promise<void> {
    const folder = dirname(file);
    await fs.mkdir(folder, { recursive: true });
    const tmp = join(
      folder,
      `.${basename(file)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
    );
    try {
      await fs.writeFile(tmp, content, { encoding: "utf8", mode: 0o600 });
      await fs.rename(tmp, file);
    } catch (error) {
      await fs.rm(tmp, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  private historyDir(slug: string): string {
    const safeSlug = assertSlug(slug);
    const base = resolve(this.dir, ".history");
    const target = join(base, safeSlug);
    if (!target.startsWith(base + sep)) {
      throw new TutorialError("invalid-slug", "非法的教程路径");
    }
    return target;
  }

  /** 历史版本按修改时间倒序、同时间按文件名倒序（新文件名可字典序排序） */
  private async listHistoryFiles(dir: string): Promise<string[]> {
    const names = (await fs.readdir(dir)).filter((name) =>
      name.endsWith(".md"),
    );
    const infos = await Promise.all(
      names.map(async (name) => {
        const stat = await fs.stat(join(dir, name)).catch(() => null);
        return { name, mtime: stat?.mtimeMs ?? 0 };
      }),
    );
    return infos
      .sort((a, b) => b.mtime - a.mtime || b.name.localeCompare(a.name))
      .map((item) => item.name);
  }

  /** 启动/首次访问时清理所有文章历史版本，只保留最近 HISTORY_KEEP 份 */
  private async trimAllHistoryRaw(): Promise<number> {
    const base = resolve(this.dir, ".history");
    let entries;
    try {
      entries = await fs.readdir(base, { withFileTypes: true });
    } catch {
      return 0;
    }
    let removed = 0;
    for (const entry of entries) {
      if (!entry.isDirectory() || !isValidSlug(entry.name)) continue;
      const dir = join(base, entry.name);
      try {
        const files = await this.listHistoryFiles(dir);
        for (const name of files.slice(HISTORY_KEEP)) {
          await fs.rm(join(dir, name), { force: true });
          removed++;
        }
      } catch {
        // 单个目录清理失败不影响其它文章
      }
    }
    if (removed > 0) {
      logger.info(
        `[教程] 已清理 ${removed} 份超出上限的历史版本（每篇保留最近 ${HISTORY_KEEP} 份）`,
      );
    }
    return removed;
  }

  private async archiveVersion(slug: string, raw: string): Promise<void> {
    if (!raw) return;
    try {
      const dir = this.historyDir(slug);
      await fs.mkdir(dir, { recursive: true });
      const prefix = new Date().toISOString().replace(/[:.]/g, "-");
      // 文件名始终带 4 位递增序号：同一毫秒内连续保存也保持严格字典序
      let index = 0;
      let name = `${prefix}-${String(index).padStart(4, "0")}.md`;
      while (true) {
        const exists = await fs
          .access(join(dir, name))
          .then(() => true)
          .catch(() => false);
        if (!exists) break;
        index++;
        name = `${prefix}-${String(index).padStart(4, "0")}.md`;
      }
      const file = join(dir, name);
      const tmp = join(dir, `.${name}.tmp`);
      await fs.writeFile(tmp, raw, { encoding: "utf8", mode: 0o600 });
      await fs.rename(tmp, file);

      const entries = await this.listHistoryFiles(dir);
      await Promise.all(
        entries.slice(HISTORY_KEEP).map((entry) =>
          fs.rm(join(dir, entry), { force: true }).catch(() => undefined),
        ),
      );
    } catch (error) {
      // 历史版本只是兜底，归档失败不能影响正常保存
      logger.warn(
        `[教程] 归档旧版本失败（${slug}）：${(error as Error).message}`,
      );
    }
  }
}
