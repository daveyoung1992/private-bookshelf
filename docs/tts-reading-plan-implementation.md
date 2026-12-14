# TTS 朗读计划实施手册

**交付状态**　本文给出可直接分步实施的变更规格。仓库还没有实现下文标为“新增”的表、接口、组件和行为。实施者只需要本文和匹配的源码即可开工。文中路径相对仓库根目录，符号名用于定位，行号仅指本次核对的工作区。

**阅读顺序**　先核对基线，再按 A → B → C → D 逐批实施。第 2、3 节定义数据和算法，第 4、5 节定义生成与播放，第 6、7 节定义分析与供应商，第 8 节定义管理操作，第 9 节列出验收命令。每节所说的“当前”指核对时工作区，“新增”“改为”“拟”及操作指令均指目标实现。

## 0. 交付目标与基线

用户听到“我看到你说｜的那个广告牌了。”，并遇到同句中“曾牛”和“曾经”同音、“重重迷雾”误读、“了”轻声与三声混淆。目标是让同一句在预生成、分角色实时朗读、单音色朗读中使用一致的语义边界和位置标音。供应商切换只重新适配请求。原文、阅读文件、搜索、高亮、进度和已确认人物不被纠音改写。

### 0.1 核对源码

在 `develop` 上核对 `git status` 和涉及的接口，再按当前实现调整步骤。

### 0.2 当前入口与边界

后文 `S/` 代表 `server/src/`，`C/` 代表 `client/apps/readest-app/src/`，`P/` 代表 `C/services/privateBookshelf/`，`U/` 代表 `C/components/privateBookshelf/`。测试位于 `server/test/`、`C/__tests__/` 和 `client/tests/`。

| 当前入口 | 已核对的行为 | 实施约束 |
|---|---|---|
| `S/app.ts:createApp` | 同时创建 `AnalysisWorker + RulesAnalyzer` 与 `AiJobs + analyzeChapter`。传给 `BookCast` 的是后者 | 扩展 `S/analysis/ai-provider.ts` 和 `ai-jobs.ts`。旧 `/api/books/{id}/analysis`、`rules-1` 和 `multiVoiceQueue.ts` 保持兼容，单改 `PBS_ANALYZER_VERSION` 不会更新分角色结果 |
| `S/tts/book-cast.ts:BookCast.#resolve` 581 起 | 截取 16,384 个 UTF-16 码元，`splitDialogue` 合并连续同角色，随后 `splitCodepoints` 切段，每页最多 64 段 | `planChapter/resolveSegment` 走带候选长度的 `#playback`。实际 Reader 的 `planReaderChapter/resolveReaderSegment` 和共享任务的 `planSharedChapter/resolveSharedSegment` 在该基线不传动态 limits，使用 240 码点。测试前一组不能替代后两组 |
| `S/tts/audio-jobs.ts:canonicalChapterBoundaries → canonicalBoundaries` 202–253 | 先请求标题、正文各页，再在每段内按换行、`Intl.Segmenter` 和英文缩写切句 | 统一计划必须在长度截断和分页之前确定原文句界 |
| `S/http.ts:routeBookCast` 1589 起 | 计划接口用 `cachedRanges` 拼旧录音和空缺。合成接口以单个可解析区间为准 | 改为先查版本化计划和准确片段，再查录音，不能从旧录音反推出新断点 |
| `S/http.ts:routeSpeak` 1764 起 | 单音色的锚点由客户端给出，服务端按区间取文。流式上限 240 码点，普通请求入口上限 2000，候选还有独立限制 | 单音色新增计划查询，托管书籍请求仍拒绝客户端正文。保留非托管旧文本、固定试听及管理试听路径 |
| `C/pages/admin.moke.tsx`、`U/ReaderHost.tsx` | 后台已有书籍人物、配音、音频页。ReaderHost 显式注册私有 TTS 客户端。从阅读文件响应取得版本 | 在现有页面和适配器内组合，不新建路由，不改上游默认 TTS 链，不修改 vendored Foliate |

**不可放宽的约束**　只在本地开发和测试。不部署、不操作线上书库或真实供应商、不提交凭据、书籍、音频、数据库或生成物。保持 AGPL-3.0-only、Source 入口、公开且免配置的健康检查、精确 CORS 来源。依赖优先用仓库现有实现，新增第三方代码前按项目规则登记来源与许可。客户端仅调用自有 API。书籍列表之外的读取、分析、播放、合成、缓存命中仍走同一 ACL。管理接口走 `requireAdmin`，写入记元数据审计。禁止记录正文、引文、替换文本、完整请求、令牌或密钥。

## 1. 实施顺序和共同约定

| 批次 | 代码范围 | 合并前出口 |
|---|---|---|
| A　规则分段 | 第 2–4 节的版本设施、编译器、读写路径与第 7.3 节的派发保护，以及第 5 节的计划协议和 Reader | 不依赖 AI 即可复现并消除 240 字与分页硬切。新旧客户端、存量库、单音色与分角色均有回归 |
| B　语义和纠音 | 第 6 节和第 8 节的分析、词典草稿、人工修订 | 新书共用一次模型请求，老书按章补分析。建议只进入草稿，适配器未就绪时不把旧录音标成已纠正 |
| C　供应商执行 | 第 7 节、试听、模拟计费与故障处理 | 各候选独立转换，未知扣费不再自动重发，真实能力未验证的音色走保守路径 |
| D　存量迁移 | 第 4、8 节的差异发布、回滚和管理界面 | 管理员可预览、按范围确认、恢复中断、回滚。任何批次升级都不自动重做全书 |

先写失败用例再改实现。每批同改服务端、客户端、契约和相关测试。只在该批所需的读写、恢复、权限检查和错误处理都可用后声明能力。A 期现存录音按旧版本读取，新书和无旧任务、无录音的章节可使用新计划。B/C 期已有录音的计划变更留在草稿，待 D 的迁移路径发布。已有正常配音发布、自动生成已分析新章和正常播放不应被补分析阻塞。

**坐标**　章节序号从 1 开始。标题 `heading` 和正文 `text` 各从 0 开始，所有位置均为相应来源的绝对 UTF-16 半开区间 `[start,end)`。按 `sourceText.slice(start,end)` 取文。检查安全整数、正长度、上界、完整代理对及字素簇。分段长度用 `[...s].length`，字节用 `Buffer.byteLength(s, 'utf8')`，严禁混用。计算位置前不做 trim、Unicode 归一化、同音替换或 XML 转义。裁掉边缘空白时同步移动坐标。

**四个独立标识**　`analysis_revision_id` 是人物来源，`cast_revision_id` 是音色绑定，新增 `plan_revision_id` 是不可变章节朗读计划，新增 `manifest_id` 是该章该配音的录音清单。清单允许按已列出的键填缺段，替换既有成品必须创建新清单。正文版本与哈希是上述对象的共同上界。单音色不依赖配音或共享清单。不同标识不得互相代用，特别不能把内部快照 ID 发给客户端当配音 ID。

## 2. 先建可恢复的版本和存储边界

以下表名、列和模块是**新增规格**。现有库用 Node 原生 TypeScript、`node:sqlite` 的 `DatabaseSync`。表由各服务构造函数和 `S/db.ts:createDatabase` 建立，外键已开启。没有需要运行的 ORM 迁移命令。

### 2.1 装配和迁移顺序

1. 新增 `S/tts/reading-plan-store.ts`，导出 `ReadingPlanStore`、`initReadingPlanSchema(db)`。新增表只引用已存在的父表或同批新表。在 `createApp` 建好数据库后建计划表并注入 `AiJobs`、`BookCast`、`SharedAudio`、`AudioJobs` 和 HTTP 上下文。各服务负责自己旧表的增列和索引，独立构造的测试也要执行相同初始化。迁移检查用 `pragma_table_info` 和索引定义，按版本记入新表 `tts_plan_schema(version INTEGER PRIMARY KEY, applied_at TEXT)`。所有服务和补列已就绪后再记录完成。
2. 使用 `withImmediateTransaction` 做短事务。它直接执行 `BEGIN IMMEDIATE`，不能嵌套。拆出需要调用方已持事务的写方法供 `onPublish`、任务发布、继承和回滚复用。不要在 `BookCast.#snapshot` 的只读事务中启动写事务。解析 EPUB、跑模型和发 TTS 请求全部在事务外完成，提交前重读版本和权限。
3. `app.ts` 的 `listening` 回调目前先启动 AI，再在托管模式运行 `lineage.recover(audioJobs)`，随后启动音频调度器。把迁移、旧清单登记和未决派发恢复放在所有调度器之前。保留现有 `autoStart:false` 和 `close()` 语义。新增补分析任务也要能停止、释放租约、处理删书。新任务错误码同时接入 S/http.ts 的异常分支、S/admin-tasks.ts 的 jobReason 白名单和客户端错误映射。
4. 旧表加列用显式列名写入。修改表结构前搜索 `INSERT ... VALUES` 的无列名写法，尤其 `shared_audio_leases`、`shared_audio_replacements`、`shared_audio_replacement_segments`、`shared_audio_chapter_voices`。每次迁移测试都打开同一个临时数据库两次，检查 `PRAGMA foreign_key_check` 无行与 `PRAGMA integrity_check` 为 `ok`。

