import { randomBytes } from "node:crypto";

/**
 * 知识库（语雀风格）：知识库 → 目录树（分组 / 文档）→ 文档。
 *
 * - 知识库元数据与目录树存放在 `data/tutorials/.libraries/<id>.json`；
 * - 文档通过 frontmatter 的 `library` 字段归属到唯一知识库；
 * - 分组与文档都可以嵌套，建议最多 4 层，支持手动排序；
 * - 本文件只做纯数据校验 / 树操作，不直接读写文件，避免和 storage 循环依赖。
 */

export interface LibraryTocDocNode {
  id: string;
  type: "doc";
  slug: string;
}

export interface LibraryTocGroupNode {
  id: string;
  type: "group";
  title: string;
  children: LibraryTocNode[];
}

export type LibraryTocNode = LibraryTocDocNode | LibraryTocGroupNode;

export interface KnowledgeBase {
  id: string;
  name: string;
  description: string;
  owner: string;
  ownerName: string;
  isDefault: boolean;
  createdAt: string;
  updatedAt: string;
  toc: LibraryTocNode[];
}

export const MAX_LIBRARY_NAME_LENGTH = 80;
export const MAX_LIBRARY_DESCRIPTION_LENGTH = 500;
export const MAX_LIBRARIES_PER_USER = 30;
export const MAX_TOC_DEPTH = 4;
export const MAX_TOC_NODES = 500;
export const MAX_TOC_GROUP_TITLE_LENGTH = 80;

const DOC_SLUG_RE = /^[a-z0-9-]+$/;
const NODE_ID_RE = /^[a-z0-9_-]{1,40}$/;

export function isValidLibraryId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 64 &&
    DOC_SLUG_RE.test(value)
  );
}

export function isValidTocDocSlug(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 64 &&
    DOC_SLUG_RE.test(value)
  );
}

export function generateTocNodeId(): string {
  return randomBytes(6).toString("hex");
}

export function normalizeLibraryName(value: unknown): string {
  const text =
    typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
  return text.slice(0, MAX_LIBRARY_NAME_LENGTH);
}

export function normalizeLibraryDescription(value: unknown): string {
  const text = typeof value === "string" ? value.trim() : "";
  return text.slice(0, MAX_LIBRARY_DESCRIPTION_LENGTH);
}

function normalizeGroupTitle(value: unknown): string {
  const text =
    typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
  return (text || "未命名分组").slice(0, MAX_TOC_GROUP_TITLE_LENGTH);
}

export interface SanitizedToc {
  ok: true;
  toc: LibraryTocNode[];
}

export interface InvalidToc {
  ok: false;
  error: string;
}

/** 校验并清理前端提交的目录树，限制层级 / 节点数 / 重复文档 */
export function sanitizeToc(raw: unknown): SanitizedToc | InvalidToc {
  if (!Array.isArray(raw)) {
    return { ok: false, error: "目录必须是数组" };
  }
  const seenIds = new Set<string>();
  const seenSlugs = new Set<string>();
  let total = 0;

  const visit = (nodes: unknown, depth: number): LibraryTocNode[] | InvalidToc => {
    if (!Array.isArray(nodes)) {
      return { ok: false, error: "目录节点必须是数组" };
    }
    const result: LibraryTocNode[] = [];
    for (const rawNode of nodes) {
      if (!rawNode || typeof rawNode !== "object" || Array.isArray(rawNode)) {
        return { ok: false, error: "目录节点格式不正确" };
      }
      if (depth > MAX_TOC_DEPTH) {
        return { ok: false, error: `目录最多支持 ${MAX_TOC_DEPTH} 层` };
      }
      total++;
      if (total > MAX_TOC_NODES) {
        return { ok: false, error: `目录节点不能超过 ${MAX_TOC_NODES} 个` };
      }
      const node = rawNode as Record<string, unknown>;
      const rawId = typeof node.id === "string" ? node.id.trim() : "";
      const id = NODE_ID_RE.test(rawId) ? rawId : generateTocNodeId();
      if (seenIds.has(id)) {
        return { ok: false, error: "目录中存在重复的节点 ID" };
      }
      seenIds.add(id);

      const type = node.type;
      if (type === "doc") {
        const slug = typeof node.slug === "string" ? node.slug.trim() : "";
        if (!isValidTocDocSlug(slug)) {
          return { ok: false, error: "目录中存在无效的文档 ID" };
        }
        if (seenSlugs.has(slug)) {
          return { ok: false, error: "同一篇文档不能重复出现在目录中" };
        }
        seenSlugs.add(slug);
        result.push({ id, type: "doc", slug });
      } else if (type === "group") {
        if (depth >= MAX_TOC_DEPTH) {
          return { ok: false, error: `目录最多支持 ${MAX_TOC_DEPTH} 层` };
        }
        const children = visit(node.children ?? [], depth + 1);
        if (!Array.isArray(children)) return children;
        result.push({
          id,
          type: "group",
          title: normalizeGroupTitle(node.title),
          children,
        });
      } else {
        return { ok: false, error: "目录节点类型只能是分组或文档" };
      }
    }
    return result;
  };

  const toc = visit(raw, 1);
  if (!Array.isArray(toc)) return toc;
  return { ok: true, toc };
}

