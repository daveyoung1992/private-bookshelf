# Provenance — Reader-only fork vendored into `client/`

本目录是 `hehetoshang/readest-reader` 在固定 commit 的 **Reader-only 快照**，
按 AGPL-3.0-only 并入 private-bookshelf。版权归 Bilingify LLC 与 Readest
contributors 及各自第三方作者；本仓不宣称对上游代码拥有版权。

## 固定基线

| 项 | 值 |
| --- | --- |
| upstream | `https://github.com/hehetoshang/readest-reader` |
| pinned commit | `ab068bd8afcaadd757a2ca4f724113a4b1067ba2`（`main` HEAD，2026-11-26 复核） |
| 复制日期 | 2026-11-26 |
| 许可证 | **AGPL-3.0-only**（`LICENSE` 与 `package.json: "license"` 一致） |
| 上游记录的迁移基线 | Readest `b2b5d2f16ae5c76f8b71fec55ba1eef9713cf195` + follow-up `cf41c5ae5682ac6a85dcd3fb77eb7911ce8ab300` |
| 导出方式 | `git archive HEAD` + 三个 submodule 各自 `git archive <locked-sha>` |

## Vendored subtrees（普通目录，非 gitlink）

上游 `.gitmodules` 里的三项在本仓按 locked commit 复制为**普通目录**，
保留各自 `LICENSE` 全文；`client/.gitmodules` 已改为说明性文本，
**不要**在 `client/` 内运行 `git submodule`。

| 路径 | 来源 | locked commit | 许可证 | 版权 |
| --- | --- | --- | --- | --- |
| `vendor/foliate-js` | `hehetoshang/foliate-js` | `49eb512ced79` | MIT | Copyright (c) 2022 John Factotum |
| `vendor/simplecc-wasm` | `readest/simplecc-wasm` | `5e5b56f5b823` | MIT | Copyright (c) 2021 fengkx |
| `vendor/js-mdict` | `readest/js-mdict` | `d01bf62af872` | **AGPL-3.0-only** | 见其 `LICENSE` |

`vendor/simplecc-wasm/.gitmodules` 指向其自身上游的 `BYVoid/OpenCC`
（本快照未包含该内容，`OpenCC/` 为空目录），仅作为来源记录保留；
其 `dist/web/*` 预构建 WASM/JS 是 `setup-vendors` 的输入，已在根
`.gitignore` 中显式放行。

## 保留 / 排除

保留：

- `client/LICENSE`（AGPL-3.0 全文）、`THIRD_PARTY_NOTICES.md`、
  `docs/MOKE_CONTRACT.md`、`contract/moke-reader.v1.json`、
  `README.md`、`pnpm-lock.yaml`、`pnpm-workspace.yaml`、`patches/`、
  `apps/readest-app/` 全部 Reader 相关源码（含 `src-tauri` 的 Rust crate，
  但 Web 静态导出路径不编译它）。
- `apps/readest-app/.env.moke-reader`：构建 profile，只有
  `NEXT_PUBLIC_*` 与 `NODE_OPTIONS` 公共构建配置，无凭据；
  已核验并在根 `.gitignore` 中显式放行。

排除（按 `AGENTS.md` / `CONTRIBUTING.md` 红线）：

- 上游其余 3 个 `.env*` 模板（`.env.local.example`、`.env.tauri.example`、
  `.env.web.example`）：含 `*_KEY` / `*_TOKEN` 键名（值均为占位符），
  为避免凭据形状入库一律不复制；本系统配置走自有 `base_url` + 登录态。
- 示例音频 `forest-birds.mp3`、`forest-crickets.mp3`、`silence.mp3`。
- `node_modules/`、构建产物、编译缓存、`.git/`。
- `vendor/js-mdict/tests/data/` 下的词典测试数据（约 14MB）由根
  `.gitignore` 忽略，不入库；不影响 Web 构建。

复制结果：主树 1388 个文件（排除 7 个后为 1381），
另加三个 vendor 子树与 1 个构建 profile。

## 阶段 A 私有 Web 宿主

