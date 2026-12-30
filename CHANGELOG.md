# Changelog

所有重要的项目更改将记录在此文件中。

格式遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，
版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

---

## [0.35.9] — 2026-12-30

### Fixed

- **安全加固**：工单图片抓取校验 IPv6 / 映射地址 / 内网回环与跳转逐跳校验；教程链接清洗拒绝反斜杠
- **消息通知队列**：销毁时清理队列并回调未发送项；修复阻塞队列空转、月配额漏检、不可用消息被误丢及失败结果附带误导性错误
- **工单**：移除按历史工单升级 wiki 权限的兜底（只认群成员）；命令文本长度限制；追问回答中的图片也会提取；主动消息未发出时网页保持警告可见
- **教程**：存储层拒绝覆盖无法读取的已有文件；目录深度前后端校验一致；下架响应竞态保护；语雀导入增加服务端重复检查；确认登录优先记录群 channelId；静态资源响应增加流错误处理
- **同步与查询**：源站删除/移动在目标站删除失败时保留本地快照；非 QQ 平台候选提示正确发送；配置写入先落库再更新缓存

---

## [0.35.8] — 2026-12-30

### Added

- **网页新建工单**：登录后首页「新建工单」弹窗支持文字 + 图片，绑定确认登录时所在的 QQ 群作为 ticket.channelId，回复 / 关单通知推送到该群；未绑定群时提示先在目标群完成设备码登录
- **网页回复图片**：回复 / 补充弹窗支持上传图片（`POST /api/feedback/assets`），管理员回复图片会推送到提交者群（QQ markdown 图片语法），提交者补充图片会提醒管理员群；浏览器端上传前会把大图压缩（最大边 1920px，WebP 0.82，GIF / 小图不处理）
- **过期工单清理**：启动时及每 6 小时清理超过 30 天的已关闭工单（`feedbacks` + `feedback_comments`），同时删除对应图片文件；未关闭工单与未过期关闭工单保留；同时清理 24 小时前上传但未被任何工单 / 评论引用的孤儿图片

### Fixed

- 清理工单正文 / 评论 / 关单理由里残留的 QQ `<img .../>` 标记：提交、补充、回复、关单命令无论是否成功保存图片都会去掉图片元素标记；旧工单数据在网页与 QQ markdown 展示时也会过滤，不再出现原始 `<img>` 字符串

---

## [0.35.7] — 2026-12-30

### Added

- **工单图片**：提交 / 补充反馈时提取消息里的图片（`session.elements` / `<img>` 标记），下载并校验 png / jpg / gif / webp 后保存到 `data/feedback-images/`（单图上限 5MB、每条最多 6 张），数据库 `feedbacks` / `feedback_comments` 新增 `images` JSON 列记录文件名与宽高；新增公开路由 `GET /feedback/image/:file`；工单网页卡片 / 评论 / 详情展示图片缩略图，QQ 群 markdown 通知卡片与 `反馈详情` 使用 `![图片 #宽px #高px](url)` 显示图片；命令文本参数里残留的 `<img>` 标记会被清理，只有图片没有文字也可以提交

---

## [0.35.6] — 2026-12-30

### Added

- **目录整理移动弹窗**：整理目录模式中文档行不再提供「打开」，改为「移」按钮，点击后选择目标分组（或顶层目录）并移动到该分组末尾，保留拖动排序与层级按钮
- **语雀导入默认标签**：管理员导入页新增可选「默认标签」输入框（预填「语雀」，留空则不加），导入与更新草稿时自动合并标签
- **教程返回工单入口**：公开页导航、文档页与编辑器增加「工单」链接，与工单页的「教程」入口互通

### Changed

- **知识库目录独立滚动**：知识库页与文档页左侧目录改为限高卡片内部独立纵向滚动条，不随文章主体滚动
- **手机端目录默认折叠**：窄屏访问知识库页 / 文档页时目录默认收起，点击「展开目录」后再显示（限制高度独立滚动），避免影响阅读

---

## [0.35.5] — 2026-12-29

### Changed

- 恢复管理员徽章为金色立体样式，wiki 组保持深色小方牌 + 蓝色文字

---

## [0.35.4] — 2026-12-29

### Fixed

- 工单讨论区移除旧评论的「管理组」兜底标识：没有记录评论者 userId 的历史管理员回复统一显示「管理员」；命令回复工单时也写入发送者 userId，后续可正确区分「管理员」与「wiki组」

---

## [0.35.3] — 2026-12-29

### Added

- **独立工单网页**：新增 `/feedback` 首页（未关闭工单卡片：提交者 / 时间 / 频道 / 内容 / 讨论，底部「回复」「关闭工单」按钮与弹窗）、`/feedback/closed` 归档、`/feedback/t/:id` 详情页；`/工单` 302 跳转 `/feedback`
- **工单设备码登录**：`/feedback/login` 与教程共用设备码流程、`oni_tutorial_session` 登录态与 `tutorialAdminIds` 管理员列表；新增 `工单网页`（别名 `反馈网页`）命令返回网页与登录页地址；确认登录时记录群聊上下文用于 Wiki 组判定
- **Wiki 组角色**：属于 channel-authority `defaultAuthority >= 2` 频道（Wiki 编辑群）的成员为「wiki组」（只认群成员，不按个人 Koishi 权限自动授予），与「管理员」「普通用户」标识区分；提交者本人可补充自己的工单，wiki 组 / 管理员可回复、关闭他人工单（关单理由必填）
- **主动消息结果检测**：工单回复 / 关单前刷新查询 QQ 群 `allow_proactive_msg`，并通过直发队列等待真实发送结果；未发出时接口返回 `warning`，页面提示机器人没有权限或平台拒绝原因；队列直发支持 `enqueueDirectMessageAndWait` / `pushFeedbackReplyAwait` / `pushFeedbackClosedAwait`
- 数据库 `listOpenFeedbacksPage`：网页首页未关闭工单分页、搜索与待回复 / 已回复筛选
- 每日工单提醒、`反馈列表` 命令与提交反馈回执新增「🌐 网页处理 / 网页查看」链接按钮与网址提示，可直接打开 `/feedback` 处理
- 工单网页昵称超过 15 个字符时只显示前 15 位 + 省略号（悬停 title 保留完整昵称）

### Changed

- 反馈工单网页从 Koishi 控制台移出：删除 `client/feedback/` 页面与控制台 `feedback/*` RPC 监听，`feedbackPageUrl()` 改为指向 `/feedback`
- 工单回复 / 关单命令改用 `replyAndNotify` / `closeAndNotify` 统一封装，命令与网页共用主动消息检测逻辑
- 工单卡片（首页与已关闭列表）讨论区改为默认折叠的 `<details>`，详情页保持展开；工单页脚移除「授权协议」链接
- 工单弹窗成功提示不再 550ms 自动刷新，保留结果提示并由用户点击「关闭 / 刷新页面」再刷新；toast 展示时间延长到 5 秒
- 修复 `oniTutorialAuth` 未注册的 cordis 警告：改用 `ctx.get()/ctx.set()` 共享登录服务，不再直接访问未声明属性

---

## [0.35.2] — 2026-12-28

### Added

- **管理员语雀导入页**：新增 `/tutorial/admin/yuque` 与 `/api/tutorial/admin/yuque/*`，管理员可选择目标知识库 / 分组，填写多个公开语雀知识库地址后预览目录并逐篇导入草稿；服务器直接读取语雀公开页面目录与 `/api/docs/{slug}?book_id=&mode=markdown`，无需浏览器和 token，公开源不需要 Cookie（登录可见源可临时填写 Cookie 且不落盘，页面内附浏览器 DevTools 获取 Cookie 说明）
- 语雀请求节流与重试：服务端全局最小请求间隔 1.8s、400/408/425/429/5xx 与网络错误自动指数退避重试，前端逐篇导入间隔 1.8s+随机抖动，降低触发语雀限流 400/500 的概率
- 语雀导入的文章统一为草稿，写入 `origin: reprint` 与原文 `source`，平铺追加到所选分组；已有草稿更新，已发布文章跳过；存储层 `create` / `save` 支持草稿设置原创 / 转载声明

### Changed

- 首页 `/tutorials` 改回文章列表（搜索 / 排序 / 标签 / 作者 / 分页）；知识库广场移至 `/tutorial/kbs`，导航增加「知识库」入口；旧 `/tutorial/articles` 路径保留兼容

---

## [0.35.1] — 2026-12-27

### Changed

- **目录整理交互优化**：整理目录模式支持按住 `⋮⋮` 拖动排序、拖到分组上移入分组、拖到底部移到最外层；保留上移 / 下移 / 嵌套 / 移出按钮；新建分组可选择所属父分组（支持 30 个及以上分组，目录节点上限仍为 500）；同步补充拖拽提示与放置高亮

---

## [0.35.0] — 2026-12-27

### Added

- **语雀式知识库模式**：用户可创建个人知识库（公开可读），知识库 → 多层目录树（分组 / 文档可嵌套，最多 4 层，手动排序）→ 文档；旧文章自动迁移到作者默认知识库
- **知识库广场与页面**：`/tutorials` 改为知识库广场；新增 `/tutorial/kb/:id` 知识库页（目录树 + 已发布文档）；原文章列表移至 `/tutorial/articles`；文档页展示所属知识库目录树与上下篇
- **编辑器知识库管理**：切换 / 新建 / 编辑 / 删除知识库，目录整理（上移 / 下移 / 嵌套 / 移出 / 新建与重命名分组），文档跨知识库移动
- **管理员体系**：`tutorialAdminIds` 配置管理员 ID，网站内展示管理员标识；管理后台 `/tutorial/admin` 可下架任意文章、封禁用户；`/tutorial/admin/banned` 单独展示封禁用户并支持解封
- **管理员下架**：下架时必填原因，文章按作者下架处理；作者编辑页展示下架原因，确认后才能重新发布
- **用户封禁**：封禁需填写原因；封禁用户可创建 / 编辑草稿、下架已发布文章，但不能发布文章，也不能编辑已发布文章；发布时弹出封禁原因提示
- **文章评论与回复**：登录用户可以在已发布文档下发表评论、回复评论（最多 2000 字）；评论按文章保存，封禁用户不可评论；管理员可在文章页删除任意评论（连同其下所有回复）
- **站内信系统**：文章收到评论 / 回复、被回复者收到回复、管理员下架文章、账号封禁 / 解封都会写入收件人的站内信；新增 `/tutorial/messages` 列表、未读数量与标记已读；顶部导航和编辑器显示未读提醒
- **退出登录**：新增 `/tutorial/logout`，销毁服务端 session 并立即过期 cookie；个人中心、编辑器与顶部导航提供退出入口
- **语雀 Markdown 粘贴兼容**：编辑器捕获 Markdown 粘贴并交给 Vditor `insertMD` 解析，保留标题、段落、换行与图片，不再把整篇压成一行；外链图片（含语雀图床）自动加 `referrerpolicy="no-referrer"`，编辑器预览与公开文章页均可正常显示
- 语雀图片宽度 / 高度支持小数并规整为整数；公开文章图片设置 `height: auto`，避免带尺寸的图片破坏版式

### Changed

- 教程公开页导航改为「知识库广场 / 全部文章」，列表与标签 / 作者链接指向 `/tutorial/articles`
- 文章 frontmatter 新增 `library`、`takedownReason / takedownBy / takedownAt / takedownAckAt` 字段；旧文件缺省字段按默认知识库 / 无下架处理

---

## [0.34.2] — 2026-12-27

### Changed

- 服务控制面板的状态轮询改为直接执行 `systemctl show`（只读查询，普通用户即可），
  不再每次轮询都调用 `sudo -n`，避免 `auth.log` 被 PAM session 记录刷屏；
  启动 / 停止 / 重启 / 重载仍通过 sudoers 白名单执行

---

## [0.34.1] — 2026-12-27

### Fixed

- 修复服务控制面板在 Koishi 暗色主题下详情区显示为白底白字的问题：改用主题已覆盖的
  `--el-fill-color-light`（原 `--el-fill-color-lighter` 未被 Koishi 主题覆盖）
- 部署脚本：适配模板项目内 Yarn 4 的参数与本地插件包安装方式
- 部署脚本：Caddy 仓库连接失败时回退官方静态二进制安装

---

