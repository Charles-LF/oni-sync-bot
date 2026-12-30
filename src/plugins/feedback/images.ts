import { createReadStream, promises as fs } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, resolve, sep } from "node:path";
import type { Config } from "../../config";
import type { FeedbackImage } from "../../services/database";
import { getErrorMessage, logger } from "../../utils/tools";
import { stripImageMarkup } from "../../utils/format";

export { stripImageMarkup };

/**
 * 工单图片：保存到磁盘、生成公开 URL，供工单网页与 QQ markdown 卡片展示。
 *
 * 图片文件放 `data/feedback-images/`（与教程数据目录同级），不写入数据库 blob；
 * 工单 / 评论行只记录文件名与宽高（`FeedbackImage` JSON）。
 */

export const MAX_FEEDBACK_IMAGES = 6;
export const DEFAULT_MAX_FEEDBACK_IMAGE_BYTES = 5 * 1024 * 1024;
export const HARD_MAX_FEEDBACK_IMAGE_BYTES = 10 * 1024 * 1024;

const IMAGE_FILE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}\.(png|jpg|jpeg|gif|webp)$/i;
const IMAGE_MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
};

export interface FeedbackImageSource {
  src: string;
  width?: number;
  height?: number;
}

export interface SavedFeedbackImages {
  images: FeedbackImage[];
  failed: number;
  errors: string[];
}

/** 反馈图片目录：默认 `data/feedback-images`（按教程目录的同级目录推导） */
export function resolveFeedbackImageDir(config: Config): string {
  const tutorialDir = resolve(
    process.cwd(),
    config.tutorialDir || "data/tutorials",
  );
  return resolve(dirname(tutorialDir), "feedback-images");
}

/** 图片大小上限：默认 5MB，可在教程图片配置更大时跟随（上限 10MB） */
export function resolveFeedbackImageMaxBytes(config: Config): number {
  const configured = Number(config.tutorialMaxImageSize ?? 0);
  const preferred = Number.isFinite(configured) && configured > 0
    ? Math.max(DEFAULT_MAX_FEEDBACK_IMAGE_BYTES, Math.floor(configured))
    : DEFAULT_MAX_FEEDBACK_IMAGE_BYTES;
  return Math.min(preferred, HARD_MAX_FEEDBACK_IMAGE_BYTES);
}

export function isValidFeedbackImageFile(value: unknown): value is string {
  return typeof value === "string" && IMAGE_FILE_RE.test(value);
}

export function contentTypeForFeedbackImage(filename: string): string {
  const ext = filename.slice(filename.lastIndexOf(".") + 1).toLowerCase();
  return IMAGE_MIME[ext] ?? "application/octet-stream";
}

