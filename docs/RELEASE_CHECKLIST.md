# 发布清单

发布前逐项执行。工程验证和部署人工项分开记录。

## A. 工程验证

- [ ] `node scripts/scan-hygiene.mjs`
- [ ] `cd server && npm ci --ignore-scripts && npm run typecheck && node --test test/*.test.ts`。严格检查覆盖 `server/src/**/*.ts`，包括独立加载的 worker。保留仓库内的 `server/vendor` 和 `client/vendor/foliate-js/mobi.js` 供模块解析。
- [ ] `cd client && corepack pnpm install --frozen-lockfile && corepack pnpm setup:vendors`
- [ ] `cd client && corepack pnpm typecheck`
- [ ] `cd client && corepack pnpm test:contract`
- [ ] `node --test client/tests/boundary.test.mjs`
- [ ] `cd client && corepack pnpm --filter @readest/readest-app exec vitest run`
- [ ] `cd client && corepack pnpm build`，确认静态导出包含 `/readest/`、`reader.html`、`admin.html`
- [ ] 静态导出后运行 `node client/tests/e2e/authentication.mjs`。使用隔离内存库和 Chromium 虚拟认证器，覆盖管理员过渡、邀请开户、用户名与无密码登录。
- [ ] 运行 `node scripts/verify-plugin-portability.mjs --build` 验证空目录和独立插件构建。静态站启动后运行 `node client/tests/e2e/plugins.mjs`，按目录发现插件自己的浏览器验收。
- [ ] 启动本地 API 和静态站后运行 `node client/tests/e2e/mobile-listening.mjs`
- [ ] 在已部署的测试站运行 `node client/tests/e2e/reader-host.mjs`，检查登录、书籍授权、Reader 打开、书签、进度和 Source 链接
- [ ] 在已部署的测试站运行 `node client/tests/e2e/shelf-details.mjs`、`reader-state.mjs`、`admin-crud.mjs`、`admin-audit.mjs`、`reading-plan.mjs`、`admin-chapter-workspace.mjs`、`epub-import.mjs`、`ai-analysis.mjs`、`tts-managed.mjs`、`book-cast.mjs`、`playback-prefetch.mjs`、`continuous-listening.mjs`、`continuous-cast.mjs`、`mobile-listening.mjs`、`playback-quality.mjs`、`virtual-chapter.mjs`、`progressive-chapter.mjs`、`tts-native-stream.mjs` 和 `provider-config.mjs`
- [ ] 验证 `docker compose config`。镜像构建在有 Docker daemon 的机器执行，CI 不构建镜像也不部署。

CI 只执行本地 server 测试、`client` 的 `build:reader`、静态类型检查、合约和边界检查、单元测试、Playwright 浏览器测试（Chromium 和 WebKit）与卫生扫描。CI 不接触真实站点、书源、供应商凭据、模型或媒体。

## B. 维护者提供的配置和验收

- [ ] 首次部署新认证结构前按[认证部署说明](deployment.md#认证方式与首次发布)备份和演练恢复，核对唯一管理员 ID、权限、进度和业务数据。未准备好目标结构时停止发布。
- [ ] 在授权测试站点核对 HTTPS、回调地址和日志脱敏，实测标准 OIDC、iPhone Safari、Mac Touch ID 和 Bitwarden。保留可用管理员入口直至目标方式验证成功。

1. 在部署机配置真实 AI/TTS 账号、音色目录和凭据引用。真实 TTS 供应商凭据只存在站点环境或受限文件，禁止写入 `.env.example`、CI、Dockerfile、Compose 和 Git。用普通读者验证章节分析、角色配音、共享录音、即时朗读、供应商路由和用量，确认响应不暴露凭据、地址、模型路径或原始音色标识。
2. 更换管理员密码，设置持久 `PBS_DB_PATH`、精确 `PBS_CORS_ORIGINS`、`PBS_SOURCE_URL` 和 TLS 反向代理。容器仅绑定回环地址，API 不能直接暴露公网。
3. 按 `server/scripts/backup.mjs` 建立定时备份，隔离保存数据库、原件、阅读文件、共享音频和清单。验证一次恢复、普通读者登录、ACL、分析结果、配音和阅读位置。
4. 使用 `mobile-listening.mjs` 在实际手机浏览器检查锁屏、蓝牙、系统媒体控件、暂停恢复、跨章、切换应用和音频中断。记录设备、系统、浏览器、媒体时长、章尾停顿和恢复结果。
5. 公开前由维护者和律师复核 README、NOTICE、CONTRIBUTING、SECURITY、默认配置和内容边界，确认 TTS core / `yy4382/read-aloud` 的 ISC 版权行，并提供长期可达的漏洞与版权投诉渠道。

## C. 不在发布范围

当前版本不提供离线正文或受限音频缓存、书源订阅、第三方阅读器配置、Tauri 安装包或客户端 AI 分析。上游 Reader 中未参与私有宿主的模块由固定 fork 保留，私有入口不向用户暴露。 [工程决策](decisions.md) · [部署说明](deployment.md)