## [0.34.0] — 2026-12-26

### Added

- **服务控制面板（控制台 `/admin`，权限 4 级）**
  - 查看 Koishi / Caddy 的 systemd 状态、PID、内存占用、启动时间、累计重启次数与主机负载
  - 支持启动 / 停止 / 重启 / 重载；Koishi 没有 `ExecReload`，重载通过 `systemctl reload-or-restart` 回退为重启
  - 后端 listener 声明 `authority: 4`，并在回调内再次校验登录态、过期时间与权限等级；
    未启用 `@koishijs/plugin-auth` 时同样拒绝访问（fail-closed）
  - 所有动作经 `execFile` 调用 `/usr/bin/systemctl`（可经 `sudo -n`），不经过 shell；
    部署脚本只放行 `koishi.service` / `caddy.service` 的固定子命令白名单
  - 对 Koishi 自身的停止 / 重启 / 重载先返回响应，再延迟排队 systemctl 任务，避免控制台响应被自身重启掐断
  - 危险操作在面板内二次确认，并提示停止后需要通过 SSH 手动恢复
- 新增配置项：`opsKoishiService`、`opsCaddyService`、`opsUseSudo`
- 新增一键部署脚本 `deploy-koishi.sh`（Debian 12 / Ubuntu 22.04+，2 核 2G）：
  Node.js LTS / Yarn Classic / Caddy / 2G Swap、非交互 `yarn create koishi`、
  systemd + sudoers 白名单、控制台认证与 `/admin` 面板、Caddy 自动 HTTPS
- 部署脚本安装快捷命令 `/usr/local/bin/koishi`：`koishi log` 跟踪日志（Ctrl-Z / Ctrl-C 退出查看），
  以及 `status` / `start` / `stop` / `restart` / `reload` 子命令

---

## [0.33.3] — 2026-12-26

### Added

- 访问 `域名/教程` 或 `域名/tutorial`（含 URL 编码形式）时自动 302 跳转到教程广场 `/tutorials`

---

## [0.33.2] — 2026-12-26

### Added

- **用户协议与授权协议独立页面**：新增 `/tutorial/terms`（用户协议）与 `/tutorial/license`
  （署名-非商业性使用 4.0 国际，CC BY-NC 4.0），全站页脚提供入口
- **文章原创 / 转载声明**：发布设置弹窗中，原创文章必须勾选同意《授权协议》才能发布；
  转载文章必须填写以 `http://` 或 `https://` 开头的来源地址
- **文章顶部声明提示框**：原创文章展示黄色版权提示框并跳转本站授权协议页；转载文章展示转载来源，
  点击跳转原文地址；已发布文章可在编辑器中修改声明设置
- **全站备案页脚**：公开页与编辑器页脚统一展示 `蜀ICP备2023018608号`（链接工信部备案系统）

### Fixed

- 修复 Vditor 所见即所得 / 分屏预览与公开文章页不一致的问题：公开页改为渲染并白名单过滤
  Vditor 产生的安全 HTML（颜色高亮 `<font>` / `<span>`、图片、链接等），同时过滤脚本、事件属性与危险协议

---

## [0.33.1] — 2026-12-25

### Added

- **教程文章页任务清单**：`- [ ]` / `- [x]` / `- [X]` 渲染为禁用复选框，不再显示原始标记
- **教程文章页代码块轻量高亮**（无新增依赖）：支持 JS / TS / Python / Shell / SQL / JSON / CSS / YAML / HTML，
  带语言栏与「复制」按钮；代码内容始终 HTML 转义，超长代码块跳过着色

### Changed

- 教程编辑器默认使用 Vditor **所见即所得**模式；编辑模式菜单只保留「所见即所得」「分屏预览」，
  移除「即时渲染」与「更多」菜单（主题预览会导致排版错乱）
- 工具栏按钮同步原生 `title` 悬停提示，首次使用也能看清每个工具的作用
- 已登录且 session 未过期时访问 `/tutorial/login` 自动跳转 `/tutorial/edit`

### Fixed

- 修复工具栏提示被编辑卡片圆角裁剪、悬停无文字提示的问题
- 修复文章页代码块内容被语法高亮误当 HTML 的问题（统一先转义再着色）

---

## [0.33.0] — 2026-12-25

### Added

- **教程系统**（纯文件系统存储，不新增数据库表 / 独立进程）
  - 数据按 `data/tutorials/<作者目录>/<文章id>/index.md` + `assets/` 组织，
    旧版扁平 `<slug>.md` 首次访问自动迁移
  - 新建教程由系统生成 7 位短 id；编辑页历史版本每篇只保留最近 5 份
  - 公开博客 `/tutorials`：搜索（中文 / 全拼 / 首字母）、排序、标签 / 作者筛选、
    分页、文章目录、上下篇、相关教程、图片灯箱、整卡可点、移动端适配
  - 编辑页 `/tutorial/edit`：Vditor 可视化编辑、自动保存、本地草稿恢复、
    sendBeacon 兜底、图片上传（浏览器端压缩）、移动端抽屉侧栏
  - 发布校验：默认标题 / 空正文不允许发布；已发布文章不能保存为空
  - 个人中心 `/tutorial/me`：查看 userId / 显示名称，上传 / 裁剪 / 恢复默认头像
  - 个人回收站 `/tutorial/trash`：软删除保留 5 天，可恢复；过期自动永久删除
  - 设备码登录：登录页显示 8 位登录码，QQ 发送 `确认登录 <登录码>`，
    按发送者 userId 签发 30 天 session；私聊与群聊均可安全使用
  - QQ 命令：`教程编辑`、`确认登录`（别名 `登录确认` / `登录码`）、`查教程`（别名 `教程`）
  - 新增配置项：`tutorialBaseUrl`、`tutorialDir`、`tutorialMaxFileSize`、
    `tutorialMaxImageSize`、`tutorialPageSize`
  - 小带宽优化：HTML / JSON 自动 gzip、图片流式响应与长缓存头、并发缓存重建去重

### Fixed

- `/ggwiki` 遇到畸形 `%` 编码时不再抛出 500

### Internal

- 新增运行依赖 `markdown-it`

---

## [0.32.1] — 2026-12-14

### Fixed

- **任务详情抽屉运行中闪烁**：任务状态推送会替换 `props.task` 对象，原来的数组
  watcher 每次都会返回新引用，导致每次推送都重新 `start()` 清空并重载抽屉。
  改为监听「打开状态 + 任务 id」原始值；轮询没有新日志时也不再重排 / 强制滚动列表。

## [0.32.0] — 2026-12-14

### Fixed

- **同步任务实时日志**：修复执行中看不到实时日志、要等任务结束才可见的问题
  - 控制类日志（启动 / 暂停 / 继续 / 停止 / 完成 / 失败）写入当前运行记录并随广播推送
  - 日志改为落库后再广播并按顺序推送；条目不再额外广播重复日志
  - 任务详情抽屉轮询时合并已落库日志，与广播去重；初始加载竞态、错过广播都能在 3 秒内补齐
  - 对账 / 增量 / 同步队列阶段新增节流进度日志，抽屉内实时显示当前进度与正在处理的条目

### Changed

- **命令交互统一**：所有带参数的 QQ 命令在缺参 / 错参时给出「📖 用法 + 参数含义 +
  可直接复制的示例」，缺参时先追问一次（覆盖 `sync.*`、`x`、`重定向`、频道权限、反馈系列）
- 工单号支持 `22` / `#22` / `＃22` 等写法

### Internal

- `utils/format.ts` 按领域拆为 `utils/format/{common,page,feedback,watched}.ts`，
  `format.ts` 仅做 re-export，既有 import 路径不变
- `MessageRenderer` 从 `chat.plugin.ts` 移到 `chat/renderer.ts`（并 re-export 保持兼容）
- 工单通知类方法从 `feedback.plugin.ts` 移到 `feedback/notify.ts`
- `services/SyncService.ts`（2503 行）拆出 `sync/{control,delta,reconcile,executor,constants}.ts`
- `services/DatabaseService.ts` 拆出 `db/{snapshots,runs,ignore,stats,changes,shared}.ts`
- `services/WikiService.ts` 拆出 `wiki/{content,helpers,constants}.ts`
- 插件 / 服务按目录重组：`plugins/<name>/index.ts`、`services/<name>/index.ts`，共用小工具移到 `utils/`
- 三个大 `.vue` 的样式外置为同名 `.scss/.css`，组件只保留模板与逻辑

- 新增 `src/plugins/shared/`：`usage.ts`（命令提示与追问）、`card.ts`（QQ 卡片）、
  `cron-scheduler.ts`（内置 cron，从 `sync.plugin` 抽出）
- `feedback.plugin.ts` 移除重复的提示 / 卡片代码，改为引用 shared

---

## [0.31.3] — 2026-12-14

### Changed

- **关单理由改为必填**：QQ 命令 `关闭工单 <工单号> <理由>`、控制台关单接口与工单弹窗
  都会拒绝空理由（弹窗里未填理由时「确认关闭工单」不可点），避免关单后无法追溯原因。
  校验放在「工单是否存在 / 是否已关闭」之后，原有错误提示语义不变。

---

## [0.31.2] — 2026-12-13

### Fixed

- **没有 `oni-sync rev` 标记的页面被永久视为已同步**：此前对账遇到无标记页面会直接
  记为 `synced` 并推进基线，导致导入页 / 被人工编辑过的页面在源站更新后也不会同步。
  现在改为读两边正文比对（相同 → `synced`，不同 → `pending`），每轮最多校验 50 个
  页面（每批两次批量请求），用 `page_verify_skip` 轮转覆盖全站。
- **模板的每小时增量收不到**：`recentchanges` 的 `rcnamespace` 漏了 10（Template），
  模板编辑 / 删除只能等每日兜底。已补为 `0|6|10|828`。
- 模块 / 模板检测未应用忽略规则：命中忽略的条目仍会生成工单。现在命中后直接
  记为已确认，不再提醒。
- `sync.module` / `sync.template` 支持 `模块:` / `模板:` 前缀（自动归一化成源站
  规范名），避免从 BWiki 复制标题后误判「源站页面不存在」。

---

## [0.31.1] — 2026-12-13

### Added

- **模块 / 模板变更检测**：`Module:`（828）与 `Template:`（10）接入每小时增量与每日兜底流程，
  但**永不自动写镜像站**。
  - 首次运行只把源站当前版本写入快照作为基线，不生成工单；基线全部入库后才开始检测
  - 检测到源站版本变化后按类型各生成**一张汇总工单**，列出需要手动处理的条目；
    同一时间只保留一张未关闭工单，已列过的条目不重复提醒，新增变更以系统评论追加
  - 管理员用 `sync.module` / `sync.template` 逐个同步；**关闭工单即视为源站与镜像站已同步**，
    版本自动推进
  - `sync.reconcile module|template` / `sync.allmodules` / 新增 `sync.alltemplates` 触发全量检测
  - 忽略规则新增 `template` 类型（支持 `Template:` / `模板:` 前缀）
  - 新增配置键：`module_*` / `template_*` 三组基线、工单与已上报记录

---

## [0.30.1] — 2026-12-13

### Added

- 关单通知会 @ 提交者（QQ 下用官方 `<qqbot-at-user>`，与回复通知一致）。
- 反馈工单弹窗改为「回复 / 关闭工单」两个子页：字段与提交按钮随所选操作变化，
  只会出现一个提交按钮，降低误点风险。
- 工单表格支持整行点击打开详情；移动端去掉操作列，点行即开全屏弹窗。

### Changed

- **关单默认权限 3 → 2**：`feedbackCloseAuthority` 的 schema 默认值与插件兜底、
  README 统一为 2（此前只改了插件兜底，实际生效仍是 3）。
  注意这是行为变化：权限 2 的成员现在可以关单。
- 代码结构整理：`SyncService` / `DatabaseService` / `WikiService` 按职责拆出
  `sync/protocol.ts`、`sync/notifications.ts`、`db/models.ts`、`db/feedback.ts`、
  `wiki/types.ts`；对外 API 由原文件 `export *` 转发，调用方无需改动。
- 删除无人引用的方法（`aborted` / `taskMeta` / `isReady` / `ofType` /
  `clearChanges` / `countSnapshots` / `deleteSnapshot` / `listRuns` /
  `formatDayTick`）与 `client/onisync/rpc.ts` 转发壳。
