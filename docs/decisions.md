# 工程决策记录（已关闭的开放项）

本文件把此前多轮列在「待办 / 可选收尾」里、但经核查后**决定不做或延后**
的事项固化为决策，附量化依据与重新打开的条件。进行中的阶段状态见
`docs/design.md` §9，发布前人工项见 `docs/RELEASE_CHECKLIST.md`。

## D1 · 不做离线书籍缓存（决策：不做）

**决定**：首版及可预见的后续版本不缓存书籍正文到客户端。

**依据**：

- 需求要求「可见书集合始终以服务端为准」；管理员停用一本书、把某用户
  从 `allowlist` 移除、下调 `age_limit` 后，若本地仍缓存正文，就出现
  「撤权后本地仍可读」的权限缺口。
- 统一 ACL（`visibleBooks` / `canRead`）目前在服务端对列表、详情、章节、
  封面、分析、朗读全部生效；客户端缓存会引入第二套权限判断，
  与 `AGENTS.md` 的红线冲突。
- 现有客户端重试策略只对幂等 GET 生效，缓存会让「429/5xx 时读到旧正文」
  的行为难以审计。

**重新打开的条件**：设计出每次读取前的服务端授权校验（例如短期
签名的章节读取票据）+ 明确的失效/撤销协议，并且有测试覆盖
「管理员撤权 → 已缓存设备立刻不可读」。在此之前，契约
`operations.offlineCache` 保持 `false`。

## D2 · 不物理删除 upstream 外部入口（决策：禁用而非删除）

**决定**：保留 vendored upstream 源码中的 OPDS / 云同步 / Edge 等文件，
但通过禁用设置 tab、边界断言和「默认关闭的注入」封住所有可达入口。

**依据（2026-11-26 核查 pinned commit）**：

| 目标 | 引用文件数 | 说明 |
| --- | --- | --- |
| `services/sync` | **78** | 云同步被设置、Provider、store 大面积 import |
| `app/opds` | 10 | 目录浏览组件链 |
| `integrations` | 5 | 设置面板集成页 |
| `mokeBridge` | 8 | 进度回传与 Reader 事件 |

物理删除会让 `pnpm typecheck` / `vitest` / `next build` 立即大面积失败；
修改这些文件又会偏离 "upstream 文件尽量原样保留、变更可枚举" 的
fork 维护策略（`client/PROVENANCE.md` 的 path-limited diff 流程）。

**已采取的封禁**：`SettingsDialog.tsx` 将 `Integrations` / `AI` / `TTS`
三个 tab 设为 `disabled`（边界测试断言）；`edgeTTS.ts` 的硬编码演示 token
置空；自有协议层没有任何 OPDS / 书源 / 第三方 TTS 配置入口；
boundary 与 `scan-hygiene.mjs` 做回归检查。自有页面不设置
`__MOKE_EMBEDDED`，因此 `mokeBridge` 的 Tauri 事件桥在浏览器路径不会触发。

**重新打开的条件**：upstream 升级到已移除这些模块的版本，或维护者愿意
承担一次大规模 import 清理并同步更新 `THIRD_PARTY_NOTICES.md` /
`PROVENANCE.md` / 340 行 Moke 测试。

## D3 · 原 Reader 播放控制分阶段接入

**决定**：私有书架宿主显式让原 Reader 的 `TTSController` 使用 `PrivateBookshelfTTSClient`。重构阶段 A/B 验收当前句、会话内续播与跨章，先串行合成。词级高亮、A-B 复读、精确媒体时钟和预取按实测另排。详见 [重构方案](refactor-plan.md)。

**依据**：`TTSController.ts` 1910 行，依赖完整 `FoliateView` /
`readerStore` / `AppService` 链，且 `getVoices()` / `setVoice()` 硬编码三组
外部 client。完整替换需要大改该文件与 `useTTSControl.ts` 启动链，
并可能破坏 340 行 `mokeBridge-progress.test.ts` 等既有测试。

**边界**：`registerTTSClient.ts` 的工厂由私有宿主显式启用。私有模式只使用本系统音色，书内合成必须携带宿主映射出来的完整 `book_id`。如果私有语音不可用，阅读页显示失败并结束本次朗读。独立上游宿主仍使用自己的引擎选择。

**跨页收听**　同一标签页内返回书架、进入设置或管理页、打开另一书阅读时，原书继续朗读。阅读另一本书时，只有主动要求朗读新书才显示切换确认。确认后保存两本书的位置并替换原会话。用户主动停止、睡眠定时结束、播放完成或授权失效时清理会话。浏览器重载、系统回收和关闭标签页仍需重新打开并主动播放。

**验收**　从书架进入原 Reader，验证当前句、跨页和跨章、两本书的身份映射、确认切换和真实中文语音。供应商凭据由维护者配置，`mock` 用于本地验证请求与播放链。

## D4 · 首发 Web-PWA，不做 Tauri 多平台打包（决策：延后）

**依据**：Web 静态导出（`output: 'export'`）不需要 Rust；开发机
Rust/cargo 未安装，upstream Tauri crate 要求 Rust 1.88+ 与 pnpm 11.1.1。
桌面/移动壳不影响服务端协议与 ACL，可在有构建机时单独验证。

## D5 · Legado 上游书源不进开源主仓（决策：不做）

沿用 `HANDOFF.md` §8 红线：主仓、CI、README 零引用；如实现只能放独立
私有模块且默认关闭，并单独评估 GPL-3.0 与 AGPL 的组合边界。

## D6 · 真实 TTS 凭据与律师复核（决策：人工项，非工程任务）

见 `docs/RELEASE_CHECKLIST.md` §B：凭据只从部署机 `.env` 读取，
PoC 默认 `mock`；`NOTICE.md` 的 ISC 版权持有人与 README 的定位表述
需维护者/律师确认。工程侧已保证响应不泄漏任何凭据。