在 `client/` 运行 `pnpm build`，然后运行 `pnpm start`。构建产物位于
`client/out/readest/`，本地书架为 `http://127.0.0.1:3001/readest/`。
在书架填写本地 API 的 origin。跨源 API 的 `PBS_CORS_ORIGINS` 需包含静态站的完整 origin。
旧的 `read.html?book=…` 链接会跳转到 `reader.html?book=…`。
独立 Moke 构建使用 `pnpm --filter @readest/readest-app build:moke-reader`。

私有构建使用 `.env.private-bookshelf`。`reader.moke.tsx` 挂载 `ReaderHost`，
通过 `PrivateReaderAppService` 交付会话内 EPUB。`ReaderContent` 使用原阅读界面，
返回操作提交待保存进度后回到私有书架。`FoliateViewer` 从服务端 CFI 恢复位置并提交
导航事件。宿主关闭外部资源入口，并将阅读与语音请求绑定到同一登录会话。

启动静态站后，从 `client/` 运行 `node tests/e2e/reader-host.mjs`。
用 `PBS_READER_ORIGIN` 可指定其他本地静态站端口，测试自启内存 API，生成测试书及受限账户。
旧章节页的读听用例使用 Moke 构建。

## 与既有设计记录的偏差（2026-11-26 核查）

`docs/design.md` / `HANDOFF.md` 的早期清单来自上游 README，实际 pinned
commit 有下列差异；实现 Step 2（裁剪与接线）时以此为准：

1. **不存在** `types/customTTS.ts`、`isCustomTTSAllowed`、
   `OpenAICompatibleSpeechProvider`（全树 0 命中）；`OpenAICompatible`
   只出现在 AI 面板的 `OpenRouterProvider.ts`，与 TTS 无关。
   因此「删除自定义 TTS」应改为「禁用 TTS 设置面板里的自定义/外部引擎选项」。
2. 实际存在的需禁用入口：OPDS 书源 18 文件、云同步 18 文件、
   `src/app/library/`、`AuthContext` / billing 残留、以及
   `services/tts` 下的 `EdgeTTSClient` / `WebSpeechClient` / `NativeTTSClient`
   / `edge.ts` provider。
3. `services/tts/TTSController.ts` 为 1910 行，且 import 了 Tauri
   `convertFileSrc`；Web 构建会打包该依赖（运行时需按平台做安全降级）。
4. `services/mokeBridge.ts` 通过 Tauri `invoke('ext_reader_event')` 上报事件，
   Web 独立运行时为 no-op；进度回传需改写为自有
   `PUT /api/me/books/{id}/progress`。
5. `tests/repository-contract.test.mjs` 硬编码 Moke 契约字符串
   （`moke.readest.embed.v1`、Tauri transport 等），替换宿主契约必须同步改写。
6. Web 静态导出**不需要 Rust**：`next.config.mjs` 使用
   `output: 'export'`，Rust 仅用于 `check:rust` 与 Tauri 壳。

## 更新上游

继续保持 AGPL-3.0-only，不移除任何版权头或第三方声明。若需同步上游，
按 README 的「Updating from Readest」path-limited diff 流程，逐步记录：
新 upstream commit、变更文件清单、重新核对三个 vendor 的 locked commit
与许可证、更新本文件与根 `NOTICE.md`。

## 对 upstream 文件的唯一改动（红线）

`apps/readest-app/src/libs/edgeTTS.ts` 中硬编码了一个 32 字符的
`EDGE_API_TOKEN`（Edge 演示接口的公开 token）。按 `AGENTS.md`
「不提交任何 Token」与上游清单「必须删 Edge 演示接口」的要求，
该常量在 fork 中被改为空字符串；Edge provider 属于 Step 2 待禁用项。
`tests/boundary.test.mjs` 对此有回归断言。

除此之外，本轮**未修改任何 upstream 现有文件**。

## 本轮新增（自有代码）

`apps/readest-app/src/services/privateBookshelf/` 与 `tests/boundary.test.mjs`
是 private-bookshelf 自有新增；详见各文件头注释。

## P2 Step 2 改动（2026-11-26）

新增自有页面与组件（不修改 upstream 页面文件）：

- `src/pages/index.moke.tsx`：`base_url` 配置 + 登录 + 服务端书列表 +
  音色筛选/试听 + AGPL  Source 链接。静态导出为 `/readest/index.html`，
  并由 `scripts/serve-reader.mjs` 设为 `/readest/` 默认入口。
