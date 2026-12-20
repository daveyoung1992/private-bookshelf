# Contributing · 贡献指南

感谢你愿意参与。本项目是**私有部署、自有 / 已获授权书籍**的 AGPL 开源项目，
贡献时请同时遵守许可证边界与仓库卫生要求。

## 1. 许可证与版权归属

- 本作品整体为 **AGPL-3.0-only**（见 `LICENSE`）。提交 PR 即表示你同意你的贡献
  以 AGPL-3.0-only 对外授权；**不要**为 AGPL 派生文件附加 MIT 等其它许可声明。
- 上游 Readest / readest-reader 代码版权归 Bilingify LLC 与 Readest contributors，
  `foliate-js` 等第三方组件版权归各自作者。不要删除版权头、`THIRD_PARTY_NOTICES.md`
  或任何第三方声明，也不要宣称本仓持有上游代码版权。
- **CLA / DCO**：当前维护者不持有上游代码版权，本项目也不以此作为可换协议的前提。
  外部贡献者须在 PR 中确认：
  1. 贡献代码为你本人原创或你有权以 AGPL-3.0-only 授权；
  2. 未包含你无权提供的第三方代码、书源、模型或受版权保护的内容；
  3. 同意按 AGPL-3.0-only 发布。
  在 PR 描述里加上 `DCO: Signed-off-by: Name <email>`，或使用
  `git commit -s`。若未来贡献者规模扩大，维护者会补充正式 CLA 文本。
- 引入任何新第三方代码前，先在 PR 里更新 `NOTICE.md`：来源 URL、许可证、
  版本 / commit、版权声明、引入文件清单与用途。

## 2. 绝对不要提交

以下内容是硬红线，CI / 人工评审会直接拒绝：

- 任何密钥、凭据、订阅地址、`.env`（含真实值）、`tts.env`、`tokens.json`、
  `tokens.verify.json`、`usage.jsonl`、`SECRETS.sha256`、供应商 API key；
- **Legado / 阅读 书源规则、书源订阅地址、书源市场内容、默认网络小说源、
  示例书籍文件**；
- 受版权保护的图书、封面、字体、示例音频、模型权重；
- 真实用户数据、数据库文件、运行态数据（`books/`、`covers/`、`data/`、`state/`）；
- 构建产物、`node_modules/`、`out/`、`dist/`、`target/`、`__pycache__/`、`*.pyc`。

`.env.example` 只能包含占位符。若误提交密钥，不要只做"删除 + 新提交"，
按 `SECURITY.md` 的流程轮换凭据并通知维护者清理历史。

## 3. 不要复活的能力

为了合规与产品边界，以下 PR 一律不接受：

- 公开书城、书源市场、书源订阅、默认网络小说源；
- 导入到爱阅记 / 阅读 / 源阅读等第三方阅读器，或为其分发 TTS Token；
- 客户端自定义 TTS endpoint / API key / 供应商凭据配置界面；
- 在客户端内置人物分析提示词、模型调用或第三方分析 SDK；
- 绕过统一 ACL 的"列表已过滤但正文 / 封面 / 分析结果 / 朗读未过滤"接口。

Legado 上游适配如确有必要，只能放在**独立私有模块**，默认关闭，且开源主仓、
CI、README 零引用；还需单独评估 GPL-3.0 与 AGPL 的组合边界。

## 4. 代码约定

- 后端：Node/TypeScript，Node ≥ 20.9；优先标准库（`node:test`、
  `node:sqlite`、原生 TS 类型剥离），避免为 PoC 引入重依赖。
- 所有书籍相关接口统一走 `visibleBooks(user)` / `canRead(user, book)`。
- `/api/tts/speak` 带 `book_id` 时必须先过 ACL；供应商凭据只从服务端环境变量读取。
- 客户端响应不得包含 endpoint、密钥、内部模型路径、Token 或原始供应商
  `voiceName`；音色目录按公开字段净化后返回。
