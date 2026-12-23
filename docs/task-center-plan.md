# 任务中心与书本章节状态总览实施方案

## 目标

把当前偏历史记录展示的“任务”页改造成任务中心，同时把单本书的任务和库存情况收回到书本章节总览页（`#books/<bookId>/chapters`）。

核心目标：

- 一进入任务页就能看到所有正在运行和排队中的任务。
- 能看清后台合成 worker 的占用情况，以及任务为什么在等待。
- 点击“繁忙”跳到带参数的任务列表，直接看到阻塞它的任务。
- 取消独立的“自动准备”汇总列表入口（`#audio-jobs` 无任务 ID 入口），保留 `#audio-jobs/<bookId>/<jobId>` 任务详情路由。
- 在书本章节总览页用章节状态网格展示整本书的分析、音频和任务情况。
- 不新增重复接口、重复任务模型或复杂调度机制。

## 范围与约束

### 本次范围

- 任务中心的活动任务视图（`view=active`）与历史记录视图（`view=history`）彻底分离。
- 展示后台音频 worker 占用、实时合成占用、进行中任务、排队任务和等待原因。
- 繁忙状态通过带参数的 hash URL 跳转到任务列表过滤视图，打通 `admin.moke.tsx` 的查询串解析。
- 统一任务数据源补齐 `tts_reprocess_jobs`（章节分析/生成/更新父任务）与 `audio_inventory_books` 待补需求。
- 在书本章节总览页（`AdminChapters` 无 `ordinal` 视图）增加本书任务与库存摘要及章节状态网格。
- 移除独立“自动准备”汇总入口，完成全站关联链接迁移。
- 统一“更新音频”等任务的用户可读名称和显示规则。
- 更新 OpenAPI 契约（`contract/paths/reports.yaml`）、生成类型、手写服务类型和回归测试。

### 不在本次范围

- 不修改任务执行模型、并发限制（`MAX_WORKERS`）、队列顺序和派发逻辑。
- 不新增任务表、状态表或数据库迁移。
- 不新增平行任务接口。
- 不新增独立的“繁忙详情”页面或浮层。
- 不在网格中展示内部目录序号。
- 不改变供应商凭据、路由和用量统计逻辑。

## 用户可见规则

### 任务状态与视图归属

用户界面统一使用以下概念：

- **进行中**（`running`）
- **排队中**（`queued`、`waiting`、`waiting_quota`）
- **已暂停**（`paused`）
- **待确认**（`awaiting_confirmation`，含尚未被取代的最新 `tts_reprocess_jobs` `confirmation_required`）
- **需处理**（`failed`、`partial`，以及仍存活的 `invalid_preview` 导入/清理草稿）
- **已完成 / 已取消 / 已替换**（`ready`、`canceled`、`superseded`）

按来源生命周期划分活动与终态（不仅按 DTO `status` 划分）：

- **活动视图（`view=active`）**：包含所有非终态任务与仍存活的草稿——`running`、`queued`、`waiting`、`waiting_quota`、`paused`、`awaiting_confirmation`，以及导入/清理活动草稿（`previewing`、`publishing`、`awaiting_confirmation`、`invalid_preview`）。其中 `invalid_preview` 与需要立即处理的异常归入“需处理”分组。
- **历史视图（`view=history`）**：仅包含已结束的终态记录——`ready`、`failed`（不含仍存活草稿及未取代的 `confirmation_required`）、`partial`、`canceled`、`superseded`。
- **省略 `view` 参数**：保持原有混合状态与 30 条分页行为，确保未升级调用方向后兼容；新任务中心页面统一显式传入 `view=active` 或 `view=history`。

后端保留 `queued`、`waiting` 等内部状态，但前端不把它们拆成“排队”和“等待资源”两个用户概念。所有尚未开始执行的活动任务统一显示为“排队中”，并在下一行显示原因：

- 等待后台合成位置
- 等待本书当前任务结束
- 等待供应商并发或冷却
- 等待章节分析
- 等待章节配音
- 存储空间不足
- 其他经允许清单净化的可读供应商或用量原因

### `tts_reprocess_jobs` 父子折叠、生命周期与稳定时间戳