- `src/pages/read.moke.tsx`：章节正文渲染 + 音色/语速 + 朗读，
  每个合成请求都带 `book_id`（服务端过 ACL）+ 进度回传
  `PUT /api/me/books/{id}/progress`。静态导出为 `/readest/read.html`。
- `src/components/privateBookshelf/SourceLink.tsx`：AGPL  源码入口。
- `tests/e2e/own-protocol.mjs`：Playwright 端到端冒烟（需先启动两个本地进程）。

对 upstream 现有文件的最小改动（逐项记录）：

| 文件 | 改动 | 原因 |
| --- | --- | --- |
| `scripts/serve-reader.mjs` | 默认入口改为 `index.html`，新增 `/readest/read` 映射 | 自有页面作为默认书架入口 |
| `tests/repository-contract.test.mjs` | 页面断言改为 3 个 `*.moke.tsx` | 同步契约；其余 Moke/Tauri 契约断言保留 |
| `src/components/settings/SettingsDialog.tsx` | `Integrations` / `AI` / `TTS` 三个 tab 设为 `disabled: true` | 禁用 OPDS、云同步/第三方集成、外部 TTS 引擎与客户端 AI 配置入口；保留编译链不删文件 |

## P2 Step 3a 改动（2026-11-26）

新增（不改任何 upstream 文件）：

- `contract/private-bookshelf.v1.json`：自有协议契约，声明 `base_url` 约束、
  API 清单、服务端统一 ACL、净化音色目录、进度回传与安全边界。
  `tests/repository-contract.test.mjs` 增加对应断言；Moke 契约文件与断言
  作为 upstream 来源记录保留。
- `src/components/privateBookshelf/ChapterFoliateView.tsx`：把服务端章节文本
  拼成 TXT → `TxtToEpubConverter` 转内存 EPUB → `DocumentLoader.open()` →
  动态 import `foliate-js/view.js` 挂载 `<foliate-view>` 分页渲染。
  全部重依赖都在 `useEffect` 里动态加载，避免静态预渲染阶段执行
  `customElements.define`。失败时父页面保留纯文本回退。
- `src/pages/read.moke.tsx`：新增「纯文本 / 分页阅读」切换；默认仍是纯文本。
- `tests/e2e/foliate-render.mjs`：Playwright 验证 renderer 生成 section
  iframes 且正文可见（实测 2 个 iframe、正文含「小猫」、0 console 错误）。

验收：server 25 项、boundary 9 项、contract 14 项全绿；`pnpm typecheck`
与 `pnpm build` 通过；`own-protocol.mjs` 与 `foliate-render.mjs` 两条 e2e PASS。

## P2 Step 3b 改动（2026-11-26）

- `src/services/privateBookshelf/PrivateBookshelfTTSClient.ts` 从协议骨架升级为
  完整 `TTSClient`：`speak()` 会真正播放服务端音频（`end` 事件在音频播完后
  才 yield），`preload=true` 只预取缓存不播放，`pause`/`resume`/`stop` 控制
  当前音频，`setVoice` 只接受服务端目录里的 id，所有请求带 `book_id`。
  构造函数可注入 `createAudio` 以便单测。
- 新增 `src/services/privateBookshelf/registerTTSClient.ts`：**默认关闭**的
  工厂注入。未注册时 `createPrivateBookshelfTTSClient()` 返回 `null`，
  upstream 的 Edge / Native / WebSpeech 链逐字不变；显式调用
  `useDefaultPrivateBookshelfTTSClient()` 或 `registerPrivateBookshelfTTSClient()`
  才切换到自有引擎。模块 import 时不改变任何全局状态。
- `src/services/tts/TTSController.ts` 最小改动：`init()` 开头仅在工厂返回
  client 时替换 `ttsClient` 并提前返回；新增 `ttsPrivateBookshelfVoices`
  字段；`getVoices()` 在自有模式下返回一个「私有书架」分组；`setVoice()`
  对自有音色 id 提前返回。未注册时所有原有分支保持不变。
- 新增 `src/__tests__/services/privateBookshelfTTSClient.test.ts`（8 项）：
  服务端目录初始化、带 `book_id` 的合成、`end` 必须等播放结束、preload 不创建
  `Audio` 且复用缓存、非法音色 id 被拒、暂停/恢复/停止、取消、注入开关默认关闭。