- `@types/node-fetch` 从 dependencies 移到 devDependencies。

### Fixed

- `listPendingSnapshots` 的 `order` 类型过宽，未来加入 `module` 会静默取到
  `undefined` 限额；现已用 `keyof typeof limits` 约束。

---

## [0.30.0] — 2026-12-10

### Added

- **频道默认权限**：给单个频道配置默认权限等级，频道内所有成员发言时自动获得
  「自身权限」与「频道默认权限」的较大值。不需要群成员接口，也不修改用户数据，
  权限只在对应频道内生效，私聊自动跳过。
  - `channel` 表扩展可空字段 `defaultAuthority`（整数，0 / 空 = 不生效，旧频道无影响）
  - 插件以 `prepend` 注册全局中间件，在命令解析 / 权限校验前执行：仅把
    `session.user` 换成只读视图（`authority` 取最大值、`$update` 空实现），
    因此不会写回用户表，也不影响其他频道
  - 用户自身权限更高时不降级；频道未配置时完全不干预；读库异常只记 debug 并放行
  - 频道配置按 `platform:channelId` 缓存 60 秒，写入后立即失效
  - 新增命令：`channel.authority`（`频道权限`，权限 1）、
    `channel.authority.set <0-4>`（`设置频道权限`，权限 4）、
    `channel.authority.clear`（`清除频道权限`，权限 4）
  - 频道还没有数据库记录时，`set` 会补建并把 `assignee` 设为当前 bot，不破坏自动回复

---

## [0.29.0] — 2026-12-10

### Added

- **工单改成 GitHub Issue 式流程**：`replied` 不再等于结束，新增 `closed` 状态。
  新增讨论表 `feedback_comments`（user / admin / system），工单支持多轮回复。
  - 新命令 `feedback.comment <工单号> <内容>`（别名 `补充反馈`）：提交者补内容、
    管理员继续讨论；提交者发言会提醒管理员群，管理员发言回推提交者所在群
  - 新命令 `feedback.close <工单号> [理由]`（别名 `关闭工单`），最小权限由
    `feedbackCloseAuthority` 控制（默认 3）；关单后写系统记录并拒绝后续补充
  - `feedback.view` 改为输出完整讨论，提交者本人或管理员可看
  - `feedback.list` 改为列出未关闭工单（含已回复未关闭）
- **QQ markdown 按钮**：新工单卡片底部换成 `💬 回复反馈`（指令按钮，填入
  `/回复反馈 12 `）与 `📋 反馈列表`；回复卡片附带 `✏️ 补充内容` / `🔍 工单详情`；
  补充提醒附带 `💬 回复反馈` / `🔍 工单详情`；列表与详情也带指令按钮。
  非 QQ 平台保留原来的文本命令提示
- **主动消息权限自检**：提交反馈时查 `getGuildBotState.allow_proactive_msg`
  （群维度缓存 5 分钟）。未开启时被动回复改用 markdown，提示「管理员回复可能收不到通知」
  并引导群主开启，同时附「查看反馈页」跳转按钮（`/feedbacks`）
- 控制台：新增「已关闭」Tab、讨论区展示、关单按钮，以及
  `feedback/comments` / `feedback/close` 两个事件

### Changed

- 每日提醒统计口径改为**未关闭**工单，展示「待回复 / 近 24 小时新增」，并排除已关闭工单
- 工单回复不再视为结束；重复回复写入讨论区而不是报错

### Fixed

- **反馈工单页移动端适配**：弹窗改为「头部 / 可滚动内容 / 固定底部按钮」三段式，
  ≤640px 时铺满整屏（`100dvh` + 安全区 padding），讨论区不再嵌套滚动；
  列表在手机上隐藏「提交群组 / 提交者 / 内容摘要」三列并收窄其余列（375 / 320 宽均无横向溢出），
  搜索框自适应宽度、Tab 可横向滑动

---

## [0.28.0] — 2026-12-08

### Added

- **每日工单提醒**：按 `feedbackDailyReportCron`（默认 `0 0 * * *`，即每天 00:00）
  把待处理工单汇总以 markdown 卡片推到 `feedbackNotifyGroupIds`（留空沿用
  `notifyGroupIds`）：待处理条数（含近 24 小时新增）、按提交时间正序列出
  工单号 / 反馈时间 / 反馈人昵称，底部提示 `反馈列表` 与 `反馈详情 <工单号>`。
  明细最多 `feedbackDailyReportLimit`（默认 20）条，其余只显示数量；
  没有待处理工单时也推一条「目前没有待处理工单」；cron 留空即关闭。
- `feedback.view` 新增别名 `反馈详情`，与 `feedback.list` 的 `反馈列表` 对齐。
- 工单库新增 `pendingFeedbackDigest()`：一次查询同时给出待处理总数、近 24 小时新增数与明细。

---

## [0.27.4] — 2026-12-07

### Fixed

- **增量对账漏掉图片更新**：图片上传 / 覆盖只会产生 `recentchanges` 的
  `log`（`upload` / `overwrite` / `revert`）事件，不会产生文件描述页的
  `edit`，而增量链路原来只处理 `delete` / `move` 日志并直接跳过其余日志，
  所以源站换了图、镜像站永远停在旧版本。现在这些日志会转成图片候选，
  并批量查询源站 `sha1` 与快照比对去重。
- **源站删除图片后 BWiki 不删除**：`handleDelete` 原来对图片显式“保留 BWiki 文件”，
  与镜像语义不符。现在文件与页面一样执行 `action=delete`（文件不存在时视为成功），
  并同步清理本地快照。
- **删除后同窗口重建被误删**：按 `recentchanges` 的事件顺序记录每个标题的最后事件，
  删除 / 移动日志若之后还有上传 / 编辑，则跳过远端删除，避免误删刚恢复的内容。
- **图片旧版本清理只覆盖新上传**：`deleteOldImageVersions` 改用会抛错的
  `bot.delete(..., { oldimage })`，删除失败不再静默；目标站已是最新时也会补清一次。
  每日全量对账在批量查询 `imageinfo` 时同时取回 `archivename`，按
  `syncImageVersionCleanupPerRun`（默认 200 张/轮）补清升级前遗留的历史版本。

---

## [0.27.3] — 2026-12-07

### Added

- **工单提交者昵称**：反馈落库时记录 QQ 群名片（`session.qq.d.author.member_nickname`）或用户名
  （`session.author.name`），都取不到时固定记 `Charles`；`feedbacks` 表新增 `userName` 列，
  控制台搜索也匹配昵称。

### Changed

- **新工单卡片内容优先**：反馈正文提到最前面，工单号放进标题，提交者 / 时间收进底部引用块；
  群消息只显示昵称，不再暴露 openid，也不再显示来源群。
- `feedback.list` / `feedback.view` 与控制台工单页统一显示昵称，不再展示提交者 ID。

### Removed

- 回复工单后额外发送的「📨 工单 #11 的回复已排队推送至群 …」群回执，只保留命令本身的简短结果。

---

## [0.27.2] — 2026-12-02

### Fixed

- **图片旧版本清理一直是空操作**：原来用 `prop=revisions` 当“图片版本”（那其实是**文件描述页**
  的编辑历史），并且把裸文件名传给 `action=delete`（缺 `File:` 前缀必然失败，只记 debug）。
  现在改用 `prop=imageinfo&iiprop=archivename` + `action=delete&oldimage=`，
  只删归档版本、不动当前版本与描述页历史。
- **源站图片更新后无法覆盖目标站**：上传带 `ignorewarnings=0`，目标站有同名文件时只回
  `Warning`，被当成 `未知响应` 记失败 → 重试 3 次后熔断。现在带 `ignorewarnings=1` 正常覆盖，
  并把 `Warning` 的告警码写进错误信息（重复内容仍走「跳过」）。
- **目标站不支持的文件类型白烧重试**：`filetype-banned`（`.webp`/`.ico`）现在直接按「跳过」收敛，
  不再累积 `retry_count` 直到熔断（`isUnsupportedUploadError`）。
- **`syncOverlapSeconds` 是死配置**：代码里写死 10 分钟回看，控制台改这个值毫无作用。
  现在按配置生效，默认值同步成 `600`（行为不变）。
- **空 ID 会退化成「取第一行」**：`sync/detail`、`sync/snapshot/{retry,sync,ignore}`
  收到空 ID 时，Koishi 会把 `{ id: undefined }` 当无过滤条件，等于操作任意一条记录。
  现在统一在服务层挡掉。
- **短链跳转硬编码 `https://`**：`/gg/:id`、`/bw/:id` 直接用 `https://${main_site}`，
  站点域名一旦写成带协议的完整 URL 就会拼出 `https://https://…`；改用 `siteUrl()` 归一化。
  `x` 命令的短链域名同理（`MessageRenderer` 里统一去掉协议与尾斜杠）。
- **兜底 diff 取不到正文**：`rvprop=content` 未带 `rvslots=main` 且只认 `revision.content`，
  新版 MediaWiki 走 `slots.main.content` 时会拿到空串。已按四种返回形态统一解析。
- **排行榜时间过滤宽松**：`editorRank` 里 `Date.parse` 失败的行会被算进榜单，改为跳过；
  `keywordRank` 对缺失字段加了保护。

### Removed

- 快照引擎上线后遗留的死代码：`listAllImages`、`queryRecentChanges`、`getNewestChange`、
  `hasChangesBetween`、`getNewestChangeTime`（其中 `queryRecentChanges` 还写死了 `rcnamespace: 0`，
  留着容易被误用成「只看主命名空间」的漏更判断）。

---

## [0.27.1] — 2026-12-02

### Fixed

- **每日兜底扫描把整站图片重新入队（待同步爆满上千条）**。两个叠加的根因：
  1. 批量查询目标站元数据时用 API 返回的 `title` 当 key，而 BWiki 会把
     `File:xxx.png` 规范化成 `文件:xxx.png`，调用方再用原始标题去 `get()` 永远取不到，
     整站图片被误判成「目标站缺图」→ 每轮对账全量 `pending`。
     现在按 `query.normalized` / `redirects` 反查回原始标题（两张 key 都写入）。
  2. 图片对账只看跨站 `sha1` 是否相等，而 BWiki 会对部分图片转码 / 压缩
     （实测约 1/40，字节数也会变），这些图永远对不上 → 每天重新入队。
     现在以本地快照为准：目标站有图 + 源站 `sha1` 与快照记录一致 → `synced`，
     只有源站版本真的变了才入队；`syncImage` 同样用快照版本兜底，避免重复上传。
- **待同步行会覆盖 `last_synced_version`**：增量对账与全量对账原来会把待同步的新版本
  直接写进快照，导致执行阶段误判「已是最新」而跳过真正的同步。现在只有确认同步成功
  （或建立基线）才写版本，待同步行保留上次真正推上去的版本。
- 某一批目标站元数据整批为空（限流 / 网关错误）时不再当成「全部缺图」，
  本轮跳过该批次并告警，避免一次失败把全站重新排队。

### Changed

- 目标站元数据查询失败会打 warn 日志（原来静默返回空 Map）。

---

## [0.27.0] — 2026-11-30

### Added

- **新工单提醒管理员群**：`feedback` 落库后自动把工单卡片推到管理员群并 @ 负责人
  - 新配置 `feedbackNotifyGroupIds`（留空沿用 `notifyGroupIds`）、
    `feedbackNotifyUserIds`（要 @ 的管理员 openid）
  - 卡片样式与工单回复一致（`**📩 缺氧 BWiki | 新反馈工单**` + 引用块 + 分隔线），
    末尾给出 `feedback.reply <工单号> <内容>` 的处理提示
  - 提醒走 `SyncService.enqueueDirectMessage` 安全队列；入队失败 / 额度用尽只记日志，
    不影响用户侧「✅ 反馈已提交」的回执

### Changed

- `feedback.reply` / `feedback.list` / `feedback.view` 命令权限调整为 2，回复人记录为
  `session.username`（QQ 昵称），可读性优于一串 openid

### Fixed

### Fixed

- **推送失败日志不再空白**：QQ 适配器把发送失败包在 `AggregateError` 里（自身 `message` 为空），
  `getErrorMessage` 现在会展开 `errors[]` 并带出平台返回的 `message` / `code`
  （例如 `Bad Request（请求的资源不存在(用户/群已注销) 11255）`），一眼能看出是群 ID 失效还是频控