/** 从 session / 消息元素中提取图片地址（优先 elements，兼容 content 里的 <img>） */
export function extractImageSources(session: any): FeedbackImageSource[] {
  const out: FeedbackImageSource[] = [];
  const seen = new Set<string>();
  const add = (rawSrc: unknown, width?: unknown, height?: unknown) => {
    const src = String(rawSrc ?? "").trim();
    if (!src || seen.has(src)) return;
    seen.add(src);
    const w = Number(width);
    const h = Number(height);
    out.push({
      src,
      ...(Number.isFinite(w) && w > 0 ? { width: w } : {}),
      ...(Number.isFinite(h) && h > 0 ? { height: h } : {}),
    });
  };
  const visit = (node: any): void => {
    if (!node) return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    if (typeof node === "string") {
      for (const match of node.matchAll(/<img\b[^>]*>/gi)) {
        const tag = match[0];
        const src =
          /\bsrc=["']([^"']+)["']/i.exec(tag)?.[1] ??
          /\burl=["']([^"']+)["']/i.exec(tag)?.[1];
        if (src) {
          const width = /\bwidth=["']?(\d+(?:\.\d+)?)/i.exec(tag)?.[1];
          const height = /\bheight=["']?(\d+(?:\.\d+)?)/i.exec(tag)?.[1];
          add(
            src
              .replace(/&amp;/g, "&")
              .replace(/&quot;/g, '"')
              .replace(/&#39;/g, "'"),
            width,
            height,
          );
        }
      }
      return;
    }
    if (typeof node !== "object") return;
    if (node.type === "img" || node.type === "image") {
      add(
        node.attrs?.src ?? node.attrs?.url,
        node.attrs?.width,
        node.attrs?.height,
      );
    }
    if (Array.isArray(node.children)) visit(node.children);
  };

  visit(session?.elements);
  visit(session?.event?.message?.elements);
  visit(session?.content);
  return out.slice(0, MAX_FEEDBACK_IMAGES);
}

function normalizeImageSrc(raw: unknown): string {
  const src = String(raw ?? "").trim();
  if (!src) return "";
  if (/^data:image\/[\w.+-]+;base64,/i.test(src)) return src;
  if (src.startsWith("//")) return `https:${src}`;
  if (/^https?:\/\//i.test(src)) return src;
  if (/^[a-z][a-z0-9+.-]*:/i.test(src)) return "";
  return `https://${src}`;
}

function isPrivateIpv4(host: string): boolean {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!match) return false;
  const parts = match.slice(1).map(Number);
  if (parts.some((part) => part < 0 || part > 255)) return true;
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a >= 224) return true;
  return false;
}

function isPrivateHost(hostname: string): boolean {
  let host = String(hostname ?? "").trim().toLowerCase();
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  host = host.replace(/\.+$/, "");
  if (!host) return true;
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local")
  ) {
    return true;
  }
  if (host.includes(":")) {
    if (host === "::" || host === "::1") return true;
    const mapped = /^::ffff:(.+)$/.exec(host);
    if (mapped) {
      const rest = mapped[1];
      if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(rest)) {
        return isPrivateIpv4(rest);
      }
      const groups = rest.split(":");
      if (groups.length === 2) {
        const hi = parseInt(groups[0], 16);
        const lo = parseInt(groups[1], 16);
        if (Number.isFinite(hi) && Number.isFinite(lo)) {
          const ip = [hi >> 8, hi & 0xff, lo >> 8, lo & 0xff].join(".");
          return isPrivateIpv4(ip);
        }
      }
      return true;
    }
    const first = parseInt(host.split(":")[0] || "0", 16);
    if (Number.isFinite(first)) {
      if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
      if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
      if ((first & 0xff00) === 0xff00) return true; // multicast
    }
    return false;
  }
  if (isPrivateIpv4(host)) return true;
  return false;
}

function parsePng(bytes: Buffer): { width: number; height: number } | null {
  if (
    bytes.length < 24 ||
    bytes[0] !== 0x89 ||
    bytes[1] !== 0x50 ||
    bytes[2] !== 0x4e ||
    bytes[3] !== 0x47 ||
    bytes[4] !== 0x0d ||
    bytes[5] !== 0x0a ||
    bytes[6] !== 0x1a ||
    bytes[7] !== 0x0a
  ) {
    return null;
  }
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  return width > 0 && height > 0 ? { width, height } : null;
}

function parseGif(bytes: Buffer): { width: number; height: number } | null {
  if (bytes.length < 10) return null;
  const head = bytes.subarray(0, 6).toString("ascii");
  if (head !== "GIF87a" && head !== "GIF89a") return null;
  const width = bytes.readUInt16LE(6);
  const height = bytes.readUInt16LE(8);
  return width > 0 && height > 0 ? { width, height } : null;
}

function parseJpeg(bytes: Buffer): { width: number; height: number } | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 9 < bytes.length) {
    if (bytes[offset] !== 0xff) {
      offset++;
      continue;
    }
    const marker = bytes[offset + 1];
    if (
      marker === 0xd8 ||
      marker === 0xd9 ||
      marker === 0x01 ||
      (marker >= 0xd0 && marker <= 0xd7)
    ) {
      offset += 2;
      continue;
    }
    const length = bytes.readUInt16BE(offset + 2);
    if (length < 2) return null;
    const isSof =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf);
    if (isSof) {
      const height = bytes.readUInt16BE(offset + 5);
      const width = bytes.readUInt16BE(offset + 7);
      return width > 0 && height > 0 ? { width, height } : null;
    }
    offset += 2 + length;
  }
  return null;
}