### 2.2 新表和约束

统一约定：主键 ID 用服务端生成的 UUID，数据库字段为 TEXT。版本号、位置、序号和毫秒时间戳为 INTEGER。摘要为固定字段顺序的 UTF-8 JSON 的 SHA-256，避免依赖对象属性枚举顺序。下表 `B` 表示列组 `book_id, content_version, content_hash, chapter_ordinal`，`R` 表示 `source, start, end`。新表有书籍列时外键到 `books(id) ON DELETE CASCADE`，纯子表由父对象级联。正文替换可能重建 `chapters`，旧修订不得仅靠当前章节行存在来判定有效。

| 新表 | 最小字段与索引 |
|---|---|
| `tts_reading_plans` | `id PK, B, chapter_hash, analysis_revision_id?, rules_version, dictionary_revision_id?, input_digest, origin, created_at`。按 B 和 input_digest 唯一。摘要包含阅读块、语言、分析身份及本章实际角色范围、算法版本、有效建议和人工覆盖。origin 为 legacy、rules 或 ai。计划内容只增不改 |
| `tts_reading_parts` | `plan_id, position, R, character_id?, sentence_start, text_hash, pronunciations_json, part_digest`。主键 plan_id + position，唯一 plan_id + R。位置从 0 连续，另建按来源和起点查询的索引。text_hash 取原文切片，part_digest 包含来源、范围、角色、文本摘要和有效标音，无供应商字段 |
| `tts_plan_heads` | `B PK, plan_id, generation`。同一章一个生效指针，generation 每次发布或回滚加一。无配音也可存在。草稿不能从这里读到 |
| `tts_audio_manifests` | `id PK, B, plan_id, cast_revision_id, format, storage_chapter_id UNIQUE, state, parent_id?, protect_until?, created_at`。state 为 staging、active、retained、retired。按 B + cast_revision_id + format 建仅 active 的唯一索引。storage_chapter_id 精确指向物理章键，存储行可在首次写入时延迟创建 |
| `tts_manifest_entries` | `manifest_id, position, part_digest, state, render_digest?, object_hash?, actual_voice_id?, provider?, model_key?, applied_digest?, unresolved_count`。主键 manifest_id + position。按计划位置映射至 R，缺段为 missing、成品为 ready。对象的实际引用仍由 shared_audio_segments 持有，元数据单独存在不能计为命中 |
| `tts_plan_diffs` | `id PK, book_id, created_by, base_json, target_json, operations_json, status, job_id?, expires_at`。基准含各章 generation、配音、分析、词典、当前清单、目标摘要和路由配置版本摘要。保存冻结差异和执行结果，不能保存请求密钥。按 book_id/status 索引 |
| `tts_plan_sessions` | `book_id, user_id, playback_id, mode, chapter_ordinal, content_version, plan_id, manifest_id?, cast_revision_id?, expires`。主键为前四项，mode 为 single 或 cast，按 expires 清理。与原租约同事务更新，不能凭此表延长已有权限 |
| `tts_plan_work` | `work_key PK, book_id, manifest_id?, attempt_id?, state, updated_at`。按 attempt_id 反查。保存派发、等待对账、已完成等状态。每次派发的明细仍以原用量账为准，见第 7 节 |

增设 `tts_plan_commands(actor_id,book_id,operation,request_id,input_digest,result_json)`，前四列为联合主键，存储第 8 节命令的幂等结果引用。词典、建议和补分析表见第 6 节。章计划是有序的原文位置清单，录音清单才持有成品状态。缓存回收时同步将对应条目标为 missing 并释放对象引用，不得删除原文计划。跨表约束不能用外键表达的部分在同一写事务核验，包括 plan_id、manifest_id、B、角色和位置是否匹配。

### 2.3 兼容旧键，避免跨修订误命中

当前 `S/tts/shared-audio.ts` 的 `chapterId` 是 JSON 数组 `[book_id,content_version,cast_revision_id,chapter_ordinal]`，`segmentId` 为 `[chapterId,source,start,end,1]`。最后的 1 是共享合成语速。新建 `S/tts/audio-identity.ts` 统一序列化，避免多处自行拼接。

- v2 章键取 `JSON.stringify(['rp2',book_id,content_version,cast_revision_id,chapter_ordinal,plan_revision_id,manifest_id,format])`。段键继续取 `JSON.stringify([chapterId,source,start,end,1])`。共享格式首版只用当前 `DEFAULT_FORMAT = riff-24khz-16bit-mono-pcm`。共享 work_key 等于段键。实际账号、组成员、请求 ID、播放倍速及用户均不参与共享键。单音色使用独立请求身份，不与共享写入合并。
- 扩展 `SharedAudioChapter/SharedAudioKey` 与 `AudioJobChapter/AudioJobAnchor`，内部只允许“显式 legacy”或“修订、清单、格式齐全”。新增代码不能因漏传字段退回旧键。同步改 `audio-flights.ts:AudioFlights.run`、`cast-audio.ts`、`app.ts` 的 lookup、voice、complete、替补回调和 `http.ts`。现有 `expected` 存的是序列化段 ID，重写继承、快照 SQL 的 `json_array` 和替补 `canonical_keys` 时由目标清单重建，不能复制旧 ID。
- 保留物理旧键和文件。迁移按真实 publication、正文、章节登记 legacy 清单并引用原 storage_chapter_id。只采纳可核验的旧任务计划，区分完整、部分、空和回收状态。零散旧缓存可能混有整句及重叠半句，不能直接当作无重叠的新计划。无可信有序计划时登记 legacy 占位，按旧路径读，迁移时重新编译。legacy 占位不参与 v2 精确匹配。无旧清单的单音色可先编译规则计划，存在 legacy 占位时也只为单音色生成临时规则计划，并通过会话固定，不改分角色清单。旧快照由 `shared_audio_playback_snapshots` 和 `shared_audio_sessions.audio_revision_id` 识别，不作为当前配音。无法确定归属、格式、角色或适配结果的成品只能在原上下文使用。
- 在 `audio_job_chapters` 增加可空 plan_revision_id、manifest_id 和显式版本标记，`audio_jobs` 增加 diff_id 和工作流版本。章内分段沿用 `(job_id,ordinal,position)` 及原 R。新任务必须标为 v2，未规划的章节在首次规划时绑定，旧行只走 legacy。旧任务不得在切换后向新清单写入。重复打开数据库不重复登记或自动合成。
- `audio_job_voice_pins` 主键和 `audio_job_replacements` 现有角色唯一约束缺少清单维度。为 v2 建 `tts_manifest_pins(manifest_id,role_key,voice_id)` 与 `tts_manifest_replacements(id,job_id,ordinal,base_manifest_id,target_manifest_id,role_key,previous_voice_id,actual_voice_id,positions_json,cursor,state)`。前者以清单和角色为主键，后者以 id 为主键，对同一基准章只允许一个 staging 替换。旧表继续供旧任务完成或取消。共享音色表按物理 chapter_id 分开。不要把新列加到旧唯一键之外就认为已隔离。

## 3. 编译章节朗读计划

新增 `S/tts/reading-plan.ts`，导出纯函数 `compileChapterPlan(input)`、`pageParts(plan,range)`、`resolveExactPart(plan,range)`。输入为发布章及语言、来源块映射、已核实的对白位置、断点、标音、版本和限制。输出按 heading、text 顺序排列的片段与结构化诊断。编译不访问模型、音频缓存或路由器。

### 3.1 还原原文边界