- **不可恢复错误快速失败**：新增 `isPermanentApiError`，平台 4xx（群 ID 失效、参数错误等）
  不再白等 3 次重试；401 鉴权（token 预热）、429、5xx、网络错误仍按可恢复处理

### Removed

---

## [0.26.0] — 2026-11-30

### Added

- **反馈工单系统**：QQ 命令提交 → 控制台 / 命令回复 → 自动回推原群
  - `feedbacks` 表：`id`（自增工单号）、`userId`、`channelId`、`platform`、`content`、
    `status`（pending / replied）、`replyContent`、`repliedBy`、`createdAt`、`repliedAt`
  - 命令：`feedback <内容>`（所有人）/ `feedback.reply <id> <内容>`（4）/ `feedback.list`（4）/
    `feedback.view <id>`（4）
  - 控制台新页面 `/feedbacks`（侧边栏「反馈工单」）：待处理 / 已回复 Tab、表格列表、回复弹窗
  - 接口 `feedback/list`（别名 `get-feedbacks`，权限 0）与 `feedback/reply`（别名 `reply-feedback`，权限 4）
- `SyncService.enqueueDirectMessage` / `pushFeedbackReply`：工单回复复用最近更改的安全队列
  （每频道 20 条/分钟 + 990 条/天 + 429 的 15s→45s 退避）

### Changed

- 直发消息优先于卡片流发送；没有按钮的消息不再构造空的 `button-group`
- 已回复的工单再次回复会被拒绝，避免重复推送
- **防刷屏**：`feedback` 新增每用户冷却（`feedbackCooldownMinutes`，默认 10 分钟），
  冷却期内回「⏳ 你刚提交过工单 #x，请 N 分钟后再试」且不写库
- **主动消息月额度**：新增 `notifyMonthlyLimit`（默认 0 = 不限制）；隔夜回复工单属于主动消息，
  额度用尽时不再硬发，回执改为「请手动转达」并把原因写进日志
- 工单回复改成**卡片样式**（与查词结果卡片一致）：粗体标题 + `---` 分隔线 + 引用块，
  多行回复逐行引用；@ 用官方 `<qqbot-at-user id="..." />` 才能真的提醒到人
  （纯文本 `@openid` 不会提醒）；非 QQ 平台退化为纯文本

---

## [0.25.0] — 2026-11-30

### Added

- **Wiki 数据看板（控制台新页面 `/wiki-stats`）**：左侧图标栏新增「Wiki 数据」入口，与「同步运维」平级切换
  - 区块 A：查询关键字 Top 50（排名 / 关键字 / 查询次数，前 10 条带横向柱状图）
  - 区块 B：编辑排行榜 Top 50（排名 / 用户名 / 编辑次数 / 累计字节）
  - 支持 7 / 30 / 90 天时间窗口，「刷新」按钮会主动失效缓存
- `query_logs` 表：`x` / `查wiki` 每次查询写入 `{ keyword, normalized, userId, platform, createdAt }`，
  超过 5 万条自动裁剪最旧记录
- 控制台事件 `wiki/keyword-rank` / `wiki/editor-rank`（别名 `get-keyword-rank` / `get-editor-rank`，权限 0），
  返回 `{ entries, days, limit, total }`
- `utils/cache.ts`：TTL 缓存 + 并发去重，聚合结果缓存 5 分钟，避免每次刷新都扫表

### Changed

- SQL 只拉精简字段并按时间窗口过滤（关键字用 `createdAt >`，编辑排行在内存里
  `Date.parse` 比对 ISO 时间），不再全表扫描
- 控制台 `ready` 钩子会把刷新时的目标地址补推一次，直接打开 `/wiki-stats` 不再被退回首页

---

## [0.24.0] — 2026-11-30

> 极限加固：图片假报错、推送降级防封号、前端日志纠偏。

### Added

- 推送配置化：`notifyPerMinute`（默认 20，QQ 官方单群上限）、`notifyDailyLimit`（默认 990，
  官方 1000 条/天留 10 条余量）、`notifyBurstThreshold`（默认 10），全部可在控制台直接改
- 单频道日配额熔断：内存计数，超出当天停发并告警，次日 0 点自动重置
- 大爆发降级：待推送队列超过阈值时只发一条汇总（前 5 条摘要 + 「同步记录」按钮），
  发完清空队列，剩余详情仅入库

### Changed

- 429 / 频率类错误的退避从固定 60s 改为 **15s → 45s** 指数退避
- QQ 卡片 diff 行首 `+` / `-` 后补一个空格，代码块里不再和正文糊在一起
- 控制台日志流按语气着色：`✅` 绿、`⏭️` 黄、`❌` 红

### Fixed

- **图片同步假报错**：目标站返回 `fileexists-no-change` / `duplicate` 时视为「已是最新」，
  写回 sha1、标记 `synced`、计入跳过，不再累加 `retry_count`（旧日志也在前端纠正成黄色 ⏭️）

---

## [0.23.1] — 2026-11-30

### Changed

- 最近更改卡片正文去掉底部「🔗 点击查看对比：链接」一行，对比地址只通过底部 QQ 按钮给出
- `notifyPerMinute` 默认值 5 → **60**（QQ 官方群推送限制是 60 条/分钟），
  实际发送节奏仍受每条 1.5 秒间隔约束（约 40 条/分钟）

---

## [0.23.0] — 2026-11-30

> **破坏性变更**：废弃时间水位线，引入本地快照对账引擎。
> 全量命令不再清空快照，也不再重复灌数据；停机十几天后靠每日兜底扫描自动补齐。

### Added

- `sync_snapshot` 表：`snapshotId`（`${type}:${title}`）、`last_synced_version`
  （页面 / 模块存 `revid`，图片存 `sha1`）、`retry_count`、`sync_status`（synced / pending / error）
- 首次基线（Baseline）：快照为空时自动跑一次**只读元数据**的全量对账（页面 + 图片），不读正文、不写 BWiki
- 每日兜底扫描（`syncFallbackCron`，默认 04:00）：补齐停机期间漏掉的更改
- 概览卡片「待同步」「已熔断」「忽略规则」可点击，打开明细抽屉：搜索、分页、单条**重试 / 立即同步 / 忽略**、
  全部重试（控制台操作需要权限 2）
- 忽略规则抽屉：规则增删从常驻面板搬进抽屉，权限降到 2
- 最近更改列表新增「同步状态」列（已同步 / 待重试 / 已熔断）
- QQ 卡片底部按钮：「查看对比」+「同步记录」（`notifyConsoleUrl`）

### Changed

- **模块改为只手动同步**：增量对账跳过 `rcnamespace=828`、全量对账不含模块、自动队列不含模块；
  需要时用 `sync.module`（权限 2）或控制台「立即同步」逐条处理，升级时自动清理旧的模块快照
- 增量对账改为 `recentchanges` + `rccontinue` 显式翻页，`rctype=edit|new|log`、`rcnamespace=0|6|828`（模块记录跳过）
- 日志事件联动：`delete` 删除 BWiki 页面与快照；`move` 查 `logevents` 后删除旧标题并让新标题入队
- 任务卡片收敛为：增量对账（自动）/ 每日兜底扫描（自动）/ 手动全量对账（可控），
  状态新增 `reconciling`（比对中）与 `syncing`（同步中），展示已比对 / 差异 / 成功 / 失败
- 队列按 `page → image` 串行执行，每条成功后随机停顿，降低 BWiki 风控风险
- 全局互斥锁：`try...finally` 保证释放，1 小时超时强制回收
- 推送队列上限 100 条，超出丢弃最早的并告警

### Removed

- `sync_config.last_sync_time` 时间水位与 `sync_images` 图片指纹表
- `syncCheckImages` 配置（图片已是一等公民，始终参与对账）

### Notes

- 单页 / 单图 / 单模块命令（`sync.page` / `sync.image` / `sync.module`）为**强制同步**，忽略快照但仍尊重忽略名单
- 全量对账命令（`sync.allpages` / `sync.allimages` / `sync.reconcile`）
  只做「元数据比对 → 差异入队」，不会清空快照

### Fixed

- **插件加载失败 `duplicate command names: "sync"`**：`ctx.command("sync.page")` 会让 Koishi 自动建一个同名父命令 `sync`，
  再 `.alias("sync")` 必然冲突（整插件加载中断）。改为命令名 `sync` + 别名 `sync.page`，
  `sync <页面名>` / `sync.page <页面名>` 都能用
- **「立即同步」不写快照**：成功 / 跳过（含忽略名单命中、内容一致、源站已删除）一律 upsert 回快照并记下源站版本；
  执行抛错也照样落库——失败回到 `pending` 并累计 `retry_count`（页面 / 图片下一轮自动重试，模块提示手动重试），
  累计 3 次转 `error` 熔断。提示文案区分「已写入快照 / 已重新排队 / 已熔断」
- 移除 `list=allimages` 上无效的 `ainamespace` 参数，消除 `Unrecognized parameter` 日志刷屏
- 任务详情抽屉的日志不再溢出容器：`min-height: 0` + `overflow-wrap: anywhere`，长行自动换行
- 对账 / 队列执行期间快照统计实时更新（此前要等任务结束才刷新，「本地快照」长时间显示 0）
- 主动消息按 QQ 官方限制限流：单频道 **60 条/分钟**（`notifyPerMinute`），429 / 频率错误退避 60 秒
- 首次基线中途重启会自动续跑（用 `last_reconcile_at` 判断上次全量对账是否完成）
- 插件重载 / HMR 时不再报 `cannot create effect on inactive context`：上下文释放会中止进行中的任务，
  并停止节流推送与定时排期
- 任务详情不展示上一个版本残留的旧结果（结果键升级为 `last_result:v2:`）
- 抽屉底边不再被 padding 顶出视口：`.drawer` 改 `box-sizing: border-box` + `max-height: 100dvh`，
  最后一行现在能完整看到（实测溢出从 30px 降到 0）

---

## [0.22.0] — 2026-11-29

### Changed

- 架构扁平化：`domain` / `application` / `infrastructure` / `interface` / `sync` 合并为
  `services`（只干活）、`plugins`（传话筒）、`utils`（纯函数）
- 最近更改改为 GitHub 风格单条卡片流，利用 QQ 原生 diff 代码块折叠

---

## [0.21.0] — 2026-11-24

> 补完 0.20.0 的清理：**AI 运营面板一并移除**，插件不再有任何 AI/模型相关代码。
> 同时顺手修了 `x` / `查wiki` 的 5 个实际问题。

### Removed

- **AI 运营面板**：`client/ai/**`、`src/interface/aiInsightsConsole.ts`、`aiChatLogRepository`、
  `aiChatLogUseCase`、`domain/ai/chatLog.ts`、`ai_chat_logs` 表声明、`aiChatLogLimit` 配置
- 控制台回到 **同步运维 + 火箭计算器** 两个页面
- 测试：`aiInsights.spec.ts` 移除

### Fixed

- **`x` 英文页面查不到**：输入被整个小写化后再去精确比对标题，`x sandbox` 匹配不到 `Sandbox`。
  现在标题按原样比，拼音才用小写，并补了一级「标题忽略大小写」匹配
- **`x` 拼音重码随机出结果**：`pinyin_full` / `pinyin_first` 命中多页时直接取第一条（`jidi` → 极地还是基地看数据库心情）。
  现在命中多页会按标题排序后**全部列为候选**让用户选
- **非 QQ 平台的序号选择会吞别人的消息**：`session.prompt()` 会把频道里任何人的下一条消息当成答案。
  改为只接受**提问者本人**在同一频道的回复，其余消息原样放行
- **提示写 10 秒、实际等 15 秒**：文案改为按同一常量生成
- **`3abc` 被 `parseInt` 当成 3**：序号必须匹配 `^\d+$`
- **「火箭计算器」特殊回复写死 `klei.vip`**：改用配置里的 `domain`

### Changed

- **页面列表缓存 60 秒**：`wikipages` 只在 `update` 时变化，`x` 不再每次都把全表读进内存
  （并发查询共享同一个 in-flight Promise）
- 帮助文案补了用法示例（`x 电解器` / `x dianjieqi` / `x djq`）
- 未命中文案补充「页面可能还没同步，请管理员 update」