function parseWebp(bytes: Buffer): { width: number; height: number } | null {
  if (
    bytes.length < 30 ||
    bytes.subarray(0, 4).toString("ascii") !== "RIFF" ||
    bytes.subarray(8, 12).toString("ascii") !== "WEBP"
  ) {
    return null;
  }
  const chunk = bytes.subarray(12, 16).toString("ascii");
  if (chunk === "VP8X" && bytes.length >= 30) {
    const width = 1 + bytes.readUIntLE(24, 3);
    const height = 1 + bytes.readUIntLE(27, 3);
    return width > 0 && height > 0 ? { width, height } : null;
  }
  if (chunk === "VP8L" && bytes.length >= 25 && bytes[20] === 0x2f) {
    const bits = bytes.readUInt32LE(21);
    const width = 1 + (bits & 0x3fff);
    const height = 1 + ((bits >> 14) & 0x3fff);
    return width > 0 && height > 0 ? { width, height } : null;
  }
  if (chunk === "VP8 ") {
    for (let i = 20; i + 9 < bytes.length && i < 40; i++) {
      if (bytes[i] === 0x9d && bytes[i + 1] === 0x01 && bytes[i + 2] === 0x2a) {
        const width = bytes.readUInt16LE(i + 3) & 0x3fff;
        const height = bytes.readUInt16LE(i + 5) & 0x3fff;
        return width > 0 && height > 0 ? { width, height } : null;
      }
    }
  }
  return null;
}

/** 识别图片格式、MIME 与宽高（只收常见位图，不接受 SVG/HTML） */
export function parseImageMeta(
  bytes: Buffer,
): { ext: string; mime: string; width?: number; height?: number } | null {
  const png = parsePng(bytes);
  if (png) return { ext: "png", mime: "image/png", ...png };
  const gif = parseGif(bytes);
  if (gif) return { ext: "gif", mime: "image/gif", ...gif };
  const jpeg = parseJpeg(bytes);
  if (jpeg) return { ext: "jpg", mime: "image/jpeg", ...jpeg };
  const webp = parseWebp(bytes);
  if (webp) return { ext: "webp", mime: "image/webp", ...webp };
  return null;
}

function normalizeDimension(value: unknown): number | undefined {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return undefined;
  return Math.round(n);
}

export class FeedbackImageStore {
  readonly dir: string;
  readonly maxBytes: number;

  constructor(dir: string, maxBytes = DEFAULT_MAX_FEEDBACK_IMAGE_BYTES) {
    this.dir = resolve(dir);
    const configured = Number(maxBytes);
    this.maxBytes =
      Number.isFinite(configured) && configured > 0
        ? Math.min(Math.floor(configured), HARD_MAX_FEEDBACK_IMAGE_BYTES)
        : DEFAULT_MAX_FEEDBACK_IMAGE_BYTES;
  }

  /** 校验文件名并返回磁盘路径（防路径穿越） */
  pathFor(filename: unknown): string | null {
    if (!isValidFeedbackImageFile(filename)) return null;
    const target = resolve(this.dir, filename);
    if (!target.startsWith(this.dir + sep)) return null;
    return target;
  }

  async getImage(
    filename: unknown,
  ): Promise<{ path: string; contentType: string; size: number } | null> {
    const path = this.pathFor(filename);
    if (!path) return null;
    const stat = await fs.stat(path).catch(() => null);
    if (!stat || !stat.isFile() || stat.size <= 0) return null;
    return {
      path,
      contentType: contentTypeForFeedbackImage(String(filename)),
      size: stat.size,
    };
  }

  createStream(path: string) {
    return createReadStream(path);
  }

