# 发布清单（Release Checklist）

本文件区分「已由工程完成」与「必须由维护者/外部提供」两类事项，
避免把人工项误当作待开发任务。每次发布前从头走一遍。

## 开书和续读优化验收

- [x] [实施记录](optimization-implementation-plan.md)覆盖公共脚本缓存、压缩、两次业务读取、三种文件传输中途变更、近似续读及权限拒绝。Chrome 历史恢复实测复用原视图且未重取 EPUB。
- [x] 本地 WebKit 运行连续朗读与分角色朗读。开发测试站核对静态资源、Source、API 能力及未登录拒绝，已发布界面配隔离夹具完成刷新续读。
- [ ] 真实设备的锁屏、蓝牙和系统接管沿用下方 P5 清单。浏览器模拟不计入真机结果。

## P5 连续章节测试站验收

开发测试站对所有有书籍阅读权限的账号启用连续配音。手机锁屏及跨应用体验仍待验收。

- [x] 通过本地跨账号、撤权及音频读取测试。
- [x] 在同源阅读页用 `progressive-chapter.mjs` 限制服务器只返回 33 秒音频的前 7 秒，验证边下载边播放、真实时长、拖动与自动换章。
- [x] 在新构建运行 `client/tests/e2e/virtual-chapter.mjs`，分别覆盖暂停恢复和 `PBS_TEST_LONG_CHAPTER=1` 的 33 秒完整 WAV、预取与模拟隐藏换章。
- [x] 登录族记录缺失时，书架、整章播放和分段接口统一要求重新登录。新登录恢复整章，其他已验证登录仍可用。
- [x] 起点带省略号时仍从第一章建立整章会话。句中续听从录音片段的已知起点恢复，私有播放器不播放循环静音。手机验收要在普通标签页核对系统进度和正文，无痕模式可能隐藏媒体信息。
- [x] 浏览器 Media Session 验证真实封面和无封面书籍的临时题签，核对书名、作者、正文更新、拖动后定位、换章标题和单一音频时间轴。
- [ ] 按[第 7 节](continuous-audio-playback-plan.md#7-p55-验收与发布条件)记录 iOS、Android 浏览器及主屏安装模式的锁屏、跨章、蓝牙、睡眠定时、音频打断和恢复，特别记录真实音频时长、章尾停顿及换版残余缓冲。

## 恢复验证

在隔离环境验证升级、恢复和回退，确认书签、授权、分析和配音可读。详见[恢复手册](gateway-recovery-rehearsal.md)。

## 重构版本验收

以 [重构方案](refactor-plan.md) 的 A–D 阶段为新版产品门槛。下列结果记录旧版工程基础。

- 阶段 A 本地回归：私有 profile 静态构建后运行 `node tests/e2e/reader-host.mjs`。普通读者从书架开两本书，验证原 Reader、服务端 CFI、旧链接、权限与两个书 ID 的 mock 合成。
- 阶段 A 真人声联调：本地静态构建中，普通账号从书架打开书，在原 Reader 点读当前句，经私有书架 API 调用已运行的 Qwen3-TTS，浏览器成功启动真实合成音频。真实推理凭据留在网关 VM。测试实例上的双书和手机实机验收仍待执行。
- 阶段 B 本地回归：后台导入 UTF-8 BOM 和 GB18030，预览并发布 TXT，验证书目授权、原 Reader 开书和上架时保留作者。服务端千章测试将已有进度、原件和阅读文件备份到独立目录后恢复。浏览器用 mock 验证超过 2,000 码点的句段拆分和跨章合成。
- 阶段 B 试用前仍需真实供应商与手机的端到端验证，覆盖长章连续播放、暂停恢复、换设备续听，以及供应商未配置时的界面反馈。

## A. 旧版工程基础

| 项 | 证据 |
| --- | --- |
| AGPL-3.0-only 许可证、NOTICE、第三方来源与 locked commit | `LICENSE`、`NOTICE.md`、`client/PROVENANCE.md` |
| 私有部署定位、禁止书源/受版权内容、CLA/DCO 约定 | `README.md`、`CONTRIBUTING.md`、`AGENTS.md` |
| 后台管理书籍与用户（原始需求 1、2） | `server/src/admin.ts`、`/api/admin/*`、`admin.moke.tsx` |
| 三种访问策略与统一 ACL | `server/src/acl.ts`、`server/test/acl.test.ts` |
| 净化音色目录、TTS 合成、用量与审计 | `server/src/tts/*`、`server/src/audit.ts` |
| 服务端人物分析 worker、按书缓存、多角色朗读 | `server/src/analysis/*`、`multiVoiceQueue.ts` |
| 客户端书列表/阅读（纯文本 + foliate 分页）/朗读/配音/管理 | `src/pages/*.moke.tsx` |
| 持久化会话、health、logout、备份、失败重试、Media Session | `auth.ts`、`retry.ts`、`mediaSession.ts`、`scripts/backup.mjs` |
| CI 与密钥/禁用内容扫描 | `.github/workflows/ci.yml`、`scripts/scan-hygiene.mjs` |
| 本地部署与运维说明 | `docs/deployment.md` |
| 私有漏洞与侵权投诉渠道 | `SECURITY.md`（GitHub 私有 advisory 默认可用） |
| 离线缓存与外部引擎清理的正式决策 | `docs/decisions.md` |
| Media Session 后台播放实机验收 | `client/tests/e2e/media-session.mjs` |
| 本地容器与 TLS 反向代理示例（不部署） | `Dockerfile.server`、`client/Dockerfile.static`、`docker-compose.yml`、`deploy/nginx.example.conf` |
| CI 四个 job（含 Playwright e2e） | `.github/workflows/ci.yml` |
| 测试环境部署（`read.example.org`，遵循 self-hosted 架构） | `deploy/private-bookshelf/`、`docs/deployment.md` §5a |

当前验收基线：server 45 项、boundary 15 项、contract 19 项、vitest 192 项、
**5 条 Playwright e2e**、`pnpm typecheck`、`pnpm build`（6 页静态导出）、
`scan-hygiene`（1968+ 个文本文件）、`docker compose config` 通过。

## B. 必须由维护者 / 外部提供（agent 无法代办）

1. **真实 TTS 供应商凭据**
   - `PBS_TTS_PROVIDER=azure` 时，需在部署机的 `.env`（gitignored）中设置
     `PBS_AZURE_SPEECH_KEY` 与 `PBS_AZURE_SPEECH_REGION`。
   - 默认值 `mock` 只返回可解码 WAV 正弦波，用于协议/ACL 验证，不是语音服务。
   - 验证步骤：用普通读者登录，从书架打开书，在原 Reader 朗读当前句。
     听清原句并核对供应商和用量；检查响应体与响应头只包含公开字段和音频。
   - 凭据**绝不**写入 `.env.example`、CI、Dockerfile、compose 或任何提交物。
2. **专用安全/投诉邮箱（可选但推荐）**
   - 当前 `SECURITY.md` 以 GitHub 私有 advisory 为默认渠道，已可接收报告。
   - 若需要专用邮箱：在此文件与 `SECURITY.md` 记录长期可达地址，
     并确保有值班人。不要使用占位符或过期地址。
3. **律师复核**（非工程任务）
   - `README.md` 的定位表述（自有/已授权书籍、非公开书籍站）；
   - `NOTICE.md` 的第三方版权与许可证声明，尤其 `js-mdict` 为 AGPL-3.0-only、
     TTS core / `yy4382/read-aloud` 的 ISC 版权持有人待确认；
   - `CONTRIBUTING.md` 的 CLA/DCO 与禁止提交内容；
   - `SECURITY.md` 的侵权投诉流程；
   - 默认配置（PoC 管理员口令、CORS 白名单、AGPL §13 `source_url`）。
4. **真实部署**（本仓不做，也不触碰任何线上服务）
   - 更换默认管理员口令、配置 TLS 反向代理、设置 `PBS_CORS_ORIGINS` 为
     实际 origin、设置 `PBS_SOURCE_URL` 指向修改版源码、启用备份定时任务。
5. **正式镜像（可选）**
   - 可使用官方 Node 镜像挂载本地源码。
   - 本仓的 `Dockerfile.server` / `client/Dockerfile.static` 与
     `docker-compose.yml` 仍可用于正式部署；`docker compose config`
     已通过，但开发机 Docker daemon 未运行，镜像构建尚未验证。
   - 部署脚本与架构说明见 `deploy/private-bookshelf/` 与
     `docs/deployment.md` §5a。

## C. 发布前命令

```bash
cd server && node --test test/*.test.ts
node scripts/scan-hygiene.mjs
node --test client/tests/boundary.test.mjs
cd client && corepack pnpm typecheck
cd client && corepack pnpm test:contract
cd client && corepack pnpm --filter @readest/readest-app exec vitest run
cd client && corepack pnpm build
# 手工端到端（需先按 docs/deployment.md 启动两个本地进程）
node client/tests/e2e/own-protocol.mjs
node client/tests/e2e/foliate-render.mjs
node client/tests/e2e/analysis-cast.mjs
node client/tests/e2e/admin-crud.mjs
node client/tests/e2e/media-session.mjs
```

## D. 已决策不做 / 延后（附理由，见 `docs/decisions.md`）

- 离线缓存：可见书集合与 ACL 必须服务端权威，缓存正文会导致「撤权后
  本地仍可读」。不做，除非设计出每次读取前的服务端校验。
- 物理删除 OPDS / 云同步 / Edge 文件：`services/sync` 被 78 个文件引用，
  删除会大面积断 import；已通过禁用设置 tab + boundary 断言封住入口。
- upstream `TTSController` 完整播放链（词级高亮 / A-B 复读 / 媒体时钟）：
  依赖完整 `FoliateView` / `readerStore` / `AppService` 链；自有协议路径
  已覆盖朗读需求，默认关闭的注入接口保留供将来接入。
- Tauri 多平台打包：Web-PWA 首发；开发机未装 Rust 1.88+，需维护者另行验证。
- Legado 上游书源：开源版主仓零引用，默认关闭，仅私有独立模块可选。