### Tests

- 新增 `tests/queryCommands.spec.ts`（11 例：大小写命中、拼音重码给候选、domain 取配置、缓存命中/过期、
  只认本人回复、超时不回复、纯数字校验），179 passing

---

## [0.20.0] — 2026-11-24

> **移除 `.ai` 问答**：回答质量不可控（漏查、数值自相矛盾、同一问题两次结论相反），
> 问题一律回到确定性的「发链接 + 按钮」链路（`x` / `查wiki`）。

### Removed

- **`.ai` 命令与整条问答链路**：`interface/aiQueryCommands.ts`、`infrastructure/ai/aiService.ts`、
  `application/ai/aiMemory.ts`、`domain/ai/answerGuard.ts`（多轮检索 / 提示词 / 追问记忆 / 数值复核全部下线）
- **`oniaimemory` 表**（追问记忆落库）：表声明移除，旧库里的数据不会被删除，可自行 `DROP TABLE`
- **15 个 AI 配置项**：`aiEnabled`、`deepseekApiKey`、`deepseekBaseUrl`、`deepseekModel`、`aiTemperature`、
  `aiMaxTokens`、`aiTimeout`、`aiCooldown`、`aiMaxQuestionLength`、`aiMemoryTurns`、`aiMemoryTtl`、
  `aiChannelMemory`、`aiCodeBlockMinChars`、`aiMaxToolRounds`、`aiSelfCheck`
- 相关测试（`aiAgent` / `aiMemory` / `aiService` / `answerGuard`）共 88 例

### Changed

- 提问走 `x <词条>`（别名 `/查wiki`）：命中即回「页面链接 + QQ 按钮」，未命中给最多 5 个候选；
  全程不经过模型，同一个关键词每次结果一致
- **AI 运营面板（`/ai`）保留**，降级为历史对话的只读视图（统计 / 趋势 / 关键词照旧可查，不再有新数据）
- 依赖精简：不再需要 `@koishijs/plugin-http` 调 DeepSeek

### Kept

- `AiInsightsConsole.record()` 与 `ai/chat/new` 广播保留，以后要接回问答或换别的模型可直接复用

---

## [0.19.0] — 2026-11-24

> 修 AI 查 Wiki 的两类硬伤：**同一份回答里 0.9% 写成 9%**、**同一个问题一次说行一次说不行**。

### Added

- **数值复核（`aiSelfCheck`，默认开）**：回答生成后拿**本次真正抓到的正文**再核一遍。
  程序侧先做零成本预检 —— 同一份回答里出现相差 10 倍的百分比（`0.9%` 与 `9%`）必有一处算错；
  含百分比 / 算式 / 3 个以上数字时，再让模型以「数值校对员」身份复核，按 `OK` / `FIX` 协议回答：
  `OK` 保留原稿，`FIX` 才用修正稿，且**修正稿的数字必须真的变了**才采纳（纯改措辞不换）；
  复核失败一律沿用原稿（多一次模型调用，可关）
- **「不许半路放弃」纠偏**：模型想用「资料未提及 / 无法计算」收场、但其实只查了一两个词条时，
  程序追加一次「换更基础的词条再查」（如没查到产油速率就查「储油石」「原油」），每个问题只纠正一次
- 配置项 `aiSelfCheck`

### Changed

- **`aiTemperature` 默认值 0.2 → 0**：同一个问题每次走同样的检索路径与推导，不再一次「可以」一次「不行」
- 提示词加「数值纪律」：写百分比必须写出分子与分母（`90 克/秒 ÷ 10 千克/秒 = 0.9%`），
  同一个量在同一份回答里只能有一个数值，禁止自造「折算系数」，输出前自查算式与结论

### Fixed

- 回答里「前面按 0.9% 算、下一段又写 9% 变天然气」的自相矛盾
- 同一个问题两次回答结论相反：一次给出「满载油井 3.33 千克/秒」并算完，另一次却说「缺少产油速率，无法计算」
- 复合问题只查一两个词条就下结论导致的漏答

### Tests

- 新增 `tests/answerGuard.spec.ts`（百分比抽取 / 10 倍矛盾检测 / 复核结果判定 / 提示词拼装）与
  Agent 侧 4 例（漏查纠偏、复核改写、关闭复核、复核失败沿用原稿），258 passing

---

## [0.18.0] — 2026-11-24

> 一次较大的集中改造：AI 学会**多轮检索 + 自行推导**，同步过程**全程可在网页上看**，
> 跳过名单**搬进数据库**，代码按整洁架构分层；另外新增一个与「同步运维」并列的
> **AI 运营面板**（`/ai`）。

### Added

- **AI 多轮工具调用**：`runAgent` 改成最多 `aiMaxToolRounds`（默认 5）轮的工具循环 ——
  先查「电解器」、再查「复制人」，拿到资料后自行做除法/比较；提示词要求模型**拆解问题、只传专有名词**，
  允许基于资料数值推导（并写明算式），只有推不出来才说「未提及」；最后一轮强制 `tool_choice:'none'` 收尾
- **任务详情抽屉**：新增 `sync_runs` / `sync_run_items` / `sync_run_logs`，每次运行的成功 / 跳过 / 失败条目
  （含具体原因）与完整日志都能回看；运行中通过 `sync/log` 广播实时滚动（每次 500 条、保留 20 次运行）
- **AI 运营面板**（控制台 `/ai`）：`ai_chat_logs` 表 + `get-ai-logs` / `get-ai-stats` / `ai/get-log` 接口，
  看板 4 卡片、7 日趋势折线、Top5 检索名词、Top10 高频问题与实时对话流（搜索 / 加载更多 / 详情抽屉）
- **AI 对话记录**：`.ai` 每次回答后把问题、回答与工具调用旁路写入 `ai_chat_logs`，超出 `aiChatLogLimit`
  （默认 1w）自动删最早的；落库后广播 `ai/chat/new`
- **内置忽略规则补种**：`Favicon.ico` / `Site-favicon.ico` 与 5 个上传 413 的大 GIF 在启动时补进 `sync_ignore`
  （按 `IGNORE_SEED_VERSION` 只补一次，管理员删掉的不会复活）
- 配置项 `aiMaxToolRounds` / `syncTaskLogLimit` / `syncRunKeep` / `aiChatLogLimit`

### Changed

- **忽略名单改为数据库驱动**：`sync_ignore` 表 + `IgnoreRuleSet`（归一化 + `*` 通配），
  Page / Image / Module 执行器不再自带写死的名单；新增 `sync.ignore.add/remove/list`（权限 4）
  与控制台「忽略规则」页
- **架构分层**：`domain`（实体 / 值对象 / 判定）/ `application`（增量同步、全量同步、忽略列表、AI 记忆与对话日志用例）/
  `infrastructure`（mwn 封装、仓储、控制台事件发射器）/ `interface`（命令、控制台 API、Vue 组件）；
  `sync/*` 退化为纯执行器，「是否跳过 / 是否同步」上移到领域与应用层；`src/services` 目录移除
- **控制台只需看网页**：任务生命周期（启动 / 暂停 / 继续 / 完成 / 停止）不再打 `ctx.logger.info`，
  统一走 `sync/log` 日志流；服务端只保留启动信息与致命错误
- 控制台从两个页面变成三个：同步运维（`/`）、AI 运营面板（`/ai`）、火箭计算器（`/calculator`）

### Fixed

- 任务详情里的日志、条目与统计不再只出现在终端，网页端可以看到原因与实时进度
- 前端公共部分（rpc / 时间格式化 / 抽屉样式）抽到 `client/shared/`，两个页面的时间格式不再各写一份

### Tests

- 新增 AI 多轮调度、对话日志聚合与裁剪、忽略规则补种相关用例（244 passing）

---

## [0.17.1] — 2026-11-24

> 修增量的两个真要命的问题：**水位会跳过从没拉过的区间**（表现是「新建的页面/最近更改一条都没拉到」），
> 以及**只同步了图片时群里收不到通知**。

### Fixed

- **水位自动补漏**：新增 `SyncRepository.getNewestChangeTime()`，每轮先做一次水位体检 ——
  水位必须 ≥ `sync_logs` 里最新一条记录；若水位反而更靠后（旧版本首次运行只回溯几小时就把水位推到「现在」、
  时钟回拨、手改配置），会在 `(记录时间, 水位]` 空隙里浅探 1 条变更，确实有漏更就把窗口回退到记录处补齐。
  探测下界比记录新 1 秒，避免「已入库那条」压在下界上造成每轮都自愈的假阳性
- **只同步图片时也推群通知**：图片同步成功会以 `type: "image"` 进入同一条通知（`🖼️ 序号. 文件名｜时间`，
  不再出现空编辑者「未知」）；「内容相同跳过」仍然不推，避免刷屏
- **图片同步失败会带原因**：以前 `failed++` 之后什么都不打，现在 `syncOne` 返回的 `reason` 会进日志
- **首次运行回溯窗口 3h → 24h**（`syncFallbackHours` 默认值，上限放宽到 720），并在无水位时打一条明确的告警
- **0 条变更时输出源站最新变更**：「本轮窗口内没有新变更（源站最新：…「玻璃」）」，
  一眼分清「确实没人编辑」和「被命名空间/类型过滤掉」
- **`ensurePage` 少一条吓人的 sqlite 报错**：改名页面先按 `pageid` 查一次直接改标题，
  不再靠 `create` 撞 UNIQUE 失败兜底（那次失败会让驱动打一条 `[W] sqlite > INSERT ...`）

### Tests

- 新增 7 例：水位回退补齐 / 空隙无变更不回退 / 无记录可参照时不回退 / 探测下界边界 /
  图片通知条目 / 0 条变更诊断 / `getNewestChangeTime` / `ensurePage` 按主键改标题

---

## [0.17.0] — 2026-11-24

> 「同步运维」直接成为首页，独立的日志中心（`onilogs`）整块移除。

### Changed

- 首页 `/` 改为「同步运维」面板；控制台只剩 **同步运维** 与 **火箭计算器** 两个页面
  - 首页复用内置页面的 `home` 路由位，注册后需强制重新解析一次当前路由，否则仍会渲染内置欢迎页
- 命令回复里不再拼日志页地址，统一提示「详见控制台「同步运维」」

### Removed

- 移除日志中心整条链路：
  - `client/onilogs/`（页面 + 日志列表组件）
  - `src/services/logStore.ts`、`src/services/consoleLogProvider.ts`
  - `onilogs` 表定义、`onilogs/query` / `onilogs/clear` 控制台事件
  - `tests/logStore.spec.ts`
- 移除配置项 `logsUrl`（旧 `koishi.yml` 里残留不会报错，只是不再生效）

> 旧库里的 `onilogs` 表不会被自动删除，可以自行 `DROP TABLE onilogs` 回收空间；
> 需要看原始运行日志时，用 Koishi 自带的 logger 页面/控制台即可。

---

## [0.16.0] — 2026-11-24

> 按使用反馈重做「同步运维」面板：四个任务卡片、增量自动且优先级最高、其余任务手动并可互相让路，
> 顺手修掉深色主题下背景发白与 diff 重复显示的问题。

### Changed

- **任务从 1 个变成 4 个**：增量同步 / 全量同步页面 / 全量同步图片 / 全量同步模块，各自独立状态与进度
- **增量同步改为不可操作**：由配置里的 `syncCron` 自动运行，面板只读展示进度与下次触发时间
- **单任务并发 + 优先级让路**（`SyncTaskManager.start`）：
  - 增量同步优先级最高：它要跑时，正在跑的全量任务自动暂停让路
  - 增量同步在跑时，启动全量任务会被拒绝
  - 全量任务之间互相让路：新任务接手，旧任务自动暂停（可再「继续」）
  - 对已暂停的任务点「开始」等价于「继续」
- **权限调整**：`sync.incrementalUpdate` 降为 **1**；其余 `sync.*` 命令与面板上的控制接口升为 **4**
- 全量页面 / 图片 / 模块的批量循环新增 `SyncLoopHooks`（`checkpoint` + `onProgress`），
  因此可以随时暂停/停止；`syncOne()` 本身未改动
- 停止后的文案改成「已停止（已处理 x/y）· 当前条目」，不再出现「已停止：正在停止…」

### Removed