1. 读取 `books.content_version/content_hash` 和 `chapters.id/ordinal/title/text/content_hash`。跟随 `S/http.ts:routeBook` 的 file 分支。缺少匹配 `reading_files.content_hash` 的记录时服务端调用 `readerEpub`。TXT 导入由 `txt-import-worker.ts` 调同一生成器，也可能有持久阅读文件。不能仅凭是否有文件或 `books.source_type` 判定标题类型。
2. 由 `S/reader-epub.ts:readerEpub` 生成的副本有额外 h1 和各非空行的 p。只为额外标题建立 heading。原生 EPUB 的 `S/epub-document.ts:renderChapter` 经 `extractEpubText` 形成正文，可见标题已算 text，目录名可能不同。新增发布时固化 `tts_reading_layouts(B PK, epub_hash, layout_version, blocks_json)`，在 `txt-imports.ts`、`epub-imports.ts` 首次发布、重拆章和还原时保存或重算。以现有解析器的安全限制读取历史副本，按 spine 和文本节点映射复核，不能只比较两段标题字符串。与 `P/castAnchor.ts:createCastAnchor` 的整章对齐一致，忽略装饰节点但保持原文坐标。无法对齐时标记 `layout_mismatch`，保留旧版，禁止猜坐标预生成。
3. 保留发布文件的块边界。阅读器已经把跨行内容划成两个块时不把它们合成一段。软换行修复属于另一次正文清理。使用与 `client/vendor/foliate-js/tts.js` 一致的句级分词及现有英文缩写合并规则。服务端优先书籍语言，非法语言回退 en。浏览器与 Node ICU 差异按第 5 节处理。

### 3.2 生成、校验、分页

- 将 `book-cast.ts` 中 `splitDialogue` 的区间逻辑抽为纯函数供编译器共用。相邻同角色合并，未归属和冲突部分用旁白。角色没有独立音色时保留 character_id，到解析配音时才回退。不要把整个同角色范围先传给旧 `splitCodepoints`。
- 对每个来源，先求块界、基准句界、角色界的有序并集，再按第 6 节决定有效标音。不可移动边界穿过标音时丢弃冲突标音并记待复核。AI 可以在句内补充明确语义断点，不能移除硬边界。首版拒绝无标点短句中的强制 AI 断点，把此类建议仅作为超长单元的候选。禁止切开已确认专名和标音。相邻引号、句末标点随句保留，不跨角色移字。与现有 `AUDIBLE_TEXT` 一致，只给包含 Unicode 字母、数字或符号的片段发请求。
- 每个单元独立计数，首版统一上限 240 码点。完整可容纳就直接输出。超限时从起点顺序遍历至第 240 个码点，按句末、分号、逗号、已校验语义停顿的优先级各取最靠右合法边界。仍没有时找最后一个不在保护范围内的字素簇边界，记录 `forced_break`。若连一个受保护单元都装不下，返回 `unsplittable`，不能死循环或静默跳字。每次输出后从实际结束处继续。
- 验证所有可朗读位置恰好覆盖一次，间隙只能含不可朗读字符，所有标音归属唯一，标题和正文分开验证。保存 sentence_start 为对应基准句在该来源的起点。片段位置在落库前按顺序固定。计划生成后才分页，保留原 64 段和 16,384 码元的批次预算，遇到越界片段整段移到下一页。游标取首个未返回片段起点，无剩余则为 null。不能把模型块、数据库页或已缓存半句当作句界。
- `BookCast.#resolve` 拆为权限与版本校验、取计划、按已确认角色映射音色三步。计划读取与请求解析共用原文切片，避免覆盖校验后再 trim 导致错位。后台 `canonicalChapterBoundaries` 和 HTTP 不再二次 `canonicalBoundaries`。保留旧函数供 legacy 路径和对照测试，v2 不复用旧截断后的 parts。

## 4. 分角色预生成、实时合成与清单发布

### 4.1 按以下次序改调用链

| 修改文件与方法 | v2 行为 |
|---|---|
| `S/tts/book-cast.ts:#reviewOf, #readerPublication, #sharedPublication, planReaderChapter, resolveReaderSegment, planSharedChapter, resolveSharedSegment` | 继续用当前 publication 和租约核验正文、分析、角色和配音。按选中的 plan_id 返回角色范围，音色只在服务端解析。无分析的已发布配音章沿用 `narration_only` 和 `cacheable:false`，实时旁白不进入共享缓存，后台仍报 `chapter_analysis_pending`。该章分析完成时新会话才取可共享版 |
| `S/tts/audio-jobs.ts:#planChapter, #nextSegment, #resolvePart, #runSegment, #completeChapter` | 首次规划把具体版本和有序片段同事务写进任务。取下一段时检查任务 owner、章节摘要、目标修订、位置和角色，按原文取文及标音。缓存匹配仍须验证对象存在和长度。所有目标可用才 `markComplete`，expected 从完整目标集合生成，不从已缓存的行推断 |
| `S/tts/cast-audio.ts:renderJob, generateShared` | 前台 `AudioFlights.run` 与后台 `renderJob` 现靠 SQLite 写租约协调。两者用同一工作键先查成品、抢写租约，再预约和发送。等待者只读结果。提交前复查授权、目标、固定音色、写租约、存储许可。文件先落盘，随后同事务更新段索引和清单条目，异常只留可回收孤儿文件 |
| `S/http.ts:routeBookCast` | 删除 v2 中按 `cachedRanges` 拼合计划的分支。先校验会话和计划片段，再查实际清单。读者音色不可用时保留当前合法缓存可播的行为，不能因其他修订有录音就判定可用。保留 `sentence_start`、`hold/sentence`、角色亲和、固定合成 rate=1、响应头 `X-PBS-Audio-Rate: client` 和 `X-PBS-Audio-Source: shared/live`。命中只记播放，真实发送才记合成 |
| `S/tts/cast-audio-lineage.ts:publish/recover` 与 `SharedAudio.inheritRevision` | 现有 `cast_audio_lineage` 只按 cast_revision_id 防重复。保留旧发布标记，v2 再按目标 manifest_id 和来源清单记录继承来源。只换配音且计划相同时，按当前策略继承旧声，已有可用目标优先。保留继承来源的真实音色与适配摘要，不改写成新音色。不得覆盖正在写入的目标或恢复已退役的半句 |
| `AudioJobs.ensureAutomatic, #recoverAutomatic, #seedAutomatic, #copyChapterPlan, #supersede, #guard` | 候选任务选择和去重加入工作流版本与目标身份。跨修订不能复制完成标志、位置或游标。仅同一计划可复用结构，完成状态仍须逐项验证目标成品。启动恢复和自动入队不能复活已被新计划取代的任务。已派发且成品不明按第 7 节恢复 |
| `S/tts/admin-book-audio.ts:listAdminBookAudio, withAudioBindingStatus` 与 `SharedAudio.hasRevision/getCompleteOrdinals/getCachedOrdinals/chapterUsage` | 按 active 清单的 storage_chapter_id 查，避免同章多修订重复统计。管理页当前 complete 是索引结论，迁移、播放和回滚须另查实际文件。旧角色可用 `regenerationMatcher` 核验，v2 使用计划的 character_id。全局容量仍统计所有真实占用，按对象哈希去重 |

**首个计划与发布时机**　通过新增的 `ReadingPlanStore.ensureCurrent` 统一处理首查、首次配音和后台首次规划。先取现有指针，若无则在事务外编译，再在短事务内复核 B、分析、配音与词典。并发创建者按唯一键取胜者。已存在规则计划且人物结果刚就绪时，为尚无共享成品的章建立与该分析匹配的新计划，保留旧会话。已发布录音需要改变边界或读音时只生成候选差异。配音尚未发布时仅维护计划，不能为此创建虚假配音。旧客户端或禁用新能力时按原协议交换数据，存储选择始终取决于服务端的清单版本。

**同一正文的更新顺序**　当前服务端只接受 `DEFAULT_FORMAT` 的预生成。正式配音变化时，旧配音的清单只能供旧租约使用，不能被新配音选中。给新配音建立新清单之前要完成精确继承检查。若单音色已使用新计划而分角色仍在 legacy 阶段，两个路径各自固定已返回的修订，迁移发布后新会话才统一。切换回旧计划时也必须递增 generation，防止旧预览再次有效。

### 4.2 变更和差异执行

