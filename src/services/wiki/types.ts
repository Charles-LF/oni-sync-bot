/**
 * Wiki 客户端用到的全部数据结构。
 *
 * 与 `WikiService` 分开放置，是为了让同步层可以只依赖类型而不拖入 mwn / cheerio。
 */
export type WikiSite = "gg" | "bwiki";
/** source = WIKIGG（原站），target = bwiki（镜像站） */
export type WikiSide = "source" | "target";

export interface PageTitle {
  pageid: number;
  title: string;
}

export interface RecentChangeItem {
  rcid?: number;
  revid?: number;
  old_revid?: number;
  parentid?: number;
  pageid?: number;
  title?: string;
  user?: string;
  timestamp?: string;
  comment?: string;
  oldlen?: number;
  newlen?: number;
  ns?: number;
  type?: string;
  /** log 事件的类型：delete / move / upload … */
  logtype?: string;
  logaction?: string;
  logid?: number;
}

/** 源站元数据（只读元数据，绝不读正文） */
export interface PageMeta {
  title: string;
  pageid: number;
  revid: string;
  length: number;
}

/** 目标站元数据：有 `missing` 表示页面不存在 */
export interface TargetPageMeta {
  title: string;
  missing: boolean;
  revid: string;
  length: number;
  /** 最新一次编辑摘要（用于解析快照标记） */
  comment: string;
}

export interface ImageMeta {
  title: string;
  sha1: string;
  timestamp: string;
}

export interface ImageInfo {
  url: string;
  sha1: string;
  size?: number;
  timestamp?: string;
  mime?: string;
}

export interface BatchImageInfo extends ImageInfo {
  title: string;
}

/** 目标站图片信息：当前版本 sha1 + 归档版本（可清理的旧版本） */
export interface TargetImageInfo {
  sha1: string;
  missing: boolean;
  archived: string[];
}

export interface PageContributor {
  contributor: string;
  /** 原始 ISO 时间串 */
  timestamp: string;
  /** 已格式化的北京时间 */
  changeTime: string;
}

export interface SiteConfig {
  name: string;
  api: string;
  username: string;
  password: string;
  userAgent: string;
}
