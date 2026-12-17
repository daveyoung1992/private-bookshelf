# Private Bookshelf · 私有书架

> 状态：**设计 / PoC 阶段**。后端骨架可本地运行；客户端 fork 尚未落地。
> 请先读 [`HANDOFF.md`](HANDOFF.md) 与 [`docs/design.md`](docs/design.md)。

一套**私有化部署**的书架：书籍、账号、阅读进度、人物分析结果和语音用量都保存在
你自己的服务器上；客户端只连接你自己的后端，且只实现本系统的协议。

## 定位（重要）

本项目面向**自有或已获授权的书籍**与**家人 / 私人账号**：

- ❌ 不是公开书籍站，不提供书城、书源市场、书源订阅地址或默认网络小说源；
- ❌ 不内置任何受版权保护的图书、封面、字体、音频或模型权重；
- ❌ 不兼容、不导入、不为第三方阅读器（爱阅记 / 阅读 / 源阅读等）生成配置或分发 Token；
- ❌ 不允许在客户端配置自定义 TTS 服务、供应商地址、密钥或 endpoint；
- ✅ 声音目录由后台统一提供，按语言 / 性别 / 供应商筛选；人物配音分析是后台全局任务，
  结果按书共享，但**每次读取仍按用户书权限校验**。

维护公开书籍网站可能触及违法违规风险，本项目明确不朝该方向提供能力。
详见 [`CONTRIBUTING.md`](CONTRIBUTING.md)。

## 功能与阶段

| 阶段 | 内容 | 状态 |
| --- | --- | --- |
| P0 | 许可证、设计文档、仓库约束、合规文档 | ✅ 已完成 |
| P1 | Auth + Books + Users/ACL（三策略）+ `/api/voices` + `/api/tts/speak` | ✅ 骨架 + CORS + 后台管理 CRUD + 45 项测试 |
| P2 | Reader-only fork → 自有协议 → 书列表 / 阅读 / 朗读 / 音色筛选 | ✅ Step 1/2/3a/3b 完成；完整 upstream 播放链与 Moke 契约清理为已关闭决策（见 `docs/decisions.md` D2/D3） |
| P3 | 人物分析 worker、全局缓存、用户 cast 绑定、多角色 TTS | ✅ rules-1 规则分析器 + worker + cast 页 + 多角色队列 |
| P4 | 后台播放、审计、用量、备份、会话、CI、打包 | ✅ 完成：审计/用量/备份/重试/Media Session 实机验收/持久化会话/health/logout/CI e2e/本地容器与 TLS 示例；离线缓存与 Tauri 打包为已关闭决策（D1/D4） |
| P5 | 可选：Legado 上游导入器（**私有独立模块，默认关闭**） | 已决策不做（D5）：主仓/CI/README 零引用 |

首发平台定为 **Web-PWA**（先绕开 Tauri/Rust 构建链）；后端为
**Node/TypeScript + `node:sqlite`**，与客户端和 TTS 内核同栈。人物分析器为服务端
`rules-1` 规则版（无提示词/模型/SDK），`analyzer_version` 参与按书缓存键。

## 自托管部署

通过 HTTPS 同源提供 `/readest/` 与 `/api/`，客户端会自动使用当前站点。请设置独立的管理员密码。部署步骤见 [部署说明](docs/deployment.md)。

## 快速开始（后端 PoC）

使用 Node 24 和内置 SQLite。文档解析依赖由 `server/package-lock.json` 锁定。

```bash
cd server
npm ci --ignore-scripts
cp .env.example .env          # 可选；默认全部为安全的 PoC 值
node --env-file-if-exists=.env src/main.ts
# 默认监听 http://127.0.0.1:8787
```

管理接口（仅本机默认账号，见 `.env.example`）：

```bash
curl http://127.0.0.1:8787/api/capabilities
curl -X POST http://127.0.0.1:8787/api/auth/login \
  -H 'content-type: application/json' \
  -d '{"username":"admin","password":"dev-admin-change-me"}'
```

跑测试：

```bash
cd server && node --test test/*.test.ts
```

PoC 默认使用 `mock` TTS provider：返回**可解码的 WAV 正弦波**，用来验证协议、
权限与响应净化，不代表真实语音质量。接入真实供应商时凭据只通过服务端环境变量
提供，客户端响应中永不出现；生产凭据不要写进 `.env.example` 或任何提交物。

## 图书导入

管理员可在「导入书籍」选择多本书，检查元数据、目录和预览后确认入库。TXT 上限为 20 MiB，EPUB、MOBI、AZW、AZW3、PDF、CBZ、FB2、Markdown（.md / .markdown）、HTML（.html / .htm / .xhtml）和 DOCX 每本上限为 64 MiB。请使用无加密、无 DRM 的文件。