- **父子折叠规则与有效状态投影**：`tts_reprocess_jobs`（章节分析/生成/更新）在任务中心与单书摘要中作为一次用户操作的主任务展示（ID 前缀 `reprocess:<id>`）。当其经 `tts_reprocess_chapters.diff_id -> tts_plan_diffs.job_id` 派生出子 `audio_jobs` 时，活动列表不把父子任务并列成两条重复任务，而是将子任务的进度、有效状态与等待原因聚合到父任务（顶部 worker 占用仍按实际运行的 `audio_jobs` 槽位统计）：
  - `awaiting_confirmation`、`superseded` 等父级生命周期映射优先于普通子状态。
  - 当当前活动子 `audio_jobs.status = 'paused'` 时（即使父表 `tts_reprocess_jobs` 仍记录为 `waiting`），父任务 DTO 与单书 `active_tasks.status` 均投影为 `paused`（归入“已暂停”分组），与章节网格 `paused: true` 保持一致。
  - 当当前活动子 `audio_jobs` 处于 `running`、`queued` 或 `waiting` 时，父任务 DTO 同步投影其运行/排队状态、`wait_reason` 与 `blocked_by_ids`。
  - 折叠父任务的操作严格按**分阶段、分动作路由表**展示（不新增父级控制接口、不直接对子任务做破坏父级状态机的操作）：
    - **音频阶段（存在活动子 `audio_jobs`）**：仅当子 `audio_jobs.actions` 允许时暴露 `pause` / `resume` 按钮，路由到该子 `audio_jobs`（`POST /api/admin/tts/audio-jobs/<subJobId>/action`）。**不在折叠父任务上暴露 `cancel` 按钮**（避免取消子任务导致父任务被标记为 `failed` + `audio_job_inactive` 而非 `canceled`）。
    - **分析阶段（无独立子任务）**：仅提供查看章节/书籍入口，不暴露暂停、恢复或取消按钮。
    - **待确认（`awaiting_confirmation`）或失败（`failed`）**：不直接调用子 `audio_jobs` 的 `retry`，统一引导至章节预览/确认入口，走现有的 `POST /api/admin/books/<bookId>/reprocess`（`ChapterReprocess.start()`）接续流程，由服务端同步恢复父子状态。
- **待确认生命周期**：`tts_reprocess_jobs` 中 `status = 'failed'` 且 `error = 'confirmation_required'` 的记录，仅在该书尚无更新的同范围/后续 `tts_reprocess_jobs` 或已完成重处理取代它时，对外映射为 `awaiting_confirmation`（“待确认”）；已被后续任务取代的旧确认记录对外映射为 `superseded`（进入历史视图，不再滞留活动视图或误报为章节失败）。
- **稳定时间戳投影（无数据库迁移）**：`tts_reprocess_jobs` 与 `tts_reprocess_chapters` 无独立 `updated_at` 列时，采用确定性只读投影：`COALESCE(关联子 audio_jobs 最大 updated_at, 关联审计/书籍更新时间)`，配合固定 `id` 次序排序，保证轮询与重启后 `updated_at` 和排序稳定不抖动。
- **任务名称**：
  - 将“更新音频”改为更明确的“章节音频更新”。
  - “角色重录”继续表示指定角色或旁白的既有录音重录。
  - “范围补齐”表示指定章节范围的缺失录音补齐。
  - “自动补货”表示按收听进度触发的后台库存补齐（若尚未派发 `audio_jobs`，在单书摘要中显示为“库存待补需求”，不伪造任务 ID）。
  - 仅展示服务端可确定的范围与原因，不在客户端硬编码猜测。

### 章节状态网格判定表与优先级

章节格子显示这一章当前最高优先级的状态，由服务端基于当前内容版本与已发布配音计算：

