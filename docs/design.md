# 私有书架：设计文档（草案）

日期：2026-11-26（收尾轮：决策/发布清单/容器与 CI e2e 后更新）
状态：部署与验收步骤见 `deployment.md` 与 `RELEASE_CHECKLIST.md`。
工作区：`private-bookshelf`

## 管理后台 V5

[实施方案与验收清单](admin-ui-remediation.md)覆盖四个一级入口、章节三标签、角色换声及已有录音处理。[交互原型](admin-prototype-v5/README.md)只用于设计验证。

## 多人听书的对白表达与配音规划

[对白表达、自动配音与人物形态](tts-dialogue-expression.md)汇总六方评审、供应商能力和首轮人工试听。第一阶段已把对白表达接入章节分析、朗读计划、分角色合成和库存差异。人工修正与同句试听见[朗读计划使用说明](tts-reading-plan-operations.md)。后续再改进音色组匹配、新增人物配音及同章不同形态。

## 音频库存与按需生产

按需调度见[按需人物分析、音频库存与章节重建](tts-analysis-inventory.md)。新书预生成首章音频，分析目标提前数章，建议初值为前 4 章。实际收听后按位置补充两层库存。本地实现支持已分析章节按单章或范围修正人物归属和差量重录，部署前需核对旧任务来源。

[库存设计](tts-audio-inventory.md)以首声和连续收听为首要目标，采用新书首章、按需补货和独立即时通道，取消自动全书预生成。[审查清单](tts-synthesis-review.md)记录现有实现的风险、复现证据和整改验收条件。运行方式见[部署说明](deployment.md)。

## 播放体验监测

[播放体验监测与管理后台报表](playback-quality.md)定义独立后台分析服务、体验总览、实时播放、收听记录和卡顿分析。首版趋势图放在总览，报表只读，不干预播放、库存或合成。

## P5 连续播放实验

[连续音频实施方案](continuous-audio-playback-plan.md)记录了当前适用范围和发布条件。已生成的多人配音可在本地选择虚拟章节，服务器按固定清单和采样索引读取原音频，阅读器使用带 Bearer 的有界请求与单个音频元素。开发测试站直接启用，整章交给同一媒体元素，按条件预取下一章。同源阅读器由无缓存的 Service Worker 向媒体请求附加授权头，浏览器可边下载边播。无法转发时使用有界的整章 Blob。同章内的分角色片段及单音色朗读计划按缓冲时长提前准备多段。iOS 优先使用原生媒体元素播放合并后的 WAV，其他浏览器使用 Web Audio 排程，必要时降级为逐段播放。手机锁屏与外部应用接管仍需实测。

## 1. 目标与范围

自建「私有化书架」：书籍在自己服务器上管理，客户端只连自己的后端，客户端阅读与听书体验以开源项目为底座，语音合成能力由系统内建管理。

### 1.1 已确认需求

1. 后台管理书籍：书名、作者、简介、章节名称定义、适龄设置等元数据。
2. 后台管理可访问用户；每个用户单独配置可读书籍范围：`不限 / 按年龄 / 指定书`。
3. TTS 管理集成到本系统后台；不再以独立外部服务或反向代理形式存在。
4. 客户端可配置后台地址（便于私有化部署），**只实现本系统的后台协议**。
5. 客户端提供书籍列表、阅读、听书、听书设置；可分析书中人物并给每个人物配置不同声音。
6. 客户端不开放自定义 TTS 服务功能；声音列表直接从后端接口获取，可按语言、性别等筛选。
7. 人物分析是后台全局任务：客户端只有调用/查询接口，不含分析实现；同一本书分析一次后，其他有权访问该书的用户直接复用结果。
8. 可选支持从 Legado 书源拉取书籍，属于后端的**上游书源适配**，不属于客户端协议。
9. 项目计划开源；若上游书源适配带来版权风险，开源版不集成该能力。
10. 不提供「导入到爱阅记 / 阅读 / 源阅读等第三方阅读器」的能力，不保留为外部阅读器分发 TTS Token 的兼容层。
11. 阅读/听书体验复用 AGPL 开源实现，不追求全部原生开发，以缩短开发时间。

### 1.2 非目标

- 不提供公开书城、书源市场、书源订阅地址、默认网络小说源。
- 不向用户提供任意第三方 TTS endpoint、Token、供应商凭据配置界面。
- 不兼容第三方阅读器的配置格式或鉴权协议。
- 不做通用 Calibre / OPDS / WebDAV 服务端（可作为后续可选插件，但不进入首版）。
- 不内置受版权保护的图书、封面、字体、示例音频、模型权重。