服务器本地转换并保存原件，读者获取经校验的阅读 EPUB。PDF 和 CBZ 按页呈现图片，PDF 文字层可用于朗读，扫描件不做 OCR。转换不保证还原原书的交互、字体、复杂排版或文字顺序。超出资源限制的文件会在预览阶段被拒绝。

## 客户端（P2 Step 1）

`client/` 是 `hehetoshang/readest-reader` @ `ab068bd8afcaadd757a2ca4f724113a4b1067ba2`
的 Reader-only 快照（AGPL-3.0-only）。复制范围、三个 vendor 的 locked commit
与许可证、以及与早期设计记录的偏差见 [`client/PROVENANCE.md`](client/PROVENANCE.md)。

新增的自有协议层在
`client/apps/readest-app/src/services/privateBookshelf/`，它只调用本系统的
`/api/*`：配置只有 `base_url`（仅服务器 origin）、登录态、书列表/章节、
净化音色目录、`/api/tts/speak`、分析/配音/进度接口。**不含**任何 TTS endpoint、
API key、模型路径、Token 或第三方阅读器配置。

边界审计：`node --test client/tests/boundary.test.mjs`（8 项）。
Web 静态导出不需要 Rust；`corepack pnpm@11.1.1` + `pnpm setup:vendors` +
`pnpm typecheck` + `pnpm build`（导出 `/`、`/read`、`/reader`、`/404`）均通过。

浏览器端到端（`client/tests/e2e/own-protocol.mjs`）覆盖：配置 `base_url` →
登录 → 服务端书列表 → 音色筛选 → AGPL  Source 链接 → 章节正文 →
朗读（携带 `book_id`，服务端过 ACL）→ 响应与 DOM 无凭据/外部入口。
`client/tests/e2e/foliate-render.mjs` 另验证「分页阅读」模式：服务端章节文本
→ 内存 EPUB → vendored `<foliate-view>` 真实渲染出章节正文。
自有协议契约见 `client/contract/private-bookshelf.v1.json`。

`PrivateBookshelfTTSClient` 已实现完整 `TTSClient`（真实播放、预取、暂停/停止），
可经 `registerTTSClient.ts` 的**显式 opt-in** 注入 upstream `TTSController`；
默认不注册，upstream 原有引擎链逐字不变。日常朗读仍直接调
`PrivateBookshelfApi.speak`（带 `book_id`）。

本地起两个进程再跑：

```bash
# 1) 后端（显式 CORS 白名单）
cd server && PBS_CORS_ORIGINS=http://127.0.0.1:3001 \
  PBS_SOURCE_URL=https://example.org/private-bookshelf node src/main.ts
# 2) 静态前端（另一个终端）
cd client && corepack pnpm build && \
  READEST_READER_DIST=out node scripts/serve-reader.mjs
# 3) 私有 Reader 验收（隔离书库）
node client/tests/e2e/reader-host.mjs
node client/tests/e2e/mobile-listening.mjs
```

打开 `http://127.0.0.1:3001/readest/`。`PBS_CORS_ORIGINS` 只接受精确
http(s) origin（逗号分隔），不接受通配符/路径/凭据；客户端用
`Authorization` 头而非 Cookie。

在阅读页点「听书」启动朗读。阅读页、书架、设置和管理后台共用底部播放条。点封面回到朗读位置，点书名展开播放器，点「更多播放操作」可选上一句或停止朗读。沉浸阅读时播放条随工具栏隐藏，轻触正文中央即可唤回。点另一书的朗读按钮才会询问是否切换。收起播放面板保留会话，「停止」结束会话。刷新浏览器或关闭标签页后需要主动续播。

在播放器选择「切换音色」可浏览当前可用目录。试听会消耗用量，点「应用音色」才更改朗读。管理员在「书库 → 角色配音」先保存旁白，再为角色选择声音。草稿需确认启用，旧音频按需重生成。手机后台通过「更多」进入完整功能菜单。

旧版独立演示入口使用 `build:moke-reader` 和 `tests/e2e/own-protocol.mjs`。P3 人物配音：书页 → 「人物配音设置」→ 服务端 `ensure` 分析（按书共享）→
为人物绑定音色/语速（仅当前用户）→ 阅读页勾选「多角色朗读」→ 按片段
`character_id` 串行合成。分析器为服务端 `rules-1` 规则版（`他说：`/引号/代词
归一化），无提示词、模型或分析 SDK；`PBS_ANALYZER_VERSION` 参与缓存键。
端到端脚本：`node client/tests/e2e/analysis-cast.mjs`（需先启动两个本地进程）。

## 运维与部署