现有 `POST /api/admin/tts/books/{id}/cast/regenerate` 走 `BookCast.regenerate → enqueueConfirmedAudio`，会切换配音修订。另一个 `POST …/cast/regeneration` 走 `queueRegeneration`，返回 202 和 job_id。后者 `#regenerationBoundaries` 取规范段与缓存段的并集。不要用这两个现有动作模拟计划迁移。旧接口保留原请求、权限和响应，对 v2 清单把其内部执行收口到下述发布方法，显式要求重录与自动复用是两个不同动作。

1. 新增 `S/tts/reading-plan-diff.ts:buildDiff`。输入为已授权范围、基准清单和已编译目标。按章和 R 比较，先生成完整目标集合，再逐段分类 `reuse/missing/replace`。只存在于旧版的范围单列 `retire`，永不入合成队列。由旧半句变为整句只产生一个新目标。明确要求重录时把选中的兼容项也标 replace。原文角色用于选择，实际发声音色角色用于整章固定和替补。
2. 渲染摘要取 part_digest、经验证的实际标音或替换、未落实标音位置、适配器版本、供应商、稳定模型及实际音色身份、合成语速、格式和影响声音的参数。请求正文只在内存构造，不把密钥、鉴权头、易变 ID 或实际请求体写入摘要输入记录。计划变更时必须能证明兼容，普通配音变更保留原有继承例外。无法确认旧模型或实际音色版本时不推测复用。词典全书版本号变化不单独使所有录音失效。
3. 预览只做本地分析并存差异，不访问供应商。包括每章沿用数、需要新合成的唯一片段数、退役数、连带范围、按候选单位估算和未知用量。按章选择范围须覆盖变更依赖。角色跨界、整个角色换声或词条变更超出所选范围，列出受影响章和角色，不能自动扩大付费范围。允许分批发布词典，各章继续绑定自己的生效词典版本。
4. 确认时验证管理员、差异所有者、有效期、目标摘要、基准 generation 和依赖版本，防止预览后正文、分析、配音、词典、候选配置或录音可用性变化。变更返回 `409 diff_stale`，不追加计费。一次确认只创建一份任务，重入返回原 job_id。复用现有 `AudioJobs` 持久队列和单 worker 槽位，新增 `queuePlanDiff`。冻结目标按位置写入 staging，reuse 只复制已核实的对象引用，按顺序处理缺段。无配音时只发布计划，无需创建音频任务或挑选账号。
5. 自动替补改 `#startReplacement/#restartReplacement/#publishReplacement`、手动路径改 `#planRegeneration/#resetRegeneration/#publishRegeneration`。旧版跳过 inherited，`commitReplacement` 又按 role_key 删除，可能漏段。v2 按实际发声角色取齐该章所有相关目标，算入 inherited 与回退旁白的台词。独立重录的 `voice_independent` 仅在仍兼容且不属于本次替换时保留。暂存、校验、切换用同一集合。替补新增费用超授权范围时暂停并重新预览。
6. 扩展 `SharedAudio` 的暂存方法和 `app.ts` 回调。v2 直接向独立 staging 物理章写入，不能调用会原地覆盖旧章的 legacy 提交分支。每章完成后比较全部目标及文件，事务中再次核验基准和所有者，把旧 active 置 retained、新版置 active、更新 plan head 和 generation、完成该章任务。自动替补发生在未完成章时先校验该角色全量和其余已完成项，其他未生成项保持 missing，后续任务转到新清单。普通迁移不允许把需替换的既有成品静默变为 missing。首次无旧录音可发布待补齐清单。跨章任务按章提交，失败不影响已完成章。
7. 旧会话从 `playbackChapter` 获取租约绑定的清单，不写入新清单。旧任务迟到只结算用量，不发布。暂停保留进度，取消释放 staging 引用，失败恢复先验证文件和待对账工作。保护期内保留上一有效清单，建议首版 7 天，作为服务端可测试常量。此期限为新设计默认值。回滚验证同书、正文、人物、配音、权限、原计划及其已发布成品仍完整，原子切回并递增 generation。原来就部分可播的清单要保留缺段状态，不能标成完整。后续发布重新比对最新版词典。
8. `SharedAudio.#preview/#cleanup/reclaimUnreferenced/#prunePlaybackSnapshots` 需考虑读写租约、管理员固定、staging、回滚保护、活动窗口和同哈希多引用。旧 `#snapshotPlaybackChapter` 只服务活跃会话，不能承担无人收听时的回滚。保护到期后按已有水位规则回收。缺成品的旧清单不可直接回滚。同步调整 `removeBookReferences` 与 `S/book-deletion.ts:deleteBookPermanently`，清理会话、词典、计划、暂存和工作记录，保留去正文的计费审计。保持 `S/http.ts` 的删除顺序。先由 `deleteBookPermanently` 在事务内验证书名和期望版本、清理引用并删除书籍，再与现有 `aiJobs.abortBook`、`audioJobs.abortBook`、`castSuggestions.abortBook` 一起终止该书的补分析。删除校验失败时不得取消任务。所有迟到回调在提交前重查书籍和版本，不能重建已删除的数据。

## 5. Reader 协议与客户端改动

在 `client/contract/private-bookshelf.v1.json` 追加接口与错误定义，保留原字段。以下为目标协议，新增字段在旧能力下不发送。在已有 `GET /api/capabilities` 响应中增加 `capabilities.reading_plan_v1` 布尔值，不改变已有 `anchor_speech`。实现位置是 `S/http.ts:routeBook, routeBookCast, routeSpeak` 和 `P/types.ts, api.ts, PrivateBookshelfTTSClient.ts`。

### 5.1 版本类型与请求

| 场景 | 请求和响应 |
|---|---|
| 取书文件和章节 | 沿用 `X-PBS-Content-Version` 和 `bookVersionToken(book)` 的字符串 `v<整数>:<content_hash>`。单音色全程传这个字符串。分角色沿用客户端从前缀取出的整数，服务端用当前书籍和租约校验摘要 |
| 新增 `POST /api/books/{id}/speech-plan` | 请求包含字符串 content_version、UUID playback_id、chapter_ordinal、source、start、end、公开 voice_id、mode 取 buffered 或 pcm，续页或续章内请求带 plan_revision_id。按原文范围取计划，不要求配音发布。返回相同 content_version、chapter_ordinal、source、plan_revision_id、parts 和 next_offset。parts 仅含 start/end。无可读内容时返回空数组和 null |
| 单音色 `POST /api/tts/speak` 与 `POST /api/tts/stream` | 保留 book_id、字符串 content_version、voice_id、rate、chapter_ordinal、source、start、end。协商新版后补 playback_id、plan_revision_id。服务端在 `SPEECH_ANCHOR_FIELDS/readSpeechAnchor` 同步加白名单和成对校验。仍禁止同时提交 text 和 anchor。PCM 仅原有 Azure 独立音色，24 kHz、单声道、有符号 16 位小端 |
| `POST /api/books/{id}/book-cast/plan` | 首次照旧传整数 content_version、chapter_ordinal、source、start、end、playback_id。响应保留 book_id、cast_revision_id、fallback、cacheable、parts 内 character_id 与 next_offset，v2 增加 plan_revision_id 和 manifest_id。纯旁白不可缓存时 manifest_id 为 null。续页和同章后续请求回传上述修订 |
| `POST …/book-cast/speak` | 在原范围请求上带 cast_revision_id、playback_id、sentence_start 和 rate。新版追加 plan_revision_id、manifest_id。修改 `readCastRange` 和客户端 `speakBookCast` 白名单，禁止正文、标音和 voice_id。每次只请求一个返回片段。音频协议保持不变 |
| `POST …/book-cast/activity` | 保留整数版本、配音修订、章节、playback_id 与 playing、paused、completed、ended。新版带计划与清单身份。与 `readerActivity`、`sharedAudio.touch/finish` 同步维护。仅当前活动会话可续租 |

以下为单音色新查询的示例。响应和请求坐标均针对正文“曾牛曾经来过这里，望着眼前的重重迷雾。”。实际版本、音色和 ID 必须取自本次会话、服务器目录和响应。

```json
{
  "request": {
    "content_version": "v1:example", "playback_id": "00000000-0000-4000-8000-000000000001",
    "chapter_ordinal": 1, "source": "text", "start": 0, "end": 19,
    "voice_id": "public-voice", "mode": "buffered"
  },
  "response": {
    "content_version": "v1:example", "chapter_ordinal": 1, "source": "text",
    "plan_revision_id": "00000000-0000-4000-8000-000000000002",
    "parts": [{"start": 0, "end": 19}], "next_offset": null
  }
}
```