## 2. 决策记录

| 议题 | 决策 | 依据 |
|---|---|---|
| 客户端底座 | fork / 裁剪 `hehetoshang/readest-reader` 路线，AGPL-3.0-only | 保留成熟阅读器、逐句朗读、高亮、预取、词级切分等体验；避免从零开发 |
| 许可证 | 整套作品 AGPL-3.0-only | readest 及其 Reader-only 裁剪版均为 AGPL-3.0；接受不能日后闭源/改 MIT |
| 商业化 | 不把「以后闭源商业化」作为当前设计约束 | 私有化书架品类盈利概率低；AGPL 允许捐赠、订阅、支持与双授权，只是不能闭源 |
| TTS | 把 `TTS core` 的合成内核/供应商管理/音色目录/用量统计**集成进本系统** | 系统自身提供语音接入能力管理，不是外部代理，也不是阅读器兼容层 |
| 后端 | 自有薄服务：Books / Users / Analysis / TTS 能力管理 | 需求核心只有图书管理与用户管理；复杂阅读能力留在客户端 |
| 后端技术栈 | **Node/TypeScript + `node:sqlite`**，零外部依赖（PoC） | 与客户端及 TTS core 内核同栈；Node ≥ 22.9 原生 TS 类型剥离 / `node:test` |
| 首发平台 | **Web-PWA** | 绕开 Tauri/Rust 构建链（开发机未装 Rust）；桌面/移动后续再包壳 |
| 人物分析器 | P3 落地；现有服务端 `Analyzer` 接口 + `analyzer_version` 缓存键 + `RulesAnalyzer` 占位 | 分析必须只在服务端；基线规则版，LLM 作为可插拔实现 |
| upstream 固定 | `hehetoshang/readest-reader` @ `ab068bd8afcaadd757a2ca4f724113a4b1067ba2` | 2026-11-25 复核 main HEAD；详见 `NOTICE.md` |
| 上游书源 | 开源版默认不含；如实现，放独立私有可插拔模块 | 规避 gedoor/legado 清空仓库及 Talebook README 所述公开书籍站风险 |
| 工作区 | 独立仓库 | 本地配置与源码分开管理 |

### 2.1 为什么选 Reader-only 裁剪版

`hehetoshang/readest-reader` 是从 Readest `b2b5d2f16ae5c76f8b71fec55ba1eef9713cf195`
与后续 `cf41c5ae5682ac6a85dcd3fb77eb7911ce8ab300` 提取的「Reader-only、可嵌入边界」：

- 保留：`/readest/reader` 页面、EPUB/PDF/MOBI/AZW/FB2/CBZ/TXT/Markdown 渲染、注解、导航、字典、字体、主题、TTS、翻译与可选 AI 面板、`foliate-js`、Tauri `readestlib`。
- 已排除：Readest 书库/账号页、服务端 API、计费、独立发布打包、浏览器/Calibre/KOReader 扩展。
- 已有宿主契约：`contract/moke-reader.v1.json` 与 `docs/MOKE_CONTRACT.md`，宿主传入书/进度上下文，阅读器通过事件回传生命周期/进度/错误。
- 许可证：AGPL-3.0-only；版权归 Bilingify LLC 与 Readest contributors；带 `THIRD_PARTY_NOTICES.md`。

这比 fork 完整 readest 更贴「后端自己写、客户端只负责阅读体验」的分工。

> 核查口径：以上为 2026-11-25 对其 `main` 分支 README / LICENSE / 仓库元数据的事实记录。实现前需固定 upstream commit、重新核对许可证与依赖清单，并把结果写入 `NOTICE`。

## 3. 总体架构

```
┌──────────────────────────── 客户端（AGPL-3.0） ────────────────────────────┐
│ 配置：base_url（+ 登录凭据）                                                │
│ 书列表 / 阅读器（Reader-only fork） / 听书控制 / 人物→音色设置              │
│ 不含：书源配置、云同步、第三方 TTS 配置、自定义 endpoint/Token 输入        │
└──────────────────────────────┬──────────────────────────────────────────┘
                               │ 自有 HTTPS 协议（仅本系统）
┌──────────────────────────────▼──────────────────────────────────────────┐
│ 后端：Private Bookshelf Server                                            │
│                                                                           │
│ Auth & Users      Books & Chapters      Analysis Worker      TTS 能力管理  │
│ 用户/策略/会话    元数据/章节/权限过滤   人物/对白/全局缓存    供应商/音色/用量│
│                                                                           │
│ 统一 ACL 层：所有书籍、章节、分析结果、合成请求都按当前用户授权            │
└──────────────────────────────┬──────────────────────────────────────────┘
                               │ 可选、私有、默认关闭
                    ┌──────────▼──────────┐
                    │ Legado 上游书源适配  │
                    │（独立模块，不进开源版）│
                    └─────────────────────┘
```

