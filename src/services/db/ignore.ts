import type { Context } from "koishi";
import {
  DEFAULT_IGNORE_RULES,
  DuplicateIgnoreRuleError,
  IgnoreRuleNotFoundError,
  IgnoreRuleSet,
  IGNORE_SEED_VERSION,
  normalizeIgnoreName,
  parseIgnoreType,
  requireIgnoreName,
  type IgnoreRule,
  type IgnoreType,
  type StoredIgnoreRule,
} from "../../utils/ignore";
import { getErrorMessage, logger } from "../../utils/tools";
import type { SyncIgnoreRow } from "../DatabaseService";
import { SYNC_CONFIG_KEYS } from "./shared";

function toStoredRule(row: SyncIgnoreRow): StoredIgnoreRule {
  return {
    id: row.id,
    type: row.type as IgnoreType,
    name: row.name,
    reason: row.reason ?? "",
    createdAt: row.createdAt,
  };
}

/**
 * 忽略规则的数据访问：规则表 + 默认规则补种 + 编译后的规则集。
 *
 * 对外由 DatabaseService 同名方法转发。
 */
export class IgnoreRepository {
  constructor(private readonly ctx: Context) {}

  async listIgnoreRules(type?: IgnoreType): Promise<StoredIgnoreRule[]> {
    const rows = await this.ctx.database.get(
      "sync_ignore",
      type ? { type } : {},
      { sort: { createdAt: "desc" } },
    );
    return rows.map(toStoredRule);
  }

  async findIgnoreRule(
    type: IgnoreType,
    name: string,
  ): Promise<StoredIgnoreRule | undefined> {
    const normalized = normalizeIgnoreName(type, name);
    if (!normalized) return undefined;
    const rows = await this.ctx.database.get("sync_ignore", { type, normalized });
    return rows[0] ? toStoredRule(rows[0]) : undefined;
  }

  async insertIgnoreRule(rule: IgnoreRule): Promise<StoredIgnoreRule> {
    const name = rule.name.trim();
    const normalized = normalizeIgnoreName(rule.type, name);
    const createdAt = Date.now();
    const created = await this.ctx.database.create("sync_ignore", {
      type: rule.type,
      name,
      normalized,
      reason: (rule.reason ?? "").trim(),
      createdAt,
    });

    if (created?.id) return toStoredRule(created);

    const stored = await this.findIgnoreRule(rule.type, name);
    if (!stored) throw new Error(`忽略规则写入后读取失败：${rule.type}/${name}`);
    return stored;
  }

  async deleteIgnoreRule(type: IgnoreType, name: string): Promise<number> {
    const normalized = normalizeIgnoreName(type, name);
    if (!normalized) return 0;
    const result = await this.ctx.database.remove("sync_ignore", {
      type,
      normalized,
    });
    return result?.removed ?? 0;
  }

  async addIgnoreRule(input: {
    type: string;
    name: string;
    reason?: string;
  }): Promise<StoredIgnoreRule> {
    const type = parseIgnoreType(input.type);
    const name = requireIgnoreName(type, input.name);
    const existing = await this.findIgnoreRule(type, name);
    if (existing) throw new DuplicateIgnoreRuleError(existing);

    return this.insertIgnoreRule({
      type,
      name,
      reason: (input.reason ?? "").trim(),
    });
  }

  async removeIgnoreRule(input: {
    type: string;
    name: string;
  }): Promise<string> {
    const type = parseIgnoreType(input.type);
    const name = requireIgnoreName(type, input.name);
    const removed = await this.deleteIgnoreRule(type, name);
    if (removed === 0) throw new IgnoreRuleNotFoundError(type, name);
    return `已移除忽略规则 ${type}/${name}`;
  }

  /** 内置规则只在版本变化时补种一次 */
  async seedIgnoreDefaults(
    version: string = IGNORE_SEED_VERSION,
    rules: readonly IgnoreRule[] = DEFAULT_IGNORE_RULES,
  ): Promise<number> {
    const rows = await this.ctx.database.get("sync_config", {
      key: SYNC_CONFIG_KEYS.ignoreSeedVersion,
    });
    if (rows[0]?.value === version) return 0;

    let inserted = 0;
    for (const rule of rules) {
      if (await this.findIgnoreRule(rule.type, rule.name)) continue;
      await this.insertIgnoreRule(rule);
      inserted += 1;
    }

    await this.ctx.database.upsert("sync_config", [
      { key: SYNC_CONFIG_KEYS.ignoreSeedVersion, value: version },
    ]);
    return inserted;
  }

  async loadIgnoreRuleSet(): Promise<IgnoreRuleSet> {
    try {
      return new IgnoreRuleSet(await this.listIgnoreRules());
    } catch (error) {
      logger.warn(
        `读取忽略规则失败，本轮不应用动态规则：${getErrorMessage(error)}`,
      );
      return new IgnoreRuleSet();
    }
  }
}