| 状态 (`state`) | 图标/颜色 | 判定条件 |
| --- | --- | --- |
| `failed`（需处理） | 红色警告 | 当前章节存在未解决的失败任务（当前版本 `audio_jobs`、`tts_reprocess_chapters`（不含待确认与已取代记录）、`ai_analysis_jobs` 或 `tts_reading_jobs` 失败，且未被后续成功覆盖） |
| `audio_processing`（音频处理中） | 蓝色生成图标 | 当前章节被活动音频任务（`audio_jobs` 或处于音频阶段/待确认的 `reprocess`）覆盖；`queued`/`waiting` 时置 `queued: true`；`paused` 时置 `paused: true`；有效待确认时置 `awaiting_confirmation: true`（标签显式标明“待确认”，不显示为失败） |
| `analyzing`（分析中） | 蓝色加载图标 | 当前章节被活动分析任务（`ai_analysis_jobs`、`tts_reading_jobs` 或处于分析阶段/待确认的 `reprocess`）覆盖；`queued`/`waiting` 时置 `queued: true`；`paused` 时置 `paused: true`；有效待确认时置 `awaiting_confirmation: true` |
| `audio_ready`（可播放） | 绿色喇叭 | 当前内容分析已就绪，且当前版本音频状态为 `complete` |
| `analysis_ready`（待合成） | 黄色连接图标 | 当前内容分析已就绪，音频未齐（`empty` 或 `partial`）且无活动音频任务；若为 `partial`，置 `audio_partial: true` 并在无障碍文本与提示中标明“部分可播” |
| `reclaimed`（已回收） | 灰色禁用喇叭 | 当前版本音频已回收（`segments = 0` 且有回收标记），分析仍保留 |
| `empty`（未开始） | 灰色空格 | 当前版本尚未分析且无有效音频（若存在旧版遗留音频但当前分析缺失，提示“需重新分析”） |

优先级从高到低：

`failed` > `audio_processing` > `analyzing` > `audio_ready` > `analysis_ready` > `reclaimed` > `empty`

叠加角标规则：

- `queued: true`（仅用于 `analyzing` / `audio_processing`）：图标右下角显示时钟角标，表示排队等待中。
- `paused: true` / `awaiting_confirmation: true`：显示对应的已暂停或待确认标识及可访问文字，避免与“未开始”或“需处理/失败”混淆。
- 颜色不能单独表达状态，每个格子必须同时包含图标与完整可访问标签（含章节标题、状态及是否部分可播/排队/暂停/待确认）。

### 章节标题与点击行为

- 遵守现有章节显示约定：管理界面只显示章节标题，不向用户展示内部目录序号；服务端使用 `adminChapterTitle` 规则补齐标题（无标题时为“第 N 章”）。
- 网格中的 `ordinal` 仅用于排序、定位与跳转，不作为文本展示。标题过长时截断，悬停或聚焦时可读取完整标题。
- 点击章节格子使用 `chapterHref(book.id, ordinal, 'audio')` 跳转到现有章节工作区（`#books/<encodedBookId>/chapters/<ordinal>/audio`），复用现有“音频 / 分析 / 角色”标签与返回路径，不新增章节详情页。

### 繁忙与阻塞跳转

不新增单独的原因面板。任务或书本上的阻塞入口统一使用带参数的 hash URL：

```text
#tasks?view=active&blocked_by=<blockerDtoIds>
#tasks?view=active&book=<encodedBookId>
```

规则：

- **方向与 ID 规范化**：`blocked_by` 始终代表**阻塞方任务的可见 DTO ID**（单个或逗号分隔多个，例如全局 worker 满时列出正在占用的运行中任务 DTO ID，同书互斥时列出同书正在运行的任务 DTO ID）。若真实占用者是被折叠进 `reprocess:<r>` 的子 `audio_jobs`，服务端在生成 `blocked_by_ids` 时将其规范化为可见父 DTO ID `reprocess:<r>` 并去重，确保与活动列表中的任务 ID 一一对应。章节级的 `task_ids` / `primary_task_id` 采用同一规范化规则。
- **仅在存在任务阻塞者时生成链接**：只有确实存在占用资源的可见任务时才显示“查看阻塞任务”链接；若因供应商冷却、额度、存储空间或实时朗读占用而等待，直接显示等待原因（如“实时朗读占用中”），不生成无效跳转链接。
- **阻塞已解除时的空状态**：若跳转后 `blocked_by` 中的任务已结束或不存在，任务列表仍保持过滤状态，显示空结果及“阻塞任务已结束或不存在，可返回全部进行中任务”的链接，不得静默退回未过滤列表。
- **只读快照**：阻塞关系在每次请求时实时计算，不持久化。

## 页面结构

### 1. 路由与 URL 参数解析（`admin.moke.tsx`）

修复当前仅 `playback-quality` 拆分查询串的限制：