- `tests/e2e/foliate-render.mjs` 改为通用断言（seed 书 id/顺序随机，不再写死
  「小猫」），检查标题与非空正文。

验收：server 25 项、boundary 10 项、contract 15 项、vitest 182 项全绿；
`pnpm typecheck` / `pnpm build` 通过；`own-protocol.mjs` 与
`foliate-render.mjs` 两条 e2e PASS。

**Step 3b 仍未做（需另行评估）**：把 controller 的整条播放链
（词级高亮 / A-B 复读 / 媒体时钟 / 多角色队列）完整迁到自有 client；
`mokeBridge` 与其 340 行测试的完整替换；物理删除 OPDS/云同步/Edge 文件
（当前仍被 `IntegrationsPanel` 等 import，删除会断 typecheck）。
自有页面日常朗读仍通过 `PrivateBookshelfApi.speak`（带 `book_id`）独立走协议，
因此默认构建不依赖上述注入。

**保留的边界**：`mokeBridge.ts` 的 Tauri `invoke` 事件桥与 Moke 进度直存
仍存在，但只在 `window.__MOKE_EMBEDDED === true` 且带 `mokeServerUrl` 时触发；
自有页面不设置这些 globals，因此浏览器路径不会走到它。完整替换 Moke 宿主
契约（含 `mokeRemoteSource` 的 Range/ETag 链与 `repository-contract.test.mjs`
剩余断言）属于后续 Step 3。`TTSController` 仍硬编码 Edge/WebSpeech/Native
client；自有页面通过 `PrivateBookshelfApi.speak` 直接朗读，不经过该 controller。
上游章节渲染/高亮/预取等能力尚未接入自有协议。

服务端配合改动：`server/src/config.ts` 增加 `PBS_CORS_ORIGINS` 显式白名单，
`server/src/http.ts` 处理 `OPTIONS` 预检并只对白名单 origin 返回 CORS 头
（禁止 credentials）；`server/test/cors.test.ts` 覆盖。这是静态前端 `:3001`
与后端 `:8787` 跨域的必要条件。

## P3 人物配音（2026-11-26）

服务端（自有代码）：

- `server/src/analysis/analyzer.ts`：`RulesAnalyzer` 从占位升级为
  **rules-1** 规则分析器 —— 识别 `他说：` / `小明问：` 等说话人提示、
  代词归一化到固定角色、引号对白标记、按行切分并给出可复现的
  `start_offset/end_offset` 与稳定 `text_hash`。无提示词、模型或分析 SDK。
- `server/src/analysis/worker.ts`（新增）：`AnalysisWorker` 实现
  `queued → running → ready/failed` 状态机、按
  `(book_id, content_hash, analyzer_version)` 的按书全局缓存、失败原因与
  `analysis:retry` 重试、事务化写入 `characters/segments`。规则版同步完成，
  客户端无需轮询；`Analyzer` 接口保留可插入 LLM 实现。
- `server/src/app.ts` / `http.ts`：注入 worker，`ensure` 返回最终状态，
  `capabilities.analysis` / `multi_voice` 置 true 并暴露 `analyzer_version`。
  所有分析读取仍过 `canRead(user, book)`；「全局缓存」≠「全局可读」。

客户端（自有新增，不改 upstream 文件）：

- `src/pages/cast.moke.tsx`：ensure → 展示服务端人物 → 绑定 `voice_id`/`rate`
  → `PUT /api/me/books/{id}/cast`（仅当前用户）。
- `src/services/privateBookshelf/multiVoiceQueue.ts`：把服务端 `segments[]`
  与用户 `cast[]` 映射为串行播放计划；每段前重新读取 cast，
  所以切换音色从**下一句**生效，当前句不中断；AbortSignal 干净停止。
- `src/pages/read.moke.tsx`：新增「人物配音设置」入口与多角色朗读开关；
  修复由 `bookId` 条件渲染引起的 React #418 水合告警（链接改为首帧稳定）。
- `contract/private-bookshelf.v1.json` 补 `analysis` 节点与 retry 接口；
  `src/__tests__/services/multiVoiceQueue.test.ts`（5 项）、
  `tests/e2e/analysis-cast.mjs`、boundary P3 断言。

