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

## 5. 报告问题

安全漏洞与侵权投诉走 `SECURITY.md` 的渠道，不要在公开 issue 里贴密钥、
书源或受版权内容。普通功能建议与缺陷可用 issue，附上复现步骤与
`GET /api/capabilities` 输出（注意先抹掉任何敏感信息）。
