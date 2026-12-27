import { Schema } from "koishi";

/**
 * 插件配置的唯一声明处：**每个键只允许出现一次**。
 * 新增子插件时把字段归到语义相符的分组，再用 `Pick` / `extends` 引用，
 * 不要重复声明（重复会在控制台出现多份同名字段）。
 */

/** 短链域名与两个站点地址 */
export interface SiteConfig {
  domain: string;
  main_site: string;
  bwiki_site: string;
}

export const SiteConfig: Schema<SiteConfig> = Schema.object({
  domain: Schema.string()
    .description("你的短链域名（必填，如：klei.vip）")
    .default("klei.vip"),
  main_site: Schema.string()
    .description("主站域名（必填，如：oxygennotincluded.wiki.gg）")
    .default("oxygennotincluded.wiki.gg/zh"),
  bwiki_site: Schema.string()
    .description("镜像站域名（必填，如：wiki.biligame.com）")
    .default("wiki.biligame.com/oni"),
});

/** WIKIGG 与 bwiki 的机器人账号 */
export interface AccountConfig {
  ggUsername: string;
  ggPassword: string;
  bwikiusername: string;
  bwikipassword: string;
}

export const AccountConfig: Schema<AccountConfig> = Schema.object({
  ggUsername: Schema.string().description("WIKIGG 用户名").default("1"),
  ggPassword: Schema.string().description("WIKIGG 密码").default("1"),
  bwikiusername: Schema.string().description("bwiki用户名").default("1"),
  bwikipassword: Schema.string().description("bwiki密码").default("1"),
});

/** 同步结果群通知 */
export interface NotifyConfig {
  notifyGroupIds?: string[];
  notifyBotPlatform?: string;
  /** 卡片「同步记录」按钮跳转的控制台地址；留空用 https://<domain>/ */
  notifyConsoleUrl?: string;
  /** 每个频道每分钟最多发送多少条主动消息（QQ 官方单群 20 条/分钟） */
  notifyPerMinute?: number;
  /** 每个频道每天最多发送多少条主动消息（QQ 官方单群 1000 条/天） */
  notifyDailyLimit?: number;
  /** 待推送队列超过这个条数就降级成一条汇总，不再逐条发 */
  notifyBurstThreshold?: number;
  /**
   * 每个频道每月主动消息上限（0 = 不限制）。
   *
   * QQ 官方的「主动消息」按月计额度，管理员隔几小时回复工单时用的就是主动消息；
   * 额度用尽后平台会直接拒发，这里提前拦住并告警，避免把配额耗在可聚合的通知上。
   */
  notifyMonthlyLimit?: number;
}

export const NotifyConfig: Schema<NotifyConfig> = Schema.object({
  notifyGroupIds: Schema.array(Schema.string())
    .description(
      '最近更改卡片的推送群频道ID列表，如 ["group:123456"]，留空则不推送',
    )
    .default([]),
  notifyBotPlatform: Schema.string()
    .description("推送 bot 的平台标识，默认 qq")
    .default("qq"),
  notifyConsoleUrl: Schema.string()
    .description("卡片「同步记录」按钮跳转地址（控制台首页），留空则用短链域名根路径")
    .default(""),
  notifyPerMinute: Schema.natural()
    .description(
      "每个频道每分钟最多发送多少条主动消息。QQ 官方单群限制 20 条/分钟，调低更保守",
    )
    .default(20)
    .min(1)
    .max(60),
  notifyDailyLimit: Schema.natural()
    .description(
      "每个频道每天最多发送多少条主动消息。QQ 官方单群限制 1000 条/天，默认留 10 条余量",
    )
    .default(990)
    .min(1)
    .max(100000),
  notifyBurstThreshold: Schema.natural()
    .description(
      "待推送队列超过该条数时降级为一条汇总消息（只推前 5 条摘要），剩余详情仅入库",
    )
    .default(10)
    .min(1)
    .max(100),
  notifyMonthlyLimit: Schema.natural()
    .description(
      "每个频道每月主动消息上限（0 = 不限制）。QQ 的主动消息按月计额度，用完平台会拒发；" +
        "工单回复这类隔几小时才发的消息属于主动消息，留一点余量更稳妥",
    )
    .default(0)
    .min(0)
    .max(1000000),
});

