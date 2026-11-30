/** Wiki 数据看板：控制台接口的数据结构（与后端 RankResult 对齐） */

export interface KeywordRankRow {
  keyword: string;
  count: number;
}

export interface EditorRankRow {
  user: string;
  edits: number;
  bytes: number;
}

export interface RankResult<T> {
  entries: T[];
  /** 时间窗口（天） */
  days: number;
  /** 返回条数上限 */
  limit: number;
  /** 参与聚合的总量（关键字为查询次数，编辑为编辑次数） */
  total: number;
}