### 5.2 实施细节

- 所有读者路由先验证会话与 `requireBook/readableBook`。续页在原请求 end 内按 next_offset 单调推进。根据 user、book、playback、mode 查绑定，不能把客户端提供的 revision 直接当查询权限。分角色复用 `book_cast_reader_leases` 当前 6 分钟活动期和首次暂停 5 分钟宽限，暂停心跳不无限延长。单音色查询首次绑定当前计划，每次有效取段刷新 6 分钟租期，切章重新绑定。过期从原文位置重新取计划，不能自动重发已经提交的合成。版本化响应中的 `plan_revision_id` 取自该会话的章节绑定，不能用一条全书级缓存复用到下一章。
- 旧客户端缺少新字段时从已授权会话推导当前修订，旧无 playback_id 的分角色计划查询仍不创建租约。新版字段不完整即拒绝。legacy 清单只在旧上下文读取。旧单音色请求保留原校验和上限，不应用被范围切断的标音。版本失效不能回落到透传文本。
- 同章只差边缘空白或标点可对齐到完整计划段。若浏览器高亮切穿了可朗读位置，只为该高亮范围按角色、句界及长度重新划出临时片段。用服务端会话记录短期授权的临时 R 和请求范围，绑定源、修订与用户，只在当前会话使用，严格限制到当前页及一页预取。不得写入共享缓存。若边界落在受保护词内或原文对不上，拒绝并提示重新定位，不猜测偏移。
- `P/PrivateBookshelfTTSClient.ts:init` 读取新能力。分角色在 `fetchCastClip, castKey, prefetchCast, castActivity` 保存并传递修订。单音色在 `speakAnchored` 和 `prefetchSingleAnchor` 调用新增 `api.planSpeech` 取代两处分支的 `splitSpeechAnchor`，保留旧服务器分支。由 `speechBody` 写入新增字段，更新 `SpeechAnchor, SpeakOptions, Capabilities, BookCastRangeInput, BookCastPlan, BookCastActivity`。预取前确定流式或缓冲能力，复用已准备的缓冲结果，不再为同一段发流式请求。播放第一段时触发一次高亮，整句结束才推进覆盖与进度。
- `singleAnchorKey/castKey` 纳入书籍、正文、章节、来源、修订、原文范围、当前音色与倍速。未取得修订的预取只保存计划请求，拿到绑定后才合成。同章最多一个后继，切章、跳句、换声、计划失效、会话中断清除 `SpeechLookahead`。停播与暂停继续现有播放器行为。不要修改 `TTSController` 默认注册顺序。
- 新增 `ReadingPlanError` 并在 HTTP 已知错误分支返回 `{error,code}`。401 未认证，403 非管理员，404 不可见书籍，400 invalid_anchor，409 plan_changed、diff_stale、layout_mismatch 或 reconciliation_required，422 unsplittable 或 pronunciation_unsupported，422 speech_too_long，429 quota/rate_limit，503 no_candidate。保留正文冲突的 `book content version changed` 响应及既有 cast 错误。扩展 `P/api.ts:apiError` 的新路径和界面提示。普通 request 有 401 刷新重发分支，所有付费 POST 必须沿用 `synthesize/streamSpeech` 的发送前刷新和单次发送语义，不能走会自动重发的封装。只对幂等 GET 做有限网络重试。

## 6. AI 分析、断点和词典

### 6.1 扩展结构化输出

当前 `S/analysis/ai-provider.ts` 的 `INSTRUCTIONS`、`AiChunkCandidate`、`parseChapter` 和 `analyzeChapter` 只收集 characters 与 dialogue。当前 PASSAGE_SIZE=500、CHAPTER_CHUNK_SIZE=1000、LEGACY_CHUNK_SIZE=4000，单位是 JS 字符串长度。响应上限 512 KiB，模型输出预算 8192 token。首版保留现有切块编号和预算，不把 TTS 的 240 码点套到分析请求。

新增 `S/analysis/reading-hints.ts`。给当前 user JSON 增加只读邻接上下文，建议左右各最多 80 个完整码点，片段仍用原有 id 和实际起点。独立标题用 source=heading、passage=0，只由第一块产生结果。保留人物与对白提示词、原文唯一引文和防正文指令注入的要求。新增指令要求只报必要断点和可能误读位置，不改写正文、不输出 XML、不挑选音色。输出新增 reading 对象。下例用第 5 节的正文，编号 1。人物和对白数组仅为结构示例。

```json
{
  "characters": [], "dialogue": [],
  "reading": {
    "breaks": [
      {"source":"text","passage":1,"quote":"来过这里，","occurrence":1,"kind":"pause"}
    ],
    "pronunciations": [
      {"source":"text","passage":1,"quote":"曾","occurrence":1,"pinyin":["zeng1"],"replacement":"增"},
      {"source":"text","passage":1,"quote":"曾","occurrence":2,"pinyin":["ceng2"],"replacement":null},
      {"source":"text","passage":1,"quote":"重重","occurrence":1,"pinyin":["chong2","chong2"],"replacement":null}
    ]
  }
}
```

1. 新定位器单独实现，保留 `grounded` 对旧角色证据与对白的唯一性要求。原文按出现起点递增查找，允许重叠，occurrence 从 1 开始。只计起点在指定 passage 内的匹配。标音以首字所属片段为准，可跨到明确提供的后文。断点短引须全部在本片段，位置在引文末尾。按真实来源重新 slice 等值校验，无法唯一确定则丢弃该条并记录计数。不得对模型输入的裁剪副本直接累计长度。
2. 该例三项应落在 `[0,1)`、`[2,3)`、`[14,16)`。逗号后的候选位置是 9。`pause` 只在超长时供选择，`sentence` 需通过第 3 节语义断点校验。该例最终是一段 [0,19)，不应在逗号处强拆。
3. 落库标音用 `{start,end,original,pinyin:string[],replacement:string|null,origin}`。首版限可逐字对齐的普通话汉字，按码点核对音节数。小写拼音带数字 1–4，5 为轻声，ü 统一内部表示为 v，在各适配器转换。校验合法音节集合和字的已知读音，禁用任意控制符、标签和不可判定的同音替换。只有替换字逐字同音同调、语境可靠且经词典或人工核实才启用。未知读音保留原文并提示复核，不能只靠拼音正则宣称同音。首版可用仓内自建的小型已核实词表，扩大覆盖前需验证数据来源和许可证。
4. 优先级从高到低为本次人工标注、已确认书籍专名、语境唯一且完整命中的固定词、当前 AI 建议、原文。先校验语境与词界，禁止单字全局替换。同级优先更具体且覆盖完整的词，同级冲突无法判定则保留原文。多条建议按优先级选出互不重叠的范围，再按 start 升序交给编译器。AI 专名提议需要确认才进入全书词典。
5. 缺失 reading 属于待补分析，显式两个空数组才表示无建议。无效条目独立剔除并保留诊断。整份 JSON 截断、模型错误仍走现有 `invalid_output` 等有限重试，禁止吞掉人物分析错误或把残缺结果当空对白。正文有变、管理员修订已变、租约失效时拒绝写旧结果。

### 6.2 存储和恢复