数据归属：书文件与元数据、用户、进度、人物分析结果、配音偏好、TTS 用量都在私有部署的服务器上；客户端可缓存，但权威在后端。

## 4. 后端模块

### 4.1 Books

字段（草案）：

```
books
  id, title, author, summary, cover_ref, language, tags[]
  age_min              -- 适龄下限；NULL 表示未标注
  chapter_rule         -- 章节名称定义/切分规则（正则、模板或已生成目录）
  source_type          -- local | imported | upstream（upstream 仅私有模块）
  content_hash         -- 用于分析结果缓存失效
  created_at, updated_at

chapters
  id, book_id, ordinal, title, content_ref, content_hash, word_count
```

章节名称定义属于后台元数据管理；服务端产出「章节列表 + 正文」，客户端不重复实现章节解析规则。书文件可存本地磁盘或对象存储，首版以文件系统为主。

> 已实现（`/api/admin/books`）：管理员可建书/改元数据与章节/停用；
> `content_hash` 覆盖元数据 + 章节文本，变更即失效人物分析缓存；
> 停用清理派生分析、配音与进度数据。管理页 `admin.moke.tsx`。

### 4.2 Users 与访问策略

```
users
  id, username, password_hash, display_name, role(admin|member), disabled
  policy: all | age | allowlist
  age_limit           -- policy=age 时生效
  allowed_book_ids[]  -- policy=allowlist 时生效
  created_at

sessions / refresh_tokens
```

三种策略：

| 策略 | 可见书籍 |
|---|---|
| `all` | 全部已启用书籍 |
| `age` | `age_min IS NOT NULL AND age_min <= user.age_limit`；未标注适龄的书默认不可见（可配置 `include_unknown`） |
| `allowlist` | 仅 `allowed_book_ids` 中的书 |

**ACL 必须统一**：书列表、详情、章节正文、封面、分析结果、人物列表、朗读请求、导出/下载都过同一函数 `visibleBooks(user)` / `canRead(user, book)`。不允许「目录页过滤了但章节接口没过滤」。

管理员绕过限制，但需记录审计；孩子账号不得拥有管理角色。

> 已实现（`/api/admin/users`）：管理员可建用户/改策略/停用/改口令；
> 三种策略由统一 ACL 执行；`role=admin` 强制 `policy=all`。
> 管理接口是独立管理视图，不改变任何读者接口的权限判断。

### 4.3 Analysis（后台任务）

```
analysis_jobs
  id, book_id, content_hash, status(queued|running|ready|failed)
  requested_by, started_at, finished_at, error, analyzer_version

book_characters
  book_id, character_id, display_name, aliases[], gender_hint, description

book_segments
  book_id, chapter_id, ordinal, start_offset, end_offset,
  character_id NULL, text_hash, is_dialogue
```

规则：

- 客户端只有 `ensure` / `status` / `get` 三类调用，不含任何 NLP/LLM 分析实现。
- `ensure` 幂等：按 `(book_id, content_hash, analyzer_version)` 查缓存；命中 `ready` 直接返回，不重复分析。
- 结果**按书全局共享**，但读取仍过 `canRead(user, book)`；「全局生效」不等于「全局可读」。
- 书籍内容变更（`content_hash` 变化）使旧结果失效，重新入队。
- `failed` 保留原因与重试入口；分析任务不阻塞阅读/朗读。
- 分析器可插拔（规则/LLM），但 Analyzer 接口只在服务端定义。

### 4.4 TTS 能力管理（集成 TTS core）

目标：系统内建「语音接入能力」——供应商配置、音色目录、合成、用量、审计，不再是 `https://tts.example.org` 那样的外部服务，也不再为第三方阅读器提供导入配置。

从现有 `TTS core` 可复用（ISC；开源前补齐 LICENSE/NOTICE）：

