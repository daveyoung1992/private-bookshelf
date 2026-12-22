# Private Bookshelf · 私有书架

私有书架为自有或已获授权的书籍提供在线阅读和听书。书籍、账号、阅读进度、章节分析、配音和用量由自托管服务管理。浏览器只访问本站 API，管理员在后台配置分析和合成服务。

## 阅读与管理

- 从 `/readest/` 登录并打开已授权的书籍，使用 Readest Reader 阅读、添加书签或继续收听。阅读位置、排版和已选音色按账号保存。
- 听书可选托管音色，也可使用后台发布的整书角色配音。同一标签页返回书架、打开设置或进入后台时可继续收听。要改听另一本书，先打开该书并主动启动朗读。
- 管理员从 `/readest/admin.html` 导入图书、维护书籍分组和成员权限、管理分析模型和音色组，并查看任务、库存、用量和审计。
- 人物、对白和朗读提示由后台按章分析。管理员可在书库的章节工作区查看「音频」「分析」「角色」，从「人物与配音」调整旁白和角色。发布的朗读计划和录音供有权读者共享。换声后可选择重录已有片段的范围。 [朗读计划使用说明](docs/tts-reading-plan-operations.md)

项目面向私人书库。请勿提交书源、订阅地址、书籍、封面、示例音频、模型或用户数据。项目也不提供公开书城或第三方阅读器配置。 [贡献指南](CONTRIBUTING.md)

## 图书导入

管理员可批量选书，核对元数据、目录和预览后确认入库。TXT 每本上限为 20 MiB。EPUB、MOBI、AZW、AZW3、PDF、CBZ、FB2、Markdown、HTML 和 DOCX 每本上限为 64 MiB。请使用无加密、无 DRM 的文件。

服务端保留原件，并为读者提供经校验的 EPUB。PDF 和 CBZ 按页呈现图片，PDF 文字层可用于朗读。扫描件不做 OCR。转换可能影响复杂排版和文字顺序。

## 本地运行

使用 Node.js 24 和 Corepack 管理的 pnpm 11.1.1。Web 静态构建无需 Rust。在仓库根目录分别运行以下两组命令。

```bash
# 终端一：本地 API 和演示书库
cd server
npm ci --ignore-scripts
PBS_CORS_ORIGINS=http://127.0.0.1:3001 node src/main.ts
```

```bash
# 终端二：私有 Reader
cd client
corepack pnpm install --frozen-lockfile
corepack pnpm --filter @readest/readest-app build:reader
corepack pnpm start
```

打开 `http://127.0.0.1:3001/readest/`，将后台地址设为 `http://127.0.0.1:8787`，用 `server/.env.example` 所示的本地演示账号登录。默认使用内存 SQLite 和 mock 音色。服务端测试、边界审计和浏览器验收从发布清单运行。 [发布清单](docs/RELEASE_CHECKLIST.md)

## 自托管

新安装默认只开放密码登录。可在「认证与安全」独立开启通行密钥（Passkey）和标准 OIDC，支持仅通行密钥邀请开户或仅 OIDC 登录。所有开户方式都要填写唯一用户名，普通成员默认无书籍权限。启用前请阅读[认证配置与首次发布](docs/deployment.md#认证方式与首次发布)。本版本不自动升级旧认证数据库。

使用 HTTPS 同源提供 `/readest/` 和 `/api/`，配置独立管理员密码、持久数据库、托管语音账号和 `PBS_SOURCE_URL`。跨源开发时，`PBS_CORS_ORIGINS` 只接受精确的 HTTP(S) origin。客户端通过 `Authorization: Bearer` 使用会话。实际站点配置、供应商凭据、备份和运行数据保存在仓库外。 [部署、备份及恢复](docs/deployment.md)

阅读器支持[官方插件](docs/plugins.md)。按[插件标准](docs/plugin-standard.md)添加独立功能包，启用前核对各包声明的数据权限、外送范围和使用费用。

阅读器接线和供应商边界见[设计说明](docs/design.md)。服务端与客户端通过[自有协议](client/contract/private-bookshelf.v1.json)交互。`GET /api/health` 是公开存活探针，`GET /api/capabilities` 提供能力和源码入口。书籍、章节、音频及进度接口要校验当前账号对该书的权限，管理接口还要求管理员身份。

## 许可证与源码

本作品采用 **AGPL-3.0-only**。第三方组件保留各自的版权声明和许可证。客户端基于固定版本的 `hehetoshang/readest-reader`。 [许可证](LICENSE) · [第三方声明](NOTICE.md) · [客户端来源](client/PROVENANCE.md)

根据 AGPL §13，部署者应通过客户端的 **Source** 链接向远程交互用户提供该实例的对应源码，包括部署者的修改。`PBS_SOURCE_URL` 应指向实际运行版本的源码，API 通过 `source_url` 返回该地址。

漏洞报告、凭据泄漏处理和版权投诉渠道见[安全政策](SECURITY.md)。