- 面板里的 cron 输入框与 `sync/cron` 接口（定时只来自配置）
- 面板里的「清空」按钮与 `sync/clearLogs` 接口（最近更改只读，只按条数上限自动裁剪）

### Fixed

- **深色主题下发白**：`--el-bg-color-page` / `--el-fill-color-lighter` / `*-light-9` 在 Koishi 深色主题里
  并没有被重定义，之前的页面会漏出浅灰底色和浅色徽章。改用 `--el-bg-color`、`--el-fill-color-light`
  与 `color-mix()` 半透明底色，日志页与同步页一起修正
- **diff 每行重复两次**：整表 HTML 是左右两栏（旧/新各一列），在小屏里看起来就是重复。
  改用 `difftype=unified` 拉取并在前端按行着色，体积也小一个数量级
- 页面改名后 `ensurePage` 会因 `UNIQUE constraint failed: wikipages.id` 报警，
  现在改为按主键覆盖标题

---

## [0.15.0] — 2026-11-23

> 同步从「每周全量」改为**基于变更检测的增量同步**，并新增控制台「同步运维」面板。
> 全量页面 / 全量图片同步不再定时执行，只保留手动命令。

### Added

- **持久化同步水位**：`sync_config` 表记录 `last_sync_time`，只处理上次成功之后的新编辑；
  首次运行按 `syncFallbackHours`（默认 3 小时）回溯
- **增量引擎**（`src/sync/incrementalSync.ts`）：
  - 页面：`list=recentchanges`，区间 `[水位 - 10 秒, 现在]`，正序拉取，
    只取主命名空间 + `rctype=edit|new`（排除非主命名空间与删除日志），按标题去重
  - 图片：`list=allimages&aiprop=timestamp` 轻量索引 + `prop=imageinfo` 批量确认，
    与 `sync_images` 指纹比对，能发现**新图片**（不只已知图片的变更）
  - 变更按 `rcid` 写进 `sync_logs` 并自动裁剪；被 `syncMaxPagesPerRun` 截断时水位停在游标处，
    下一轮接着跑，不会漏页面
- **任务状态机**（`src/services/syncTaskManager.ts`）：`idle / running / paused / stopped`，
  同一时刻只允许一个任务；`RunToken` 是**协作式**取消，只在两个分片之间检查，
  不会打断进行中的 mwn 请求，也不会让任务卡死
- **控制台「同步运维」页**（`/onisync`，代码 `client/onisync/`）：
  - 顶部控制面板：状态灯、开始 / 暂停 / 继续 / 停止、进度条、同步 / 跳过 / 失败计数、
    下次自动同步时间、同步水位、图片索引数量、更改记录条数
  - cron 表达式输入框，保存后立即重排下一次触发并写库（重启仍生效）
  - 底部最近更改列表：`[时间] 标题 | @用户 (+12) | 摘要`，支持关键词检索、分页加载、
    点击打开抽屉查看 diff（首次点击实时向原站请求并缓存到 `diffHtml`）
  - 全部用 Element Plus 主题变量，跟随 Koishi 明暗主题，移动端自适应
- **新表**：`sync_logs`（最近更改，含 `revid` / `parentid` 以便按需取 diff）、
  `sync_config`（key/value 配置）、`sync_images`（图片指纹）
- **控制台事件**：`sync/status`、`sync/logs`、`sync/detail`、`sync/control`、`sync/cron`、`sync/clearLogs`
- **新命令**：`sync.status` 查看任务状态；`sync.incrementalUpdate` 改走新的增量链路
- **配置**：新增 `DeltaSyncConfig`（`syncCron` / `syncLogLimit` / `syncCheckImages` /
  `syncMaxPagesPerRun` / `syncMaxImagesPerRun` / `syncOverlapSeconds` / `syncFallbackHours`）
- 日志归类新增「同步任务」模块

### Changed

- 定时任务：去掉「每周三全量图片」「每周四全量页面」，改为每小时一次增量同步（cron 存库、可在面板改）
- `PageSyncer` 去掉内置的 `incrementalUpdate()`（调度交给增量引擎），
  保留 `syncOne()` 并新增公开的 `ensurePage()` / `updateContributor()` 供引擎复用
- `syncMaxPagesPerRun` 等上下限放宽到 `min(1)`，便于低配机器或调试时一轮只跑一两个页面

### Removed

- `PageSyncer` 不再依赖 `notify` 回调与 `ImageSyncer`（由增量引擎统一编排）

---

## [0.14.0] — 2026-11-23

> **破坏性变更**：TodoList（待办）功能整体移除，前后端与相关命令、定时任务、数据表定义全部删除。

### Removed

- 移除后端 `src/plugins/todoList.ts`：`todolist.*` / `todo.*` 全部命令、`onitodos/*` 控制台事件、
  「每周一收集模块待办」「每周二检查同步状态」两个定时任务，以及 `onitodos` 表定义
- 移除前端 `client/onitodolist/`（`/onitodos` 页面与 `onitodos` slot）
- 日志归类规则去掉 `TodoList`（`[todolist]` / `待办` / `oni-todolist` 兜底）

### Changed

- `SUB_PLUGINS` 不再包含 `TodoList`；控制台只剩「同步机器人首页（日志中心）」与「火箭计算器」两个页面
- README 去掉 TodoList 章节、命令表、权限说明与定时任务表对应行，核心功能改为「日志中心」

### Notes

- 旧库里的 `onitodos` 表不会被自动删除，但插件**不再读写它**，可自行 `DROP TABLE onitodos` 回收空间
- 若群里有人用 `todo` / `x todo` 之类的旧命令，现在会提示「指令未找到」，属预期行为

---

## [0.13.0] — 2026-11-22

> 控制台新增「日志中心」：本插件产生的日志会存进数据库，重启不丢，可在页面上按模块、级别、
> 时间筛选与检索。同时修掉了 `ctx.oniCron` 未声明注入造成的启动告警。

### Added

- **日志落库**（`onilogs` 表，最多 3000 条）：
  - `src/services/logStore.ts`：内存环形缓冲 + 节流批量落库 + 超限裁剪；启动时从库里恢复历史，
    恢复期间新产生的日志重新编号后合并，前端 key 不会重复
  - 只收录 `oni-sync` / `oni-*` 前缀的 logger，其它插件（含 Koishi 自身）的日志不进库
  - `resolveScope()` 把日志自动归类为 **增量更新 / 全量页面同步 / 模块同步 / 图片同步 /
    贡献者同步 / 页面同步 / 页面缓存更新 / 登录 / AI 问答 / Wiki 客户端 / TodoList /
    定时任务 / 日志系统**，归类失败才落到「其他」
- **控制台日志页**（`client/onilogs/logs.vue` 重写）：
  - 级别 tab（全部 / 正常 / 警告 / 错误）、模块下拉、关键词、时间快捷范围（1 小时 / 24 小时 / 7 天）
  - 分面统计：选中模块后，级别 tab 的数字只统计该模块；选中级别后，模块下拉的计数只统计该级别
  - 点击任意一行展开详情（完整时间、级别、模块、来源 logger、序号、可换行的原文）
  - 分页加载（每页 200 条），滚到顶部自动取更早的日志；新日志到达时「摘要 version」变化触发刷新
  - 一键清空（需要控制台权限 1）
- `onilogs/query`、`onilogs/clear` 两个控制台事件；`store.onilogs` 只推送
  `{ totalAll, lastId, version }` 这几十字节的摘要，避免高频刷屏式全量同步

### Changed

- 控制台页面配色全部改用 Element Plus 变量（`--el-bg-color` / `--el-text-color-*` /
  `--el-border-color*` / `--el-color-primary` 等），自动跟随 Koishi 明暗主题，不再写死深蓝渐变
- 移动端适配：窄屏下筛选栏换行、消息换到第二行显示、按钮只留图标
- `SUB_PLUGINS` 顺序调整：`DatabaseExtension` 提前到 `WikiBotService` 之前，数据表先声明再被使用

### Fixed

- `syncCommands` / `updateCommands` / `todoList` 补上 `oniCron` 的 `inject` 声明，
  启动时不再刷 `property oniCron is not registered` 警告
- 首次启动时数据表尚未创建导致的 `日志读取失败：cannot resolve table "onilogs"`
  改为延迟重试一次；确实读不出来时降级为 debug 日志，不再污染日志列表
- 日志系统自身的问题（读取 / 写入 / 清空失败）单独归入「日志系统」模块，不再混进业务日志

---

## [0.12.7] — 2026-11-22

### Added

- **内置 cron 调度器**（`ctx.oniCron`），彻底移除对 `koishi-plugin-cron` 的依赖：
  - `src/utils/cron.ts`：表达式解析 + 下次触发时间计算（纯函数，可单测）。
    支持 5 段（分 时 日 月 周）与 **6 段（秒 分 时 日 月 周）**、`*`/`N`/`a-b`/`*/n`/`a-b/n`、
    逗号组合、月份与星期英文缩写、`@daily` 等宏；日与周同时受限时按 Vixie cron 的 OR 语义
  - `src/services/cronScheduler.ts`：用 `ctx.setTimeout` 链式排期（插件卸载自动清理），
    同一任务串行执行（上次未结束则跳过）、异常只记日志、支持 `cancel()` 与 `list()`
  - `src/plugins/cronService.ts`：把调度器挂到 `ctx.oniCron`，排在 `SUB_PLUGINS` 最前

### Changed

- `syncCommands` / `updateCommands` / `todoList` 的定时任务改用 `ctx.oniCron(表达式, 任务, 名称)`，
  每个任务都带可读名称，注册失败时日志能直接指出是哪一个
- `list()` 可用于排查：`ctx.oniCron.list()` 返回 `{ id, name, expression, next }`

### Removed

- 移除依赖 `koishi-plugin-cron` 与 `import {} from "koishi-plugin-cron"`，
  三个子插件的 `inject` 中不再声明 `cron`
- 旧 `koishi.yml` 里的 `cron:xxxxxxxx: {}` 可以删掉（留着也无害，只是没人用）

### Fixed

- 顺带修掉 `client/tsconfig.json` 中的非法 JSON（缺逗号 + 空单引号导致 `vite` 构建失败）

> **兼容性**：原 `syncCommands` 里的 `0 0 2 * * 0` 是 6 段写法（周日 02:00），
> 新解析器默认把 6 段的第一段当秒，行为不变。

---

## [0.12.6] — 2026-11-22

### Fixed

- **群内承接会把上一轮的资料套到新问题上**：`searchPage` 的追问兜底原来是无条件的——
  关键词解析不出页面就沿用上一轮抓到的页面，于是群里聊过「氧石精炼炉」之后，
  任何人问一个 BWiki 上没有的新词条（「水泵有什么用」）都会拿到氧石精炼炉的正文，
  模型只能答非所问甚至编造数值。现在只有两种情况才沿用：
  - 关键词里明确点名了上一轮页面（「氧石精炼炉的材料」）；
  - 关键词剔掉指代/属性/疑问词后不剩任何实体（「耗电多少」「那它能干什么」）。
  其余情况一律回「资料中未提及」，不再拿上一轮的页面凑答案
- **多人群聊会串台**：只要群里有人问过，下一个人的提问就会带着**别人的问答**进模型——
  A 问电解器、B 问水泵、C 问电解器耗电时，C 的第一轮请求里塞着 B 的「水泵」问答，
  回答容易混进别人的词条。现在**历史上下文只在「纯追问」时才加载**：
  自带实体的问题（「水泵有什么用」「电解器耗多少电」）一律零历史、独立检索；
  自己的历史也按同一规则处理（换话题时不回放自己的上一问）
- **群话题回放别人的答案正文**：改了提问者时，上一轮的答案整段进入 messages，
  模型会把别人的资料当成当前问题的事实。现在群内话题**只回放「问的是什么」**
  （包成一条注明「不是当前问题」的 system 提示），答案正文不再回放；
  自己的历史答案则压缩成 200 字摘要
- **`💭 承接群内上一问` 标注误报**：只要存在群话题就会标注，哪怕本轮是独立检索到的新页面。
  现在只有真正复用了上一轮页面时才出现
- 历史里答「未提及」的轮次不再回放给模型：这类轮次没有可用信息，
  回放只会让模型倾向于继续答未提及

### Changed

