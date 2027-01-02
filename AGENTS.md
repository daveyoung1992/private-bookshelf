# 私有书架维护约定

从 [HANDOFF.md](HANDOFF.md) 和[设计说明](docs/design.md)了解系统。回复使用中文，代码、路径和命令保留原样。

## 新想法与新任务

除非用户明确要求跳过相应步骤，每个新想法或新任务都先读取并执行 [bookshelf-collaboration](.agents/skills/bookshelf-collaboration/SKILL.md)。先查 Notion 最新讨论和远端分支、PR，明确关联、冲突和处理建议，再继续；可执行任务以 GitHub Issues 为准（Notion 仅作讨论与决策），仅在重要进展、异常或需用户决策时汇报。仅讨论时只读。用户已授权同步的确定事项及时在项目 Notion 原讨论串更新，由主会话统一发送。获授权的共同维护按[AI 协作维护工作流](docs/maintenance-workflow.md)运行。

## 代码与运行边界

- 插件遵循[插件标准](docs/plugin-standard.md)。所有实例专属的 UI、接口、业务策略、数据适配与测试归入 `server/plugins/<id>/`。宿主、SDK、管理端、构建与 CI 禁止针对任何实例定向适配。能力不足时先修订通用标准并用独立样例验证。增删插件只允许修改插件包和自动生成产物，按[接入指南](docs/plugins.md)验收。

- `server/` 使用 Node.js 24 和 SQLite，持有书库、权限、会话、进度、章节 AI 分析、共享配音和用量。`client/` 是固定版本的 Reader-only fork。三个 vendor 都是普通目录，禁止在 `client/` 内运行 `git submodule`。 [客户端来源](client/PROVENANCE.md)
- 私有 Web 客户端只连接本站自有 API。协议适配位于 `client/apps/readest-app/src/services/privateBookshelf/`，入口为 `index.moke.tsx`、`reader.moke.tsx` 和 `admin.moke.tsx`。私有 `ReaderHost` 显式注册 `PrivateBookshelfTTSClient`，禁止在模块导入时注册或让私有宿主降级到外部引擎。Foliate 视图依赖须保持动态加载，以免静态预渲染执行自定义元素注册。 [自有协议](client/contract/private-bookshelf.v1.json)
- 使用 `visibleBooks` / `canRead` 做服务端统一授权，覆盖书列表、详情、正文及文件、封面、分析、共享配音和音频。`/api/tts/speak` 带 `book_id` 时先执行书籍授权。`/api/admin/*` 由 `requireAdmin` 保护，管理写入记录审计，不能绕开读者 ACL。书籍内容变更时使旧分析和派生计划失效，停用时立即停止向读者提供该书。
- 人物识别、对白归属、表达、别名与朗读计划均在服务端按章处理。模型调用、提示词和分析 SDK 留在服务端。后台发布的配音按书共享，正文、计划和录音按版本校验。书籍与音频权限对所有读者统一生效。
- 读者只接收净化后的音色信息。供应商地址、密钥、模型路径、原始音色标识和第三方阅读器 Token 保留在服务端。禁止读者自定义 TTS、书源订阅和第三方阅读器配置导出。
- 跨源配置 `PBS_CORS_ORIGINS` 仅接受逗号分隔的精确 HTTP(S) origin。会话走 `Authorization: Bearer`，SQLite 只存 SHA-256 token 哈希。Refresh 单次轮换，重放撤销整族。`GET /api/health` 保持公开且不返回站点配置。
- 仅幂等 GET 可有界重试，客户端禁止自动重发 `/api/tts/speak` 等合成请求。保持在线授权，禁止持久化离线正文和受限音频。审计只写元数据，禁止记录正文、口令、Token 和供应商凭据。

## 变更与验证

- 前端优先复用项目已采用的组件库、组合和主题。仅当现有库无法满足明确的功能或视觉要求时编写自有组件。
- 开发及发布前查阅开放 PR 和远端分支。评审时核对隐私、许可证、回归和 CI 结果。提交前运行 `node scripts/scan-hygiene.mjs`。仅在用户明确要求或有适用的维护者持续授权时提交 Git；自主提交、审查与合并必须遵守[工作流](docs/maintenance-workflow.md)，发布另行授权。
- Web 构建用 pnpm 11.1.1，CI 只构建 `build:reader`，并在隔离环境做测试和卫生检查。CI 不部署，也不访问运行中的站点、真实书源或供应商。 [验收命令](docs/RELEASE_CHECKLIST.md)
- 受管站点为所有有书籍权限的账号启用新的听书能力。替代实现上线后清理被取代的路径，代码回退使用 Git，运行数据单独备份。使用现有受管发布脚本，容器仅通过回环地址和 TLS 反代提供服务。实际站点配置、凭据和备份放在仓库外。 [部署与恢复](docs/deployment.md)

## 许可证和仓库卫生

- 整体为 **AGPL-3.0-only**。保留上游版权和许可。复制新的第三方代码前，在 `NOTICE.md` 登记来源、许可、版本和版权。更新上游时同步 `client/PROVENANCE.md`，按固定版本复核三个 vendor 的许可。
- 向远程用户提供网络交互的实例必须展示 **Source** 链接，`GET /api/capabilities` 的 `source_url` 指向对应源码。 [许可证](LICENSE) · [第三方声明](NOTICE.md)
- 禁止提交凭据、站点 `.env`、书源及订阅、书籍与封面、字体和样本音频、模型、真实用户数据、数据库、备份、缓存或构建产物。部署模板只使用占位值。备份使用 `server/scripts/backup.mjs`，私有数据和回滚所需媒体按[部署说明](docs/deployment.md)保管。