  /** 保存图片字节：校验真实图片格式与大小，按随机文件名原子写入 */
  async saveBytes(
    bytes: Buffer,
    fallback?: { width?: number; height?: number },
  ): Promise<FeedbackImage> {
    if (!bytes || bytes.length === 0) throw new Error("图片为空");
    if (bytes.length > this.maxBytes) {
      throw new Error(
        `图片过大（上限 ${Math.max(1, Math.floor(this.maxBytes / 1024 / 1024))}MB）`,
      );
    }
    const meta = parseImageMeta(bytes);
    if (!meta) {
      throw new Error("只支持 png / jpg / gif / webp 图片");
    }
    const width =
      normalizeDimension(meta.width) ??
      normalizeDimension(fallback?.width) ??
      240;
    const height =
      normalizeDimension(meta.height) ??
      normalizeDimension(fallback?.height) ??
      180;
    await fs.mkdir(this.dir, { recursive: true });
    const filename = `${Date.now().toString(36)}-${randomBytes(6).toString("hex")}.${meta.ext}`;
    const target = resolve(this.dir, filename);
    const tmp = resolve(
      this.dir,
      `.${filename}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`,
    );
    try {
      await fs.writeFile(tmp, bytes, { mode: 0o644 });
      await fs.rename(tmp, target);
    } catch (error) {
      await fs.rm(tmp, { force: true }).catch(() => undefined);
      throw error;
    }
    return { file: filename, width, height };
  }

  /** 读取已保存图片并重新解析宽高（用于校验前端提交的图片元数据） */
  async inspect(file: unknown): Promise<FeedbackImage | null> {
    const path = this.pathFor(file);
    if (!path) return null;
    const stat = await fs.stat(path).catch(() => null);
    if (!stat || !stat.isFile() || stat.size <= 0 || stat.size > this.maxBytes) {
      return null;
    }
    try {
      const bytes = await fs.readFile(path);
      const meta = parseImageMeta(bytes);
      if (!meta) return null;
      return {
        file: String(file),
        ...(normalizeDimension(meta.width)
          ? { width: normalizeDimension(meta.width) }
          : {}),
        ...(normalizeDimension(meta.height)
          ? { height: normalizeDimension(meta.height) }
          : {}),
      };
    } catch {
      return null;
    }
  }

  /** 保存上传的临时文件（multipart 上传用） */
  async saveUploadedFile(tempPath: string): Promise<FeedbackImage> {
    if (!tempPath) throw new Error("缺少上传文件");
    const stat = await fs.stat(tempPath).catch(() => null);
    if (!stat || !stat.isFile() || stat.size <= 0) {
      throw new Error("上传的图片为空");
    }
    if (stat.size > this.maxBytes) {
      throw new Error(
        `图片过大（上限 ${Math.max(1, Math.floor(this.maxBytes / 1024 / 1024))}MB）`,
      );
    }
    const bytes = await fs.readFile(tempPath);
    return this.saveBytes(bytes);
  }

  /** 清理超过指定时间且未被任何工单 / 评论引用的图片（网页上传但未提交） */
  async cleanupOrphanImages(
    referenced: Set<string>,
    olderThanMs: number,
  ): Promise<number> {
    let entries: any[];
    try {
      entries = await fs.readdir(this.dir, { withFileTypes: true });
    } catch {
      return 0;
    }
    let removed = 0;
    for (const entry of entries) {
      if (typeof entry.isFile !== "function" || !entry.isFile()) continue;
      const file = String(entry.name || "");
      if (!isValidFeedbackImageFile(file) || referenced.has(file)) continue;
      const path = this.pathFor(file);
      if (!path) continue;
      const stat = await fs.stat(path).catch(() => null);
      if (!stat || stat.mtimeMs >= olderThanMs) continue;
      try {
        await fs.rm(path, { force: true });
        removed++;
      } catch (error) {
        logger.warn(
          `[反馈] 清理未引用图片失败（${file}）：${getErrorMessage(error)}`,
        );
      }
    }
    return removed;
  }

  /** 删除图片文件（工单过期清理用） */
  async deleteImages(files: string[]): Promise<number> {
    let removed = 0;
    for (const file of new Set(files)) {
      const path = this.pathFor(file);
      if (!path) continue;
      try {
        await fs.rm(path, { force: true });
        removed++;
      } catch (error) {
        logger.warn(
          `[反馈] 删除工单图片失败（${file}）：${getErrorMessage(error)}`,
        );
      }
    }
    return removed;
  }