| 复用 | 来源 |
|---|---|
| 合成内核与格式映射 | `source/src/lib/tts/synthesis.ts`、`buildSsml.ts`、`azureVoices.ts`、`qwen.node.mjs` |
| 音色目录与格式清单 | `source/src/api/voices.ts`、`FORMAT_CONTENT_TYPE` |
| 用量统计/预算代理 | `source/src/lib/tts/usage.ts`、`admin/reports.py` |
| 供应商注册表/配置热应用 | `admin/adapters/registry.json`、`registry.py`、`apply-azure-config.py` |
| 重试/日志/WS 代理 | `retry.ts`、`logger.ts`、`isomorphic-ws/` |

必须删除或改造：

- `source/public/import/` 整个目录、`/import/`、`/ra` 路由、首页「导入阅读器」按钮、admin 控制台的「导出」视图。
- 阅读器 JSON 配置生成（Legado / 爱阅记 / 源阅读）、`JxdAdvCustomTTS` / `%@` / `@json:voiceName` / `voiceList` 等兼容代码与文档。
- `api/synthesis.ts` 的查询串 `token` 参数：改为服务端内部鉴权；TTS Token 永不下发客户端。
- `admin/tokens.py` 的「阅读器 Token 分发」语义 → 改为按用户配额、供应商凭据、审计。
- README 中 Edge 演示接口 / Cloudflare 部署按钮 / `tts.example.org` 相关内容。
- 编译产物 `admin/__pycache__/*.pyc`；加入 `.gitignore`。

音色目录需补字段（现有 `/api/voices` 有 `id/label/language/provider`，无性别）：

```
voice
  id, label, language, gender(male|female|neutral|unknown)
  provider, provider_voice_id, sample_rate, formats[], enabled
```

客户端只能看到 `enabled=true` 的目录项，可按 `language`、`gender`、`provider` 筛选；**不返回** endpoint、凭据、供应商密钥或内部模型路径。

供应商凭据（Azure key、本地 Qwen 地址等）只存服务端配置，用户在后台管理供应商能力；客户端不接触。

### 4.5 合规与仓库卫生（TTS 部分）

- 补 `LICENSE`（AGPL-3.0 全文已在工作区根目录）与 `NOTICE`，逐项列明：Readest / readest-reader（AGPL-3.0）、foliate-js（MIT）、TTS core 与 `yy4382/read-aloud`（ISC）、其它第三方组件。
- `NOTICE` 保留上游 commit、裁剪来源、贡献者声明；不宣称对上游代码拥有版权。
- 不提交：Azure/千问密钥、`tts.env`、`tokens.json`、`usage.jsonl`、模型权重、示例音频、真实用户数据、`__pycache__`、构建产物。
- `.gitignore` 覆盖上述内容与 `client/` 的 `node_modules/`、`out/`、Tauri 产物。

## 5. 自有协议（草案）

所有 `/api/*` 需要登录；`GET /api/capabilities` 返回后端版本与能力声明（voices、analysis、multi_voice、upstream_sources），客户端只按声明渲染 UI。

```
POST /api/auth/login                 → { access_token, refresh_token, capabilities }
POST /api/auth/refresh
GET  /api/capabilities

GET  /api/books                      → 仅当前用户可见书目（含 age_min、封面、简介）
GET  /api/books/{id}
GET  /api/books/{id}/chapters
GET  /api/books/{id}/chapters/{n}    → 正文（分页/流式），过 ACL
GET  /api/books/{id}/cover

GET  /api/voices?lang=zh&gender=female
                                    → 公开音色目录，不含凭据
POST /api/tts/speak                  → { text, voice_id, rate, book_id?, segment_id? }
                                    → audio/*；服务端注入供应商凭据
GET  /api/tts/usage                  → 管理员：按用户/供应商/月份

POST /api/books/{id}/analysis:ensure → 幂等，返回 status
GET  /api/books/{id}/analysis        → { status, characters[], segments[] }（过 ACL）
GET  /api/books/{id}/analysis/status

GET  /api/me/books/{id}/cast         → 当前用户的 人物→音色/语速 绑定
PUT  /api/me/books/{id}/cast         → 仅影响当前用户
```

要点：

- 客户端配置只有 `base_url`；登录凭据由系统账号体系提供。
- 不暴露 `tts_url`、供应商地址、Token、模型路径；不提供「自定义 TTS 服务」表单。
- `/api/tts/speak` 先校验 `canRead(user, book)`（如带 `book_id`），再合成；防止绕过书权限消耗语音额度或朗读未授权正文。
- 进度、书签、配音偏好按用户存；分析结果按书存。
- 所有列表接口服务端过滤，客户端不做「隐藏但下发」的权限判断。