审计（`GET /api/admin/audit`，仅管理员）、用量汇总（`GET /api/tts/usage`）、
备份（`node server/scripts/backup.mjs`，SQLite `VACUUM INTO` + SHA-256
manifest，输出到 gitignored `backups/`）、失败重试（仅幂等 GET，朗读永不重试）、
Media Session 后台播放（实机验收通过）、**持久化会话**（SQLite 只存 token
哈希、refresh 单次轮换 + 重放撤销整族、重启不掉登录）、`GET /api/health`、
`POST /api/auth/logout` 与 CI（`.github/workflows/ci.yml`，含 5 条 Playwright
e2e）均已就位。本地容器与 TLS 反向代理示例见 `Dockerfile.server`、
`client/Dockerfile.static`、`docker-compose.yml`、`deploy/nginx.example.conf`
（**不部署、不含凭据**）。完整步骤与配置红线见
[`docs/deployment.md`](docs/deployment.md)。

发布前需人工提供的三项（真实 TTS 凭据 / 专用邮箱 / 律师复核）与已完成项
清单见 [`docs/RELEASE_CHECKLIST.md`](docs/RELEASE_CHECKLIST.md)；
「不做离线缓存」「不物理删除 upstream 外部入口」等正式决策及量化依据见
[`docs/decisions.md`](docs/decisions.md)。

## 后台管理

管理员登录后，书架页出现「后台管理（书籍 / 用户）」入口
（`/readest/admin.html`）。可管理书名/作者/简介/适龄/章节正文，
以及用户与三种访问策略（`all` / `age` / `allowlist`）。所有写操作
仅管理员可用，服务端统一鉴权；章节变更会更新 `content_hash` 并使
该书的人物分析缓存失效，停用书籍会清理派生的分析、配音与进度数据。
**不提供书源、订阅地址或示例受版权内容**，请只录入自有/已授权书籍。

## 协议速览

所有 `/api/*`（除 `login` / `capabilities`）需要 `Authorization: Bearer <token>`。

```
GET  /api/capabilities                   版本 / 能力声明 / 源码入口
POST /api/auth/login                     { username, password }
POST /api/auth/refresh
GET  /api/books                         仅返回当前用户可见书籍
GET  /api/books/:id
GET  /api/books/:id/chapters
GET  /api/books/:id/chapters/:n         正文（过 ACL）
GET  /api/books/:id/cover
GET  /api/voices?lang=zh&gender=female  公开音色目录（无凭据 / endpoint）
POST /api/tts/speak                     { text, voice_id, rate, book_id?, segment_id? }
GET  /api/tts/usage                     管理员用量
POST /api/books/:id/analysis:ensure     幂等；规则 worker 同步返回 ready
POST /api/books/:id/analysis:retry      失败重试
GET  /api/health                        公开存活探针
POST /api/auth/logout                   撤销当前会话

# 仅管理员（后台管理）
GET|POST /api/admin/books               书列表（含停用）/ 建书
PUT|DELETE /api/admin/books/:id         改元数据与章节 / 停用
GET|POST /api/admin/users               用户列表 / 建用户
PUT  /api/admin/users/:id               改策略、停用、改口令
GET  /api/admin/audit                   审计日志
GET  /api/books/:id/analysis
GET  /api/books/:id/analysis/status
GET  /api/me/books/:id/cast             当前用户 人物→音色
PUT  /api/me/books/:id/cast
GET  /api/me/books/:id/open             当前书籍、位置提示、偏好和书签
GET  /api/me/books/:id/resume           章数及最近阅读章节
GET  /api/books/:id/file                已授权的当前 EPUB 与文件摘要
GET  /api/me/books/:id/progress
PUT  /api/me/books/:id/progress         近似续读，最后一次有效保存生效
```

完整字段与 ACL 语义见 [`docs/design.md`](docs/design.md) §4–§5。

## 许可证与源码

**AGPL-3.0-only**，全文见 [`LICENSE`](LICENSE)。第三方来源、许可证与 pinned
upstream commit 见 [`NOTICE.md`](NOTICE.md)。

依据 AGPL §13，任何通过网络与用户交互的实例都必须提供 Corresponding Source
获取方式：

- 本仓库即源码入口；`GET /api/capabilities` 返回 `source_url` 字段，
  客户端设置页应展示 "Source" 链接；
- 部署者如修改了服务端，须向该实例的所有用户提供其修改版源码；
- 本项目 fork 自 AGPL-3.0 的 Reader-only 实现，**整体不能改为 MIT 或闭源**。

以上是工程与合规说明，不是法律意见；正式公开发布前建议由律师复核。

## 安全与投诉

- 漏洞报告、密钥误提交处理：见 [`SECURITY.md`](SECURITY.md)。
- 版权 / 侵权投诉响应渠道：见 [`SECURITY.md`](SECURITY.md) 的「侵权投诉」一节。