/** 反馈工单 */
export interface FeedbackConfig {
  /** 同一用户两次提交的最小间隔（分钟），0 = 关闭冷却 */
  feedbackCooldownMinutes?: number;
  /** 新工单提醒推送到哪些群；留空则用 notifyGroupIds */
  feedbackNotifyGroupIds?: string[];
  /** 新工单提醒卡片里 @ 谁（管理员 openid），留空则不 @ */
  feedbackNotifyUserIds?: string[];
  /** 每日工单提醒 cron；留空则关闭 */
  feedbackDailyReportCron?: string;
  /** 每日工单提醒最多列出多少条待处理工单 */
  feedbackDailyReportLimit?: number;
  /** 关闭工单所需的最小权限等级（Koishi authority，默认 2） */
  feedbackCloseAuthority?: number;
}

export const FeedbackConfig: Schema<FeedbackConfig> = Schema.object({
  feedbackCooldownMinutes: Schema.natural()
    .description(
      "同一用户两次提交反馈的最小间隔（分钟），0 表示不限制。用于防止恶意刷屏把库写爆",
    )
    .default(10)
    .min(0)
    .max(1440),
  feedbackNotifyGroupIds: Schema.array(Schema.string())
    .description(
      '新工单提醒推送群（管理员群），留空则沿用 notifyGroupIds。填 ["group:xxx"] 这样的完整频道 ID',
    )
    .default([]),
  feedbackNotifyUserIds: Schema.array(Schema.string())
    .description(
      "新工单提醒卡片里 @ 的管理员（QQ openid / 用户 ID），留空则不 @",
    )
    .default([]),
  feedbackDailyReportCron: Schema.string()
    .description(
      "每日工单提醒 cron 表达式（默认每天 00:00 推送待处理工单汇总），留空则不推送",
    )
    .default("0 0 * * *"),
  feedbackDailyReportLimit: Schema.natural()
    .description("每日工单提醒最多列出多少条待处理工单（其余只显示数量）")
    .default(20)
    .min(1)
    .max(100),
  feedbackCloseAuthority: Schema.natural()
    .description(
      "关闭工单所需的最小权限等级（Koishi authority，默认 2 = 管理员）。" +
        "回复与补充讨论不受此限制，只有关单需要",
    )
    .default(2)
    .min(1)
    .max(4),
});

/** 定时任务 */
export interface ScheduleConfig {
  updateCron?: string;
  /** 每日兜底扫描（全量元数据比对） */
  syncFallbackCron?: string;
}

export const ScheduleConfig: Schema<ScheduleConfig> = Schema.object({
  updateCron: Schema.string()
    .description("页面缓存自动更新 cron 表达式（默认每天凌晨 2 点）")
    .default("0 2 * * *"),
  syncFallbackCron: Schema.string()
    .description(
      "每日兜底扫描 cron（全量元数据比对，补齐停机期间漏掉的更改；默认每天 04:00）",
    )
    .default("0 4 * * *"),
});

/** 增量同步（变更检测） */
export interface DeltaSyncConfig {
  syncCron: string;
  syncLogLimit: number;
  syncMaxPagesPerRun: number;
  syncMaxImagesPerRun: number;
  syncOverlapSeconds: number;
  syncFallbackHours: number;
  syncTaskLogLimit: number;
  syncRunKeep: number;
  syncImageVersionCleanupPerRun: number;
}

export const DeltaSyncConfig: Schema<DeltaSyncConfig> = Schema.object({
  syncCron: Schema.string()
    .description("增量对账 cron 表达式（默认每小时第 15 分）")
    .default("15 * * * *"),
  syncLogLimit: Schema.natural()
    .description("最近更改记录的保留条数（控制台列表上限）")
    .default(5000)
    .min(200)
    .max(50000),
  syncMaxPagesPerRun: Schema.natural()
    .description("单轮最多执行的页面数，剩余条目留给下一轮")
    .default(300)
    .min(1)
    .max(5000),
  syncMaxImagesPerRun: Schema.natural()
    .description("单轮最多执行的图片数")
    .default(100)
    .min(1)
    .max(2000),
  syncOverlapSeconds: Schema.natural()
    .description(
      "recentchanges 查询起点向前回看的秒数（抵消写入延迟与时钟差，默认 600 = 10 分钟）",
    )
    .default(600)
    .max(3600),
  syncFallbackHours: Schema.natural()
    .description(
      "还没有 recentchanges 游标时回看的小时数；更早的差异由每日兜底扫描补齐",
    )
    .default(24)
    .min(1)
    .max(720),
  syncTaskLogLimit: Schema.natural()
    .description(
      "任务详情里每次运行保留的日志条数，超出按时间清理最早的记录",
    )
    .default(500)
    .min(100)
    .max(5000),
  syncRunKeep: Schema.natural()
    .description("任务详情保留最近多少次运行（含其条目与日志）")
    .default(20)
    .min(5)
    .max(200),
  syncImageVersionCleanupPerRun: Schema.natural()
    .description(
      "每次全量对账最多清理多少张图片的历史版本（0 = 关闭）。" +
        "上传成功后总会立即清理；这里是给升级前遗留的存量版本兜底，避免一次删太多触发风控",
    )
    .default(200)
    .min(0)
    .max(2000),
});