## 6. 客户端（AGPL fork 裁剪）

起点：`hehetoshang/readest-reader`（Reader-only embeddable boundary），保留 `/readest/reader`、渲染、TTS、注解、进度事件。

### 6.1 替换宿主契约

把 Moke 契约中的 `mokeBookId` / `mokeServerUrl` / `mokeRestoreProgress` / `ext_reader_event` 映射为：

- `base_url` → 自有 API root；登录态由客户端账号会话持有。
- `book_id` / `chapter` → 自有 `GET /api/books/{id}/chapters/{n}`。
- 进度事件 → `PUT /api/me/books/{id}/progress`。
- 离线缓存允许存在，但「可见书集合」始终以服务端返回为准。

### 6.2 删除/禁用

> 2026-11-26 复核修正：pinned commit 中**不存在** `types/customTTS.ts`、
> `OpenAICompatibleSpeechProvider`、`isCustomTTSAllowed`（全树 0 命中）。
> 实际待禁用清单见 `client/PROVENANCE.md`「与既有设计记录的偏差」。

- 自定义 / 外部 TTS 引擎：`EdgeTTSClient`、`WebSpeechClient`、`NativeTTSClient`、
  `providers/edge.ts`、`libs/edgeTTS.ts`（其硬编码 token 已置空）与 TTS 设置面板
  里的外部引擎选项。
- 云同步（`services/sync/`、`settings/integrations/`）、`app/library/`、
  `AuthContext` 与 billing 残留、AI 面板 `OpenRouterProvider`。
- 第三方书源：`app/opds/`、`services/opds/`、`customOPDSStore`。
- 任何可让用户填入 TTS endpoint / API key / 供应商凭据的 UI。
- `mokeBridge.ts` 的 Tauri `invoke('ext_reader_event')` 进度回传语义。

### 6.3 新增

- 首次启动：填入 `base_url` + 登录。
- 书列表页：服务端返回什么显示什么。
- 听书设置：从 `/api/voices` 拉目录，按语言/性别筛选；试听走 `/api/tts/speak`。
- 人物配音：`ensure` 分析 → 展示 `characters[]` → 用户为每个人物绑定 `voice_id` / `rate` → 朗读时按 `segments[]` 的 `character_id` 选音色。
- 复用其 `TTSController` 的 SSML marks、逐句队列、预取、词级高亮；新增 `PrivateBookshelfTTSClient`，只调本系统 API。

### 6.4 分析能力边界

人物识别、对白归属、切分、别名归一化全部在后端 worker。客户端只负责：发起 `ensure`、轮询/展示状态、读取 `characters/segments`、把用户选择写回 `cast`。不得在客户端内置提示词、模型调用或第三方分析 SDK。

## 7. 上游书源（可选，默认关闭）

- 定位：**后端导入器**，把外部内容拉入私有书库后按本系统协议对外服务；不是客户端书源配置。
- 开源版：主仓零引用、CI 不下载、README 不提供书源 URL/订阅/规则/示例书。
- 私有版：独立私有模块或私有仓，通过 `source_type=upstream` 标记；默认开关关闭，需显式启用。
- 不在多用户之间再分发第三方正文缓存；不提供公开书城。
- 若实现，需单独评估 Legado（GPL-3.0）与 AGPL 的组合边界；不把其源码并入主仓。

## 8. 版权与许可证边界

- 本作品整体 **AGPL-3.0-only**；`LICENSE` 已放在工作区根目录。
- Readest / readest-reader 代码版权归 Bilingify LLC 与 Readest contributors；保留声明与 `THIRD_PARTY_NOTICES.md`，记录 upstream commit。
- `foliate-js` 等 MIT/BSD/Apache 组件可并入 AGPL 作品，但各自声明必须保留。
- TTS core / `yy4382/read-aloud` 为 ISC（仅有 `package.json` 声明、无 LICENSE 文件）：集成时补 LICENSE/NOTICE 全文与出处。
- 许可证管的是软件代码，**不传染**用户书籍、简介、章节、人物分析结果、配音偏好。
- 若有外部贡献者，需明确 CLA/DCO 与版权归属；只有持有全部代码版权才能日后换协议或做商业双授权。AGPL fork 路线接受「不持有上游版权」这一代价。
- 项目定位：私有部署、自有/已授权书籍、家人账号；不做公开书籍站。合规说明与侵权投诉响应渠道随开源一起提供。