- 两套提示词补上「换话题」约束：问题里出现新词条时必须按新词条检索，禁止把历史里的词条当作检索对象；
  资料讲的是 A、问的是 B 时直接回答未提及
- 纯属性/指代词（「耗电多少」）不再被原样当作页面标题去抓，省掉一次必然 404 的 `action=parse`
- 追问兜底改为取**最近一个真正查到过页面的**轮次，不再假设最后一轮一定有页面
- 群话题只在**真的查到页面**时才更新：没查到页面的纯追问不会把原本有效的群话题冲掉

### Added

- 导出 `residualSubject()` / `isPureFollowUp()` 两个纯函数（`plugins/aiQueryCommands`），
  配套 16 个测试用例：覆盖「实体名不被词表切坏」（干板墙 / 高压制氧 / 小行星 / 大嘴鱼…）、
  追问判定、换话题不被带偏、未提及轮次不回放、多人群聊隔离（4 人交替提问 + 群话题只回放问题）

---

## [0.12.5] — 2026-11-20

> 收尾清理：把 0.12.0 起已废弃但为兼容旧配置保留的键位彻底删掉，并给关键词解析加上请求数上限。

### Removed

- 删除整组**向量检索配置**（`VectorConfig`）：`vectorEnabled`、`vectorIndexPath`、`embeddingModel`、
  `embeddingDtype`、`embeddingCacheDir`、`embeddingRemoteHost`、`chunkSize`、`chunkOverlap`、
  `maxChunksPerPage`、`retrieveTopK`、`retrieveMinScore`、`queryInstruction`、`embedBatchSize`
- 删除整组**渲染文本落库配置**（`WikiTextConfig`）：`textSyncOnChange`、`textApiUrl`、`textTableMode`、
  `textMaxLength`、`textSyncInterval`
  - 配置项从 42 个减少到 24 个，控制台不再显示一堆「⚠️ 已废弃」的空字段；
  - 旧 `koishi.yml` 里残留这些键**不会报错**（schema 中已无这些键，程序也不再读取任何一项），可以顺手删掉；
  - 新增 `tests/config.spec.ts` 用例锁定这批键不再出现
- 删除 `QueryCommands` 里从不读取的 `ctx` 字段、`findPreciseMatch()` 的两个未使用参数，
  以及 `routeRedirect` 里未使用的 `next` 参数

### Changed

- 关键词解析（`resolveTitles`）加上请求数上限，避免长关键词把一次问答拖成七八个请求：
  候选词最多 3 个（整句 + 按空格/标点拆出的片段）、BWiki 全文检索最多 2 次、正文抓取最多 4 次
- 不再对每个片段都发起 `list=search`：只有前两个候选会走全文检索，其余靠本地精确/拼音匹配

---

## [0.12.1] — 2026-11-20

### Added

- 新配置 `aiCodeBlockMinChars`（默认 `180`）：QQ 下回答超过该字数时整段塞进代码块。
  QQ 的 markdown 消息会把代码块渲染成一张可复制的卡片，手机端不再被长回答刷屏；
  设为 `0` 可恢复「所有回答都用普通 markdown」

### Changed

- `.ai` 的 QQ 回复按长度二选一：短回答保持 `**加粗**` + `•` 列表的普通 markdown，
  长回答进代码块；`💭 承接群内上一问` 与 `📚 数据来源` 始终留在代码块外
- 进代码块前会把正文里的 markdown 标记转成纯文本（`**粗体**` → `粗体`、`### 标题` → `标题`、
  `- 列表` → `• 列表`、`[文字](链接)` → `文字`），因为代码块里这些标记不会被渲染
- 代码块围栏长度按正文中最长的连续反引号动态决定（至少三个），
  避免模型输出里自带三个反引号时把围栏提前闭合

---

## [0.12.0] — 2026-11-20

> **破坏性变更**：`.ai` 不再使用本地向量检索，改为 DeepSeek Function Calling + mwn 实时抓取正文。
> 升级后需执行 `npm uninstall vectra @huggingface/transformers`，并删除 `data/oni-vector`、`data/oni-models`。

### Added

- `WikiBotService.fetchPagePlainText(title, { limit?, bypassCache? })`：复用已登录的 mwn 实例，
  经 `parseTitle`（即 `action=parse&prop=text`）取**渲染后**的 HTML，再用 cheerio 抽成纯文本；
  页面不存在（`missingtitle` 等）、未登录、网络失败统一返回 `null`，调用方无需 try/catch
- 正文抽取默认截断 **3000 字**（`limit` 可覆盖），并按「小写标题」做 **10 分钟 / 最多 50 页** 的进程内缓存，
  避免群聊里反复请求同一页触发 bwiki 的 WAF 限流
- `WikiBotService.searchPageTitles(keyword, limit)`：`list=search` 全文检索，用于关键词→标题的第三级解析
- `AiService.complete(messages, { tools, toolChoice })`：完整的 Function Calling 支持，
  返回解析后的 `toolCalls` 与可原样回传的 assistant 消息
- `ai` 命令改为 **Agent 工具调用**：`search_oni_bwiki(keyword)` → 本地匹配标题 → mwn 取正文 →
  以 `role:'tool'` 回填 → 第二轮生成回答；日志记录 `[ai] Agent 决定检索: <title>`
- 新增测试 `tests/aiAgent.spec.ts`（tool_call 配对、强制检索、追问兜底、上限跳过）与重写的 `tests/aiService.spec.ts`

### Changed

- 关键词→标题改为**三级解析**：`wikipages` 精确标题 → 拼音/首字母模糊匹配（分数门槛 8，纯首字母命中不可信）
  → BWiki 全文检索 → 关键词原样当标题
- 模型未发起工具调用时，用 `tool_choice: 'required'` **强制检索一次**，防止模型凭记忆作答
  （该请求失败时会退回模型第 1 轮的回答，不会让整次问答报错）
- 第 2 轮带 `tools` 但 `tool_choice: 'none'`：消息结构对所有 OpenAI 兼容层都合法，
  同时明确禁止再次调工具；单次最多执行 2 个 `tool_call`，
  超出的也必须补一条 `role:'tool'` 消息（否则下一次请求不合法）
- 追问记忆 `MemoryTurn.chunks` 改为 `MemoryTurn.page`：记这一轮查了哪个页面，
  关键词解析失败时可直接复用该页；旧 `oniaimemory` 行里的 `chunks` 字段运行时忽略
- `ai.status` 改为展示「检索方式 / BWiki 客户端状态 / 本地页面缓存数」，不再报告索引体积
- `.ai` 的日志改用 `ctx.logger("oni-ai")`

### Fixed

- 信息框数值仍然保留：清洗沿用 `extractPlainText` 的 `flatten` 策略（**不删 `<table>`**）。
  实测 `电解器` 2637 字含 `电力：消耗 120 瓦` / `过热：75°C`，`氧石精炼炉` 939 字含
  `电力：消耗 1200 瓦` / `建造时间：480 秒`；若按字面删掉全部表格，两页会掉到 2620 / 586 字且**不含任何数值**

### Removed

- 删除 `src/services/vectorService.ts`、`src/sync/textSync.ts` 及 `tests/textSync.spec.ts`
- 删除命令 `ai.sync`、`ai.reindex`
- 删除 `PageSyncer.onSynced` 钩子与 `SyncCommands` 里的渲染文本同步接线（唯一消费者已移除）
- 删除 `utils/renderText.ts` 的 `chunkText` / `splitLongLine`（只被向量库使用）
- 删除 `wikitexts` 表声明与 `tryGetBWikiBot` 辅助函数（旧表数据留在库里，不再读写）
- 依赖移除：`vectra`、`@huggingface/transformers`

### Deprecated

- 配置项 `vectorEnabled` / `vectorIndexPath` / `embedding*` / `chunkSize` / `chunkOverlap` /
  `maxChunksPerPage` / `retrieveTopK` / `retrieveMinScore` / `queryInstruction` / `embedBatchSize`，
  以及 `textSyncOnChange` / `textApiUrl` / `textTableMode` / `textMaxLength` / `textSyncInterval`
  已不再读取，**保留键位**只是为了让旧 `koishi.yml` 不报错

---

## [0.11.0] — 2026-11-20

### Added

- 新增 `.ai` 问答：BWiki `action=parse` 渲染文本 → `wikitexts` 表 → 本地向量检索（vectra + transformers.js `bge-small-zh`）→ DeepSeek 总结，回复末尾标注「数据来源：缺氧 BWIKI」
- `src/services/vectorService.ts` — `ctx.vector` 服务：文本切块、本地 Embedding、vectra 索引读写
- `src/services/aiService.ts` — DeepSeek 客户端与防幻觉提示词组装
- `src/services/aiMemory.ts` — 短期记忆（用户 / 群话题）与 `pickContext` 选择逻辑（纯函数）
- `src/sync/textSync.ts` — `RenderedTextSyncer`：抓取渲染文本并落库（sha1 去重）
- `src/utils/renderText.ts` — HTML → 纯文本、文本切块的纯函数
- `src/plugins/aiQueryCommands.ts` — `ai` / `ai.status` / `ai.sync` / `ai.reindex`
- `PageSyncer` 新增可选 `onSynced` 钩子：页面同步成功后自动抽取渲染文本
- 新增 `wikitexts` 表（主键为页面标题）与「渲染文本 / 向量 / AI」三组配置
- `.ai` 短期记忆：按「平台 + 频道 + 用户」保留最近 2 轮（`aiMemoryTurns` / `aiMemoryTtl`），
  追问时把上一轮问题并入检索串，检索为空时复用上一轮资料
- `.ai` 群内话题承接（`aiChannelMemory`）：自己没有提问记录时使用群里上一轮问答的语境，
  回复中标注「💭 承接群内上一问」，回答「未提及」的轮次不会成为群话题
- 追问记忆**落库**（`oniaimemory` 表）：Koishi 重启 / 热重载后仍能承接上一问，过期行自动清理
- `ai.status` 增加「索引体积」「群内追问」与低配内存提示

### Changed

- `SyncCommands` 的 `PageSyncer` 统一由 `createPageSyncer()` 构造，集中装配数据库、通知与 `onSynced`
- `ai.sync` 不再依赖本地页面缓存：`wikipages` 为空时自动用 bwiki `list=allpages` 枚举
- 抓取渲染文本优先走已登录的 bwiki 客户端（惰性获取，登录完成后自动接管），`ctx.http` 兜底时自动补 `Referer`
- `maxChunksPerPage` 默认值 24 → 16（索引常驻内存约每块 6~7 KB，2G 机器建议 12）
- `retrieveTopK` 默认值 3 → 5：信息框里的数值块通常排在第 4 位，取 3 块会正好漏掉
- 取消「同一页面最多取 2 块」的限制：数值题常常需要同页多个片段，去重反而漏召回
- 切块改为按信息框分组标题（`[效果]` / `[建造]`…）优先断块，让「电力：消耗 120 瓦」独立成块
- 追问时会**钉住话题页的第 0 块**（信息框/简介），不再单纯依赖相似度排名召回关键数值
- **话题页补全**（回答不再只覆盖页面开头）：
  - 话题页的判定顺序改为「问题里点名的页面 → 上一轮记忆 → 命中里过半来自同一页」，
    「氧石精炼炉怎么用」这种问法不再被拆到氧石、铁、绿叶小行星几页上；
  - 点名页面或宽泛问题时把该页**整页**交给模型（预算 5000 字 / 12 块）：「电解器能干哈」
    的上下文从 5 块 1.3k 字增加到 12 块 3.1k 字，自动化、技巧、版本历史都进得去；
  - 追问仍只补该页最相关的 3 块（上限 `retrieveTopK + 2`），保持聚焦
- 新增依赖：`vectra`、`cheerio`、`@huggingface/transformers`；`koishi-plugin-cron` 改为软依赖
  （`vectra@0.15` 声明 `engines: node >= 22`，运行环境建议 Node 22+）

### Fixed

- **信息框被当噪音删掉，导致耗电 / 产热 / 尺寸 / 材料等关键数值完全没有进检索**：
  `extractPlainText` 现在把 `table.infobox` 抽成「标签：值」文本行（含 `infobox-group` 分组卡片），
  只丢弃导航框、目录、折叠按钮与「不同材料」变体表