- 在 `admin.moke.tsx` 中统一将 `route` 拆分为 `pageRoute`（不含 `?`）与 `routeSearch`（`?` 后内容）。
- `resources(pageRoute)`、`section`、`current` 与 `AdminLayout` 均基于 `pageRoute` 判断。
- 向 `AdminTasks` 传入 `routeSearch`，使用 `URLSearchParams` 解析并校验参数：
  - 公共：`view`（`active` | `history`，默认 `active`）、`book`（映射到 API `book_id`）
  - 活动视图：`blocked_by`（逗号分隔的阻塞方 DTO ID）
  - 历史视图：`category`、`status`、`page`（页码，从 1 起）
- 切换视图、筛选条件或翻页时同步更新 hash 查询串，支持直接打开、刷新与浏览器前进/后退；非法查询参数安全忽略并回退默认值。

### 2. 任务中心（`AdminTasks.tsx`）

默认进入 `view=active`（“进行中”视图），页面顶部显示全局运行摘要：

- 后台合成 worker：`workers_used / workers_limit`（由服务端 `AudioJobs` 只读快照提供，不硬编码常量）
- 进行中任务数
- 排队中任务数
- 实时合成占用数（由服务端只读聚合 `managed_tts_attempts` / `tts_plan_work` 的 `reserved + running + committing` 提供，不使用 `playback.sources.live`）

当 URL 带 `book` 或 `blocked_by` 过滤时，顶部仍展示全局摘要并明确提示当前筛选条件及“清除筛选”入口。

活动列表按状态分组展示（进行中、排队中、已暂停、待确认、需处理），默认一次返回全部活动任务，不因 30 条分页截断；仅在页面可见时轮询。每条任务显示任务类型、书籍、范围、当前阶段、进度、等待/失败原因、阻塞任务跳转链接（如有可见任务阻塞）及当前任务与阶段实际支持的操作按钮（例如普通音频任务支持暂停/恢复/取消/重试；折叠重处理任务按分阶段分动作路由表仅在音频阶段提供暂停/恢复、在待确认或失败时引导重处理接续）。

历史记录移至独立标签（`view=history`）：

- 仅展示终态记录，保留现有 `category`、`status`、`book` 筛选、30 条分页与详情入口。
- 默认不轮询。

### 3. 书本章节总览（`AdminChapters.tsx`）

宿主明确为 `AdminChapters`（`#books/<bookId>/chapters` 无 `ordinal` 视图，即书库点击书籍进入的默认页面），而非 `BookDetail`（`#books/<id>/info/<action>`）。

在 `AdminChapters` 概览区（移动端置于顶部，桌面端在未选定具体章时展示于主区域，与现有目录入口衔接）展示本书“任务与库存总览”：

- 最近收听章节（来自服务端新增的 `focus_ordinal`）
- 音频已备至章节、连续可播章节数
- 自动补货状态与暂停/恢复按钮（含无 `audio_jobs` 时的“库存待补需求”提示）
- 本书活动任务摘要（列出自动补货、角色重录、范围补齐、章节音频更新等任务及状态，支持多任务同时展示）
- 进入 `#tasks?view=active&book=<encodedBookId>` 的快捷入口
- 章节状态网格：一次加载整本书全部章节状态，复用 `react-window` 虚拟化以支持 2000 章以上长书及移动端流畅滚动。

### 4. `#audio-jobs` 路由迁移表

不删除任务详情页，仅移除无 `jobId` 的“自动准备”汇总入口与全站旧引用：

| 原路由 / 引用位置 | 迁移后行为 |
| --- | --- |
| `#audio-jobs`（无 `bookId` / `jobId`） | 重定向至 `#tasks?view=active`；移除 `AdminTasks.tsx` 顶部的“自动准备”跳转卡片 |
| `#audio-jobs/<bookId>`（无 `jobId`） | 重定向至 `#books/<encodedBookId>/chapters`（本书章节与库存总览） |
| `#audio-jobs/<bookId>/<jobId>` | **保留**，继续用于查看单个音频或朗读分析任务详情 |
| `AdminAudioStorage.tsx`（“查看音频库存”） | 改链至 `#tasks?view=active` |
| `AdminAudioForm.tsx`（`mode === 'fill'` 返回链接） | 改链至 `#books/<encodedBookId>/chapters`（有 `bookId` 时）或 `#tasks?view=active` |
| `AdminBookCast.tsx`（`returnTo === 'stock'`） | 返回 `#books/<encodedBookId>/chapters` |
| `AdminPlaybackQualityViews.tsx`（`audioJobsHref(incident.book_id)`） | 改链至 `#books/<encodedBookId>/chapters` |
| `AdminCastRegeneration.tsx`（`#audio-jobs/<bookId>`） | 改链至 `#books/<encodedBookId>/chapters` |
| `AdminBookTaskBoard.tsx`（`#audio-jobs` “全部书籍”） | 随汇总页退场一并移除，改为引导至 `#tasks?view=active` |