验收：server 30 项、boundary 11 项、contract 16 项、vitest 187 项全绿；
`pnpm typecheck` / `pnpm build`（导出 5 页）通过；三条 e2e
（`own-protocol` / `foliate-render` / `analysis-cast`）PASS。
P3 e2e 实测：ensure 立即 `ready`（rules-1）、人物列表、cast 保存、
2 个多角色合成请求均带 `book_id`、0 console 错误。

## P4 打磨第一轮（2026-11-26）

服务端（自有代码）：

- `server/src/db.ts` 新增 `audit_log` 表；`server/src/audit.ts` 提供
  metadata-only 审计（登录、越权、合成、cast、分析、管理员读取）与
  `pruneAudit()` 保留上限。`http.ts` 新增 `GET /api/admin/audit`（仅管理员），
  并把关键动作写入审计。**不记录书正文、口令、Token 或供应商凭据**。
- `server/src/tts/usage.ts` 新增 `usageSummary()`（按用户/供应商/月份汇总），
  `/api/tts/usage` 返回明细 + 汇总，支持 `?month=`。
- `server/scripts/backup.mjs`：SQLite `VACUUM INTO` 一致性快照 + SHA-256
  manifest，输出到 gitignored `backups/`，`PBS_BACKUP_KEEP` 限制保留份数；
  纯本地，不触碰任何线上服务。
- `analyzer.ts` 的 `cachedJob`/`latestJob` 改按 `rowid` 作时间戳并列时的
  稳定排序，修掉快测下偶发拿到旧 job 的 flake。

客户端（自有新增）：

- `retry.ts`：有界退避，**只重试幂等 GET**（429/5xx/网络错误），
  `/api/tts/speak` 永不自动重试以免重复消耗供应商额度；接入 `api.ts`。
- `mediaSession.ts`：Media Session 元数据与 play/pause/stop 处理器，
  使用中性生成图标而非 ACL 门控的封面 URL；接入 `read.moke.tsx` 两条播放路径。
- `contract/private-bookshelf.v1.json` 补 `operations` 节点；
  `src/__tests__/services/retry.test.ts`（5 项）、boundary P4 断言。
- `docs/deployment.md`（仓库根 `docs/`）：本地部署、配置、验收、备份/恢复、
  运维红线；明确**不做离线缓存**（可见书集合与 ACL 必须服务端权威）。

验收：server 35 项（连跑 5 次稳定）、boundary 12、contract 17、
vitest 192 全绿；`pnpm typecheck` / `pnpm build` 通过；三条 e2e PASS。

## P4 第二轮（2026-11-26）

- `server/src/db.ts` 新增 `sessions` 表（`token_hash` 主键、`family` 索引）；
  `server/src/auth.ts` 从进程内 Map 改为 **SQLite 持久化会话**：
  只存 SHA-256 token 哈希，access/refresh 过期，refresh 单次轮换 +
  重放撤销整族，`logout()` 主动撤销，启动时 `prune()` 清理过期记录。
  重启服务后已登录用户仍有效（跨进程测试覆盖）。
- `server/src/http.ts` 新增 `GET /api/health`（公开存活探针，只返回状态/版本）
  与 `POST /api/auth/logout`；客户端 `api.ts` 补 `health()` / `logout()`。
- 新增 `.github/workflows/ci.yml`：server 测试、客户端
  typecheck / contract / boundary / vitest / 静态构建、e2e 脚本语法检查、
  `scripts/scan-hygiene.mjs` 密钥与禁用内容扫描。CI **不部署**、不接触
  任何线上服务、不下载书源/模型/媒体。
- 新增 `scripts/scan-hygiene.mjs`（无值输出，只报文件路径与规则名）、
  `server/test/sessions.test.ts`（6 项）、boundary P4 第二轮断言；
  契约补 `health` / `logout` / `operations.sessions`。
- 修复 refresh 重放撤销：初版用 `rotated_from` 链找不到已删除的旧 token，
  改为共享 `family` 字段整族删除。

验收：server 41、boundary 13、contract 18、vitest 192 全绿；
`pnpm typecheck` / `pnpm build` / `scripts/scan-hygiene.mjs` 通过；
三条 e2e PASS；`/api/health` 返回 `ok`。