/** 教程系统（文件系统存储，无数据库表） */
export interface TutorialConfig {
  /** 教程页面 / 登录页对外地址，留空则回退到 domain / server.selfUrl */
  tutorialBaseUrl?: string;
  /** 教程 Markdown 文件目录（相对 Koishi 运行目录） */
  tutorialDir?: string;
  /** 单篇教程文件大小上限（字节，最大 2MB） */
  tutorialMaxFileSize?: number;
  /** 单张图片上传大小上限（字节，默认 2MB） */
  tutorialMaxImageSize?: number;
  /** 公开知识库广场 / 文章列表每页条数（默认 8） */
  tutorialPageSize?: number;
  /** 教程管理员用户 ID 列表（与个人中心显示的用户 ID 一致） */
  tutorialAdminIds?: string[];
}

export const TutorialConfig: Schema<TutorialConfig> = Schema.object({
  tutorialBaseUrl: Schema.string()
    .description(
      "教程系统对外访问地址（如 https://klei.vip），用于登录页和公开页链接；留空则沿用 domain，再退回 server.selfUrl",
    )
    .default(""),
  tutorialDir: Schema.string()
    .description(
      "教程数据目录（按 作者目录/<文章id>/index.md 与 assets/ 存放，相对 Koishi 运行目录）",
    )
    .default("data/tutorials"),
  tutorialMaxFileSize: Schema.natural()
    .description("单篇教程 Markdown 文件大小上限（字节，最大 2MB）")
    .default(2 * 1024 * 1024)
    .min(1024)
    .max(2 * 1024 * 1024),
  tutorialMaxImageSize: Schema.natural()
    .description("单张教程图片上传大小上限（字节，默认 2MB；编辑器会先压缩大图）")
    .default(2 * 1024 * 1024)
    .min(64 * 1024)
    .max(50 * 1024 * 1024),
  tutorialPageSize: Schema.natural()
    .description("公开知识库广场与全部文章列表每页显示的数量")
    .default(8)
    .min(1)
    .max(50),
  tutorialAdminIds: Schema.array(Schema.string())
    .description(
      "教程管理员用户 ID 列表（QQ 登录后可在个人中心查看用户 ID）。管理员可下架所有文章、封禁/解封用户，并在网站内显示管理员标识",
    )
    .default([]),
});

/** 服务运维面板（控制台 /admin，需要 4 级权限） */
export interface OpsConfig {
  /** Koishi 的 systemd 单元名（默认 koishi） */
  opsKoishiService?: string;
  /** Caddy 的 systemd 单元名（默认 caddy） */
  opsCaddyService?: string;
  /** 是否通过 sudo -n 调用 systemctl；部署脚本会为 koishi 用户配置精确白名单 */
  opsUseSudo?: boolean;
}

export const OpsConfig: Schema<OpsConfig> = Schema.object({
  opsKoishiService: Schema.string()
    .description("Koishi 的 systemd 服务名（默认 koishi，对应 koishi.service）")
    .default("koishi"),
  opsCaddyService: Schema.string()
    .description("Caddy 的 systemd 服务名（默认 caddy，对应 caddy.service）")
    .default("caddy"),
  opsUseSudo: Schema.boolean()
    .description(
      "是否通过 sudo -n 调用 systemctl。部署脚本以普通用户 koishi 运行服务并配置 NOPASSWD 白名单，保持开启即可",
    )
    .default(true),
});

/** 完整配置 = 各分组之并集，顺序即控制台展示顺序 */
export interface Config
  extends AccountConfig,
    SiteConfig,
    NotifyConfig,
    FeedbackConfig,
    ScheduleConfig,
    DeltaSyncConfig,
    TutorialConfig,
    OpsConfig {}

export const Config: Schema<Config> = Schema.intersect([
  AccountConfig,
  SiteConfig,
  NotifyConfig,
  FeedbackConfig,
  ScheduleConfig,
  DeltaSyncConfig,
  TutorialConfig,
  OpsConfig,
] as const);