## 接口收敛

不新增 API 端点，只扩展现有两个只读接口。

### 扩展 `GET /api/admin/tasks`

新增查询参数（均做严格校验，非法 `view`、超长或含控制字符的 `book_id` / `blocked_by` 返回 `400`）：

- `view`：`active` | `history`（省略时保持原混合状态与分页行为，不破坏现有未传参调用）
- `book_id`：按书过滤
- `blocked_by`：逗号分隔的阻塞方 DTO ID 列表；活动视图仅返回 DTO ID 命中该列表的活跃任务（无命中时返回空数组，不回退）

`view=active` 行为：

- 在返回前完成活动任务聚合与过滤，忽略 `limit`/`offset` 并返回全部匹配活动任务，`next_offset` 恒为 `null`。
- 包含 `audio_jobs`、`ai_analysis_jobs`、`tts_reading_jobs`、`tts_reprocess_jobs`（折叠其已派发的子 `audio_jobs`）及活动导入/清理草稿（含 `invalid_preview`）。
- 每条任务补充：`wait_reason`（经 `jobReason` 净化的原因码）、`blocked_by_ids`（经规范化后的可见阻塞方 DTO ID 列表，仅快照计算）。
- 顶层补充 `summary`：`workers_used`、`workers_limit`、`running_count`、`queued_count`、`immediate_active_count`。
- 严格只读：统计有效租约时检查 `lease_until > now`，不调用 `#recoverJobs()` 或触发任何写入/派发。

`view=history` 行为：

- 仅返回终态记录，保持 30 条分页（`limit` / `offset` / `next_offset`）与 `category`、`status`、`book_id` 过滤。

### 扩展 `GET /api/admin/tasks/books?book_id=<id>`

在指定 `book_id` 时：

- 优化查询：仅查询该书库存与状态，不调用全站 `inventory.list()`；音频状态查询提取只读路径（使用读事务，避免 `BEGIN IMMEDIATE` 写锁竞争）。
- `replenishment` 补充 `focus_ordinal: number | null`（来自 `AudioInventory`），支持一次请求渲染“最近收听”。
- 新增 `active_tasks` 数组（`{ id, kind, status, reason, range_label, retry_at }[]`），解决单书多任务时原有单一 `synthesis` 字段遗漏其他任务的问题。
- 新增 `chapters` 数组（按 `ordinal` 升序）：

```text
chapters: [
  {
    ordinal: 1,
    title: "第 1 章",
    state: "analysis_ready",
    queued: false,
    paused: false,
    awaiting_confirmation: false,
    audio_partial: false,
    task_ids: ["..."],
    primary_task_id: "...",
    reason: "capacity"
  }
]
```

其中 `primary_task_id` 与最高优先级 `state` 对应（均已规范化为可见 DTO ID），`task_ids` 包含影响该章的活动/未解决失败任务 ID。

### 契约与类型同步

- 更新 `contract/paths/reports.yaml`（由 `contract/openapi.yaml` 引用）：为活动视图拆分 `ActiveTaskPage`（其 `tasks` 不设置 `maxItems` 上限、`next_offset` 恒为 `null`）或直接移除活动响应中的 `maxItems` 限制（历史与省略 `view` 的分页响应保留 `maxItems: 100`），并补充 `view`、`blocked_by`、`summary`、`focus_ordinal`、`active_tasks` 与 `chapters` 定义。
- 重新生成 `client/apps/readest-app/src/contract-types/generatedApiTypes.ts`。
- 同步更新 `client/apps/readest-app/src/services/privateBookshelf/adminTasks.ts` 中的手写类型与请求参数。
- 将新增等待原因码同步加入服务端 `jobReason` 允许清单与前端 `AdminAudioUi.tsx` 的 `taskReason` 映射。