  /** 保存 data:image/...;base64 图片或远程图片 */
  async saveSource(
    ctx: any,
    source: FeedbackImageSource,
  ): Promise<FeedbackImage> {
    const src = normalizeImageSrc(source.src);
    if (!src) throw new Error("无效的图片地址");
    if (/^data:image\/[\w.+-]+;base64,/i.test(src)) {
      const encoded = src.slice(src.indexOf(",") + 1);
      const bytes = Buffer.from(encoded, "base64");
      return this.saveBytes(bytes, source);
    }
    let parsed: URL;
    try {
      parsed = new URL(src);
    } catch {
      throw new Error("无效的图片地址");
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error("仅支持 http(s) 图片地址");
    }
    if (isPrivateHost(parsed.hostname)) {
      throw new Error("不允许下载内网地址图片");
    }
    const bytes = await this.downloadBytes(parsed.toString());
    return this.saveBytes(bytes, source);
  }

  /** 手动跟随重定向，每一跳都重新校验协议与目标主机，避免重定向 SSRF */
  private async downloadBytes(url: string): Promise<Buffer> {
    let current = url;
    for (let hop = 0; hop <= 5; hop++) {
      const response = await fetch(current, {
        redirect: "manual",
        headers: { "User-Agent": "oni-sync-bot feedback image" },
        signal: AbortSignal.timeout(15_000),
      });
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location");
        if (!location) throw new Error("图片重定向缺少目标地址");
        let next: URL;
        try {
          next = new URL(location, current);
        } catch {
          throw new Error("无效的图片重定向地址");
        }
        if (next.protocol !== "http:" && next.protocol !== "https:") {
          throw new Error("仅支持 http(s) 图片地址");
        }
        if (isPrivateHost(next.hostname)) {
          throw new Error("不允许下载内网地址图片");
        }
        current = next.toString();
        continue;
      }
      if (!response.ok) {
        throw new Error(`下载图片失败：HTTP ${response.status}`);
      }
      const declared = Number(response.headers.get("content-length") ?? 0);
      if (declared > this.maxBytes) {
        throw new Error(
          `图片过大（上限 ${Math.max(1, Math.floor(this.maxBytes / 1024 / 1024))}MB）`,
        );
      }
      const buffer = Buffer.from(await response.arrayBuffer());
      if (buffer.length > this.maxBytes) {
        throw new Error(
          `图片过大（上限 ${Math.max(1, Math.floor(this.maxBytes / 1024 / 1024))}MB）`,
        );
      }
      return buffer;
    }
    throw new Error("图片重定向次数过多");
  }

  /** 批量保存：最多 MAX_FEEDBACK_IMAGES 张，单张失败不影响其它图片与工单 */
  async saveSources(
    ctx: any,
    sources: FeedbackImageSource[],
  ): Promise<SavedFeedbackImages> {
    const unique: FeedbackImageSource[] = [];
    const seen = new Set<string>();
    for (const source of sources ?? []) {
      const src = String(source?.src ?? "").trim();
      if (!src || seen.has(src)) continue;
      seen.add(src);
      unique.push(source);
      if (unique.length >= MAX_FEEDBACK_IMAGES) break;
    }
    const images: FeedbackImage[] = [];
    const errors: string[] = [];
    for (const source of unique) {
      try {
        images.push(await this.saveSource(ctx, source));
      } catch (error) {
        errors.push(getErrorMessage(error));
        logger.warn(
          `[反馈] 保存反馈图片失败（${source.src.slice(0, 80)}）：${getErrorMessage(error)}`,
        );
      }
    }
    return { images, failed: errors.length, errors };
  }
}

/** 网页展示用的相对图片地址 */
export function feedbackImagePath(file: string): string {
  return `/feedback/image/${encodeURIComponent(file)}`;
}

/** QQ 卡片 / 文本格式化用的图片引用（绝对地址） */
export function formatImageRefs(
  images: FeedbackImage[] | undefined,
  baseUrl: string,
): Array<{ url: string; width?: number; height?: number }> {
  const base = String(baseUrl ?? "").trim().replace(/\/+$/, "");
  return (images ?? [])
    .filter((image) => image && isValidFeedbackImageFile(image.file))
    .map((image) => ({
      url: `${base}/feedback/image/${encodeURIComponent(image.file)}`,
      width: image.width,
      height: image.height,
    }));
}