- 文本切块的重叠区改为从行首开始，避免把半个词带进下一块
- **`sync` / `update` / `todolist` 命令在未启用 `koishi-plugin-cron` 的实例里整组消失**：
  `cron` 改为可选依赖（`inject: { cron: { required: false } }`），缺省时只跳过定时任务并打警告
- **`ai.sync` 大量失败（HTTP 567）**：bwiki 的 WAF 要求 `Referer`，补齐后恢复正常；
  `missingtitle`（页面不存在）单独归类为 `missing`，不再计为失败
- `allpages` 兜底忽略 `maxPages` 上限，可能一次抓 500+ 页
- AI 回答「未提及」时不再列出无关的检索来源，避免误导
- **信息框数值明明存在却回答「未提及」**：信息框块被混在 287 字的大块里、且排在检索第 4 位，
  叠加「每页最多 2 块 + 只取 3 块」后被裁掉；现已按分组断块并放宽召回
- **重启后追问失去主语**（插件热重载 / 进程重启后「耗电多少」变回孤立问题）：记忆改为落库 + 话题块钉入上下文
- **旧版本同步过的页面正文偏短**（如 `氧石精炼炉` 只有 586 字、没有「效果/建造」数值）：
  抽取器升级后 `hash` 会变化，执行一次 `ai.sync` 即可重新抽取并自动重建该页的向量块
  （新版抽取结果 877 字，含 `电力：消耗 1200 瓦`、`建造时间：480 秒`）

### Removed

---

## [0.10.1] — 2026-10-16

### Fixed

- `WikiBotService` 的客户端代理在转发方法时丢失 `this` 绑定，导致 `continuedQueryGen` 抛 `Cannot read properties of undefined (reading 'request')`，所有批量路径（`sync.allpages` / `sync.allmodules` / `sync.allimgs` / `增量更新` 及对应定时任务）在第一次迭代即失败。现统一用 `apply(bot, args)` 转发；该逻辑抽到 `src/services/reloginAwareProxy.ts`，并补上回归测试（含「裸调用必然丢 this」的对照实验，防止测试退化为空测）

---

## [0.10.0] — 2026-10-16

大规模可维护性重构：消除模块级可变单例、按职责拆分上帝类、统一重试与配置声明、补齐单元测试，并修正查询打分的空串缺陷。

### Added

- 建立单元测试体系（`tests/`，`yarn test` = tsc 进程内编译 + mocha 单进程加载，不依赖 esbuild），共 74 个用例覆盖纯函数、匹配算法、依赖注入与配置 schema
- `src/utils/matcher.ts` — 从 `queryCommands.ts` 抽出的纯匹配/打分逻辑
- `src/utils/async.ts` — 统一的 `sleep` 与 `withRetry`
- `src/services/messageRenderer.ts` — QQ markdown/按钮 与 纯文本的平台差异渲染
- `src/services/syncNotifier.ts` — 从 `syncCommands.ts` 抽出的同步结果群通知
- `src/config.ts` — 配置的唯一声明处（账号 / 站点 / 通知 / 定时 四个分组）
- `WikiBotService.ensureReady()` — 机器人就绪检查回到服务层
- `src/sync/` 新增 `ModuleSyncer` / `ImageSyncer` / `PageSyncer` 三个类

### Changed

- `src/index.ts` — 子插件改为 `SUB_PLUGINS` 注册表，新增子插件只需加一行；配置类型通过 `Pick` / `extends` 从共享分组派生
- `src/sync/*` — 模块级 `CONFIG` 单例改为构造注入的 options；三个同步器的构造签名统一为 `(source, target, deps?)`
- `WikiBotService` — `ggbot` / `bwikibot` 收为 private（编译期禁止外部穿透），`isReady` 由手工同步的字段改为派生 getter
- 重试逻辑由三套实现统一为 `withRetry`，失败时抛出原始错误本身
- `src/services/consoleLogProvider.ts` — 日志缓冲由模块级变量改为实例状态
- TypeScript 开启 `strictNullChecks`，全仓库 `--strict` 亦通过
- 全仓库消除 `any`（21 处 → 1 处），仅保留 MediaWiki 响应边界的必要断言

### Fixed

- `src/utils/matcher.ts` — 空查询串不再产生匹配信号。此前纯拉丁查询（`Refinery` 的拼音首字母为空串）会让**每个页面白得 6 分**、全符号查询（全拼与首字母均为空）会让**每页白得 23 分**，导致「没有匹配」反而返回若干随机页面
- `src/utils/tools.ts` — `formatWikiTime()` 混用本地时区与 UTC 取值，仅在 UTC+8 机器上碰巧正确；改为时区无关实现，并由 `Date` 正确处理 +8 造成的跨日/跨月/跨年进位
- `src/plugins/queryCommands.ts` — 模糊匹配算法新增公共前缀匹配评分，解决相近词条无法返回待选列表的问题（0.9.3 开发中的修复，随本次发布）

### Removed

- 删除 8 个子插件文件里无人调用的 `export function apply`（组合根是 `src/index.ts`）
- 删除 `imgSync.ts` 中被导出但全仓库无引用的 `CONFIG`
- 删除 `imgSync.ts` / `pageSync.ts` 中从未被读取的 `config: Config` 死参数链
- 删除各子插件重复的配置声明（`domain` 曾声明 3 次，`main_site` / `bwiki_site` / `logsUrl` 各 2 次，4 个账号字段各 2 次，共 9 处重复），`Schema.object` 现在只出现在 `config.ts`

---

## [0.9.2] — 2026-07-23

### Added

- `client/onilogs/` 新增日志模块独立文件夹，包含 `index.vue` 和 `logs.vue`
- `src/utils/tools.ts` 新增通用工具函数：`normalizeChannelId()`、`truncateComment()`、`normalizeImageTitle()`、`stripImagePrefix()`
- `src/plugins/syncCommands.ts` 新增 `sync.contributor <title>` 和 `sync.allcontributors` 命令
- `src/plugins/syncCommands.ts` 新增每周日凌晨2点的贡献者同步定时任务

### Changed

- `src/plugins/syncCommands.ts` — 将贡献者同步功能从独立插件合并到此文件中
- `src/utils/tools.ts` — 集中管理通用工具函数，从 `syncCommands.ts` 和 `imgSync.ts` 迁移
- `client/index.ts` — 日志页面路径改为 `/`，替换 Koishi 默认欢迎页
- `client/index.ts` — 页面注册改为使用 `id: "home"` 覆盖默认欢迎页，并添加 `ready` 事件处理确保首次访问正确显示

### Fixed

- `src/sync/pageSync.ts` — 增量更新时贡献者和日期信息在内容未改变时不会更新的问题，修复为只要有变更记录就更新数据库
- `src/plugins/syncContributor.ts` — `getContributorsAndTimestamp()` 函数中使用 `this.logger` 导致的 bug

### Removed

- 删除 `src/plugins/syncContributor.ts` 文件
- 删除 `client/page.vue` 文件

---

## [0.9.1] — 2026-06-24

### Added

- `src/plugins/routeRedirect.ts` 新增 `/ggwiki` 路由重定向，支持路径和查询参数透传

### Fixed

- `src/plugins/routeRedirect.ts` — 正则表达式不匹配空路径、单独斜杠和中文路径的问题，修改为使用 Unicode 属性转义 `\p{L}\p{N}` 支持多语言字符
- `src/plugins/routeRedirect.ts` — 路径遍历防护不完善，攻击者可通过 URL 编码（如 `%2e%2e`）绕过检测，修复为使用 `decodeURIComponent` 解码后再检查
- `src/plugins/syncContributor.ts` — `apply` 函数缺少配置参数传递，构造函数未接收配置参数
- `src/plugins/syncContributor.ts` — 使用 `console.error` 而非统一的 `this.logger.error`
- `src/utils/tools.ts` — `formatWikiTime()` 未处理时区，UTC 时间直接转换为本地时间，修复为转换为北京时间（UTC+8）
- `src/sync/pageSync.ts` — 图片图标显示为乱码 `�️`，修正为 `🖼️`

---

## [0.8.9] — 2026-06-22

### Added

- `src/sync/imgSync.ts` 新增 `normalizeImageTitle()` 和 `stripImagePrefix()` 两个标题格式规范化工具，确保查询类 API 调用时标题以 `File:`/`Image:`/`文件:` 前缀开头，`upload` API 则使用纯文件名
- `src/plugins/syncCommands.ts` 新增增量更新同步通知：
  - 新增 `notifyGroupIds` 配置项（群频道 ID 列表）
  - 新增 `notifyBotPlatform` 配置项（机器人平台标识，默认 `qq`）
  - 新增 `formatWikiTime()` 将 MediaWiki ISO 时间戳转为 `YYYY-MM-DD HH:mm`
  - 新增 `truncateComment()` 将摘要截断至 10 字（超出用 `...`），防止刷屏
  - 新增 `normalizeChannelId()` 兼容 `group:`/`channel:`/`qq:` 前缀
- `src/sync/pageSync.ts` 新增 `SyncNotifyItem` 接口，包含 `title`、`type`、`user`、`timestamp`、`comment` 字段

### Changed

- `src/sync/imgSync.ts` `syncSingleImage` / `getImageInfo` / `deleteOldVersions`：查询图片信息时统一调用 `normalizeImageTitle()` 补全 `File:` 前缀，避免 MediaWiki 在主命名空间而非 File 命名空间查找图片
- `src/sync/pageSync.ts` `incrementalUpdate`：
  - 同步成功回调从逐个触发改为整轮处理完毕后一次性触发 `onSynced(items: SyncNotifyItem[])`
  - 新增 `processedTitles` 去重逻辑，跳过重复标题
  - 图片处理路径直接使用 `page.title`（含 `File:` 前缀）传入 `syncSingleImage`
- `src/plugins/syncCommands.ts`：
  - 同步通知合并为一条消息输出，格式为 `Wiki 同步更新（N 条）` + 逐行 `📖 1. 标题｜编辑者｜时间｜摘要`
  - 消息不含 URL 链接，避免消息过长

### Fixed

- `src/sync/imgSync.ts` — 增量更新时 `recentchanges` 返回的图片标题（如 `水生小动物使用示例.png`）因缺少 `File:` 前缀导致查不到源站图片、报"源站未找到图片"的问题
- `src/plugins/syncCommands.ts` — QQ 群推送消息格式混乱、刷屏的问题
- `src/plugins/syncCommands.ts` — `notifyFn` 异步函数最外层未包裹 try-catch，消息发送阶段的异常会冒泡至 `incrementalUpdate` 主流程导致整体同步被误判失败的问题

### Removed

- 移除调试用测试命令 `sync.testNotify`

---

## [0.8.8] — 2026-06-19

### Added

- 发布基础 Wiki 站点同步功能（页面/图片）
- Wiki 机器人登录与重登逻辑
- 路由重定向（Wiki 站间跳转）
- 页面拼音查询与模糊搜索命令
- 定时任务（基于 `koishi-plugin-cron`）

[Unreleased]: https://github.com/Charles-lf/oni-sync-bot/compare/v0.12.7...HEAD
[0.12.7]: https://github.com/Charles-lf/oni-sync-bot/releases/tag/v0.12.7
[0.12.6]: https://github.com/Charles-lf/oni-sync-bot/releases/tag/v0.12.6
[0.12.5]: https://github.com/Charles-lf/oni-sync-bot/releases/tag/v0.12.5
[0.12.1]: https://github.com/Charles-lf/oni-sync-bot/releases/tag/v0.12.1
[0.12.0]: https://github.com/Charles-lf/oni-sync-bot/releases/tag/v0.12.0
[0.11.0]: https://github.com/Charles-lf/oni-sync-bot/releases/tag/v0.11.0
[0.10.1]: https://github.com/Charles-lf/oni-sync-bot/releases/tag/v0.10.1
[0.10.0]: https://github.com/Charles-lf/oni-sync-bot/releases/tag/v0.10.0
[0.9.2]: https://github.com/Charles-lf/oni-sync-bot/releases/tag/v0.9.2
[0.9.1]: https://github.com/Charles-lf/oni-sync-bot/releases/tag/v0.9.1
[0.8.9]: https://github.com/Charles-lf/oni-sync-bot/releases/tag/v0.8.9
[0.8.8]: https://github.com/Charles-lf/oni-sync-bot/releases/tag/v0.8.8