> 以上是工程与合规边界说明，不是法律意见。正式公开发布前建议由律师复核 README、默认配置与 `NOTICE`。

## 9. 分阶段实施

| 阶段 | 内容 | 验收 |
|---|---|---|
| P0 文档/骨架 ✅ | 设计文档、LICENSE、NOTICE、README、CONTRIBUTING、SECURITY、AGENTS、`.gitignore` | 文档与许可证自洽；无密钥/构建产物入库 |
| P1 后端 PoC ✅ | Auth、Books、Users/ACL、voices、`/api/tts/speak`、后台管理 CRUD、持久化会话、审计/用量/备份 | server 45 项测试；mock WAV 可解码；ACL 统一；响应无 Token/凭据；**真实供应商凭据属人工项**（`RELEASE_CHECKLIST.md` §B） |
| P2 客户端 PoC ✅ | Reader-only fork 接入自有协议；书列表、阅读（纯文本/foliate 分页）、朗读、音色筛选、配音、管理 | Step 1/2/3a/3b：fork + 自有协议 UI + CORS 白名单 + 自有契约 + foliate 分页 + 完整 `PrivateBookshelfTTSClient` 与默认关闭注入；`next build` 导出 6 页。完整 upstream 播放链与物理删除外部入口为已关闭决策（`decisions.md` D2/D3） |
| P3 人物配音 ✅ | Analysis worker、全局缓存、`characters/segments`、用户 cast 绑定、多角色 TTS 队列 | `rules-1` 规则分析器 + worker（`queued→running→ready/failed`）+ 按书缓存 + retry + cast 页 + 多角色队列；第二个授权用户复用同一 job；切换音色从下一段生效 |
| P4 打磨 ✅ | 审计/用量/备份/重试/Media Session 实机验收/持久化会话/health/logout/CI 四 job（含 5 条 e2e）/本地容器与 TLS 示例/部署说明 | server 45、boundary 15、contract 20、vitest 192、5 条 Playwright e2e、typecheck / build / hygiene / `docker compose config` 全绿；离线缓存与 Tauri 打包为已关闭决策（D1/D4） |
| P5 可选 | Legado 上游导入器（私有模块） | **已决策不做**（D5）：开源主仓、CI、README 零引用，默认关闭 |

## 10. 当前状态与剩余风险

### 已核实 / 已关闭

- **upstream 固定 ✅**：pinned commit 与三个 vendor 的 locked commit、LICENSE
  全文、`THIRD_PARTY_NOTICES.md` 均已复制并复核（`foliate-js` MIT、
  `simplecc-wasm` MIT、**`js-mdict` AGPL-3.0-only**）；详见
  `client/PROVENANCE.md`。Web 路径不需要 Rust。
- **AGPL §13 ✅**：`GET /api/capabilities` 返回 `source_url`，
  书架/阅读/配音/管理页均展示 "Source" 链接；部署者义务见
  `README.md` / `SECURITY.md` / `docs/deployment.md`。
- **性别字段 ✅**：音色目录已补 `gender`；接真实供应商目录时需保持同步。
- **上游书源合规 ✅**：README/CONTRIBUTING 禁止提交书源或受版权内容；
  Legado 零引用（D5）。
- **会话 ✅**：SQLite 持久化，只存 token 哈希，refresh 单次轮换 +
  重放撤销整族，重启不掉登录。
- **离线缓存 / 物理删除外部入口 / 完整播放链 / Tauri 打包**：均为
  **已关闭决策**，量化依据与重新打开条件见 `docs/decisions.md` D1–D4。

### 剩余风险（全部为人工项）

- 真实 TTS 供应商凭据：PoC 默认 `mock`（可解码 WAV 正弦波）；
  Azure REST provider 已写好但需用部署环境凭据验证，密钥只从服务端
  环境变量读取，响应永不泄漏。
- 律师复核 README / NOTICE / 默认配置；TTS core / `yy4382/read-aloud`
  的 ISC 版权持有人待维护者确认。
- 真实部署、TLS、备份定时任务、Docker daemon 上的镜像构建、
  可选的专用安全/投诉邮箱。逐项与验证步骤见
  [`docs/RELEASE_CHECKLIST.md`](RELEASE_CHECKLIST.md) §B。