/** 深度优先展开所有文档节点（即知识库目录中的阅读顺序） */
export function flattenTocDocs(toc: LibraryTocNode[]): LibraryTocDocNode[] {
  const docs: LibraryTocDocNode[] = [];
  const visit = (nodes: LibraryTocNode[]) => {
    for (const node of nodes) {
      if (node.type === "doc") docs.push(node);
      else visit(node.children);
    }
  };
  visit(toc);
  return docs;
}

export function tocHasDoc(toc: LibraryTocNode[], slug: string): boolean {
  return flattenTocDocs(toc).some((node) => node.slug === slug);
}

/** 公开页只保留已发布文档，并移除因此变空的分组 */
export function filterPublicToc(
  toc: LibraryTocNode[],
  availableSlugs: Set<string>,
): LibraryTocNode[] {
  const result: LibraryTocNode[] = [];
  for (const node of toc) {
    if (node.type === "doc") {
      if (availableSlugs.has(node.slug)) result.push(node);
      continue;
    }
    const children = filterPublicToc(node.children, availableSlugs);
    if (children.length > 0) {
      result.push({ ...node, children });
    }
  }
  return result;
}

/** 从目录中移除某篇文档（不会删除空分组） */
export function removeDocFromToc(
  toc: LibraryTocNode[],
  slug: string,
): LibraryTocNode[] {
  const result: LibraryTocNode[] = [];
  for (const node of toc) {
    if (node.type === "doc") {
      if (node.slug !== slug) result.push(node);
    } else {
      result.push({
        ...node,
        children: removeDocFromToc(node.children, slug),
      });
    }
  }
  return result;
}

function insertIntoGroup(
  nodes: LibraryTocNode[],
  parentId: string,
  docNode: LibraryTocDocNode,
): boolean {
  for (const node of nodes) {
    if (node.type !== "group") continue;
    if (node.id === parentId) {
      node.children.push(docNode);
      return true;
    }
    if (insertIntoGroup(node.children, parentId, docNode)) return true;
  }
  return false;
}

/** 把文档追加到根目录或指定分组；返回新目录；分组不存在时返回 null */
export function appendDocToToc(
  toc: LibraryTocNode[],
  slug: string,
  parentId?: string,
): LibraryTocNode[] | null {
  if (tocHasDoc(toc, slug)) return cloneToc(toc);
  const clone = cloneToc(toc);
  const docNode: LibraryTocDocNode = {
    id: generateTocNodeId(),
    type: "doc",
    slug,
  };
  if (parentId) {
    if (!insertIntoGroup(clone, parentId, docNode)) return null;
  } else {
    clone.push(docNode);
  }
  return clone;
}

export function cloneToc(toc: LibraryTocNode[]): LibraryTocNode[] {
  return toc.map((node) =>
    node.type === "doc"
      ? { ...node }
      : { ...node, children: cloneToc(node.children) },
  );
}

export function tocDepth(toc: LibraryTocNode[]): number {
  let max = 0;
  const visit = (nodes: LibraryTocNode[], depth: number) => {
    for (const node of nodes) {
      max = Math.max(max, depth);
      if (node.type === "group") visit(node.children, depth + 1);
    }
  };
  visit(toc, 1);
  return max;
}

export function countTocDocs(toc: LibraryTocNode[]): number {
  return flattenTocDocs(toc).length;
}