## 后台管理 CRUD（原始需求 1 / 2）

此前只有 seed 示例数据，无管理员写接口；本轮补齐：

- `server/src/admin.ts`（新增）：书籍与用户的输入校验、事务化写入、
  `content_hash`（覆盖元数据 + 章节文本，变更即失效分析缓存）、
  软删除时级联清理 `analysis_*` / `user_cast` / `user_progress` /
  `allowed_books`；「孩子账号不得拥有管理角色」的护栏
  （`role=admin` 必须 `policy=all`）。
- `server/src/http.ts`：新增仅管理员的
  `GET|POST /api/admin/books`、`PUT|DELETE /api/admin/books/{id}`、
  `GET|POST /api/admin/users`、`PUT /api/admin/users/{id}`，
  每个写操作写审计。普通用户列表/详情/章节仍走同一 ACL，
  管理接口是独立的「管理视图」，不改变任何读取权限判断。
- 客户端：`src/pages/admin.moke.tsx`（书籍/用户列表、创建、停用、
  三种策略表单）、`api.ts` 的 `admin*` 方法、`index.moke.tsx` 的
  管理员入口；`scripts/serve-reader.mjs` 补 `/readest/admin`、
  `/readest/cast` 别名。契约补 `admin` 节点与 admin 接口。
- 新增 `server/test/admin.test.ts`（4 项：admin-only、ACL 不受影响、
  content_hash 失效分析、角色护栏、输入校验）、
  `client/tests/e2e/admin-crud.mjs`、boundary admin 断言。

验收：server 45、boundary 14、contract 19、vitest 192 全绿；
`pnpm typecheck` / `pnpm build`（导出 6 页）/ hygiene 通过；
四条 e2e（含 `admin-crud`）PASS。admin e2e 实测：创建 12+ 书、
创建 age-10 用户、该用户书列表不含此书（服务端 ACL）。

## 收尾轮（2026-11-26）

- `tests/e2e/_launch.mjs`（新增）：5 条 e2e 共用浏览器启动器，
  本地用系统 Chrome，CI 通过 `PBS_E2E_CHANNEL=chromium` 用 Playwright
  自带 chromium；脚本改为从 `client/` 直接运行，不再复制到根目录。
- `tests/e2e/media-session.mjs`（新增）：真实 Chrome 中验证
  `navigator.mediaSession.metadata`（title/album/artist）、
  artwork 必须是生成的 data URI（**不是** ACL 门控的封面 URL）、
  `playbackState=playing`、单段与多角色两条路径、0 console 错误。
- `.github/workflows/ci.yml` 新增 `e2e` job：启动本地 API + 静态服务，
  跑 5 条 e2e；`docs/decisions.md`（D1–D6 已关闭决策，含量化依据）、
  `docs/RELEASE_CHECKLIST.md`（人工项交接）、`SECURITY.md`
  （去掉占位邮箱、修掉过时会话描述）。
- 本地打包文件（仓库根，不部署、不含凭据）：`Dockerfile.server`、
  `client/Dockerfile.static`、`docker-compose.yml`、`deploy/nginx.example.conf`、
  `.dockerignore`；`docker compose config` 通过，开发机 Docker daemon
  未运行故未构建镜像（交接给维护者）。
- `tests/boundary.test.mjs`：把「待清理清单」升级为 D2/D3 决策断言，
  新增发布清单/容器/CI e2e 断言。

验收：server 45、boundary 15、contract 19、vitest 192、
**5 条 e2e**（含 `media-session`）全绿；typecheck / build（6 页）/
hygiene / `docker compose config` 通过。

## 测试环境部署（2026-11-26）

- `src/services/privateBookshelf/config.ts`：`loadHostConfig()` 在无本地
  配置且页面为 **https** 时默认取 `window.location.origin`（仍经
  `normalizeBaseUrl` 校验），使同源 TLS 部署打开即可登录；
  本地双端口开发（http）仍走手动填写，避免向静态服务误发 `/api/*`；
  手动保存的 `base_url` 优先，注入 storage 的测试保持原语义。