- 新建 `tts_reading_hints(id PK,B,analysis_revision_id?,job_id,chapter_hash,structure_version,hints_json,provenance_json,status)` 与 `tts_reading_checkpoints(task_kind,task_id,chapter_id,chunk_index,input_digest,structure_version,book_id,result_json,account_id,model_id)`，检查点前六项联合唯一，按 book_id 外键级联，任务取消时按 task_kind 与 task_id 清理未发布结果。input_digest 包含正文、负责区间、上下文、提示词与分析器版本。持久化每块实际模型，不保存完整模型响应。一个任务切模型时保留兼容检查点。
- `AiJobs.run → chunkCheckpoint → validateChapter` 需显式取出 reading。旧 `validateChapter` 和 `mergeChapters` 只保留人物与对白，不能指望自动透传。新请求在现有检查点事务中同时写入人物结果、朗读建议和一次用量。现有 `ai_analysis_chunks` 用旧分组非负索引和短块负索引，`chapterChunks` 优先读取旧检查点。旧记录没有对应朗读建议时保留角色结果并标为待补，禁止把已有块再作为全量请求重发。提交章节时先一同持久化建议、来源和章节完成标志，再删除临时检查点。按 `getCastAnalysis` 返回的已完成章节和 `progressive:<jobId>` 或正式修订 ID 绑定。正式修订发布后重算受影响归属，不能用新任务的角色 ID 直接覆盖旧角色。
- 新增 `S/analysis/reading-jobs.ts` 和 `tts_reading_jobs(id PK,book_id,content_version,content_hash,base_analysis_id?,range_json,status,cursor_json,owner,lease_until,retry_at,retry_count,requested_by,created_at,updated_at,error)`。每书每版本一个活动补分析任务。只产生 reading，不改 `ai_analysis_publications`，不将补分析插入影响 `getCastAnalysis` 选择的普通任务表。复用或抽出 `AiJobs` 的领取、续租、暂停、取消、限流、重试、启动恢复与模型切换逻辑。只补缺失块。与同书新分析在事务内互斥，已占用时返回 409，不重复计费。
- 每次真正请求前重查 `AiSettings.getDefault/resolveModel`、模型可用性、正文、任务权限及额度。保留 `resolveRequestModel/beforeRequest/onUsage` 和共享调用间隔。普通任务通过 `AiJobs.recordUsage` 写 `ai_analysis_usage`，补分析也沿用该明细表并使用补任务自己的 job_id。`S/analysis/ai-usage.ts:currentAiUsage` 已聚合两张账，禁止再额外调 `recordAiUsage`。测试取消、失败、重试、模型切换和旧检查点记账。
- 新建 `tts_dictionary_revisions(id PK,book_id,parent_id?,entries_json,created_by,created_at)` 与 `tts_pronunciation_edits(id PK,B,source,start,end,original_hash,pinyin_json,replacement?,revision,created_by)`。词条用完整专名、人物 ID 或可核对的上下文限定，修改与撤销均保留历史。修订以不可变内容写入，使用期望父版本做并发检查。正文更新后重新核对坐标、来源和原文，证据不符不能沿用。生效计划持有当时的有效标音，不在播放时重新套用最新词典。

## 7. 供应商适配、额度和未知扣费

### 7.1 一次准备，发送同一份内容

新增 `S/tts/prepare-speech.ts`。为 `ManagedSpeakRequest` 增加可选的服务端片段上下文，包含 work_key、来源、原文起点和已校验标音。为 `SynthesisRequest` 增加内部 prepared 判别联合。原始 text 保留用于范围校验和用户字数。建议数据结构如下，具体类型与现有 Account、Voice 类型相接。

```ts
type ReadingMark = { start: number; end: number; original: string; pinyin: string[]; replacement: string | null };
type SpeechInput = { text: string; start: number; marks: readonly ReadingMark[]; rate: number; format: string };
type Estimate = { unit: string; amount: number | null; currency?: string };
type Prepared = {
  payload: { kind: 'ssml'; xml: string } | { kind: 'json'; body: string } | { kind: 'mock' };
  originalChars: number; requestBytes: number; estimates: Estimate[];
  appliedDigest: string; renderDigest: string; unresolved: number[];
};
```

转换函数只接收目标模型、语言、音色、参数和 SpeechInput，不需要密钥。按标注绝对起点减去 input.start 得局部位置，在不可变原文上一次拼接未变部分与发音指令。最终 payload 在本地生成，校验后原样发送，严禁在 provider 再拼接第二层 SSML。旧直调和无标音请求也走同一序列化函数，保持原字段与转义。只保存摘要、数值和原因码。渲染能力以供应商、模型、语言、音色及适配器版本为键，未经验证默认不启用原生标音。