## 实施顺序

1. 服务端实现只读 worker/实时合成快照、活动任务聚合（含 `tts_reprocess_jobs` 折叠、稳定时间戳投影、`invalid_preview` 活动归属）及阻塞关系规范化计算。
2. 服务端实现单书只读章节网格聚合、`focus_ordinal` 与 `active_tasks` 扩展。
3. 扩展 `GET /api/admin/tasks`（含参数校验、`view=active`/`history`、省略 `view` 兼容）与 `GET /api/admin/tasks/books` 路由处理。
4. 更新 `contract/paths/reports.yaml`、生成类型、手写服务类型与原因码映射。
5. 修改 `admin.moke.tsx` 统一拆分 hash 路径与查询参数，配置 `#audio-jobs` 迁移与重定向。
6. 重构 `AdminTasks.tsx` 为“进行中 / 历史记录”双视图及顶部摘要、阻塞过滤与全量 URL 状态同步。
7. 在 `AdminChapters.tsx` 实现任务与库存总览及虚拟化章节状态网格，更新全站关联链接（含 `AdminCastRegeneration.tsx` 等）。
8. 补充并运行服务端测试、前端组件/路由测试、契约检查、构建与卫生检查，随后按受管脚本部署到测试站并验证。

## 验收项

- **路由与参数**：直接打开 `#tasks?view=active&blocked_by=<id>`、`#tasks?view=active&book=<id>` 与历史筛选分页 URL，刷新及浏览器前进/后退均正确恢复状态；含特殊字符的 `bookId` 正确编解码；非法查询参数安全回退或返回 `400`。
- **活动视图、分页与契约**：`view=active` 在超过 100 条活动任务（例如 101+ 条）时完整返回且不违反 OpenAPI 契约，并静态断言活动响应 schema 的 `tasks` 不存在有限 `maxItems`；`view=history` 仅返回终态且不轮询；省略 `view` 保持原有兼容行为；`invalid_preview` 草稿留在活动视图。
- **重处理与多任务**：`tts_reprocess_jobs` 的分析阶段（仅展示受支持操作，无暂停/恢复/取消按钮）、音频等待、子 `audio_jobs` 暂停与恢复（验证活动“已暂停”分组、单书 `active_tasks`、章节网格 `paused: true` 与恢复按钮一致，且不暴露会导致父任务误变 `failed` 的子任务取消按钮）、有效 `confirmation_required`（映射为待确认）、失败后经现有 `reprocess` 接续恢复（父子状态一起恢复，不单独调子任务 `retry`）、被取代旧确认记录（映射为 `superseded`）、稳定 `updated_at` 排序均正确反映；父子任务不重复展示；同书/同章多任务同时存在时不丢失。
- **阻塞与占用**：顶部显示准确的 `workers_used / workers_limit`（来自 `AudioJobs` 常量）和 `immediate_active_count`；点击“查看阻塞任务”准确展示规范化后的阻塞方任务（含折叠子任务场景）；阻塞任务已结束或不存在时显示明确空状态；无任务阻塞者（如供应商冷却）不生成无效阻塞链接。
- **书本章节网格**：一次请求同时渲染 `focus_ordinal`（最近收听）、本书活动任务摘要及整书章节网格；覆盖 `failed`、`audio_processing`、`analyzing`、`audio_ready`、`analysis_ready`（含 `audio_partial`）、`reclaimed`、`empty` 及 `queued`/`paused`/`awaiting_confirmation` 标记；2000 章长书虚拟化滚动正常；不展示内部目录序号；不泄漏供应商凭据或内部信息。
- **入口迁移**：全站静态搜索无非详情 `#audio-jobs` 链接残留，旧非详情入口正确重定向，`#audio-jobs/<bookId>/<jobId>` 详情路由仍正常工作。
- **工程门禁**：按 `docs/RELEASE_CHECKLIST.md` 运行服务端完整测试、客户端类型检查与测试、`check:api-types`、隔离 `build:reader` 与 `node scripts/scan-hygiene.mjs` 全部通过；按受管发布流程部署到测试站后，核对健康检查结果并验证实际页面。