- 部署本地源 `deploy/private-bookshelf/`（`docker-compose.vm.yml`、
  `nginx.conf`、`deploy.sh`、`.env.example`）：遵循
  自托管部署 架构 —— VM `/srv/private-bookshelf/`、
  `node:24-alpine` 容器只绑 `127.0.0.1`、nginx vhost 反代、
  本地源 → rsync + 时间戳备份 + 不覆盖 `.env`。
- 入口 `https://read.example.org/readest/`；真实域名浏览器验收 PASS
  （`base_url` 自动预填、书列表、管理入口、0 console 错误）。
  管理页直达 `https://read.example.org/readest/admin.html`。
- 修复「刷新后管理入口消失」：登录时在 `session.ts` 缓存**公开**用户
  信息（`saveCurrentUser` / `loadCurrentUser`），刷新时恢复；
  退出登录由 `clearSession()` 一并清除。仅供 UI 显示，
  权限仍由服务端 `/api/admin/*` 校验。`admin-crud.mjs` 新增
  刷新后入口断言，boundary 亦覆盖。
  **未修改任何 upstream 文件**，仅改自有 `config.ts` / `session.ts` /
  `index.ts` / `index.moke.tsx`。

## 重构阶段 A · 私有书架接入原 Reader

- 增加 `.env.private-bookshelf` 和 Web 构建入口，保留原 Moke profile。
- 网页使用系统字体回退，构建不依赖本地 Inter 字体文件。PDF.js 的标准字体由已有的依赖安装和构建脚本准备。
  私有书架在 `index.moke.tsx` 打开 `reader.moke.tsx` 的私有宿主，
  `read.moke.tsx` 保留旧链接兼容。`ReaderHost`、`readerHost.ts` 和
  `readerAppService.ts` 适配授权文件、Reader 标识、返回书架和服务端进度；私有 Reader 通过该适配层同步每本书的书签、排版和已选音色。
- `environment.ts` 为私有 profile 选择宿主服务，`i18n/i18n.ts` 使用静态站
  前缀加载语言包。`ReaderContent` 与 `FoliateViewer` 接入原 Foliate 视图、
  恢复位置、导航和失败处理。私有阅读器优先恢复可解析的 CFI，缺失时按章节续读。书签维持正文校验，偏好和位置独立保存。历史页面仅在重新确认当前登录和书籍授权后恢复。
- `HeaderBar`、页脚、侧栏、设置、选区工具、字体和全局样式按私有模式
  限制依赖外部服务或独立宿主的入口。Reader 页面配置资源策略，取书、
  进度及音频走用户配置的自有 API。
- `TTSController` 根据显式注册选择私有模式。分角色模式读取 Foliate 朗读标记的原文 Range，发送经整章核对的正文坐标。`vendor/foliate-js/tts.js` 增加只读 `getRangeForMark()`、`peekNextBlock()` 和 `peekNextBlocks()`，用于复制定位范围、预览同章下一段或依次读取同章后续段落，保留当前游标。私有模式下 `useTTSControl` 选择当前音色时保留现有会话，并向 `TTSPlayerSheet` 提供可按名称、语言和供应商搜索的托管目录。私有宿主映射完整服务端书 ID，
  `TTSClient.ts` 的可选能力允许 `TTSController.ts` 将同章相邻标记交给 `PrivateBookshelfTTSClient` 连续调度。实际播出时才推进原文游标。引擎不可用时结束本次播放；未注册
  的宿主保持原引擎选择。相关更改在本仓，vendor 锁定版本沿用前述记录。

## P5 私有书架连续听书

- 系统媒体卡片由 `ttsMediaBridge.ts` 统一发布，移除旧的 `utils/ttsMetadata.ts` 映射和阅读器固定图标。更新 `TTSController.ts`、朗读标记类型和 `useTTSControl.ts`，让当前录音提供章节与正文。私有宿主通过书籍权限接口读取封面，在浏览器内生成独立缩略图，不把书库地址和凭据交给系统播放器。

