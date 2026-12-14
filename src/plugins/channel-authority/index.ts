import { Context, Session } from "koishi";
import { TtlCache } from "../../utils/cache";
import { askOnce, textOf, usageNotice } from "../../utils/usage";
import { getErrorMessage, logger } from "../../utils/tools";

/**
 * 频道默认权限：给指定频道配置一个默认权限等级，频道内所有成员发言时
 * 自动获得「自身权限」与「频道默认权限」中的较大值。
 *
 * 不依赖群成员接口，也不写入用户数据：权限只作用于当前这条消息的 session，
 * 离开该频道后自然失效。做法是在权限校验前把 `session.user` 替换成一个
 * **只读视图**（`authority` 取最大值，`$update` 为空操作），因此
 * Koishi 原生的 `authority:N` 校验、`feedback` 等插件读取 `session.user.authority`
 * 都能直接看到提升后的等级。
 */

declare module "@koishijs/core" {
  interface Channel {
    /** 频道默认权限等级（0 / 空 = 不生效） */
    defaultAuthority?: number;
  }
}

/** 频道默认权限字段名（同时用于 `before-attach-channel` 的字段收集） */
export const CHANNEL_AUTHORITY_FIELD = "defaultAuthority";

/** 频道默认权限允许的最大等级（与 Koishi authority 的 0~4 一致） */
export const MAX_CHANNEL_AUTHORITY = 4;

/** 缓存频道配置的时长：配置改动很少，没必要每条消息都查一次库 */
const CHANNEL_CACHE_TTL = 60_000;

/**
 * 取「用户自身权限」与「频道默认权限」的较大值。
 *
 * 纯函数，方便单测：用户权限更高时不会被降级，频道未配置时原样保留。
 */
export function resolveChannelAuthority(
  userAuthority: number | undefined,
  channelAuthority: number | undefined,
): number {
  const user = Number.isFinite(Number(userAuthority)) ? Number(userAuthority) : 0;
  const channel = Number.isFinite(Number(channelAuthority))
    ? Number(channelAuthority)
    : 0;
  return Math.max(user, channel, 0);
}

/**
 * 生成「只读」的用户视图：保留原有字段，只把 `authority` 换成提升后的值。
 *
 * 关键点：`_handleMessage` 结束时会调用 `session.user.$update()` 把观察到的
 * 改动写回数据库。这里提供空实现的 `$update` / `$merge`，保证提升只存在于
 * 本次会话，绝不污染用户原生权限。
 */
export interface ElevatedUser<T> {
  /** Koishi 观察对象接口：写入不会落库（空实现） */
  $diff: Record<string, unknown>;
  $update(): void;
  $merge(patch: Record<string, unknown>): T;
}

export function createElevatedUser<T extends Record<string, any>>(
  user: T,
  authority: number,
): T & ElevatedUser<T> {
  const target: Record<string, any> = {};
  for (const key of Object.keys(user ?? {})) {
    const value = user[key];
    // 观察对象返回的数组是带回调的 Proxy，复制普通数组，避免写回原用户
    target[key] = Array.isArray(value) ? [...value] : value;
  }
  target.authority = authority;

  Object.defineProperties(target, {
    $diff: { value: Object.create(null), configurable: true },
    $update: { value: () => undefined, configurable: true, writable: true },
    $merge: {
      value(patch: Record<string, unknown>) {
        Object.assign(target, patch);
        return target;
      },
      configurable: true,
      writable: true,
    },
  });

  return target as T & ElevatedUser<T>;
}

/**
 * 频道默认权限插件：扩展 `channel` 表、注册全局中间件、提供管理命令。
 */
export class ChannelAuthorityPlugin {
  static readonly inject = {
    database: { required: true },
  };

  private readonly cache = new TtlCache<number>(CHANNEL_CACHE_TTL);

  constructor(private readonly ctx: Context) {
    this.extendChannelModel(ctx);
    this.registerMiddleware(ctx);
    this.registerCommands(ctx);
  }

  /** 给 Koishi 原生 `channel` 表加一个可空字段，旧数据 / 未配置频道不受影响 */
  private extendChannelModel(ctx: Context): void {
    ctx.model.extend("channel", {
      [CHANNEL_AUTHORITY_FIELD]: "unsigned",
    });
    // 让 attach 阶段把默认权限一并读出来，命令里可以直接用 `session.channel.defaultAuthority`
    ctx.on("before-attach-channel", (_session, fields) => {
      fields.add(CHANNEL_AUTHORITY_FIELD);
    });
  }

  /**
   * 全局中间件（prepend，先于命令解析与权限校验执行）。
   *
   * 只读库 + 只替换 `session.user`，异常一律吞掉并继续，绝不影响正常聊天。
   */
  private registerMiddleware(ctx: Context): void {
    ctx.middleware(async (session, next) => {
      try {
        await this.elevate(session);
      } catch (error) {
        logger.debug(`[频道权限] 提升失败：${getErrorMessage(error)}`);
      }
      return next();
    }, true);
  }

  private async elevate(session: Session): Promise<void> {
    // 私聊没有频道概念，频道默认权限不生效
    if (session.isDirect) return;
    if (!session.platform || !session.channelId) return;

    const channelAuthority = await this.readChannelAuthority(
      session.platform,
      session.channelId,
    );
    if (channelAuthority <= 0) return;

    const user = await this.ensureUser(session);
    if (!user) return;

    const effective = resolveChannelAuthority(user.authority, channelAuthority);
    if (effective <= Number(user.authority ?? 0)) return;

    session.user = createElevatedUser(user, effective);
    logger.debug(
      `[频道权限] ${session.channelId} 临时提升 ${session.userId} 权限：` +
        `${Number(user.authority ?? 0)} → ${effective}`,
    );
  }

