# NOTICE — 私有书架 / Private Bookshelf

本仓整体采用 **AGPL-3.0-only**（全文见 `LICENSE`）。本文件记录第三方代码来源、
许可证与版权声明；`README.md`、`CONTRIBUTING.md` 说明项目边界。

本仓吸收并调整了 [youngwawapro 的同项目分支](https://github.com/youngwawapro/private-bookshelf) 中的贡献。© youngwawapro，AGPL-3.0-only。听书与音频任务对应 `1ade90a`、`401a775`、`3ab2508`、`90ae16a`，登录与会话部分参考或改编自 `91be83e`、`d8af3ea`、`4e94a20`。

状态更新（2026-11-26）：**已集成少量自有服务端 PoC 代码、移植了 TTS core
的少量功能性片段，并把 Reader-only fork 按固定 commit vendored 到 `client/`**。
完整复制范围、locked submodule commit 与偏差清单见 `client/PROVENANCE.md`。以下逐项记录。

---

### 服务端文档转换依赖

通过 npm 安装，版本和传递依赖锁定于 `server/package-lock.json`。发行时随依赖保留各包许可文件。

| 来源 | 版本 | 许可 | 版权 |
| --- | --- | --- | --- |
| [jsdom](https://github.com/jsdom/jsdom) | 31.3.0 | MIT | Elijah Insua and jsdom contributors |
| [marked](https://github.com/markedjs/marked) | 18.4.2 | MIT | Christopher Jeffrey and Marked contributors |
| [pdfjs-dist](https://github.com/mozilla/pdf.js) | 6.5.438 | Apache-2.0 | Mozilla Foundation and PDF.js contributors |
| [@napi-rs/canvas](https://github.com/Brooooooklyn/canvas) | 1.2.1 | MIT | 2020 lynweklm@gmail.com and contributors |

Kindle 转换复用下列已锁定的 foliate-js `mobi.js` 及其原始许可。

## 1. 客户端底座（已 vendored 到 `client/`）

- **Readest / readest-reader**
  - 来源：`https://github.com/hehetoshang/readest-reader`（Reader-only 可嵌入裁剪版，
    源自 Readest）
  - **固定 upstream commit**：`ab068bd8afcaadd757a2ca4f724113a4b1067ba2`
    （2026-11-25 复核 `refs/heads/main` = `HEAD`）
  - 许可：**AGPL-3.0-only**（已核对仓库 `LICENSE` 与 `package.json: "license"`）
  - 版权：Bilingify LLC 与 Readest contributors
  - 上游 README 记录的迁移基线：Readest
    `b2b5d2f16ae5c76f8b71fec55ba1eef9713cf195`，
    Reader follow-up `cf41c5ae5682ac6a85dcd3fb77eb7911ce8ab300`。
  - 保留要求（已完成）：`client/LICENSE`、`client/THIRD_PARTY_NOTICES.md`、
    三个 vendor 的 `LICENSE` 全文均已复制；pinned / locked commit 写入
    `client/PROVENANCE.md`；版权头未移除；不宣称对上游代码拥有版权。
    后续更新仍按「Updating from Readest」的 path-limited diff 流程。
  - 三个 vendor 以**普通目录**复制（非 gitlink），`client/.gitmodules`
    已改为说明性文本；不得在 `client/` 内运行 `git submodule`。
  - 上游 `edgeTTS.ts` 的硬编码 Edge 演示 token 已置空（红线），
    Edge provider 属 P2 Step 2 待禁用项；详见 `client/PROVENANCE.md`。
  - `docs/MOKE_CONTRACT.md` 的安全边界也需保留：launch URL 不携带凭据、
    只接受同源来源、Range/ETag 强校验。替换宿主契约时不得放宽。

### Pinned submodules 许可证复核（2026-11-25，读取其 LICENSE 首部）

| Submodule | 来源 | 许可证 | 版权 |
| --- | --- | --- | --- |
| `vendor/foliate-js` | `hehetoshang/foliate-js` @ `49eb512ced79` | **MIT** | Copyright (c) 2022 John Factotum |
| `vendor/simplecc-wasm` | `readest/simplecc-wasm` @ `5e5b56f5b823` | **MIT** | Copyright (c) 2021 fengkx |
| `vendor/js-mdict` | `readest/js-mdict` @ `d01bf62af872` | **AGPL-3.0-only** | 见其 LICENSE |

> 注意 `js-mdict` 是 AGPL，不是 MIT。以上按 `.gitmodules` 的 locked commit
> 逐个读取 LICENSE 全文核对（2026-11-26）；全文已随 vendor 目录复制。
> `js-mdict/tests/data/` 的词典测试数据（约 14MB）按红线被 `.gitignore`
> 排除，不入库。

### 其它由上游携带 / 计划引入的组件

以下许可证可在 AGPL-3.0 作品中并存，但各自版权与许可声明必须保留：

| 组件 | 许可证 | 用途 |
| --- | --- | --- |
| `foliate-js`（John Factotum） | MIT | EPUB/MOBI/FB2/CBZ 解析、分页、SSML/mark/切词 |
| `simplecc-wasm` | MIT | 简繁转换 |
| `js-mdict` | AGPL-3.0-only | 词典 |
| PDF.js | Apache-2.0 / Mozilla notices | PDF |
| `zip.js` | BSD-3-Clause | 压缩包 |
| `fflate` | MIT | 压缩 |
| React / Next.js / Tauri | MIT | 运行时与壳 |
| `daisyUI`、`marked` | MIT | UI / Markdown |
| [`@headlessui/react` 2.2.10](https://github.com/tailwindlabs/headlessui/tree/d13526d02a2de92c4ad7b62c15cd980636543fe2) | MIT，Copyright (c) 2020 Tailwind Labs | 管理后台可搜索的模型下拉 |

---

## 2. TTS 能力模块（已移植少量片段）

- **TTS core**：自有语音内核，`source/package.json` 标注 **ISC**，未附独立许可证文件。
- **yy4382/read-aloud**：语音内核的上游基础，同样仅 `package.json` 标注 ISC、
  无 LICENSE 文件。

### 本轮实际移植内容（功能性复用，非整目录复制）

| 本仓文件 | 上游对应 | 处理方式 |
| --- | --- | --- |
| `server/src/tts/formats.ts` | `source/src/lib/tts/synthesis.ts` 的 `FORMAT_CONTENT_TYPE` | 保留格式→content-type 映射，裁剪为 PoC 支持的格式 |
| `server/src/tts/ssml.ts` | `source/src/lib/tts/buildSsml.ts` | 按 `speak/voice/prosody` 功能形状重写，去掉 `xastscript` 依赖，改为内部 XML 转义 |
| `server/src/tts/provider.ts` | `synthesis.ts`（Azure WS 客户端）/ `qwen.node.mjs`（本地推理） | 仅保留供应商分派与「凭据只在服务端」语义；Azure 改用官方 REST 端点重写 |
| `server/src/tts/usage.ts` | `source/src/lib/tts/usage.ts`、`admin/reports.py` | 按月 / 用户 / 供应商计数的思路重写为 `node:sqlite` |
| `server/src/tts/catalog.ts` | `source/src/api/voices.ts` | 重写为**净化后**的公开目录；补 `gender`、`enabled`，删除 `region` / `azure_budget` / `defaultVoice` 等内部字段 |
| `server/src/db.ts` 音色种子 | `source/src/lib/tts/azureVoices.ts`、`qwen.node.mjs` 的 `listVoices()` | 参考音色清单补 `gender` 元数据；内部 `provider_voice_id` 永不返回客户端 |

### 明确未移植 / 必须删除的部分（保留清单供后续核查）

- `source/public/import/` 整目录、`/import/`、`/ra` 路由、首页「导入阅读器」按钮、
  admin「导出」视图；
- 阅读器 JSON 配置生成（Legado / 爱阅记 / 源阅读）及其模板字段；
- `source/src/lib/tts/tokens.ts`、`urlHeader.ts`、`instance.ts`、
  `admin/tokens.py`、`admin/apply-tokens.py`、`admin/tts-admin-api.py` 中的
  「阅读器 Token 分发」语义；`api/synthesis.ts` 的**查询串 `token` 参数**；
  Edge 演示接口 / Cloudflare 按钮 / `tts.example.org` 文档；
- `admin/__pycache__/`、`*.pyc`、编译产物、`tokens.json`、`usage.jsonl`、
  `tts.env`、模型权重与示例音频。

本仓**没有**复制上述任何文件，也没有引入 语音内核的 npm 依赖
（PoC 使用 Node 标准库）。真实供应商凭据仅从服务端环境变量读取，
`/api/*` 响应中不含 endpoint、密钥、Token、内部模型路径或原始供应商音色名。

### ISC 许可全文

> 上游 TTS core 与 `yy4382/read-aloud` 仅以 `package.json` 标注 ISC、无 LICENSE
> 文件，且未记录明确版权持有人。以下按 ISC 标准文本补齐，**不虚构版权归属**；
> 正式发布前应由维护者确认原始作者并补上版权行。

```
ISC License

Copyright (c) <year> <copyright holder>

Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted, provided that the above
copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF
OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.
```

---

## 服务端 EPUB XML 解析

`server/vendor/xmldom/` 使用 [`@xmldom/xmldom` 0.9.12](https://github.com/xmldom/xmldom/tree/0af8cf829d8a92bbac612903422c6947f5458f06) 的 npm 发布包中的运行时代码、类型和许可。上游为 MIT，版权归 Christopher J. Brody 及贡献者（2019 至今）和 @jindw 及贡献者（2012–2017）。许可原文位于 `server/vendor/xmldom/LICENSE`。私有书架调用该库解析 EPUB 的 XML，阅读产物由私有书架重新生成。本项目仍为 AGPL-3.0-only。

## 3. 明确不纳入开源版的内容

- Legado / 阅读 书源规则、订阅地址、书源市场、默认网络小说源、示例书；
- 受版权保护的图书、封面、字体、音频；
- 爱阅记 / 阅读 / 源阅读等第三方阅读器的配置生成与 Token 分发；
- 任何真实用户数据、密钥、凭据、构建产物、编译缓存、数据库与运行态数据。

`.gitignore` 与 `CONTRIBUTING.md` 给出了完整排除清单；误提交密钥按
`SECURITY.md` 处理。

---

## 4. AGPL §13 源码入口

- 本仓即默认 Corresponding Source；`GET /api/capabilities` 返回 `source_url`，
  客户端设置页应展示 "Source" 链接（`README.md`、`SECURITY.md`）。
- 部署者若修改服务端，须向其所有远程交互用户提供修改版源码，并在
  `PBS_SOURCE_URL` / `source_url` 中如实指向。

---

## 5. 待办

- [x] 固定 readest-reader upstream commit 并写入本文件
- [x] 复核三个 pinned submodule 的许可证（P2 复制时仍需按 locked commit 再核对）
- [x] 补齐 ISC 全文与衍生关系说明（版权持有人待维护者确认后补全）
- [x] 明确 CONTRIBUTING 中的 CLA/DCO 与禁止提交内容
- [x] 提供 AGPL §13 的源码获取入口说明
- [x] P2 Step 1：复制并核对 `THIRD_PARTY_NOTICES.md`、各 vendor LICENSE 全文
      与 locked submodule commit（见 `client/PROVENANCE.md`）
- [x] P2 Step 2：禁用 Integrations / AI / TTS 外部入口，新增登录 / 书列表 /
      音色筛选 / 章节朗读页面与 AGPL  Source 链接，跑通完整 Web 构建与
      Playwright 浏览器端到端验收（见 `client/PROVENANCE.md`、`README.md`）
- [x] P2 Step 3a：新增 `contract/private-bookshelf.v1.json` 自有协议契约，
      并通过 `ChapterFoliateView.tsx` 把服务端章节文本转成内存 EPUB 后由
      vendored `<foliate-view>` 分页渲染；`tests/e2e/foliate-render.mjs` 验证
      正文可见（见 `client/PROVENANCE.md`）
- [x] P2 Step 3b：`PrivateBookshelfTTSClient` 升级为完整 `TTSClient`
      （真实播放 / 预取 / 暂停停止 / 服务端音色目录 / 请求带 `book_id`），
      经 `registerTTSClient.ts` 默认关闭的工厂注入 `TTSController`；
      8 项新单测 + 全量 vitest 182 项通过（见 `client/PROVENANCE.md`）
- [x] P3 人物配音：服务端 `rules-1` 规则分析器 + `AnalysisWorker`
      （按书缓存 / 状态机 / retry / ACL）+ cast 页 + 多角色队列；
      无客户端提示词、模型或分析 SDK（见 `client/PROVENANCE.md`）
- [x] P4 第一轮：metadata-only 审计日志、用量汇总、SQLite 备份脚本、
      幂等 GET 有界重试（朗读永不重试）、Media Session 后台播放、
      `docs/deployment.md` 部署与运维说明
- [x] P4 第二轮：SQLite 持久化会话（只存 token 哈希、refresh 单次轮换 +
      重放撤销整族、重启不掉登录）、`GET /api/health`、`POST /api/auth/logout`、
      `.github/workflows/ci.yml` 与 `scripts/scan-hygiene.mjs`
- [x] 后台管理 CRUD（原始需求 1 / 2）：`/api/admin/{books,users}`
      仅管理员写接口、`content_hash` 失效分析缓存、软删除级联清理、
      孩子账号不得为 admin；`admin.moke.tsx` 管理页（见 `client/PROVENANCE.md`）
- [x] 收尾轮：Media Session 实机验收、CI `e2e` job（5 条脚本）、
      本地容器与 TLS 反向代理示例（`docker compose config` 通过）、
      `SECURITY.md` 去掉占位邮箱、
      `docs/RELEASE_CHECKLIST.md` 与 `docs/decisions.md`（D1–D6）
- [ ] 人工项（见 `docs/RELEASE_CHECKLIST.md` §B）：提供真实 TTS 凭据、
      可选专用联系邮箱、律师复核 README/NOTICE/默认配置、
      在有 Docker daemon 的机器上构建镜像并真实部署
- [ ] 公开前：由维护者确认 TTS core / read-aloud 的版权持有人并补版权行

> 「离线缓存」「物理删除 upstream 外部入口」「完整播放链迁移」「Tauri
> 多平台打包」均为**已关闭的正式决策**，理由与重新打开条件见
> `docs/decisions.md`，不再列为待办。