- 私有协议新增章节会话、带鉴权的 WAV 范围读取、时间轴、播放覆盖和代次关闭。`services/privateBookshelf/` 的适配器在明确启用时按已发布录音清单播放，未满足条件继续逐段朗读。
- 私有阅读器在 `TTSPlayerSheet.tsx` 依据实际章节时间轴显示整章或逐段播放，失效登录要求回书架登录。`TTSControl.tsx`、`TTSMiniPlayer.tsx` 和 `TTSPlayerSheet.tsx` 通过 `TTSPlayPauseButton.tsx` 共用等待态指示及暂停操作。`TTSSessionManager.ts` 将等待音频与实际播放分开，控制器和系统媒体桥使用连续队列的输出时钟。
- `useTTSControl.ts` 与 `TTSController.ts` 在异步初始化、切换和停止时检查启动代次。私有播放适配层以实际开始播放、媒体时钟和倍速上报活动，预取不推进库存位置。
- 播放体验监测通过 `app/reader/hooks/useTTSControl.ts` 和 `services/tts/TTSController.ts` 将起播意图时间、定位与停止信号传给私有朗读客户端。时钟采样与批量上报留在私有适配层，依赖本站能力开关。
- 上游 `services/tts/TTSController.ts` 与 `ttsMediaBridge.ts` 接入私有章节时钟、章末切换、倍速、暂停和控制中心定位，私有阅读器通过用户手势解锁媒体元素和 Web Audio，浏览器支持时声明 `playback` 音频会话，处理中断和恢复后的状态同步。`services/playback/playbackSource.ts` 提供可选的恢复中状态，供系统控件区分用户再次暂停和重复播放。系统位置接口暂停时也使用非零速率。
- `app/reader/hooks/useTTSControl.ts`、`app/reader/components/tts/usePlaybackInfo.ts` 和 `TTSScrubber.tsx` 复用原界面，处理精确时钟更新、跟随正文、取消拖动和跨设备冲突。显式注册边界及三个 vendor 版本不变。阅读器增加同源渐进播放，`public/reader-audio-sw.js` 只转发页面登记的 WAV，权限由书架 API 逐次检查。临时媒体地址和凭据仅在当前会话使用，不引入离线缓存或第三方播放库。
- `vendor/foliate-js/paginator.js` 在后台跟读翻页时检查宿主的 inert 状态和前台对话框，避免正文 iframe 抢走搜索框与管理表单的键盘焦点。原有导航及分页算法保留。
- 私有播放器在 `TTSController.ts`、`useTTSControl.ts`、`TTSControl.tsx` 和 `TTSPlayerSheet.tsx` 中保留失败位置、错误提示及服务端冷却截止时间。展开面板可直达原文。`ttsMediaBridge.ts` 与 `playbackSource.ts` 区分系统音频中断和主动暂停，已出声的网页会话在短时缓冲期间保留暂停操作。
- 私有 Web 入口在 `_app.moke.tsx` 和 `BookshelfShell.tsx` 内使用 Next 站内导航。`ReaderContent`、`ReaderHost`、`useTTSControl` 与 `GlobalPlayback` 在同一文档内保留活动书籍和控制器。另一阅读视图只在需要时加载，确认后才切换收听对象。音频 Worker 的作用域覆盖 `/readest/`，仅接收本站阅读页、书架和管理页的绑定，仍按发起文档隔离媒体授权。
- 私有阅读页与其他页面统一挂载 `GlobalPlayback` 内的 `PlaybackBar`，独立上游入口继续使用 `TTSMiniPlayer`。两个入口共用 `useMiniPlayerPosition` 测量工具面板，`FoliateViewer` 与 `ttsMiniPlayerPosition` 按播放条高度预留正文空间。私有迷你条、展开面板和音色目录通过 `TTSPlayPauseButton` 共用 Lucide 图标及缓冲时暂停的行为。`TickRuler` 为窄屏刻度留出标注间隙。
- `Dialog.tsx` 延迟设置初始焦点时保留弹窗内已获焦的控件，避免取消正在进行的进度拖动。`TTSPlayerSheet.tsx` 移除了事后抢回焦点的监听。
- `FooterBar`、`NavigationBar`、`TTSControl`、`TTSMiniPlayer`、`TTSPlayerSheet`、`PageNavigationButtons`、`Toast`、`useShortcuts`、`useSpatialNavigation`、`usePagination` 和全局样式调整触控、焦点与错误提示。`services/tts/types.ts` 传递可选音色性别。书架、后台与私有播放器通过已有 Headless UI 等依赖组合音色目录和试听控制。