  /** 读取用户（attach 还没跑时主动查一次，后续 attach 会复用缓存） */
  private async ensureUser(session: Session): Promise<any | undefined> {
    if (session.user) return session.user;
    const observe = (session as any).observeUser;
    if (typeof observe !== "function") return undefined;
    try {
      return await observe.call(session, [
        "id",
        "flag",
        "authority",
        "permissions",
        "locales",
      ]);
    } catch (error) {
      logger.debug(`[频道权限] 读取用户权限失败：${getErrorMessage(error)}`);
      return undefined;
    }
  }

  /** 读频道默认权限（带 60s 缓存；0 / 未配置都返回 0） */
  private async readChannelAuthority(
    platform: string,
    channelId: string,
  ): Promise<number> {
    const database = this.database();
    if (!database) return 0;

    const key = `${platform}:${channelId}`;
    return this.cache.get(key, async () => {
      const channel = await database.getChannel(platform, channelId, [
        CHANNEL_AUTHORITY_FIELD,
      ]);
      const value = Number(channel?.[CHANNEL_AUTHORITY_FIELD] ?? 0);
      return Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
    });
  }

  private database(): any {
    return (this.ctx as any).database;
  }

  private invalidate(platform: string, channelId: string): void {
    this.cache.delete(`${platform}:${channelId}`);
  }

  private registerCommands(ctx: Context): void {
    ctx.command("channel.authority", "查看当前频道的默认权限", { authority: 1 })
      .alias("频道权限")
      .action(async ({ session }) => {
        if (!session || session.isDirect || !session.channelId) {
          return "💬 私聊没有频道信息，频道默认权限不生效。";
        }

        const channelAuthority = await this.readChannelAuthority(
          session.platform,
          session.channelId,
        );
        const userAuthority =
          Number((session.user as any)?.authority ?? 0) || 0;
        const effective = resolveChannelAuthority(userAuthority, channelAuthority);

        return [
          `📋 频道 ${session.channelId}`,
          `• 默认权限：${channelAuthority > 0 ? channelAuthority : "未配置"}`,
          `• 你的自身权限：${userAuthority}`,
          `• 本频道实际生效：${effective}`,
          `• 管理命令：channel.authority.set <0-${MAX_CHANNEL_AUTHORITY}> / channel.authority.clear`,
        ].join("\n");
      });

    ctx
      .command(
        `channel.authority.set [level:string]`,
        `设置当前频道的默认权限（0-${MAX_CHANNEL_AUTHORITY}，0 = 关闭）`,
        { authority: 4 },
      )
      .alias("设置频道权限")
      .action(async ({ session }, rawLevel) => {
        let levelText = textOf(rawLevel);
        if (!levelText) {
          levelText = await askOnce(
            session,
            `请发送权限等级（0-${MAX_CHANNEL_AUTHORITY}，0 = 关闭）：`,
          );
        }

        const value = Number(levelText);
        if (
          !levelText ||
          !Number.isInteger(value) ||
          value < 0 ||
          value > MAX_CHANNEL_AUTHORITY
        ) {
          return usageNotice(`设置频道权限 <0-${MAX_CHANNEL_AUTHORITY}>`, [
            "0：关闭，不提升任何成员权限",
            `1-${MAX_CHANNEL_AUTHORITY}：该频道内成员至少拥有此权限（不会降低更高权限）`,
            "私聊没有频道信息，命令只在群里生效",
          ], "设置频道权限 2");
        }

        if (!session || session.isDirect || !session.channelId) {
          return "💬 私聊没有频道信息，无法设置频道默认权限。";
        }

        const database = this.database();
        if (!database) return "❌ 数据库服务未就绪，无法保存频道配置。";

        try {
          // 已有频道记录用 set；没有则创建（assignee 设为当前 bot，保持自动回复行为）
          const existing = await database.getChannel(
            session.platform,
            session.channelId,
          );
          if (existing) {
            await database.setChannel(session.platform, session.channelId, {
              [CHANNEL_AUTHORITY_FIELD]: value,
            });
          } else {
            await database.createChannel(session.platform, session.channelId, {
              assignee: session.selfId ?? "",
              guildId: session.guildId ?? "",
              createdAt: new Date(),
              [CHANNEL_AUTHORITY_FIELD]: value,
            });
          }
          this.invalidate(session.platform, session.channelId);
        } catch (error) {
          return `❌ 保存失败：${getErrorMessage(error)}`;
        }

        return value > 0
          ? `✅ 已把频道 ${session.channelId} 的默认权限设为 ${value}。`
          : `✅ 已关闭频道 ${session.channelId} 的默认权限。`;
      });

    ctx
      .command("channel.authority.clear", "清除当前频道的默认权限", {
        authority: 4,
      })
      .alias("清除频道权限")
      .action(async ({ session }) => {
        if (!session || session.isDirect || !session.channelId) {
          return "💬 私聊没有频道信息，无法修改频道默认权限。";
        }

        const database = this.database();
        if (!database) return "❌ 数据库服务未就绪，无法保存频道配置。";

        try {
          await database.setChannel(session.platform, session.channelId, {
            [CHANNEL_AUTHORITY_FIELD]: 0,
          });
          this.invalidate(session.platform, session.channelId);
        } catch (error) {
          return `❌ 清除失败：${getErrorMessage(error)}`;
        }

        return `✅ 已清除频道 ${session.channelId} 的默认权限。`;
      });
  }
}
