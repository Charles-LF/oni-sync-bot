# koishi-plugin-oni-sync-bot

[![npm](https://img.shields.io/npm/v/koishi-plugin-oni-sync-bot?style=flat-square)](https://www.npmjs.com/package/koishi-plugin-oni-sync-bot)
[![Koishi](https://img.shields.io/badge/koishi-plugin-42b983?style=flat-square)](https://koishi.chat)
[![License](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**缺氧 Wiki 镜像站同步机器人插件** — 把 [oxygennotincluded.wiki.gg](https://oxygennotincluded.wiki.gg)（下称 **GG 原站**）的内容**单向镜像**到 B站 Wiki（下称 **bwiki**），并提供拼音页面查询、教程博客与编辑器、短链接跳转与通配转发。

> 同步方向是 **GG 原站 → bwiki 单向**，不会把 bwiki 的改动回写原站。

## ✨ 核心功能

### 📄 Wiki 同步

- **双站点登录** — 同时登录 GG 原站与 bwiki，登录失败自动重试（3 次，间隔 5 秒）
- **透明重登录** — 请求过程中一旦发现登录态失效（`assert=user`），自动重新登录并**重放该请求**，调用方无感知
- **页面同步** — 单个页面 / 全量页面（全量仅保留为手动命令，不再定时跑）
- **模块 / 模板同步（只检测 + 人工处理）** — `Module:`（828）与 `Template:`（10）命名空间
  **永不自动写镜像站**（模块含 `Dev:` → `Module:Dev/` 路径映射）：
  - 首次运行只把源站当前版本记进快照当作基线，**不提醒**
  - 之后每小时跟着 `recentchanges`、每天兜底做全量比对，发现源站版本变化就生成**一张汇总工单**
    （模块与模板各一张），列出需要处理的条目（同一时间只保留一张未关闭工单，已列过的条目不重复提醒）
  - 管理员用 `sync.module` / `sync.template` 逐个同步，或直接关单；
    **关单即视为源站与镜像站已同步**，版本自动推进
- **图片同步** — 下载原站图片并上传到 bwiki，支持 SHA1 比对跳过与旧版本清理；
  上传 / 覆盖都会清掉历史版本，每日对账还会按限额补清升级前遗留的旧版本
- **贡献者同步** — 单页 / 全量同步贡献者与最后修改时间
- **增量对账（默认调度）** — 拉取 `recentchanges`（含 `log` 事件），与**本地快照**逐条比对；
  图片上传 / 覆盖、删除都会从 `log` 事件进入同一套处理，只有源站版本与快照记录的
  `last_synced_version` 不同的条目才入队。不再依赖时间水位保证正确性
- **本地快照（`sync_snapshot`）** — 每个页面 / 图片 / 模块记录「已同步到哪个源站版本」
  （页面存 `revid`、图片存 `sha1`），服务器停机十几天后靠每日兜底扫描即可自动补齐
- **每日兜底扫描** — 凌晨全量比对原站与 BWiki 元数据，把停机期间漏掉的差异重新入队
- **执行安全** — 串行写 BWiki + 随机抖动、单条失败 3 次自动熔断、全局互斥锁 1 小时超时回收

### ⚙️ 同步运维面板（控制台首页 `/`）

- **三个任务卡片** — 增量对账 / 每日兜底扫描（自动，只读）/ 手动全量对账（可开始 / 暂停 / 继续 / 停止）
- **状态清晰** — `idle` / `reconciling`（比对中）/ `syncing`（同步中），卡片直接展示
  「已比对 / 发现差异 / 成功 / 失败」四项计数；顶部「本地快照 / 待同步 / 已熔断」
  在扫描过程中**实时增长**，不必等任务结束
- **协作式取消** — 只在两个条目之间检查，不会打断进行中的 mwn 请求
- **概览卡片可点** — 顶部「待同步」「已熔断」「忽略规则」点开明细抽屉：搜索、分页、单条**重试 / 立即同步 / 忽略**、
  全部重试（控制台操作需要**权限 2**）。「立即同步」的结果一定会落到快照：成功写入源站版本并标记已同步，
  失败回到待重试队列（页面 / 图片下一轮自动重试，模块需再次手动点一次），连续 3 次失败转为已熔断
- **实时进度** — 阶段、进度条、当前处理条目
- **任务详情抽屉** — 本次运行的成功 / 跳过 / 失败条目（含具体原因）+ 完整日志流，
  运行中日志通过 `sync/log` 广播**实时滚动**，落库后仍可回看（默认每次保留 500 条、最近 20 次运行）
- **忽略规则抽屉** — 点顶部「忽略规则」卡片弹出，在抽屉里增删「页面 / 图片 / 模块」级别的跳过规则
  （权限 2），改动即时生效；从「已熔断 / 待同步」抽屉点「忽略」后，下次打开规则抽屉即可看到新规则
- **最近更改** — 落库的 `recentchanges` 列表（默认保留 5000 条），可检索、分页、点开看 unified diff，
  并新增「同步状态」列（已同步 / 待重试 / 已熔断）

### 🛠️ 服务控制面板（控制台 `/admin`，权限 4 级）

- **查看状态** — Koishi / Caddy 的 systemd 状态、开机自启、PID、内存占用、本次启动时间、累计重启次数，
  以及主机运行时长、负载与内存概览
- **服务操作** — 启动 / 停止 / 重启 / 重载；Koishi 没有 `ExecReload`，重载回退为
  `systemctl reload-or-restart`（即重启），Caddy 重载为零中断热加载
- **权限校验** — 页面与后端 listener 都要求 4 级权限；后端先走 `authority: 4`，再在回调内校验
  `client.auth`（登录态、过期时间、等级），未启用 auth 插件时默认拒绝
- **安全执行** — 通过 `execFile` 调用 `/usr/bin/systemctl`（可选 `sudo -n`），不经过 shell；
  部署脚本的 sudoers 白名单只放行 `koishi.service` / `caddy.service` 的固定子命令
- **避免自断连接** — 停止 / 重启 / 重载 Koishi 时先返回响应，再延迟排队 systemctl 任务；
  危险操作有二次确认，并提示停止后需 SSH 手动 `systemctl start`
- **相关配置** — `opsKoishiService`（默认 `koishi`）、`opsCaddyService`（默认 `caddy`）、
  `opsUseSudo`（默认 `true`）

### 📢 最近更改推送（QQ 卡片流）

- `recentchanges` 有新增记录时，**逐条**推送 GitHub 风格卡片（绝不合并成一条长消息），
  利用 QQ 原生 `diff` 代码块折叠防刷屏
- 卡片包含页面、用户、时间、字节变化、提交摘要与 unified diff；**正文不放裸链接**，
  对比地址只由底部按钮承载（避免一条消息里链接重复占版面）；diff 行首 `+` / `-` 后面留一个空格，
  QQ 代码块里不会糊成一团
- **底部按钮** — 「查看对比」跳 MediaWiki diff，「同步记录」跳控制台同步运维页（`notifyConsoleUrl`）
- **新建页面**不抓 diff，直接展示渲染后前 500 字纯文本
- **极致折叠与兜底**：diff 超过 **1500 字符**或 **40 行**时强制截断，并在代码块末尾追加
  `... (内容过长，已达显示上限)`，避免单条消息超限
- **大爆发智能降级**：待推送队列超过 `notifyBurstThreshold`（默认 **10**）时**禁止逐条发送**，
  只发一条汇总（前 5 条摘要 + 「同步记录」按钮），发完直接清空队列；
  剩余条目的详情已入库，到控制台随时可查
- **防封号四重保险**：
  1. 每频道滑动窗口限流 `notifyPerMinute`（默认 **20** 条/分钟，QQ 官方单群上限）
  2. 每频道日配额 `notifyDailyLimit`（默认 **990**，官方 1000 条/天，留 10 条余量），
     超出后当天停发并告警，次日 0 点自动重置
  3. 主动消息月额度 `notifyMonthlyLimit`（默认 **0 = 不限制**）。管理员隔几小时回复工单时，
     早已超出 QQ 被动回复的有效期，平台会按「主动消息」扣月度额度；
     用尽后本插件直接停发并告警，避免撞平台拒绝
  4. 每条之间固定 1.5 秒间隔；命中 429 / 频率类错误时按 **15s → 45s** 指数退避，最多重试 3 次
- 未配置 `notifyGroupIds` 时视为关闭，不注册推送

### 🔍 页面查询

- 命中就回「页面链接 + QQ 按钮」，没命中就给候选列表让用户选序号
- **四级精准匹配** — 标题（原样）→ 全拼 → 首字母 → 标题（忽略大小写），逐级尝试；
  英文页面 `x sandbox` 也能命中 `Sandbox`
- **拼音重码给候选** — `pinyin_full` 重码很常见（`jidi` 既是「极地」也是「基地」），
  命中多页时按标题排序后全部列出来让用户选，不再随机取第一条
- **拼音模糊匹配** — 打分排序（标题包含 / 全拼前缀 / 公共前缀等），最多返回 5 条
- **QQ 平台按钮** — QQ 会话下返回 markdown + 可点击按钮；其它平台返回纯文本
- **序号选择只认本人** — 非 QQ 平台列出候选并等 15 秒；只接受**提问者本人**在同一频道的回复，
  群友随口发一句不会被当成序号吞掉；`3abc` / `3.5` 这类输入直接判无效
- **页面列表缓存 60 秒** — `wikipages` 只在 `update` 时变，重复查询不再每次读全表
- **查询日志** — 每次查询写一条 `query_logs`（关键字 / 用户 / 平台 / 时间），
  「Wiki 数据」看板的查询关键字排行就是它的聚合结果；写库失败只记 debug，绝不影响查词

### 📚 教程系统

- **纯文件系统存储** — 数据位于 `data/tutorials/<作者目录>/<文章id>/index.md` 与 `assets/`；知识库目录树保存在 `data/tutorials/.libraries/<id>.json`，封禁记录保存在 `.bans.json`，不新增数据库表；旧版扁平 `<slug>.md` 与没有 `library` 字段的旧文章会自动迁移到作者默认知识库
- **语雀式知识库** — 个人知识库（公开可读）：知识库 → 多层目录树（分组 / 文档可嵌套，最多 4 层，手动排序）→ 文档；`/tutorials` 首页为文章列表（搜索 / 排序 / 标签 / 作者 / 分页），`/tutorial/kbs` 为知识库广场，`/tutorial/kb/:id` 为知识库页，`/tutorial/articles` 保留为旧地址兼容；文章页左侧展示所属知识库目录树与上下篇；目录卡片支持独立滚动条，手机端默认折叠目录并可手动展开
- **可视化编辑** — `/tutorial/edit` 使用 Vditor（CDN + SRI），默认所见即所得并保留分屏预览；支持知识库切换 / 新建 / 设置、目录整理（拖拽排序 / 拖入分组 / 拖到最外层，按钮上移 / 下移 / 嵌套 / 移出，新建分组可选父分组，文档可点「移」选择目标分组；目录节点上限 500，支持 30+ 个分组）、文档移动、自动保存、本地草稿、图片上传与浏览器端压缩、移动端抽屉侧栏、工具栏悬停提示
- **语雀 Markdown 粘贴兼容** — 直接粘贴语雀 Markdown 时按 Markdown 解析（保留标题 / 段落 / 换行与图片）；外链图片自动加 `no-referrer`，绕过语雀图床的 Referer 防盗链，在编辑器与公开页均可显示
- **设备码登录** — 登录页显示 8 位登录码，QQ 发送 `确认登录 <登录码>` 后按发送者 `userId` 签发 30 天 session；已登录时访问登录页会直接跳转编辑器；个人中心、编辑器与顶部导航支持退出登录（销毁服务端 session 并清除 cookie）
- **个人中心** — `/tutorial/me` 查看 userId / 显示名称 / 管理员身份，上传与恢复头像
- **个人回收站** — `/tutorial/trash` 软删除保留 5 天，过期自动永久删除；每篇历史版本只保留最近 5 份
- **发布校验** — 默认标题「未命名教程」或空正文不允许发布；已发布文章不能保存为空
- **协议与声明** — `/tutorial/terms` 用户协议、`/tutorial/license` 授权协议（CC BY-NC 4.0）；发布时原创需勾选同意授权协议，转载需填写 `http://` / `https://` 来源地址；公开文章顶部展示原创 / 转载提示框，已发布文章可修改声明
- **管理员与封禁** — `tutorialAdminIds` 配置管理员（网站内显示「管理员」标识）；管理员可在 `/tutorial/admin` 下架任意文章（填写原因，文章按作者下架处理；作者需在编辑器确认原因后才能重新发布）、封禁用户；封禁用户仍可创建/编辑草稿与下架文章，但不能发布或编辑已发布文章；`/tutorial/admin/banned` 单独查看封禁用户并解封
- **管理员语雀导入** — `/tutorial/admin/yuque` 选择目标知识库与分组，填写多个公开语雀知识库地址后先预览再逐篇导入草稿；服务器直接解析语雀公开目录与 Markdown 接口，无需浏览器和 token，公开源不需要 Cookie（登录可见源可临时填 Cookie，不保存）；导入文章写入 `origin: reprint` + 原网址 `source`，平铺追加到所选分组，支持设置可选默认标签（预填「语雀」，留空不加），已有草稿更新、已发布文章跳过
- **评论与站内信** — 登录用户可在已发布文章下评论并回复评论；文章作者、被回复者会收到站内信；管理员下架文章、封禁/解封用户也会发送站内信；`/tutorial/messages` 查看站内信与未读数量并标记已读；封禁用户不能发表评论；管理员可在文章页删除任意评论（连同其下回复）
- **全站页脚** — 公开页与编辑器统一展示协议入口及备案号 `蜀ICP备2023018608号`；教程导航增加「工单」入口，与工单页的「教程」入口互通

### 📮 工单网页

- **独立站点** — 工单系统不在 Koishi 控制台内，与教程一样直接挂在 `ctx.server`：`/feedback` 展示未关闭工单卡片（提交者 / 时间 / 频道 / 内容 / 讨论），卡片底部提供「回复」「关闭工单」按钮，点击弹出弹窗；`/feedback/closed` 查看已关闭工单归档，`/feedback/t/:id` 查看单张工单详情
- **设备码登录（与教程共用）** — `/feedback/login` 复用教程的设备码流程和 `oni_tutorial_session`（登录一次两边通用）；命令 `工单网页` / `反馈网页` 返回网页与登录页地址。确认登录时若在群内发送，还会记录所在群，作为 wiki 组身份判定依据
- **角色与权限** — 管理员（`tutorialAdminIds`）标识为「管理员」；属于 channel-authority 默认权限 2 级及以上频道（Wiki 编辑群）的成员为「wiki组」（只认群成员，不按个人 Koishi 权限自动授予）；其余登录用户为「普通用户」；未登录为游客。提交者本人可以补充自己的工单；wiki 组 / 管理员可以回复、关闭他人工单；关单理由必填
- **主动消息结果检测** — 回复 / 关单前刷新查询 QQ 群 `allow_proactive_msg` 并等待队列真实发送结果；机器人无主动消息权限或平台拒发时，接口返回 `warning`，页面弹窗提示「已保存，但通知未发出」及具体原因
- **工单图片** — 提交 / 补充反馈时自动下载消息附带图片（png / jpg / gif / webp，单图上限 5MB×最多 6 张），只保存文件到 `data/feedback-images/`、数据库记录文件名与宽高；图片经 `GET /feedback/image/:file` 公开展示，工单网页渲染缩略图，QQ 群 markdown 卡片使用 `![图片 #宽px #高px](url)` 语法直接显示
- **网页新建与带图回复** — 登录后首页「新建工单」可填写内容并上传图片；工单绑定确认登录所在 QQ 群（`ticket.channelId`），管理员回复 / 关单通知推送到该群；回复 / 补充弹窗也支持上传图片；大图上传前浏览器端压缩（最大边 1920px，WebP 0.82）；需先在目标群完成设备码登录绑定群
- **过期清理** — 启动时及每 6 小时清理超过 30 天的已关闭工单与评论，并删除对应图片文件（未关闭 / 未过期工单保留）；同时清理 24 小时前上传但未被工单 / 评论引用的孤儿图片
- **列表接口** — 首页支持搜索与「全部未关闭 / 待回复 / 已回复」筛选；`POST /api/feedback/create`、`POST /api/feedback/assets`、`POST /api/feedback/reply`、`POST /api/feedback/close` 均校验登录态与角色

### 🔌 路由

- **短链跳转** — `/gg/:id`、`/bw/:id` 按数据库中的页面 ID 跳转
- **通配转发** — `/ggwiki/*` 转发任意路径与查询参数到原站（含路径遍历防护）
- **教程页面与 API** — `/tutorials`、`/tutorial/*`、`/api/tutorial/*`（设备码登录、编辑、头像、回收站等）
- **工单网页与 API** — `/feedback`、`/feedback/*`、`/api/feedback/*`（设备码登录、卡片列表、回复、关单）

## 🚀 安装

```bash
npm install koishi-plugin-oni-sync-bot
# 或
yarn add koishi-plugin-oni-sync-bot
```

### 一键部署（Debian 12 / Ubuntu 22.04+，2 核 2G）

仓库根目录提供 [`deploy-koishi.sh`](deploy-koishi.sh)，以 root 运行即可：

```bash
bash deploy-koishi.sh klei.vip
# 或使用本地发布的插件包：
PLUGIN_SPEC=/root/koishi-plugin-oni-sync-bot-0.34.0.tgz bash deploy-koishi.sh klei.vip
```

脚本会安装 Node.js LTS、Yarn Classic、Git、Caddy，配置 2G Swap，非交互执行
`yarn create koishi koishi-app --yes` 并安装本插件，启用 4 级权限控制台认证与
`/admin` 服务控制面板，最后用 systemd 托管 Koishi、用 Caddy 反向代理
`http://127.0.0.1:5140` 并自动申请 HTTPS 证书。脚本不会关闭防火墙或修改 SSH 配置。

部署后提供快捷命令 `/usr/local/bin/koishi`：

```bash
koishi log               # 跟踪 Koishi 日志，默认最近 100 行；Ctrl-Z / Ctrl-C 退出查看
koishi log 300
koishi status            # 查看 koishi + caddy 状态
koishi restart caddy
koishi reload caddy      # 热加载；koishi reload 会回退为重启
```

### 依赖服务

插件需要以下 Koishi 插件（通常已随 Koishi 提供）：

- `@koishijs/plugin-database`（`wikipages` / `sync_*` 持久化）
- `@koishijs/plugin-server`（短链路由）
- `@koishijs/plugin-console`（控制台同步运维页面）
- 任意适配器（可选；QQ 适配器才能看到 markdown 按钮效果）

> **定时任务不依赖 `koishi-plugin-cron`**：插件内置了 `ctx.oniCron` 调度器
> （`src/utils/cron.ts` + `src/plugins/sync/index.ts`），随插件一起加载。
> 从旧版本升级时可以把 `koishi.yml` 里的 `cron:xxxxxxxx: {}` 删掉。

## ⚙️ 配置项

配置 schema 的**唯一声明处**是 [`src/config.ts`](src/config.ts)，分为账号、站点、通知、反馈、定时任务、增量同步、教程、服务运维八个分组。

| 参数                  | 分组     | 说明                                                    | 默认值                         |
| --------------------- | -------- | ------------------------------------------------------- | ------------------------------ |
| `ggUsername`          | 账号     | GG 原站用户名                                           | `1`                            |
| `ggPassword`          | 账号     | GG 原站密码                                             | `1`                            |
| `bwikiusername`       | 账号     | bwiki 用户名                                            | `1`                            |
| `bwikipassword`       | 账号     | bwiki 密码                                              | `1`                            |
| `domain`              | 站点     | 短链域名（用于生成按钮与提示里的链接）                  | `klei.vip`                     |
| `main_site`           | 站点     | 主站域名（GG 原站）                                     | `oxygennotincluded.wiki.gg/zh` |
| `bwiki_site`          | 站点     | 镜像站域名（bwiki）                                     | `wiki.biligame.com/oni`        |
| `notifyGroupIds`      | 通知     | 最近更改卡片推送的群频道 ID 列表；留空则不推送          | `[]`                           |
| `notifyBotPlatform`   | 通知     | 发送通知所用的 bot 平台标识                             | `qq`                           |
| `notifyConsoleUrl`    | 通知     | 卡片「同步记录」按钮跳转地址；留空用 `https://<domain>/` | `""`                           |
| `notifyPerMinute`     | 通知     | 每频道每分钟主动消息上限（QQ 官方单群 20 条/分钟）      | `20`                           |
| `notifyDailyLimit`    | 通知     | 每频道每天主动消息上限（官方 1000 条/天，留 10 条余量） | `990`                          |
| `notifyBurstThreshold`| 通知     | 待推送队列超过该条数即降级为一条汇总                    | `10`                           |
| `notifyMonthlyLimit`  | 通知     | 每频道每月主动消息上限（0 = 不限制，QQ 按月计额度）      | `0`                            |
| `feedbackCooldownMinutes` | 反馈  | 同一用户两次提交反馈的最小间隔（分钟，0 = 关闭）         | `10`                           |
| `feedbackNotifyGroupIds` | 反馈   | 新工单提醒推送群；留空则沿用 `notifyGroupIds`            | `[]`                           |
| `feedbackNotifyUserIds` | 反馈    | 新工单提醒卡片里 @ 的管理员（QQ openid），留空则不 @     | `[]`                           |
| `feedbackDailyReportCron` | 反馈   | 每日待处理工单汇总的 cron 表达式，留空关闭               | `0 0 * * *`（每天 00:00）      |
| `feedbackDailyReportLimit` | 反馈  | 每日提醒最多列出多少条工单，其余只显示数量              | `20`                           |
| `feedbackCloseAuthority` | 反馈   | 关单所需的最小 Koishi 权限等级（回复 / 讨论不受限）     | `2`                            |
| `updateCron`          | 定时     | 页面缓存自动更新的 cron 表达式                          | `0 2 * * *`（每天 02:00）      |
| `syncFallbackCron`    | 定时     | 每日兜底扫描（全量元数据对账）                          | `0 4 * * *`（每天 04:00）      |
| `syncCron`            | 增量同步 | 增量对账 cron（**只能改 `koishi.yml`，面板只读**）      | `15 * * * *`（每小时第 15 分） |
| `syncLogLimit`        | 增量同步 | 最近更改记录的保留条数（超出自动裁掉最旧的）            | `5000`                         |
| `syncMaxPagesPerRun`  | 增量同步 | 单轮最多执行的页面数，剩余条目留给下一轮                | `300`                          |
| `syncMaxImagesPerRun` | 增量同步 | 单轮最多执行的图片数                                    | `100`                          |
| `syncOverlapSeconds`  | 增量同步 | recentchanges 查询起点向前回看的秒数                    | `600`                          |
| `syncFallbackHours`   | 增量同步 | 还没有 recentchanges 游标时回看的小时数                  | `24`                           |
| `syncTaskLogLimit`    | 增量同步 | 任务详情每次运行保留的日志条数（超出裁掉最早的）        | `500`                          |
| `syncRunKeep`         | 增量同步 | 任务详情保留最近多少次运行（含条目与日志）              | `20`                           |
| `syncImageVersionCleanupPerRun` | 增量同步 | 每次全量对账最多补清多少张图片的历史版本（0 = 关闭） | `200`                    |
| `tutorialBaseUrl`     | 教程     | 教程系统对外访问地址，留空则沿用 `domain` / `server.selfUrl` | `""`                        |
| `tutorialDir`         | 教程     | 教程数据目录（按作者 / 文章 id 存放）                     | `data/tutorials`              |
| `tutorialMaxFileSize` | 教程     | 单篇 Markdown 文件大小上限（最大 2MB）                    | `2097152`                     |
| `tutorialMaxImageSize`| 教程     | 单张图片上传大小上限（编辑器会先压缩大图）                | `2097152`                     |
| `tutorialPageSize`    | 教程     | 公开知识库广场与全部文章列表每页条数                      | `8`                           |
| `tutorialAdminIds`    | 教程     | 教程管理员用户 ID 列表（个人中心可查看自己的 ID）         | `[]`                          |
| `opsKoishiService`    | 服务运维 | Koishi 的 systemd 单元名（自动补 `.service`）             | `koishi`                      |
| `opsCaddyService`     | 服务运维 | Caddy 的 systemd 单元名（自动补 `.service`）              | `caddy`                       |
| `opsUseSudo`          | 服务运维 | 是否通过 `sudo -n` 调用 `/usr/bin/systemctl`              | `true`                        |

> **默认值形同虚设**：账号默认值是 `1`，必须改成真实账号，否则登录一定失败。

> **已删除的 AI 配置（0.20.0 / 0.21.0 起 schema 中不再存在）**：`aiEnabled`、`deepseekApiKey`、
> `deepseekBaseUrl`、`deepseekModel`、`aiTemperature`、`aiMaxTokens`、`aiTimeout`、`aiCooldown`、
> `aiMaxQuestionLength`、`aiMemoryTurns`、`aiMemoryTtl`、`aiChannelMemory`、`aiCodeBlockMinChars`、
> `aiMaxToolRounds`、`aiSelfCheck`、`aiChatLogLimit`。
> 旧 `koishi.yml` 里残留这些键不会报错（schema 中已无这些键，程序也不再读取），可以放心删掉。

## 📚 命令列表

> 命令名**不区分大小写**；下表中的「命令」是注册时的规范名称。
>
> 缺少参数时命令会**追问一次**（如只发「关闭工单」会先问工单号）；
> 参数写错或追问超时则会给出「📖 用法」+ 参数含义 + 一句可直接复制的示例。

### 🔍 查询

| 命令                | 别名      | 说明                                            | 权限 |
| ------------------- | --------- | ----------------------------------------------- | ---- |
| `x <itemName:text>` | `/查wiki` | 查询页面（标题 / 全拼 / 首字母），返回链接 + 按钮 | -    |
| `查教程 <keyword>`  | `教程`    | 查询已发布教程，返回标题 + 公开链接 + 按钮         | -    |
| `教程编辑`          | -         | 获取教程编辑器登录页地址                           | -    |
| `确认登录 <登录码>` | `登录确认` / `登录码` | 用登录页上的确认指令登录教程编辑器        | -    |

> 部署顺序：先 `update` 把页面列表拉进 `wikipages`（标题 / 全拼 / 首字母匹配依赖它，
> 缺失时会退化到 BWiki 全文检索）。
>
> `.ai` 问答已移除（0.20.0），提问一律走上面这条确定性的查询链路：
> 命中就回「页面链接 + QQ 按钮」，没命中就给候选列表让用户选序号。

### 🔄 同步

| 命令                        | 别名       | 说明                 | 权限 |
| --------------------------- | ---------- | -------------------- | ---- |
| `sync.incrementalUpdate`    | `增量更新` | 手动触发一次增量对账（与自动调度同一条链路） | 1 |
| `sync.status`               | -          | 查看快照统计、待同步 / 熔断数量、下次定时 | 1 |
| `sync.page <pageTitle>`     | `sync`     | **强制同步**指定页面（忽略快照，但仍尊重忽略名单） | 4 |
| `sync.module <moduleTitle>` | -          | **强制同步**指定模块（模块只能手动同步） | 2 |
| `sync.template <tplTitle>`  | `sync.tpl` | **强制同步**指定模板（模板只能手动同步） | 2 |
| `sync.image <imgTitle>`     | `sync.img` | **强制同步**指定图片 | 4 |
| `sync.reconcile [scope]`    | `对账`     | 全量对账并入队；`scope` 为 `all`（页面 + 图片 + 模块/模板检测）/ `page` / `image` / `module` / `template` | 4 |
| `sync.allpages`             | -          | 全量对账页面 → 找出差异 → 入队 | 4 |
| `sync.allimages`            | `sync.allimgs` | 全量对账图片 → 找出差异 → 入队 | 4 |
| `sync.allmodules`           | -          | 全量检测模块变更并生成工单（不写镜像站） | 2 |
| `sync.alltemplates`         | -          | 全量检测模板变更并生成工单（不写镜像站） | 2 |
| `sync.retryAlerts`          | -          | 重试全部已熔断条目 | 4 |
| `sync.contributor <title>`  | -          | 同步指定页面的贡献者 | 4    |
| `sync.allcontributors`      | -          | 同步所有页面的贡献者 | 4    |
| `sync.ignore.add <type> <name> [reason]` | `忽略添加` | 添加忽略规则（`page` / `image` / `module`，名称支持 `*`） | 2 |
| `sync.ignore.remove <type> <name>` | `忽略移除` | 移除忽略规则 | 2 |
| `sync.ignore.list [type]`   | `忽略列表` | 查看忽略规则 | 2 |

> 增量对账是安全、幂等的低风险操作，权限只要 **1**；
> 全量对账与强制同步会写入 bwiki，统一收紧到 **4**；
> 忽略名单维护与模块同步属于日常运维，权限 **2**。
>
> **全量命令不会清空快照**：它只做「原站元数据 → 与快照比对 → 差异入队」，
> 因此可以随时重跑，也不会重复灌数据。

#### 忽略规则（数据库驱动）

跳过名单不再写死在代码里：`sync_ignore` 表 + 控制台「忽略规则」页 + 上面三条命令共用
`DatabaseService` 的同一套 CRUD，纯匹配逻辑在 `utils/ignore.ts`。

- 名称归一化：忽略大小写、首尾空白、`_` 视作空格；图片去掉 `File:` / `文件:` 前缀，模块去掉 `Module:` 前缀
- 支持 `*` 通配，例如 `File:Icon_*`、`教程*`
- 三种类型分别匹配：`page` 不影响 `image`，反之亦然
- 命中后条目记为「跳过」，原因写进任务详情；内置名单（`教程` / `首页` 等）仍然兜底
- 规则在**每次任务开始前**加载一次，循环里只做内存匹配
- **内置规则只补种一次**：`utils/ignore.ts` 里带一份初始名单（`.ico` 与超过体积上限的 GIF），
  启动时按 `IGNORE_SEED_VERSION` 判断是否已经补过；同版本重启不会再塞，管理员删掉的规则不会复活。
  当前这一版补种的是 `Favicon.ico`、`Site-favicon.ico`、`EX1-453222.gif`、`EX1-456658.gif`、
  `EX1-462129.gif`、`U37-482255.gif`、`U51-594211.gif`

#### 反馈工单命令

| 命令 | 别名 | 说明 | 权限 |
| ---- | ---- | ---- | ---- |
| `feedback <内容>` | `反馈` | 提交工单，返回工单号 | 0 |
| `feedback.reply <工单号> <回复内容>` | `回复反馈` | 回复工单并回推提交者所在群（工单保持打开） | 2 |
| `feedback.comment <工单号> <内容>` | `补充反馈` | 围绕工单讨论：提交者补充、管理员继续回复 | 0（限提交者 / 管理员） |
| `feedback.close <工单号> <理由>` | `关闭工单` | 关单（**理由必填**），之后不再接受补充 | `feedbackCloseAuthority`（默认 2） |
| `feedback.list` | `反馈列表` | 最近 10 条未关闭工单，QQ 下带「详情」按钮 | 2 |
| `feedback.view <工单号>` | `反馈详情` | 工单详情 + 完整讨论，QQ 下带「补充 / 关单」按钮 | 0（限提交者 / 管理员） |
| `工单网页` | `反馈网页` | 获取独立工单网页与设备码登录页地址 | 0 |

#### 频道默认权限

给指定频道配置默认权限等级，**频道内所有成员发言时自动获得**
「自身权限」与「频道默认权限」中的较大值，不依赖群成员列表、不改写用户数据。

| 命令 | 别名 | 说明 | 权限 |
| ---- | ---- | ---- | ---- |
| `channel.authority` | `频道权限` | 查看当前频道的默认权限 / 自身权限 / 实际生效等级 | 1 |
| `channel.authority.set <0-4>` | `设置频道权限` | 设置当前频道默认权限（0 = 关闭） | 4 |
| `channel.authority.clear` | `清除频道权限` | 清除当前频道默认权限 | 4 |

实现要点：

- `channel` 表新增可空字段 `defaultAuthority`（整数，0 / 空 = 不生效），
  旧频道记录不受影响，也可以直接在控制台「数据库」页改
- 插件按 `prepend` 注册**全局中间件**，在命令解析与权限校验前执行：
  读取当前频道配置，若大于用户自身权限，就把 `session.user` 替换成一个
  **只读视图**（`authority` 取最大值，`$update` 为空实现）
- 只影响当前这条消息的 session：不写用户表、不影响用户在其他频道，私聊直接跳过，
  用户权限更高时不会降级
- 频道配置按 `platform:channelId` 缓存 60 秒，管理命令写入后立即失效
- 频道还没有记录时，`set` 会补建一条并把 `assignee` 设为当前 bot，避免破坏自动回复
- 权限校验之外，`feedback` 等插件读取 `session.user.authority` 时也能看到提升后的等级

#### 快照对账是怎么跑的

正确性来源是 `sync_snapshot`，而不是时间水位：

1. **本地快照**：`snapshotId = ${type}:${title}`，`last_synced_version` 记录
   「这个页面 / 图片 / 模块已经同步到源站的哪个版本」（页面存 `revid`，图片存 `sha1`）。
2. **首次基线（Baseline）**：快照表为空时自动触发一次全量对账（只覆盖页面 + 图片，
   模块 / 模板不参与自动同步）。只拉**元数据**
   （`generator=allpages + prop=info`、`list=allimages + aiprop=sha1`、目标站
   `prop=revisions / imageinfo`），**不向 BWiki 灌数据**。
   - 页面：BWiki 最新编辑摘要里带 `oni-sync rev <id>` 标记，与源站 `revid` 一致 → `synced`；
     不一致或目标页缺失 → `pending`。
   - 没有标记的页面（导入页 / 人工编辑 / 旧版本同步）：**读两边正文比对**，
     相同 → `synced`，不同 → `pending`。这类页面每轮最多校验 50 个（每批只发两次
     批量请求），用 `page_verify_skip` 轮转，保证全站最终都能覆盖一遍；
     校验失败的保持原快照、下一轮重试。
   - 图片：**以本地快照为准**。目标站缺图 → `pending`；目标站有图且源站 `sha1`
     与快照里上次成功上传的版本一致 → `synced`；源站 `sha1` 变了 → `pending`。
     BWiki 会对部分图片做转码 / 压缩（实测约 1/40 会变，字节数也变），
     跨站 `sha1` 天然可能对不上，**只比 sha1 会让这些图每天重新入队**，
     一天堆出上千条待同步。只有 `sha1` 完全相等时才走快速通过。
   - 待同步行的 `last_synced_version` 始终保留「上一次真正推上去的版本」，
     不会被待同步的新版本覆盖，否则执行阶段会误判「已是最新」而跳过同步。
   - 批量查询目标站时把 `query.normalized` / `redirects` 反查回原始标题
     （BWiki 会把 `File:xxx.png` 规范化成 `文件:xxx.png`，用返回标题当 key
     会导致「整批都查不到」→ 全站图片被误判为缺图）。
     某一批目标站数据整批为空时视为请求失败，本轮跳过该批次，不动快照。
3. **增量对账（每小时）**：`list=recentchanges` 按 `rccontinue` **while 循环翻页**，
   `rctype=edit|new|log`、`rcnamespace=0|6|828`；模块（828）的记录**不进入同步队列**，
   只收集成候选交给 `ModuleWatch` 比对源站版本（见「模块变更检测」），
   其余按 `title` 去重后与快照比对，版本不同且 `retry_count < 3` 的才入队。
   图片的 `upload` / `overwrite` / `revert` 只有 `log` 事件，没有文件描述页的 `edit`，
   因此这些日志也会转成图片候选，并用源站 `sha1` 与快照比对去重。
4. **日志事件**：`delete` 联动删除 BWiki 页面 / 文件与快照；`move` 查 `logevents`
   拿到新标题，删除旧标题并让新标题入队。同一窗口内删除后又上传 / 编辑的标题，
   按事件先后顺序判定为“仍有新内容”，不会误删目标站。
5. **每日兜底扫描（04:00）**：全量元数据比对（页面 + 图片 + 模块检测），
   把停机期间漏掉的差异重新入队；模块只生成工单，不写镜像站。
   停机十几天也只会在这一轮里产生差异，随后按队列上限逐轮补齐。
6. **执行队列**：`page → image` 串行，每成功一条随机停顿（页面 0.4~1.2s、图片 1.5~3.5s），
   失败累计 `retry_count`，达到 3 次转 `error` 熔断并在控制台告警。
   **模块 / 模板不在自动队列里**：只有 `sync.module` / `sync.template` 命令或控制台「立即同步」才会写。
   图片上传返回 `fileexists-no-change` / `duplicate`（目标站已存在完全相同的文件）时**不算失败**：
   直接写回 sha1、标记 `synced`、计入「跳过」，`retry_count` 不会增加。
   目标站**不接受的文件类型**（如 `.webp` / `.ico` 的 `filetype-banned`）同样按「跳过」收敛，
   不浪费重试次数也不会挂到「已熔断」。上传时带 `ignorewarnings=1`，
   所以源站图片**更新后能覆盖**目标站同名文件（否则目标站只回 Warning，镜像会停在第一版）。
   上传成功后按 `imageinfo` 的 `archivename` + `action=delete&oldimage=` 清理旧版本
   （文件的版本在 `imageinfo` 里，`prop=revisions` 拿到的是描述页历史，删不得）。
   目标站已是最新版本时也会顺手清理一次；升级前遗留的存量旧版本由每日对账按
   `syncImageVersionCleanupPerRun` 限额补清，避免一次删除过多触发风控。
7. **查询起点**：`recent_changes_cursor` 只用来缩小 `recentchanges` 窗口（省流量），
   **不承担正确性**；漏掉的变更由快照比对与每日兜底兜住。

> **最近更改推送**：本轮**新入库**的 `recentchanges` 会按下面的策略推送到 `notifyGroupIds`：
> 队列 ≤ 10 条时逐条发 GitHub 风格卡片；超过 10 条（原站大爆发）自动降级成一条汇总，
> 避免几百条消息把机器人送进 QQ 风控名单。

#### 并发、限流与超时

同一时刻**只允许一个同步任务真正执行**（2C2G 上并发只会互相拖慢），且所有写 BWiki 的动作共享一把全局锁：

| 场景 | 行为 |
| ---- | ---- |
| 已有一个任务在跑，再启动另一个 | 返回「正在运行，请稍后再试」，不排队堆积 |
| 手动对账正在跑，增量对账到点 | 增量任务被跳过，下一小时再来（数据不会丢，靠兜底扫描） |
| 进程崩溃导致锁未释放 | 锁最多持有 1 小时，超时自动回收并告警 |
| 某条目连续失败 3 次 | 转 `error` 熔断，不再自动重试；控制台可「重试」或「忽略」 |
| 推送队列积压超过 100 条 | 丢弃最早的并写 warning，避免内存膨胀 |

### 📝 缓存与登录

| 命令                                     | 别名       | 说明                            | 权限 |
| ---------------------------------------- | ---------- | ------------------------------- | ---- |
| `update`                                 | -          | 从原站拉取页面列表更新本地缓存  | 2    |
| `update.status`                          | -          | 查询缓存条目数量                | 1    |
| `update.delete`                          | -          | 清空页面缓存                    | 4    |
| `redirect <pageName> <targetPageName>`   | `重定向`   | 在原站创建 `#REDIRECT` 页面     | 2    |
| `relogin`                                | `重新登录` | 手动重新登录两个站点            | 2    |

> 以上之外还有 4 个命令来自 Koishi 核心插件而非本插件：`help`、`status`、`clear`、`command`。

## ⏰ 定时任务

调度由插件内置的 `ctx.oniCron`（`src/plugins/sync/index.ts`）负责，**不再依赖 `koishi-plugin-cron`**。
表达式支持 5 段（分 时 日 月 周）与 6 段（秒 分 时 日 月 周，兼容旧写法），
本地时区，`ctx.setTimeout` 排期（插件卸载时自动清理）。

| cron           | 时间            | 任务                    | 说明                                            |
| -------------- | --------------- | ----------------------- | ----------------------------------------------- |
| `15 * * * *`   | 每小时第 15 分  | **增量对账**            | 由 `syncCron` 决定，**只能改 `koishi.yml`**，面板里只显示 |
| `0 4 * * *`    | 每天 04:00      | **每日兜底扫描**        | 由 `syncFallbackCron` 决定，补齐停机期间漏掉的差异 |
| `0 2 * * *`    | 每天 02:00      | 页面缓存自动更新        | 由 `updateCron` 配置，默认值如左                |
| `0 0 2 * * 0`  | 每周日 02:00    | 同步所有贡献者          | —                                               |

> 全量对账在面板上手动开始（权限 4）或通过 `sync.reconcile` / `sync.allpages` 等命令触发，**不参与定时**。
> 对账表达式写死在配置里，控制台不提供修改入口，避免运行时改 cron 与排期打架。
> 表达式写错时只记一条错误日志并跳过该任务，不会影响插件启动。
> 需要查看已注册的任务与下次触发时间，可在控制台调试里执行 `ctx.oniCron.list()`。

## 🔌 路由接口

| 路径        | 方法               | 说明                                                        |
| ----------- | ------------------ | ----------------------------------------------------------- |
| `/gg/:id`   | GET                | 跳转至 `main_site` 对应页面（标题自动编码，附带 `?variant=zh`） |
| `/bw/:id`   | GET                | 跳转至 `bwiki_site` 对应页面                                |
| `/ggwiki/*` | 任意（`server.use`）| 原样转发到 `main_site`，保留查询参数；带路径遍历与字符校验   |
| `/tutorials` | GET               | 首页文章列表（搜索 / 排序 / 标签 / 作者 / 分页）            |
| `/教程`、`/tutorial` | GET       | 302 跳转到文章首页 `/tutorials`                            |
| `/tutorial/kbs` | GET             | 知识库广场（公开知识库卡片、搜索 / 排序 / 分页）            |
| `/tutorial/articles` | GET        | 旧文章列表地址兼容（同 `/tutorials`）                      |
| `/tutorial/kb/:id` | GET             | 知识库公开页（目录树 + 已发布文档）                        |
| `/tutorials/:id` | GET           | 文档公开页（知识库目录树 / Markdown / 目录 / 灯箱）        |
| `/tutorials/:id/assets/:file` | GET | 教程图片（草稿仅作者可读；已发布公开并长缓存）            |
| `/tutorial/terms` | GET              | 用户协议页面                                               |
| `/tutorial/license` | GET            | 授权协议页面（CC BY-NC 4.0）                               |
| `/tutorial/login` | GET             | 设备码登录页 / 已登录自动跳转 `/tutorial/edit`             |
| `/tutorial/login/status` | GET      | 登录页轮询：确认后签发 session                             |
| `/tutorial/logout` | GET / POST     | 退出登录：销毁 session 并清除 cookie，跳转文章首页         |
| `/tutorial/edit` | GET              | 知识库编辑器（校验 cookie）                                |
| `/tutorial/me` | GET                | 个人中心（查看 userId / 名称 / 管理员身份、上传头像）      |
| `/tutorial/trash` | GET             | 个人回收站（5 天内可恢复）                                 |
| `/tutorial/admin` | GET             | 管理后台（文章下架、用户封禁；需要管理员）                 |
| `/tutorial/admin/banned` | GET      | 封禁用户列表与解封（需要管理员）                           |
| `/tutorial/admin/yuque` | GET      | 管理员语雀导入页（预览 / 逐篇导入草稿）                    |
| `/api/tutorial/admin/yuque/*` | POST | 语雀目录预览、单篇文档抓取并导入草稿（需要管理员）         |
| `/tutorial/messages` | GET          | 站内信列表（需登录）                                       |
| `/tutorial/messages/read` | GET     | 标记站内信已读并跳转（`?all=1` 全部已读）                  |
| `/api/tutorial/*` | GET / POST      | 知识库 / 文档 / 评论回复 / 发布 / 声明 / 回收站 / 图片头像 / 管理员下架与封禁解封（均校验 cookie、作者归属或管理员身份） |
| `/feedback`、`/工单` | GET        | 工单网页首页（未关闭工单卡片；`/工单` 302 到 `/feedback`）  |
| `/feedback/closed` | GET           | 已关闭工单归档                                             |
| `/feedback/t/:id` | GET            | 单张工单详情                                               |
| `/feedback/image/:file` | GET       | 工单图片（公开，长缓存 immutable；仅允许 png/jpg/gif/webp） |
| `/feedback/login` | GET            | 工单设备码登录页（与教程共用登录态）                       |
| `/feedback/login/status` | GET     | 工单登录页轮询：确认后签发 session                         |
| `/feedback/logout` | GET / POST    | 退出登录：销毁 session 并清除 cookie                       |
| `/api/feedback/assets` | POST      | 上传工单 / 回复图片（需登录，multipart `file`）             |
| `/api/feedback/create` | POST      | 网页新建工单（需登录且已绑定 QQ 群，支持文字 + 图片）       |
| `/api/feedback/reply` | POST       | 回复 / 补充工单（提交者本人、wiki 组或管理员，支持图片）    |
| `/api/feedback/close` | POST       | 关闭工单（wiki 组或管理员，理由必填）                      |

`/gg/:id` 与 `/bw/:id` 的 `:id` 是**数据库中的页面 ID**，不是标题。首次部署请先执行 `update` 填充缓存，否则会返回「未找到ID为【…】的页面」。

## 🗄️ 数据库模型

| 表名        | 字段                                                                                                            |
| ----------- | --------------------------------------------------------------------------------------------------------------- |
| `wikipages` | `id`、`title`、`pinyin_full`、`pinyin_first`、`contributor`、`change_time`                                       |
| `sync_logs` | `id`（主键 = rcid）、`title`、`user`、`timestamp`（ISO）、`comment`、`sizeDiff`、`diffHtml`、`revid`、`parentid`、`ns` |
| `sync_config` | `key`（主键）、`value` —— 存 `recent_changes_cursor` / `last_reconcile_at` / `last_result:<任务>`               |
| `sync_snapshot` | `snapshotId`（主键，`${type}:${title}`）、`title`、`type`（page/image/module）、`last_synced_version`（revid / sha1）、`retry_count`、`sync_status`（synced/pending/error）、`updatedAt` |
| `sync_ignore` | `id`（自增主键）、`type`（page/image/module）、`name`、`normalized`（归一化后的查重列）、`reason`、`createdAt` |
| `sync_runs` | `id`（主键）、`taskId`、`trigger`、`state`、`startedAt`、`finishedAt`、`message`、`total`/`synced`/`skipped`/`failed` |
| `sync_run_items` | `id`（`runId#seq`）、`runId`、`title`、`action`（synced/skipped/failed）、`reason`、`at`                   |
| `sync_run_logs` | `id`（`runId#seq`）、`runId`、`level`（info/warn/error）、`message`、`at`                                   |
| `query_logs` | `id`（自增主键）、`keyword`、`normalized`（小写聚合键）、`userId`、`platform`、`createdAt`             |
| `feedbacks` | `id`（自增主键＝工单号）、`userId`、`userName`（群昵称 / 用户名）、`channelId`（回推目标）、`platform`、`content`、`status`（pending/replied/closed）、`replyContent`（最新管理员回复）、`repliedBy`、`createdAt`、`repliedAt`、`closedBy`、`closedAt`、`closeReason`、`images`（JSON：`[{file,width,height}]`） |
| `feedback_comments` | `id`（自增主键）、`feedbackId`（关联工单号）、`userId`、`userName`、`role`（user/admin/system）、`content`、`createdAt`、`images`（JSON）—— 工单讨论区 |

`wikipages` / `sync_*` 通过 `Tables` 接口增强声明（见 `src/services/database/index.ts`）。
`sync_snapshot` 是对账引擎的唯一事实来源：即使停机十几天，只要快照还在，
每日兜底扫描就能把差异全部找回来。`sync_runs` / `sync_run_items` / `sync_run_logs` 是任务详情抽屉的数据源。

> 0.12.0 起不再维护 `wikitexts` 表（渲染文本改为按需抓取），0.12.5 起连表声明也移除了。
> 0.14.0 起不再有 `onitodos` 表（TodoList 功能已移除）。
> 0.17.0 起不再有 `onilogs` 表（日志中心页面已被「同步运维」取代）。
> 0.20.0 起不再有 `oniaimemory` 表（`.ai` 问答已移除，追问记忆随之消失）。
> 0.21.0 起不再有 `ai_chat_logs` 表（AI 运营面板一并移除）。
> 0.23.0 起不再使用 `sync_images` 表（图片指纹并入 `sync_snapshot`），也不再写 `last_sync_time` 水位。
> 旧库里的这些表不会被自动删除，但插件**不会再读写它们**，可以自行
> `DROP TABLE wikitexts` / `DROP TABLE onitodos` / `DROP TABLE onilogs` /
> `DROP TABLE oniaimemory` / `DROP TABLE ai_chat_logs` 回收空间。

## 🎨 控制台界面

插件在 Koishi 控制台注册三个页面（见 [`client/index.ts`](client/index.ts)），
左侧图标栏各有独立入口，可自由切换：

| 页面          | 路径          | 源码位置                   | 功能                                        |
| ------------- | ------------- | -------------------------- | ------------------------------------------- |
| 同步运维      | `/`（首页）   | `client/onisync/`          | 任务卡片 + 进度 + 最近更改列表（diff 抽屉）  |
| Wiki 数据     | `/wiki-stats` | `client/wiki/`             | 查询关键字 Top 50 + 编辑排行榜 Top 50        |
| 火箭计算器    | `/calculator` | `client/Rocketcalculator/` | ONI 火箭设计计算器                          |

> 反馈工单网页已独立为 `/feedback`（见上方「工单网页」章节），不再占用控制台页面与 RPC 事件。

### Wiki 数据看板

- **区块 A：查询关键字 Top 50** — 群友每执行一次 `x` / `查wiki` 就往 `query_logs`
  写一条 `{ keyword, userId, platform, createdAt }`；看板按归一化关键字聚合，
  展示「排名 / 关键字 / 查询次数」，前 10 条额外画横向柱状图
- **区块 B：编辑排行榜 Top 50** — 从 `sync_logs`（最近更改）按 `user` 聚合，
  展示「排名 / 用户名 / 编辑次数 / 累计新增字节」；`log` 事件（删除 / 移动）因为没有
  `revid` 会被排除，不算人肉编辑
- **时间窗口** — 7 / 30 / 90 天可切，默认 30 天
- **性能** — 后端 5 分钟 TTL 缓存（`utils/cache.ts`），并发请求共用同一次查询；
  点「刷新」会带 `refresh: true` 主动失效缓存。SQL 只拉精简字段 +
  `createdAt > 窗口起点`，不做全表扫描；`query_logs` 超过 5 万条自动裁掉最旧的

| 事件 | 权限 | 说明 |
| ---- | ---- | ---- |
| `wiki/keyword-rank`（别名 `get-keyword-rank`） | 0 | `{ days, limit, refresh }` → `{ entries, days, limit, total }` |
| `wiki/editor-rank`（别名 `get-editor-rank`） | 0 | 同上，条目为 `{ user, edits, bytes }` |

### 反馈工单

- **提交（所有人）** — 群里发 `feedback <内容>`（别名 `反馈`），落库后回「✅ 反馈已提交，工单号：#12」
  - 提交者昵称优先取 QQ 群名片（`session.qq.d.author.member_nickname`），
    其次取用户名（`session.author.name`），都拿不到时固定记 `Charles`
  - **防刷屏**：同一用户 `feedbackCooldownMinutes`（默认 **10 分钟**）内只受理一条，
    冷却中会回「⏳ 你刚提交过工单 #12，请 N 分钟后再试」，**不写库**
  - 内容上限 2000 字；空内容只回用法
- **Issue 式流程** — 工单有 `pending / replied / closed` 三种状态：
  管理员回复后进入 `replied`，**仍然打开**，双方可以继续讨论；只有显式关单才进入 `closed`
- **讨论（补充反馈）** — `feedback.comment <工单号> <内容>`（别名 `补充反馈`）：
  提交者可以补充截图 / 复现步骤，管理员可以用它继续回复；每次发言都写入讨论区
  `feedback_comments`。提交者发言会提醒管理员群，管理员发言会回推提交者所在群
- **关单（权限可配）** — `feedback.close <工单号> <理由>`（别名 `关闭工单`，**理由必填**），
  最小权限由 `feedbackCloseAuthority` 控制（默认 **3**，即高于普通管理员命令的 2）；
  关单后写一条系统记录并拒绝后续补充
- **回复（权限 2）** — `feedback.reply <工单号> <回复内容>`；控制台页面点「回复」走同一条后端逻辑
- **回推** — 回复写入后立刻 `@提交者` 推回 `channelId`，样式与查词卡片一致
  （粗体标题 + `---` 分隔线 + 引用块；QQ 的 @ 必须用官方 `<qqbot-at-user id="…" />`，
  纯文本 `@openid` 只会显示一串 ID）：
  ```
  <qqbot-at-user id="F392…" />

  **📮 缺氧 BWiki | 反馈回复**

  **🎫 工单号：** #12

  ---
  > **💬 原反馈**
  > 页面数据不对

  ---
  > **📝 管理员回复**
  > 已经修正

  ---
  > **⏱️ 回复时间：** 2026-11-30 23:25
  > **👤 回复人：** Charles
  > **🔄 工单状态：** 未关闭，可继续补充讨论
  ```
  卡片底部附带两个**指令按钮**：`✏️ 补充内容`（把 `/补充反馈 12 ` 填进输入框）
  与 `🔍 工单详情`，点一下再补内容即可，不需要记命令。
  推送**复用最近更改的安全队列**（`SyncService.enqueueDirectMessage`）：
  每频道 20 条/分钟滑动窗口 + 990 条/天硬上限 + `notifyMonthlyLimit` 月额度
  + 429 的 15s→45s 指数退避，因此管理员连点也不会触发风控。
  隔夜回复属于「主动消息」，月额度用尽时不再硬发，而是把回执改成「请手动转达：…」
- **新工单提醒管理员群** — 提交成功后立刻把工单卡片推到 `feedbackNotifyGroupIds`
  （留空沿用 `notifyGroupIds`），并 @ `feedbackNotifyUserIds` 里的管理员：
  ```
  <qqbot-at-user id="8E47…" />

  **📩 缺氧 BWiki | 新反馈工单 #12**

  > **📝 反馈内容**
  > 页面数据不对

  ---
  > **👤 提交者：** 缺氧老玩家
  > **⏱️ 提交时间：** 2026-11-30 23:20
  ```
  卡片以**反馈内容为主**，工单号放在标题、提交者 / 时间收进下方引用块；群里只显示昵称，不暴露 openid，也不显示来源群。
  QQ 下底部的处理提示换成两个**指令按钮**（非 QQ 平台仍保留文本命令）：
  `💬 回复反馈`（把 `/回复反馈 12 ` 填进输入框，补完内容直接发）、`📋 反馈列表`（填入 `/反馈列表`）
  提醒同样走安全队列；队列不可用 / 额度用尽时只记日志，**不影响用户侧提交结果**
- **主动消息权限自检** — 提交反馈时读一次 QQ 的 `GET /v2/groups/{group_openid}/bot_state`
  （`allow_proactive_msg`，群号维度缓存 5 分钟）。若本群**未开启主动消息**，
  提交成功的被动回复会换成 markdown 卡片，明确提示「管理员回复可能收不到通知」、
  请群主在「群设置 → 机器人 → 允许主动消息」中开启，并附一个**查看反馈页**的跳转按钮
  （`<短链域名>/feedback`），后续可以自己来看进度。
  查询失败 / 非 QQ 平台按「可用」处理，不误报
- **查看（权限 2 / 提交者本人）** — `feedback.list`（别名 `反馈列表`）列最近 10 条**未关闭**工单，
  QQ 下带「#id 详情」指令按钮；`feedback.view <id>`（别名 `反馈详情`）看内容 + 完整讨论，
  有权限的人还会看到「关闭工单」按钮
- **每日提醒（00:00）** — 按 `feedbackDailyReportCron`（默认 `0 0 * * *`）把**未关闭**工单汇总
  推到 `feedbackNotifyGroupIds`（留空沿用 `notifyGroupIds`），并附带「反馈列表」按钮：
  ```
  **📮 缺氧 BWiki | 每日工单提醒**

  > **⏳ 未关闭：3 条（待回复 2 条 · 近 24 小时新增 2 条）**

  ---
  > 🎫 #12 · 2026-12-07 21:30 · 缺氧老玩家 · 待回复
  > 🎫 #13 · 2026-12-07 22:10 · 液冷大师

  ---
  > **📋 查看列表：** `反馈列表`
  > **🔍 查看详情：** `反馈详情 <工单号>`
  ```
  明细按提交时间正序，最多 `feedbackDailyReportLimit`（默认 20）条，其余只显示数量；
  没有未关闭工单时仍推一条「✅ 目前没有未关闭工单」；`feedbackDailyReportCron` 留空即关闭
- **防重复** — 同一个工单可以多次回复（讨论），但已关闭的工单不再接受回复 / 补充

工单网页已从控制台移出（删除了旧 `client/feedback/` 页面与 `feedback/list`、`feedback/reply`、
`feedback/comments`、`feedback/close` 等控制台事件）；新网页与 HTTP 接口见上文的「工单网页」章节与路由表：
`/feedback` 卡片列表、`/feedback/closed`、`/feedback/t/:id`、`/feedback/login`、`/api/feedback/reply`、`/api/feedback/close`。

### 同步运维面板

页面对应后端 `src/plugins/console/index.ts`，控制台事件：

| 事件           | 权限 | 说明                                              |
| -------------- | ---- | ------------------------------------------------- |
| `sync/status`  | 0    | 三个任务的状态 / 进度 + 快照统计 + 锁定状态        |
| `sync/logs`    | 0    | 分页 / 关键词查询最近更改（含同步状态列）          |
| `sync/detail`  | 0    | 单条详情，`diffHtml` 为空时实时抓取并缓存          |
| `sync/taskDetail` | 0 | 一次运行的条目（成功 / 跳过 / 失败）与完整日志     |
| `sync/ignore/list` | 0 | 忽略规则列表                                   |
| `sync/ignore/add` | 2 | 添加忽略规则                                     |
| `sync/ignore/remove` | 2 | 移除忽略规则                                  |
| `sync/snapshot/list` | 0 | 待同步 / 已熔断明细（`status`、`keyword`、`offset`、`limit`） |
| `sync/snapshot/retry` | 2 | 重试单个熔断条目（`retry_count` 归零重新排队） |
| `sync/snapshot/retryAll` | 2 | 重试全部熔断条目 |
| `sync/snapshot/sync` | 2 | 立即强制同步单条（忽略快照，仍尊重忽略名单） |
| `sync/snapshot/ignore` | 2 | 条目加入忽略名单 |
| `sync/control` | 4    | `{ taskId, action }`，`start` / `pause` / `resume` / `stop` |
| `sync/log`（广播） | 0 | 运行中的实时日志，前端用 `ctx.on("sync/log")` 订阅 |

- **没有 `update-cron`**：对账表达式只来自配置，页面只展示
- **没有清空接口**：最近更改只能查，旧记录由 `syncLogLimit` 自动裁剪；快照也不会被全量命令清空
- 状态推走 DataService `onisync`（轻量快照，进度 400ms 节流），列表按需 `send` 拉取
- 任务日志由 `SyncService` 的 `RunRecorder` 上报：先 `broadcast` 给网页，再异步落库；
  任务生命周期（启动 / 暂停 / 完成 / 停止）也走同一个 `sync/log` 通道，`ctx.logger` 只在启动与致命错误时出现
- diff 用 `difftype=unified` 拉取后在客户端按行着色（`+` 绿 / `-` 红 / `@@` 紫），
  比整表 HTML 小一个数量级，也不会出现左右两栏重复显示的问题

### 服务控制面板（`/admin`）

页面组件为 `client/admin/dashboard.vue`，后端在 `src/plugins/console/ops.ts`。除 listener 的
`authority: 4` 外，回调内会再次校验登录态、过期时间与权限等级（未启用 auth 插件时默认拒绝）。

| 事件 | 权限 | 说明 |
| ---- | ---- | ---- |
| `ops/status` | 4 | 返回主机信息 + `koishi.service` / `caddy.service` 的 systemd 状态 |
| `ops/action` | 4 | `{ service: "koishi" \| "caddy", action: "start" \| "stop" \| "restart" \| "reload" }` |

- 只调用固定路径 `/usr/bin/systemctl`，参数通过 `execFile` 逐个传入，不经过 shell
- `ops/status` 的 `systemctl show` 是只读查询，直接以 `koishi` 用户执行，不走 sudo，
  避免面板每 10 秒轮询都在 `auth.log` 留下 PAM session 记录；`ops/action` 才使用 `sudo -n`
- `reload` 映射为 `reload-or-restart`：Caddy 热重载，Koishi 没有 `ExecReload` 时由 systemd 回退为重启
- 部署脚本 `/etc/sudoers.d/koishi-ops` 只放行两个 unit 的 `--no-block start/stop/restart/reload-or-restart`
  与只读的 `show <unit>`（后者用于兼容旧版本）

## 📦 项目结构

```
src/
├── index.ts                  # 极简组合根：创建服务 → ctx.set → ctx.plugin 各插件
├── config.ts                 # 配置的唯一声明处（账号 / 站点 / 通知 / 定时 / 同步）
├── plugins/                  # 交互插件层：一个插件一个目录（入口均为 index.ts）
│   ├── channel-authority/
│   │   └── index.ts          # 频道默认权限（中间件 + 管理命令）
│   ├── chat/
│   │   ├── index.ts          # x / 查wiki、update.*、redirect、relogin
│   │   └── renderer.ts       # MessageRenderer：QQ 卡片 / 键盘 / 分页渲染
│   ├── sync/
│   │   ├── index.ts          # 通知发送器装配、定时任务、插件装配
│   │   └── commands.ts       # sync.* 与忽略规则命令
│   ├── feedback/
│   │   ├── index.ts          # 权限判断 / 主动消息检测与发送结果等待 / 生命周期
│   │   ├── commands.ts       # feedback 命令：提交 / 回复 / 补充 / 关单 / 列表 / 详情 / 工单网页
│   │   ├── web.ts            # 独立工单网页：卡片列表 / 详情 / 设备码登录 / 回复与关单 API / 图片路由
│   │   ├── images.ts         # 工单图片：消息元素提取 / 下载校验 / 尺寸解析 / 磁盘存储 / 图片 URL
│   │   ├── access.ts         # 角色判定：管理员 / wiki 组（channel-authority 二级群）/ 普通用户
│   │   └── notify.ts         # 新工单 / 补充 / 每日汇总 / 模块工单的推送
│   ├── tutorial/
│   │   ├── index.ts          # 教程编辑 / 确认登录 / 查教程 命令与插件装配
│   │   ├── router.ts         # 知识库广场 / 知识库 / 登录 / 编辑 / 管理后台 / API 路由
│   │   ├── storage.ts        # 文章存储 / 知识库与目录树 / 评论 / 站内信 / 下架与封禁 / 原子写 / 回收站 / 历史版本 / 头像
│   │   ├── libraries.ts      # 知识库与目录树数据模型、校验与树操作
│   │   ├── yuque.ts          # 语雀公开知识库目录 / Markdown 读取（管理员导入）
│   │   ├── search.ts         # 教程目录、搜索、排序与筛选缓存
│   │   ├── markdown.ts       # 任务清单与代码块渲染规则
│   │   ├── sanitize.ts       # 公开文章页原始 HTML 白名单过滤
│   │   ├── highlight.ts      # 无额外依赖的轻量代码高亮
│   │   ├── render.ts         # 知识库广场 / 知识库页 / 文章页 / 协议页 / 个人中心 / 回收站 / 管理后台 / 封禁页 HTML
│   │   ├── editor.ts         # 编辑页 HTML / JS 模板
│   │   └── auth.ts           # 设备码登录与 session
│   └── console/
│       └── index.ts          # 控制台 DataService / RPC 事件 / 短链路由
├── services/                 # 核心服务层：只处理业务逻辑，绝对不包含 session.send
│   ├── wiki/
│   │   ├── index.ts          # WikiService：登录 / 生命周期 / 页面读写入口
│   │   ├── types.ts          # Wiki 数据结构（同步层只依赖类型，不拖入 mwn）
│   │   ├── content.ts        # 正文 / 元数据 / 图片上传与旧版本清理
│   │   ├── helpers.ts        # 编辑摘要标记、标题归一化、重登录代理
│   │   └── constants.ts      # User-Agent 等常量
│   ├── sync/
│   │   ├── index.ts          # SyncService：锁 / 状态面板 / 运行记录 / 对外查询
│   │   ├── protocol.ts       # 对外类型 / 错误类 / RunToken / TaskRuntime
│   │   ├── control.ts        # 任务控制：启动 / 暂停 / 继续 / 停止
│   │   ├── progress-log.ts  # 扫描阶段进度日志节流
│   │   ├── delta.ts          # 最近更改增量对账
│   │   ├── reconcile.ts      # 全量对账（页面 / 图片）
│   │   ├── executor.ts       # 同步队列执行与手动同步
│   │   ├── notifications.ts  # 推送子系统：队列 / 限流 / 日周月配额 / 退避
│   │   ├── namespace-watch.ts # 模块 / 模板检测：基线、版本比对、工单状态
│   │   └── constants.ts      # 批次大小 / 熔断阈值等
│   └── database/
│       ├── index.ts          # DatabaseService：数据访问入口 + 表类型定义
│       ├── models.ts         # 表结构注册
│       ├── feedback.ts       # 反馈工单仓储（工单 + 讨论区）
│       ├── snapshots.ts      # 同步快照仓储
│       ├── runs.ts           # 运行记录仓储
│       ├── ignore.ts         # 忽略规则仓储
│       ├── stats.ts          # 查询日志与排行榜
│       ├── changes.ts        # 最近更改记录
│       └── shared.ts         # 写入分片常量 + 配置键
└── utils/                    # 工具层：纯函数 + 插件通用小工具
    ├── usage.ts              # 命令提示：缺参追问、可复制用法、正整数解析
    ├── card.ts               # QQ 卡片 + 底部按钮（qq:markdown + button-group）
    ├── cron-scheduler.ts     # 内置 cron 调度器（不依赖 koishi-plugin-cron）
    ├── format/               # 文案格式化（index.ts 为 barrel，import 路径不变）
    │   ├── index.ts
    │   ├── common.ts         # 时间 / 字节数 / diff 截断 / 站点链接
    │   ├── page.ts           # 页面变动卡片 / 爆发汇总
    │   ├── feedback.ts       # 工单相关全部文案
    │   └── watched.ts        # 模块 / 模板工单文案
    ├── diff.ts               # compare 失败时的行级 diff 兜底（保证 + / - 行）
    ├── ignore.ts             # 忽略规则值对象、同步三态判定、内置默认规则
    ├── tools.ts              # 拼音、错误信息、图片标题规范化、文本清洗
    ├── cache.ts              # TTL 缓存（数据看板聚合结果 5 分钟内复用）
    ├── cron.ts               # cron 表达式解析与下次触发时间
    ├── rateLimit.ts          # 每频道每分钟滑动窗口限流
    ├── renderText.ts         # HTML → 纯文本
    ├── async.ts              # sleep + withRetry
    └── matcher.ts            # 查询打分与模糊匹配
```

## 🧩 架构与扩展

### 两层架构

```
plugins/（传话筒：接命令 / 发消息 / 注册路由）
      ↓ 调用
services/（只干活：同步编排、Wiki 访问、数据库 CRUD）
      ↓ 依赖
utils/（纯函数）
```

- **服务层**不认识 `Session`，代码里没有 `session.send`。同步成功与否、该不该跳过、队列怎么执行都在这里。
- **插件层**只做参数解析、权限控制、发消息；需要同步能力时调用 `ctx.oniSync`，需要数据时调用 `ctx.oniDb`。
- **推送**是唯一例外：`SyncService` 持有有界队列与限流，但真正发送由 `plugins/sync/index.ts` 注入的
  `(channelId, payload) => bot.sendMessage(...)` 完成（QQ 平台组装 `qq:markdown` + `button-group`），
  所以服务层仍然不直接依赖 QQ 适配器。

### 组合根

[`src/index.ts`](src/index.ts) 只做四件事：

1. `new DatabaseService(ctx)` / `new WikiService(ctx, config)` / `new SyncService(ctx, config, db, wiki)`；
2. `ctx.set("oniDb" / "oniWiki" / "oniSync", service)`；
3. `ctx.plugin(ChatPlugin, config)`、`ctx.plugin(TutorialPlugin, config)`、`ctx.plugin(SyncPlugin, config)`、
   `ctx.plugin(FeedbackPlugin, config)`、
   `ctx.inject(["console", "server"], (ctx) => ctx.plugin(ConsolePlugin, config))`；
4. `ctx.on("ready", () => { wiki.start(); sync.start(); })` 与控制台入口。

### 如何新增一个插件

1. 在 `src/plugins/` 新建类，构造函数 `(ctx, config)`；
2. 通过 `ctx.oniDb` / `ctx.oniWiki` / `ctx.oniSync` 取服务，不要自己 new 同步器；
3. 在 `src/index.ts` 里加一行 `ctx.plugin(MyPlugin, config)`；
4. 需要配置就在 `src/config.ts` 的对应分组里补字段。

```ts
// src/plugins/my/index.ts
import { Context } from "koishi";
import type { Config } from "../config";

export class MyPlugin {
  constructor(private readonly ctx: Context, private readonly config: Config) {
    ctx.command("my.cmd <arg:string>", "说明", { authority: 2 })
      .alias("我的命令")
      .action(async (_argv, arg) => {
        return `收到：${arg}`;
      });
  }
}
```

> ⚠️ **不要**在插件里重复声明已有配置键。所有键只在 `src/config.ts` 声明一次。

### 如何新增同步逻辑

页面 / 图片 / 模块的同步已经合并进 `SyncService`：

- `executeSnapshot(row)` 负责按快照类型分派；
- `syncPage` / `syncModule` / `syncImage` 是单条执行器（读源站、比对目标、写入）；
- `reconcilePages` / `reconcileImages` 负责元数据对账，把差异写成 `pending` 快照；
- `drainQueue` 串行消费 `pending` 队列并处理熔断。

新增一种同步类型时：

- 在 `DatabaseService` 的 `SnapshotType` 里加一个类型并注册表字段；
- 在 `reconcileXxx()` 里写元数据比对；
- 在 `executeSnapshot()` 里加一个分支；
- 复用 `utils/ignore.ts` 的 `decideIgnore` / `classifySyncResult`；
- 需要暴露给命令时，加一个 `syncSingleXxx()` 公有包装（内部走 `forceSync`）；
- 不要把 `session` 传进服务层。

### 查询数据流（`x` / `查wiki`）

```
x 电解器
   ↓
标题（原样）→ 全拼 → 首字母 → 标题（忽略大小写）→ 拼音/首字母模糊打分（最多 5 条）
   ↓
命中一页：MessageRenderer 输出 markdown + 可点击按钮（QQ）
          └─ 按钮走 /gg/:id、/bw/:id 短链，直接跳到 GG 原站 / bwiki 对应页面
命中多页：按标题排序后全部列出（QQ 给按钮，其它平台等 15 秒序号，只认提问者本人）
未命中：提示「按标准名称重查」或「页面可能还没同步，请管理员 update」
```

## 🧪 测试与开发

```bash
npm install      # 或 yarn
npm test         # tsc 编译到 .test-build/，再用 mocha 跑
npm run build    # 产出 lib/（tsc + esbuild）与 dist/（控制台前端）
```

仓库自带 `yakumo.yml`，因此可以独立构建，不依赖 Koishi 实例根。
测试用 `tsc` 进程内编译 + `mocha` 单进程加载，**不依赖 esbuild / ts-node**。

### 发布到 npm

**改完 `package.json` 的版本号直接 push 到 master 就会自动发布**，不需要建 Release：

```
push 到 master
  └─ 读取 package.json.version
      ├─ npm 上已存在该版本 → 跳过（普通提交不会触发发布）
      └─ 未发布 → 跑测试 / 构建 → npm publish → 自动打 tag 并创建 Release
```

commit message 只影响 Release notes 的可读性，不参与版本判断；版本号以 `package.json`
为唯一事实源。版本号没升就想发版是不会发生的——这正是防止误发版的保护。

**唯一的自动发布方式就是这个**：想补发时，升一个版本号再推即可；
如果上次发布成功但建 tag 失败，下一次推送会自动补上。

也可以手动触发：Actions → **Publish to npm** → **Run workflow**。
手动运行走同一套检测逻辑（npm 上已有该版本仍然不会重复发布）；
勾选 `force` 只用于绕过「版本未发布但同名 tag 已存在」的拦截，不会覆盖已发布的版本。

发布前会做这些校验，不通过直接失败：

- **该版本在 npm 上必须还不存在**，避免重复发布
- **版本未发布但同名 tag 已存在**：跳过并提示升版本号（手动运行时可用 `force` 绕过）

发布使用 **npm Trusted Publishing（OIDC）**，不需要保存任何 npm token。
一次性配置（二选一）：

1. **网页配置**：npmjs.com → 该包 → Settings → Trusted Publishing → 添加
   GitHub Actions，填写 `Charles-LF` / `oni-sync-bot` / `publish.yml`
2. **命令行**（npm ≥ 11.15）：`npm trust github koishi-plugin-oni-sync-bot --repo Charles-LF/oni-sync-bot --file publish.yml`

注意事项：

- 只支持 GitHub 托管的 runner（本项目即是）
- workflow 里**不要**设置 `registry-url` 或 `NODE_AUTH_TOKEN`，否则会覆盖 OIDC
- `package.json` 的 `repository` 必须与 GitHub 仓库一致（已配置）
- 配置完成后建议两天内先发一次，否则 npm 侧配置可能过期需重新确认
- `npm publish` 会自动附带 provenance

`prepublishOnly` 会再执行一次构建，避免本地手动 `npm publish` 时漏掉产物。

> 旧的 `NPM_TOKEN`（Granular / Automation token）方式仍可用，但 workflow 已不读取它；
> npm 正在收紧绕过 2FA 的直接发布，Trusted Publishing 是长期方案。

## 🔒 安全与权限

| 操作 | 权限 |
| ---- | ---- |
| 增量对账（命令 / 自动调度） | **1** |
| 查看同步状态、最近更改 | 0 ~ 1 |
| 全量对账 / 单页 / 单图 / 贡献者同步命令 | **4** |
| 控制台里的开始 / 暂停 / 继续 / 停止 | **4** |
| 控制台里的待同步 / 熔断条目：重试、立即同步、忽略 | **2** |
| 控制台的忽略规则增删、`sync.module` / `sync.ignore.*` 命令 | **2** |
| 工单回复 / 列表 / 管理 | **2** |
| 工单关单（`feedback.close`，可用 `feedbackCloseAuthority` 调整） | **2** |
| 查看频道默认权限（`channel.authority`） | **1** |
| 设置 / 清除频道默认权限（`channel.authority.set` / `clear`） | **4** |
| 清空页面缓存（`update.delete`） | **4** |

- 账号密码只保存在 Koishi 配置中，不写入日志
- 登录过期由 `WikiBotService` 内部的代理透明处理，自动重登后重放原请求
- `/ggwiki/*` 做了路径遍历（`..`）与非法字符校验

## 🐛 故障排查

**`❌ WikiService 初始化失败，两个 Wiki 均无法登录`**
检查 `ggUsername` / `ggPassword` / `bwikiusername` / `bwikipassword`。默认值 `1` 是占位符。
可执行 `relogin` 手动重试。注意短时间内反复失败会触发服务端限流，需等待约 5 分钟。

**`❌ 本地缓存为空，请联系管理员执行【update】指令更新缓存！`**
执行 `update` 从原站拉取页面列表。

**`❌ 未找到ID为【…】的页面`**
页面不在本地缓存中（可能是新增页面），先执行 `update`。

**`x` / `查wiki` 说「未找到」**
1. 「本地页面缓存」为 0 说明没跑过 `update`，先执行 `update`；
2. 关键词尽量贴近页面标题（`x 电解器` 而不是 `x 电解器耗电多少`）；也可以直接用全拼 / 首字母（`x dianjieqi`）；
3. 页面列表缓存 60 秒，刚 `update` 完最多等 1 分钟再查；
4. 仍然命中不了但页面确实存在 → 说明它还没同步进来，查日志里的同步结果。

**`sync` / `update` 命令在控制台里「消失」了**
这些插件依赖 `oniWiki` / `oniDb` / `console`。若一个必需服务没就绪，整组命令都不会注册。排查：
1. 控制台日志里是否有 `WikiService 初始化失败`；
2. 数据库插件是否正常加载。

> 定时任务已内置（`ctx.oniCron`），与 `koishi-plugin-cron` 无关；
> 若启动日志出现「内置 cron 调度器未就绪」，通常是 `SyncPlugin` 没有被 `src/index.ts` 加载。

**内存占用偏高**
- 0.12.0 起已不再加载本地模型，0.20.0 / 0.21.0 又把整条 AI 链路移除，RSS 应回到 100~130 MB；
  若仍偏高，检查是否还装着旧版插件目录；
- `data/oni-vector`、`data/oni-models` 可以直接删掉（不再读写）。

**QQ 下只显示纯文本**
markdown 与按钮依赖 `session.platform === "qq"`，请确认适配器正确上报平台。

## 📜 License

MIT License

## 🤝 贡献

欢迎提交 Issue 和 Pull Request。

## 📧 支持

如有问题，请在 GitHub 上提交 Issue，或访问 <https://klei.vip>。