- 分析相关代码只定义服务端 `Analyzer` 接口，结果缓存键包含
  `(book_id, content_hash, analyzer_version)`。
- 中文回复与中文文档；代码标识符、路径、日志保持原样。
- 提交前：`cd server && node --test test/*.test.ts`；改动文件前按
  `solve-workflow`（核查 → 方案 → 确认 → 执行）与维护者确认。
- **git commit 需要维护者明确要求**，agent 不要自行提交。

## 5. 前后端协作（接口先行）

按前后端分离团队的模式合作：接口先行、文档对接，参数错误在契约/CI
阶段暴露，而不是联调时靠猜。适用产品、后端、前端/UI-UE 与 AI 辅助开发。

### 单一事实来源

- 接口契约只有一份：`contract/openapi.yaml`（OpenAPI 3.1）+
  `contract/paths/` 按域拆分 + `contract/endpoints.md` 全部端点清单；
  人类阅读版在 `docs/api/`。原则约定（ACL、TTS 不外洩等）见
  `client/contract/private-bookshelf.v1.json`，契约不取代它。
- 前端类型与 API client 逐步改由契约生成；禁止新增与契约重复的手写 DTO。
- 服务端校验与响应形状以契约 schema 为准；过渡期至少有对账测试覆盖
  （`server/test/http-route-contract.test.ts`）。

### 变更流程（先文档，后代码）

1. **提需求**：写清用户故事与涉及端点；新端点或改参数先开「契约变更」
   PR，只改 `contract/` 与 `docs/api/`，不含实现。
2. **契约 review**：前后端各一人（或产品+维护者）确认字段、错误码、
   ACL、幂等/重试语义；破坏性变更必须标注并给迁移期。
3. **并行开发**：契约合并后，前端按契约先行，后端按契约实现；
   两边都不许私自改字段名或形状。
4. **联调对账**：CI 契约测试跑通（路由清单对账、schema、错误格式）
   才可合并实现 PR；实现 PR 描述引用契约 PR。
5. **发布**：破坏性变更同步更新 capabilities flag 或版本号。

小修例外：纯文档错字、补示例可直接改；凡影响字段/类型/错误码的，
一律走契约 PR，哪怕只有一行。

### 版本与兼容

现有 `/api` 即 v1，不另开路径版本；兼容靠规则：

- 兼容：新增端点、新增可选请求字段、响应新增字段、新增错误 code。
- 破坏性：删/改名字段、改类型、收紧约束、改状态码或错误 code 语义、
  改 ACL 可见性（403↔404）。须契约 PR 标注、capabilities 加 flag
  或新端点并行、旧形状至少保留一个发布周期。
- 客户端必须容忍响应中的未知字段；未知请求字段策略逐端点在契约写明。

### 对接 checklist（每个端点合并前）

- [ ] 契约已合并，字段表、错误表、示例齐全
- [ ] 认证方式与 ACL 写明，无权限回 403 还是 404 已确认
- [ ] 幂等性与客户端重试策略写明（speak 类永不自动重试）
- [ ] 服务端校验覆盖必填/类型/约束，错误回统一格式 `{error, code}`
- [ ] 契约/对账测试新增或更新
- [ ] 前端只经 API client 层调用，无手写 fetch / 手写 DTO
- [ ] 敏感边界复核：响应不含 TTS 内部、provider key、raw voiceName；
      token 明文不入日志；审计只记元数据

AI 辅助开发同样受约束：改接口必须先改契约，生成代码不得绕过
API client 层，PR 描述须引用契约变更 PR。

## 6. 报告问题

安全漏洞与侵权投诉走 `SECURITY.md` 的渠道，不要在公开 issue 里贴密钥、
书源或受版权内容。普通功能建议与缺陷可用 issue，附上复现步骤与
`GET /api/capabilities` 输出（注意先抹掉任何敏感信息）。