| 现有实现与本系统原文上限 | 需要改的序列化点 | 预期 |
|---|---|---|
| `S/tts/provider.ts:AzureTtsProvider.#requestAudio` 与 `ssml.ts:buildSsml`，2000 | 缓冲与 PCM 共用受控 XML 构造器。逐段转义正文，按 [Azure 音素规范](https://learn.microsoft.com/zh-cn/azure/ai-services/speech-service/speech-synthesis-markup-pronunciation)把经核对的普通话音节映射到 zh-CN 音素集 | 只允许程序生成 phoneme/voice/prosody，保留原音色、速率和格式。不支持的音节走已验证替换或原文，不将拼音直接当 SAPI |
| `S/tts/cloud-providers.ts:FishTtsProvider`，500 | [S3 Pro / Free](https://docs.fish.audio/developer-guide/models-pricing/models/s3-pro) 按[中文逐音节格式](https://docs.fish.audio/developer-guide/core-features/fine-grained-control/chinese)替换目标字，保持 model 请求头、WAV、采样率、speed 和原有 reference_id 条件 | 对示例第一个“曾”生成 `<\|phoneme_start\|>zeng1<\|phoneme_end\|>`。隔离正文伪标签。计入编码后的长度 |
| 同文件 `SpeechifyTtsProvider`，500 | [Simba 3.5 发音控制](https://docs.speechify.ai/build/guides/text-to-speech/pronunciation)仅在模型与中文能力确认后使用 pronunciations 的 IPA/alias。多个位置读音不同优先唯一完整词，无法限定时用局部 SSML sub | 保留语速、voice_id、model、WAV。对“曾牛曾经”不得设置匹配每个“曾”的全局规则。正文和属性分别转义 |
| `provider.ts:QwenTtsProvider`，240 | 继续向已有服务发 text、speaker、language 三字段，原生拼音能力未确认 | 第一个“曾”可替为“增”，第二个保留。没有可靠同音字时保留原字并标未落实，不发送拼音或标签。原文及最终文本都核对上限 |
| mock，2000 | 保留原模拟音频，测试中通过注入 transport 检查序列化结果 | 不把正弦波通过当作读音通过 |

### 7.2 修改路由的具体顺序

1. `S/tts/managed-settings.ts:maxTextCodepoints` 定义上表限制，不能把它当作各供应商的真实计费单位。沿用 `managed-router.ts:#reserve` 的直连、组、manual、首选、排除、格式、隐藏音色、canSendBook、allowStorage 和固定音色规则。原生流仍仅支持公开 Azure 独立音色。保留 `speakStream` 读完并交付后才结算、PCM 90 秒超时和 16 MiB 上限。
2. 在本地对每个合法音色准备请求，先核原文码点，再核转换后文本和实际请求字节。每项上限须来自本地配置或经验证的接口规格，未知单位不编造价格。原生标签超限时尝试经过验证的局部替换，再按原文降级并报告未落实项。仍无法容纳才排除该候选。单一候选超限、暂时并发占满、账号冷却、配额不足、无候选都不允许改动全书断点。仅所有适用候选因稳定长度限制均失败时返回 `speech_too_long`，进入差异预览重新提议范围。无合法切点标待处理，不私自拆发。
3. 原 `#reserve` 的 available 按账号缓存资格。改为仅缓存账号快照，每个音色分别判断适配后的大小和用量。同步更新 `#availability, #waitForCapacity, #choose, canReplacePinnedVoice`。按原分组策略选中后，在同一事务复核快照和并发并预约。调用 `#preflight`、beforeAttempt、书籍授权、dispatch，失败释放未派发预约。等待或更换候选必须从原始输入重算。继承非 manual 组最多尝试三个不同账号的上限，不能因此扩大固定音色和原生流的替补范围。
4. `S/tts/tts-quota.ts` 保留 `managed_tts_attempts.requested_chars` 表示原文码点，新增可空 work_key、request_bytes、estimates_json、render_digest，建 work_key 索引。扩展 `AttemptInput, insertTtsAttempt, quotaAllows, TtsQuota.snapshot, #meter`。字符、秒、积分、请求、token、百分比和货币分离，字节只按确认的计量规则换算。按账号、快照时间、有效窗口及相同单位合并上游数值、未反映的本地用量、在途预约和可适用的前台预留。每窗口都必须容纳对应估算，百分比只用明确的耗尽标记。未知估算保留 unknown，沿用已有未知快照策略并提示，不填零。不要把积分扣到字符账户。用户月字数和 `recordUsage` 仍按原文计算。
5. 调整 `S/tts/transport.ts:TtsFailure/failureForResponse`。当前 429、402、401/403、408/504 分别进入 rate_limit、quota、auth、timeout，其余大多为 unavailable。新增可确认的发音输入拒绝类别，按供应商明确的错误码白名单识别，不能将所有 400/422 都视为发音错误。若读取错误体，限制字节、时限，只取白名单原因并丢弃原文。`#recordProviderFailure` 仍结算尝试，但输入拒绝不写账号 hold，不触发整章替换，不自动再发一次降级请求。传递到 HTTP 和任务错误类型。其他账号故障沿用现有冷却。

### 7.3 扣费不明的状态机

这是方案要求的行为变更。当前路由器遇 uncertain 会停止切换，但 `audio-jobs.ts:renderFailure` 仍按 timeout 或 unavailable 排重试，现有自动重试测试也覆盖这一点。仅改路由器无法保证账务一致。

| 事件 | 原子状态与后续操作 |
|---|---|
| 取到工作 | 检查目标成品、写租约、tts_plan_work 和历史派发。命中直接返回，其他 worker 持有活跃租约则等待。预约与 attempt_id 关联后才能派发 |
| 尚未 dispatch 即失败 | 释放 pending 预约，清除本次工作占用，不计供应商调用 |
| 明确拒绝 | attempts 记 rejected。按错误类别决定是否允许下一候选或队列重试。明确可重试的临时错误保持现有最多 10 次上限 |
| 未知扣费、已派发后取消、失联或过期 | attempts 记 uncertain。工作置 reconciliation_required。任务进入 failed 并显示待对账，保留游标，禁止 retry、自动恢复和替补越过此检查。前台同键只读已有成品，无成品返回 409 |
| 成功回包、文件提交异常 | 先核对是否已有同键有效成品。已知成功但未存成的请求保留 succeeded 和错误说明，不把它伪造成未扣费。要求显式批准重新生成 |
| 正常完成 | 同步清单、成品和工作完成状态。后续正常回收导致的缺段属于新的补齐操作，要区分曾成功提交与从未提交 |

重启时先运行现有 `recoverExpiredTtsAttempts`，再核对 `audio_jobs.attempt_started`、工作记录、实际对象及 `tts_attempt_reconciliations`。沿用 `POST /api/admin/tts/usage/{id}/reconcile` 和 `S/tts/usage.ts:reconcileTtsAttempt`，原始状态不改写。not_charged 可恢复，charged 且无成品须经管理员明确批准重新计费。对同一 attempt 重复确认不能开多份任务。新版单音色每次主动起播创建独立请求身份，取消、暂停和页面重连不能触发自动补发。未托管的原有 `trackUnmanagedTtsAttempt` 继续原记账行为，不向其注入托管账号。不能从账号总余额推断某次请求是否成功，也不能把客户端重播当成自动重试。

## 8. 后台操作与接口

在 `S/http.ts:routeTtsAdmin` 的 books 分支增加 `/api/admin/tts/books/{id}/reading-plan`，以下路径均相对此前缀。使用现有 `requireAdmin`、`objectBody`、按字段白名单解析、错误分支及 audit。不要挪用 `/impact`、清理预览、配音试听或旧重生成接口。下表全部为新增约定，写操作以服务端当前状态复核，不信任旧页面传回的价格和位置。

| 方法与后缀 | 入参 | 返回及副作用 |
|---|---|---|
| GET 根路径 | chapter_ordinal、offset、limit，默认 0 起、50 条、最多 100 条 | 200，正文版本与摘要、分析和配音修订、词典修订、generation、当前计划及清单、待补状态、角色、可审阅的原文范围和标音、分页信息及可回滚状态。仅管理员可见原文短引 |
| POST /analyze | 公共基准、首尾章、request_id | 202，补分析 job_id，不发布、不合成 |
| GET /jobs/{job_id} 与 POST /jobs/{job_id}/action | 查询无请求体，动作取 pause、resume、cancel 或 retry | 200，返回当前状态、已完成章数、失败原因、下次重试时间和合法动作。核对任务确属本书 |
| PUT /annotations | 公共基准、期望草稿 ID、操作数组。每项含 scope=occurrence 或 book、op=set 或 remove、词条 ID 或章及 R、original、pinyin、replacement。书籍词条附人物 ID 或语境限定 | 200，返回新草稿 ID、冲突和影响范围，不改变已发布结果。支持确认候选和撤销 |
| POST /audition | 公共基准、草稿 ID、章、片段位置、可选已授权逻辑 voice_id | 服务端取原文和标音，核对音色、账号、预算并复检管理员。返回音频，计一次实际用量，不入共享清单。区别于不调用供应商的差异预览 |
| POST /diff | 公共基准、草稿 ID、首尾章、可选 character_id、用途 migrate 或 regenerate | 200，返回 diff_id、有效期、基准及目标摘要、逐章数量、所需连带范围、单位估算与未知项。不得触发付费请求 |
| POST /apply | diff_id、request_id、confirm=true | 202，返回原有 AudioJobs 的 job_id，向现有任务页跳转。无音频工作时同事务完成指针更新并返回 200、job_id=null、结果清单。若只涉及单音色则清单也为空 |
| POST /rollback | 公共基准、章、目标旧计划及旧清单 ID、request_id、confirm=true | 200，返回切回后的 generation 和两个修订。旧对象不可用返回 409，不能隐式重生成 |
| POST /redispatch | attempt_id、request_id、confirm=true | 仅允许已确认扣费或已成功但没有可用成品的后台工作。绑定该书和当前目标，复核后解锁一次，返回 202 与任务 ID。未对账、过期或已完成时拒绝 |

公共基准采用 `{content_version:number,content_hash,analysis_revision_id,cast_revision_id,dictionary_revision_id}`，后三者可显式为 null。涉及单章发布时传 expected_generation，多章由服务端在 diff 中固化各章基准。首尾章字段为 start 和 end，均含端点，与原文半开区间区分。character_id 省略表示全部、null 表示旁白、字符串表示指定原文角色。无草稿时允许传 null，diff 可仅由新规则、现有建议和当前词典生成。request_id 是 UUID，按管理员、书籍、操作、request_id 设持久唯一键，记录参数摘要和结果引用，重复请求同参返回原结果，异参返回 409。不能因网络中断重复入队。后台修改不改变当前读者会话中的原文。

在 `C/pages/admin.moke.tsx` 现有书籍详情的 audio 插槽，经 `U/AdminAudioBook.tsx:AdminBookAudio` 提供“朗读计划”入口。人物页 `AdminAiJobs.tsx` 可链接到该处。复用 `AdminUi.tsx` 的 AdminTable、AdminStatus、ConfirmAction、`AdminCastRegeneration.tsx` 的 Headless UI 对话框和现有样式。按章节展示原文、计划断点、角色、目标拼音、来源、待复核与实际未落实项。编辑先保存草稿，试听需明确提示用量。差异预览展示估算和无法估算项，二次确认后执行。不要把服务器内部 actual_voice_id、真实 voiceName、模型路径或账号密钥下发到读者。

在 `S/admin-tasks.ts` 的 tasks 查询中把补分析映射到现有 ai 分类，新增 operation=reading_analysis，使用独立 ID 前缀，避免调用普通 AiJobs 读取补任务。迁移沿用 audio 分类，区分待对账与普通失败。同步 `P/types.ts, api.ts` 和 `U/AdminTasks.tsx, AdminAudioJobs.tsx` 的类型、筛选、状态文案与链接。新操作审计用 admin.tts.reading_plan 前缀，记录操作名、目标 ID、计数、结果。不得把用户输入和原文带入错误或日志。所有付费操作在出账前复查管理员或阅读授权，禁用账号、暂停与撤权均需覆盖。

## 9. 可执行的测试与交付检查

### 9.1 先确认基线

实测环境为 Node 24.22.3，项目锁定 pnpm 11.1.1。根目录的全局 pnpm 可能是其他版本，在 client 内使用 Corepack。全新工作区先按 CI 准备 `corepack prepare pnpm@11.1.1 --activate`，在 client 运行 `corepack pnpm install --frozen-lockfile` 和 `corepack pnpm setup:vendors`。依赖已就绪时直接运行下面命令。无需 Rust、外部模型、真实账号或媒体文件。

```bash
set -e
(
  cd server
  node --test test/ai-provider.test.ts test/ai-jobs.test.ts test/book-cast.test.ts \
    test/audio-jobs.test.ts test/shared-audio.test.ts test/shared-audio-http.test.ts \
    test/admin-book-audio.test.ts test/managed-tts-router.test.ts test/managed-tts-http.test.ts \
    test/tts-anchor-http.test.ts test/tts-cloud-providers.test.ts test/tts-stream-http.test.ts \
    test/tts-stream-provider.test.ts test/tts-managed-settings.test.ts test/book-deletion.test.ts
)
(
  cd client
  corepack pnpm --version
  node --test tests/*.test.mjs
  corepack pnpm --filter @readest/readest-app exec vitest run \
    src/__tests__/services/castAnchor.test.ts \
    src/__tests__/services/privateBookshelfTTSClient.test.ts \
    src/__tests__/services/privateBookshelfPcmStream.test.ts \
    src/__tests__/components/AdminBookAudio.test.tsx \
    src/__tests__/components/AdminBookCast.test.tsx \
    src/__tests__/components/AdminCastRegeneration.test.tsx
)
```

编写本文时以上选定服务端测试 169 项、客户端契约和边界 25 项、6 个 Vitest 文件 88 项全部通过。这些数字用于识别原始基线，实施后应有新增测试。它们不能证明新功能已生效。

### 9.2 先建立失败用例，再按批次转绿

所有文本在测试中自拟，使用 `:memory:` 或独立临时文件数据库、临时对象目录、可控时钟、模拟账号和本地拦截的 transport。检查实际派发文本和次数，不能只断言页面或生成任务显示成功。

| 编号与位置 | 操作和通过条件 |
|---|---|
| A1　新增 `server/test/reading-plan.test.ts` | 句子取“我看到你说的那个广告牌了。”。前文 n=0 时为空，否则为“甲”重复 n−1 次再加句号。n 依次为 0、234、235、236、475。旧预生成分别为整句、在“的”后、“说”后、“你”后、“说”后拆开。v2 五组都只输出整个测试句一次，位置等于 [n,n+13)。另测 n=16,379 和 65 个短句翻页 |
| A2　同上与 `book-cast.test.ts` | 连续 121 个扩展区汉字是 242 码元、121 码点，不能按 240 码元截开。测 240/241、emoji、组合字符、非法语言、缩写、CRLF、嵌套引号、重叠对白、超长保护词。每项断言覆盖、角色、游标、标音与原文一致 |
| A3　`epub-document.test.ts, txt-versions.test.ts, epub-versions.test.ts` 与 `C/__tests__/services/castAnchor.test.ts` | TXT 额外 h1 可读一次。EPUB 可见标题与目录名不同、同名、无标题时均不多发。标题和正文坐标相同不串用。还原正文后不接受旧坐标。从第二个高亮起播不重复第一句 |
| A4　`shared-audio-http.test.ts, tts-anchor-http.test.ts, tts-stream-http.test.ts` | 无缓存、整句缓存、仅半句、两半句、整句与半句并存。新计划绝不按半句切回。两用户同时缺段与后台争用只有一次共享派发。停掉一个用户不影响另一人。禁用供应商时合法成品仍可读。无权/撤权、伪造修订、提交正文、原文不符均不能新合成 |
| B1　`ai-provider.test.ts, ai-jobs.test.ts` | 同块两次“曾”、跨块“重重”、同引文重叠、非法音节、恶意标签、旧正负索引检查点、缺字段和空数组、截断 JSON、切换模型后续跑。按实际模型一请求一笔，保持人物 ID、人工对白和旧成果 |
| B2　新增 `server/test/reading-hints.test.ts` | “曾牛曾经”依次 zeng1/ceng2。“不甚了了”末两字 liao3 liao3，“了了心愿”开头 liao3 le5，“他走了”末字 le5，禁止以 liao2 liao2 的“寥寥”替代。“重重迷雾中，他重重地摔了一跤。”分别 chong2 chong2 与 zhong4 zhong4。“两人相遇后去听相声。”分别 xiang1 yu4 与 xiang4 sheng5。验证人工标注、固定词冲突和撤销 |
| C1　`tts-cloud-providers.test.ts, tts-stream-provider.test.ts, tts-managed-settings.test.ts` | 断言最终请求体、转义一次、数调和单次出现、原生能力关闭、无替换时原文、目录上限。Azure 缓冲和流式读音一致，Fish 和 Qwen 看不到 Azure 标签。流撤权、取消、非法 PCM 和音频过大均不自动重发 |
| C2　`managed-tts-router.test.ts, managed-tts-http.test.ts` | 同账号两个音色准备后大小不同。剩 2 积分预计 3 积分拒发。并发占满与其他候选超长不改计划。输入拒绝不持有账号或整章换声。401、429、402、明确拒绝、未知扣费分开断言。跨连接并发预约、重启、对账和重复批准均不重复派发 |
| D1　新增 `server/test/reading-plan-migration.test.ts` | 用旧表和临时 WAV 构造老库，含无会话、活跃快照、暂停任务、半句和已完成章。连续迁移两次，无网络调用，文件哈希不变。切换时模拟失败与重启、新旧 worker 竞态、两管理员并发、陈旧差异、权限变化。只发布完整目标，旧任务不覆盖新清单 |
| D2　`audio-jobs.test.ts, shared-audio.test.ts, admin-book-audio.test.ts, book-deletion.test.ts` | 一个词只改依赖片段，两个半句变整句只派发一个目标。继承与独立重录并存不缺句，章节数不翻倍。无人收听也能回滚，保护期内不能回收引用，过期缺文件不允许假回滚。删除书籍不留计划、私有正文和可读音频引用 |
| 跨批次　客户端及浏览器 | 扩展第 9.1 节 Vitest、`client/tests/boundary.test.mjs`、`client/tests/e2e/_speech-anchor.mjs` 与相关脚本。覆盖旧服务端/新客户端、旧客户端/新服务端、计划查询、单音色、PCM、单段预取、换章、换声、跳句、失效、管理员修订和确认，核对请求次数与高亮时序 |

**不能照搬的旧断言**　保留 legacy 场景并给 v2 单列预期，不能为让新逻辑通过而删除兼容测试。

- `server/test/audio-jobs.test.ts` 中以 `observed transient provider errors` 开头的测试把 uncertain 纳入十次重试。将明确失败和未知扣费拆成两组。以 `confirmed character regeneration` 开头的测试还会合成多余旧段，v2 只生成目标段。以 `a cached range crossing character boundaries` 开头的测试在 v2 检查连带范围和退役。以 `automatic voice replacement preserves inherited speech` 开头的测试在 v2 要验证纳入整个角色集合且无丢段。
- `server/test/shared-audio.test.ts` 中 `replacement publishes a complete role atomically` 的旧对象回收条件增加回滚保护期。保留原写入防护、事务可见性和读租约断言。同步检查 `client/tests/e2e/book-cast.mjs` 对预生成文本、音色替补、缓存命中和派发次数的精确断言。

### 9.3 完成后运行

```bash
set -e
(cd server && node --test test/*.test.ts)
(
  cd client
  corepack pnpm typecheck
  corepack pnpm test:contract
  node --test tests/boundary.test.mjs
  for f in tests/e2e/*.mjs; do node --check "$f"; done
  corepack pnpm --filter @readest/readest-app exec vitest run
  corepack pnpm build
)
node scripts/scan-hygiene.mjs
git diff --check
```

私有 Reader 构建完成后，在一个终端运行 `cd client && READEST_READER_DIST=out node scripts/serve-reader.mjs`。确认本地 `http://127.0.0.1:3001/readest/` 可访问。在另一个终端从仓库根运行下列定向脚本。它们使用本地测试服务。默认使用系统 Chrome，CI 预装 Chromium 并设置 `PBS_E2E_CHANNEL=chromium`。完成后停止本次启动的静态服务。

```bash
set -e
cd client
for f in ai-analysis book-cast tts-managed playback-prefetch tts-native-stream; do
  node "tests/e2e/$f.mjs"
done
```

完整回归按 `.github/workflows/ci.yml` 的 e2e 作业区分旧 Moke 构建和私有 Reader 构建。前者先执行 `corepack pnpm --filter @readest/readest-app build:moke-reader`，启动本地 API 与静态服务后跑 own-protocol、foliate-render、analysis-cast、admin-crud、media-session。后者重新执行 `corepack pnpm build` 后跑 Reader 测试。新增浏览器脚本若未加入 CI 的显式执行列表，只会被语法检查。

**交付凭据**　记录实施基线、双次迁移结果、每组测试通过数、实际派发数与计费状态、模拟失败和回滚结果。代码审阅核查公开契约、审计和原文保护。真实供应商发音须由获得授权的人员另行使用自拟句子逐一对照试听，记录模型、音色、场景、误读、异常停顿、耗时和费用。尚未验证的能力标为未验收，不能把 mock 音频或协议测试等同于真实发音通过。本文不包含发布、全书重生成或 Git 提交操作。
