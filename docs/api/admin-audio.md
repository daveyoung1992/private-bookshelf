# 管理後台音頻庫存、任務、儲存與章節媒體

所有操作須提供 `Authorization: Bearer <access_token>`，且當前帳號須為 `admin`。管理檢視可存取未上架的書籍，使用管理員身分及當前內容版本校驗。讀者的書籍 ACL 不適用於這組操作。有效登入但角色不足回 `403`。章節刪除在讀取請求體後還會重新驗證原管理員身分。跨源請求僅向站點設定的精確 Origin 提供 CORS 授權，片段路徑另允許 `Range` 請求頭並公開範圍響應頭。這 15 個操作沒有 `/api/capabilities` 旗標前置條件，建立音頻任務及其恢復、重試需要已啟用且允許儲存的托管 TTS 帳戶。 [OpenAPI](../../contract/paths/admin-audio.yaml)

| 操作 | 成功響應 |
| --- | --- |
| `GET /api/admin/tts/inventory` | `200` `inventory` 全部有效庫存登記 |
| `POST /api/admin/tts/inventory/{bookId}/pause` | `200` `inventory` 暫停後的全部庫存 |
| `POST /api/admin/tts/inventory/{bookId}/resume` | `200` `inventory` 恢復後的全部庫存 |
| `GET /api/admin/tts/audio-jobs` | `200` `jobs` 任務清單 |
| `POST /api/admin/tts/audio-jobs` | `202` `job` 新建立的任務 |
| `GET /api/admin/tts/audio-jobs/{jobId}` | `200` `job` 單一任務 |
| `POST /api/admin/tts/audio-jobs/{jobId}/action` | `200` `job` 操作後的任務 |
| `GET /api/admin/tts/audio-storage` | `200` 儲存報告 |
| `PUT /api/admin/tts/audio-storage/policy` | `200` 新政策下的儲存報告 |
| `POST /api/admin/tts/audio-storage/cleanup/preview` | `200` 選擇清理預覽 |
| `POST /api/admin/tts/audio-storage/cleanup` | `200` 清理結果及用量 |
| `GET /api/admin/tts/books/{bookId}/audio` | `200` 分頁章節庫存 |
| `GET /api/admin/tts/books/{bookId}/audio/{ordinal}` | `200` 章節媒體詳情 |
| `GET /api/admin/tts/books/{bookId}/audio/{ordinal}/clips/{clipId}` | `200` 完整錄音或 `206` 位元組範圍 |
| `DELETE /api/admin/tts/books/{bookId}/audio/{ordinal}` | `200` 刪除錄音結果 |

路徑中的識別碼使用 URL encoding。`ordinal` 必須是無前置零的十進位正安全整數。帶有請求體的操作使用 `application/json`，上限為 64 KiB，服務端按 JSON 解析位元組，沒有另行驗證請求 Content-Type。所有 JSON 回應均為 `application/json; charset=utf-8`，JSON 及片段位元組回應均帶 `Cache-Control: no-store`。客戶端只對冪等 GET 進行有界重試。改動庫存、任務、政策及刪除錄音的成功操作均記錄管理審計。

## 自動庫存

`GET /api/admin/tts/inventory` 無請求參數。回應中的 `inventory` 為目前有效庫存登記陣列，查無登記時為空。每筆包含以下欄位。

| 欄位 | 類型與含義 |
| --- | --- |
| `book_id` | 字串，書籍識別碼 |
| `priority` | 整數，庫存不足警示形成的排程優先級 |
| `positions` | 整數陣列，各需求視窗的收聽章序號，去重且升序 |
| `focus_ordinal` | 整數或 `null`，最近有效收聽位置 |
| `continuous_ready` | 整數，各視窗從收聽位置之後連續完整錄音的章數取最小值 |
| `continuous_end` | 整數或 `null`，從焦點之後（無焦點時從首章）連續完整錄音的末章 |
| `target`、`allocated` | 整數，需求視窗去重後的目標章數及容量分配得到的章數 |
| `playable_ms` | 數字或 `null`，最短可估算連續收聽時間，單位毫秒，按播放倍率換算 |
| `next_ordinal` | 整數或 `null`，下一個可排程生成的章序號 |
| `paused` | 布林值，是否暫停自動補充 |
| `reason` | 字串或 `null`，例如 `paused`、任務的 `error` 或 `status`、`capacity`、`failed`，目前可排程或無缺口時為 `null` |
| `chapter_titles` | 以章序號字串為鍵的章名映射，包含 `positions`、`continuous_end`、`next_ordinal` 中可查得的章名 |

`POST .../inventory/{bookId}/pause` 和 `POST .../inventory/{bookId}/resume` 都可以省略請求體或傳 `{}`。服務端解析任何已提供的 JSON，其內容不參與操作。書籍須已出現在有效庫存清單中，否則回 `404`，`error` 為 `inventory not found`、`code` 為 `not_found`。成功回傳新的完整 `inventory` 陣列。暫停意圖持久保存，暫停自動任務中 `queued`、`running`、`waiting` 的任務，恢復時根據租約及重試時間調整為 `running`、`waiting` 或 `queued` 並喚醒排程器。這些操作只作用於自動庫存任務，舊式整書任務除外。手動範圍任務仍可執行。

## 音頻生成任務

### 建立與查詢

`GET /api/admin/tts/audio-jobs` 接受可選的字串 query `book_id`，按精確識別碼篩選。省略時列出所有書籍的任務，按建立順序倒序，包含自動及歷史任務，無分頁。`GET .../audio-jobs/{jobId}` 回傳單一任務。書籍篩選無結果時 `jobs` 為空陣列，單筆識別碼不存在則回 `404 audio_job_not_found`。

`POST /api/admin/tts/audio-jobs` 的 JSON 必須帶 `book_id` 和 `selection`，可選 `format`。`book_id` 為非空字串，首尾不可有空白，最多 200 個 UTF-16 code unit。只接受 `selection.kind: range`，`start`、`end` 為含首尾的正安全整數章序號，且 `start <= end`、兩端章節都須存在。`format` 省略時為 `riff-24khz-16bit-mono-pcm`，指定時也只接受此值。根物件及 `selection` 拒絕未知欄位。

```json
{
  "book_id": "example-book",
  "selection": { "kind": "range", "start": 2, "end": 4 },
  "format": "riff-24khz-16bit-mono-pcm"
}
```

服務端驗證當前發布的內容、分析和配音，建立新任務並固定版本。章節分析或選角未就緒時可在背景等待，`202` 表示已入隊，任務本身的 `status` 初始為 `queued`。每次成功建立都產生新的任務識別碼，故不可自動重送建立請求。成功回應如下，實際進度透過任務查詢取得。

```json
{
  "job": {
    "id": "00000000-0000-4000-8000-000000000001",
    "book_id": "example-book",
    "content_version": 1,
    "analysis_revision_id": "example-analysis",
    "cast_revision_id": "example-cast",
    "format": "riff-24khz-16bit-mono-pcm",
    "selection": { "kind": "range", "start": 2, "end": 4 },
    "chapter_start": 2,
    "chapter_end": 4,
    "status": "queued",
    "error": null,
    "retry_at": null,
    "created_at": "2026-01-01T00:00:00.000Z",
    "updated_at": "2026-01-01T00:00:00.000Z",
    "finished_at": null,
    "actions": ["pause", "cancel"],
    "progress": {
      "chapters_total": 3,
      "chapters_planned": 0,
      "chapters_completed": 0,
      "segments_total": 0,
      "segments_completed": 0,
      "current_chapter_ordinal": 2
    }
  }
}
```

所有查詢和操作回應使用同一 `job` 結構，可能包含下列差異。

- `selection` 也可為歷史 `{ "kind": "first", "count": n }`、`{ "kind": "all" }` 或其他管理流程建立的 `{ "kind": "recordings", "count": n }`。`recordings` 任務省略 `chapter_start`、`chapter_end`，其餘任務帶範圍欄位。
- `status` 為 `queued`、`running`、`paused`、`waiting`、`ready`、`failed`、`canceled` 或 `superseded`。`error` 是等待或失敗的領域碼或 `null`，例如 `chapter_analysis_pending`、`chapter_cast_pending`、`capacity`、`quota`、`rate_limit`、`storage_full`、`render_failed`。`retry_at` 和 `finished_at` 為 ISO 時間或 `null`。
- `progress` 的章節及片段計數均為整數。`current_chapter_ordinal` 優先顯示已規劃而未完成的章節，否則顯示最早未完成章節。等待章節分析、配音或無剩餘章等情形為 `null`。
- 可選的 `retry_count`、`max_retries`（10）表示生成／發布重試計數與上限。`dispatch_count`、`max_dispatches_per_segment`（11）表示當前工作鍵的已派發次數與上限。相應計數大於零才提供該組欄位。
- 原有重生成任務可帶 `regeneration` 物件，其中可選的 `character_id` 為角色識別碼、`null`（旁白）或省略（全部角色）。差異計劃任務可帶 `diff_id`。尚有替換錄音在 staging 時可帶 `replacement: { chapter_ordinal, completed_segments, total_segments }`，三個欄位均為整數。

### 操作任務

`POST .../audio-jobs/{jobId}/action` 接受物件 `{"action":"pause"}`，`action` 只可為 `pause`、`resume`、`cancel` 或 `retry`，額外欄位忽略。每次操作前以最新回應的 `actions` 為準。

| 當前 `status` | 一般可用操作 |
| --- | --- |
| `queued`、`running`、`waiting` | `pause`、`cancel` |
| `paused` | `resume`、`cancel` |
| `failed` | `retry`、`cancel` |
| `ready`、`canceled`、`superseded` | 空陣列 |

舊式整書任務的 `actions` 為空。失敗的自動任務、達派發上限（`dispatch_limit`）的任務及差異已失效（`diff_stale`）的任務只可取消。暫停會保留已排定的等待時間，恢復時若仍帶重試時間可回 `waiting`，若仍有執行租約可回 `running`，其餘為 `queued`。取消會丟棄未發布的 staging 資源、中止任務，已發布錄音仍可使用。重試重置重試計數及嘗試狀態，必要時重新建立過期替換資源。自動任務的暫停、取消會暫停該書庫存，恢復則解除庫存暫停。成功操作回 `200` 及更新後的 `job`。

建立任務、恢復或重試可能回 `503 storage_disabled`。重生成及差異任務的恢復、重試還會立即重新檢查原請求人、發布版本及重生成範圍，普通生成任務則在背景執行時驗證版本。任務 JSON 中的生成失敗或等待碼屬背景任務狀態，透過 `200` 查詢取得。

## 音頻儲存報告與清理

### 查詢報告、設定水位

`GET /api/admin/tts/audio-storage` 接受可選的 query `mode`。`mode=selection` 列出全部具有可用錄音且符合初步回收條件的手動候選，即使目前未達高水位。省略或其他值使用當前水位政策，按需要回收的容量選取候選。兩種模式都回傳以下欄位。

| 欄位 | 類型與含義 |
| --- | --- |
| `usage` | 儲存用量物件，見下表 |
| `target_bytes` | 整數，按水位及主機空間計算當前回收目標 |
| `reclaimable_bytes` | 整數，估計可釋放的總位元組數，政策模式另計孤立檔案 |
| `candidates` | 候選錄音陣列，包含章節版本、`recording_id`、`reason`、`bytes`、`reclaimable_bytes` |
| `protected` | 受保護錄音陣列，包含章節版本及 `reason` |
| `policy` | `high_watermark`、`low_watermark` 兩個數字，為容量比例 |
| `selection_limit` | 整數 `100`，單次手動預覽的錄音數上限 |

`usage` 的統計欄位如下。

| 欄位 | 類型與含義 |
| --- | --- |
| `storage_available` | 布林值，是否取得磁碟空間資訊 |
| `capacity_bytes` | 整數，音頻儲存容量上限 |
| `high_watermark_bytes`、`low_watermark_bytes` | 整數，容量乘以相應水位後向下取整 |
| `host_free_bytes` | 整數或 `null`，主機剩餘空間 |
| `minimum_free_bytes` | 整數，主機應保留的可用空間 |
| `reserved_bytes` | 整數，執行中的租約預留空間 |
| `used_bytes`、`orphan_bytes` | 整數，實體已用空間（去重）及其中孤立檔案空間 |
| `objects` | 整數，有引用或租約保護的實體物件數 |
| `needs_cleanup` | 布林值，有回收空間需求、孤立檔案或過期播放快照 |
| `playback_30_days` | 物件，含整數 `shared_requests`、`live_requests`，最近 30 個 UTC 日的共享／即時播放次數 |
| `chapters` | 陣列，章節版本及錄音狀態、計數、大小，包含歷史版本，排除播放快照 |

章節版本欄位包含字串 `book_id`、`cast_revision_id`、`chapter_title` 及整數 `content_version`、`chapter_ordinal`。版本化錄音另帶 `plan_revision_id`、`manifest_id`、`format` 三個字串。`chapter_title` 只取當前內容版本的非空白章名，歷史版本及缺少章名時為空字串。`usage.chapters` 中每筆還有 `status`（`empty`、`partial`、`complete`、`reclaimed`）、整數 `segments`、整數或 `null` 的 `expected_segments`、整數 `bytes`。

候選錄音的 `recording_id` 為 64 個小寫十六進位字元，識別個別章節錄音版本；`reason` 為 `cold_book` 或 `completed_chapter`。`bytes` 為該錄音去重後的位元組數，`reclaimable_bytes` 為按候選次序移除引用後該筆可額外釋放的估算量。多章可引用同一媒體物件。保護清單的 `reason` 為 `pinned`、`read_lease`、`write_reservation`、`active_window`、`playback_incomplete`、`staging`、`rollback` 或 `inventory`。

`PUT /api/admin/tts/audio-storage/policy` 必須同時帶兩個數字且僅可帶以下欄位，滿足 `0 <= low_watermark < high_watermark <= 1`。

```json
{ "high_watermark": 0.85, "low_watermark": 0.7 }
```

保存成功後回新的完整儲存報告，使用政策模式。水位變動會重置原有回收到低水位的狀態，按新政策重新計算。未另外設定時預設高水位 0.85、低水位 0.7。欄位、範圍、額外屬性不合法回 `400 invalid_audio_watermarks`。

### 選擇錄音預覽及執行

`POST /api/admin/tts/audio-storage/cleanup/preview` 的請求體僅接受 `recording_ids` 陣列，長度 1 至 100，元素須為相異的 64 個小寫十六進位字元。識別碼從 `mode=selection` 候選清單取得。服務端重新核對全部選擇，並檢查章節收聽、工作、引用及檔案等狀態。任意選擇不再符合回收條件時回 `409 audio_recordings_changed`。

```json
{
  "recording_ids": ["aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"]
}
```

成功預覽回傳如下三個欄位。`expires_at` 是 Unix 毫秒時間，建立後五分鐘到期。預覽與管理員帳號及選中錄音狀態綁定。

```json
{
  "preview_id": "00000000-0000-4000-8000-000000000002",
  "expires_at": 1767225900000,
  "reclaimable_bytes": 48044
}
```

`POST /api/admin/tts/audio-storage/cleanup` 有兩種輸入形式。省略請求體或傳 `{}` 時，服務端按執行時的儲存水位政策及保護狀態清理，包含可回收的孤立檔案。傳預覽識別碼時執行手動選擇清理，物件中只可包含 `preview_id`，須為預覽回應的 36 字元 UUID。

```json
{ "preview_id": "00000000-0000-4000-8000-000000000002" }
```

選擇清理要求同一管理員、預覽仍有效且所有錄音、引用、檔案和保護狀態仍符合預覽。預覽已使用、失效、屬於其他管理員或錄音發生變更時回 `409 audio_cleanup_preview_stale`。成功移除所選引用會消耗預覽。兩種清理模式都回 `200`，結果含整數 `reclaimed_bytes`（實際釋放位元組數）、`remaining_target_bytes`（尚未達成的政策回收目標，選擇模式固定為 0）、`reclaimed`（章節版本陣列）和 `usage`（最新儲存用量）。實體檔案有其他引用或租約時會保留，故實際回收量可能低於預覽。清理請求不可自動重送。

## 書籍錄音列表及單章詳情

### 章節列表

`GET /api/admin/tts/books/{bookId}/audio` 回傳當前內容版本的錄音引用索引，包含欠缺錄音的章節，按章序號升序。支援以下 query。

| 欄位 | 約束 |
| --- | --- |
| `page` | 正整數，1 至 9999999，預設 1 |
| `per_page` | 正整數，1 至 100，預設 50 |
| `status` | `empty`、`partial`、`complete`、`reclaimed`、`failed`，省略或空字串為全部 |
| `q` | 對章名進行 NFKC 正規化、移除空白、轉小寫的子字串搜尋，正規化後最多 300 個 UTF-16 code unit |

分頁數字使用十進位且無前置零，顯式空值不合法。查詢無效回 `400 invalid_cast`。回應包括 `content_version`（整數）、`cast_revision_id`（字串或 `null`）、`total_chapters`、`filtered_total`、`page`、`per_page`（整數）和 `chapters`（陣列）。頁碼超過末頁時 `chapters` 為空陣列。書籍不存在回 `404 book_not_found`。

`chapters` 的每一筆包含整數 `chapter_ordinal`、字串 `title`、字串 `status`、整數 `segments`、整數或 `null` 的 `expected_segments` 及整數 `bytes`。空白章名以「第 N 章」顯示。`segments` 計數當前錄音引用，`bytes` 按媒體物件去重。`failed` 可表示固定版本的音頻任務在該章失敗；其他狀態表示無錄音、部分錄音、完整錄音或已回收。尚無對應配音版本時 `cast_revision_id` 為 `null`。若分析過時但配音仍屬當前內容版本，管理員可檢視該已發布錄音。

### 單章媒體詳情

`GET /api/admin/tts/books/{bookId}/audio/{ordinal}` 回傳單一章節錄音與分析審閱資料，無 query。章節庫存欄位與上節相同（`chapter_ordinal`、`title`、`status`、`segments`、`expected_segments`、`bytes`）。詳情會核對實體音頻物件，舊錄音可能缺失或損壞，因此詳細狀態和列表引用索引的統計可能有差異。無錄音的章節仍可取得詳情。書籍或章節不存在回 `404 chapter_not_found`。

| 其他欄位 | 類型與含義 |
| --- | --- |
| `book_id`、`content_version` | 字串、整數，當前章節內容版本 |
| `cast_revision_id`、`manifest_id` | 字串或 `null`，對應已發布配音及當前錄音清單 |
| `media_revision` | 64 個小寫十六進位字元，當前內容版本該章的錄音引用狀態摘要 |
| `can_delete` | 布林值，存在錄音引用且目前沒有工作或收聽保護 |
| `clips` | 片段陣列，見下表 |
| `last_generated_at` | ISO 時間或 `null`，可用錄音最後生成時間 |
| `analysis` | 物件，含布林值 `ready` 和 `lines` 陣列，未有已發布單章分析時為空行陣列 |
| `roles` | 陣列，最新分析行中的已知角色及對應配音 |
| `analysis_pending_audio` | 布林值，最新單章分析修訂尚未進入當前錄音計劃 |
| `analysis_changed` | 布林值，有錄音及已存錄音計劃，且其輸入摘要與最新審閱計劃不同 |

`clips` 包含錄音清單中的片段，缺少錄音的預期片段也可出現在清單中。歷史錄音可使用原有片段範圍。每一片段帶以下欄位。

| 欄位 | 類型與含義 |
| --- | --- |
| `id` | 字串，形如 `text-0-12-<64位雜湊>`，綁定範圍及音頻物件 |
| `position` | 整數，從 0 開始的清單位置 |
| `source` | `heading` 或 `text` |
| `start`、`end` | 整數，在選定來源內的 UTF-16 座標 `[start, end)` |
| `text` | 字串，該範圍原文 |
| `character_id` | 字串或 `null`，角色識別碼，旁白或未知角色可為 `null` |
| `actual_voice_id` | 字串或 `null`，實際錄音的站內音色識別碼 |
| `ready` | 布林值，錄音可讀取 |
| `bytes` | 整數，片段錄音大小 |
| `duration_ms` | 整數或 `null`，有可驗證時長時四捨五入為毫秒 |
| `audio_path` | 字串或 `null`，本站受保護片段路徑 |

片段未就緒時 `bytes` 為 0，`actual_voice_id`、`duration_ms`、`audio_path` 為 `null`。`analysis.lines` 同樣包含 `position`、`source`、`start`、`end`、`text`、`character_id`，另有 `expression`（`null` 或包含部分以下欄位的物件）。

- `volume` 為 `soft`、`normal`、`loud`。
- `delivery` 為 `normal`、`whisper`、`shout`、`restrained`。
- `speed` 為 `slow`、`normal`、`fast`。
- `emotion` 為 `neutral`、`calm`、`happy`、`sad`、`angry`、`fearful`、`excited`、`anxious`。

錄音片段和最新分析行的範圍及角色可能不同，按各自清單位置和原文座標檢視。每筆 `roles` 帶字串 `character_id`、`name`，字串或 `null` 的 `voice_id`（綁定音色或群組，未單獨綁定時可用旁白），及字串陣列 `actual_voice_ids`（該角色已有錄音使用的實際音色）。讀取詳情使用現有分析和錄音資料進行審閱，不派發分析或合成。

### 讀取片段音頻

`GET .../audio/{ordinal}/clips/{clipId}` 使用詳情中 `ready: true` 的 `audio_path`，仍須 Bearer admin。服務端核對片段識別碼、當前章節錄音及檔案，持有讀取租約，期間每 30 秒嘗試續租，響應完成或關閉時釋放。缺失、已改變或損壞的錄音回 `404 audio_not_found`。讀取既有錄音不產生合成或分析任務，也不提交收聽活動。回應保留錄音原始 `Content-Type`，通常為 `audio/x-wav` 或 `audio/wav`，歷史錄音可能為其他 `audio/*` 類型。

不帶 Range 時回 `200` 全部位元組。`Range: bytes=0-1023`、`bytes=1024-`、`bytes=-512` 等單段範圍回 `206`，含首尾位元組，超過尾端的終點會截至檔案末尾。`Content-Length` 為本次回應位元組數，`206` 另有 `Content-Range: bytes <start>-<end>/<size>`。兩者均帶 `Accept-Ranges: bytes`、`Cache-Control: no-store`、`X-Content-Type-Options: nosniff`。格式錯誤（含多段、倒序、超過安全整數）回 `400`，範圍起點越界或零長度後綴回 `416`，兩者的 JSON 為 `{"error":"invalid_range","code":"invalid_range"}` 且帶 `Accept-Ranges: bytes`；`416` 另帶 `Content-Range: bytes */<size>`。

### 刪除單章錄音

`DELETE /api/admin/tts/books/{bookId}/audio/{ordinal}` 必須帶 JSON，僅接受 `confirm: true` 與詳情回傳的 `media_revision`（64 個小寫十六進位字元）。

```json
{
  "confirm": true,
  "media_revision": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
}
```

服務端重新驗證登入和管理員身分，核對摘要，檢查章節收聽、生成／重處理任務、媒體租約及 staging 保護。`can_delete` 是讀取當時的提示，刪除時仍重新檢查。摘要變更回 `409 media_changed`，正被保護回 `409 chapter_audio_conflict`。無錄音引用且沒有回收標記回 `404 audio_not_found`。

刪除範圍覆蓋該章當前內容版本所有配音或媒體清單版本（含保留版本）的錄音引用。先提交引用刪除、回收標記及音色固定資訊清除，再回收無其他引用的檔案。庫存會重新計算，回收標記可避免閒置時自動補錄。回應包含章序號、固定狀態 `reclaimed`、移除引用數及實際釋放位元組數。仍被其他章節引用的物件會保留，因此 `reclaimed_bytes` 可為 0。已回收的章節在無保護且 `media_revision` 仍匹配時可以再次成功回應 `200`，此時 `removed_segments` 可為 0。

```json
{
  "chapter_ordinal": 2,
  "status": "reclaimed",
  "removed_segments": 3,
  "reclaimed_bytes": 0
}
```

## 錯誤響應

標準失敗響應為 JSON，包含字串 `error` 和 `code`。通用錯誤使用 HTTP 狀態對應碼，有領域碼時予以保留。除片段範圍查詢的特殊響應頭外，以下狀態均使用該結構。POST、PUT 的 JSON 大小及格式在管理員路由之前檢查，DELETE 章節媒體先檢查管理員及章序號，再讀請求體。

| 狀態 | `code` 與情形 |
| --- | --- |
| `400` | `bad_request` 為 URL 編碼、JSON 解析或所需 JSON 物件格式不合法。庫存操作只檢查 JSON 解析及路徑 |
| `401` | `unauthorized`，`error` 為 `authentication required`，登入缺失、過期或失效 |
| `403` | `forbidden`，`error` 為 `admin only` 或 `administrator required`，角色不足或刪除時管理員身分改變。音頻任務重新驗證原請求人失效時可為 `admin_required` |
| `413` | `payload_too_large`，JSON 超過 64 KiB |
| `500` | `internal_error`，服務端內部錯誤 |

以下列出各操作的具體領域錯誤。若 `error` 本身為領域碼，`error` 通常與 `code` 相同。`BookCastError`、`PlanConflict` 等的 `content_changed` 使用 `error: book content version changed`。

| 操作 | 狀態與領域碼 |
| --- | --- |
| 庫存 pause／resume | `404 not_found`（`inventory not found`） |
| 任務建立 | `400 invalid_audio_job`、`invalid_selection`、`unsupported_format`；`404 book_not_found`；`409 analysis_not_published`、`cast_not_published`、`content_changed`、`analysis_changed`；`503 storage_disabled` |
| 單一任務查詢 | `404 audio_job_not_found` |
| 任務 action | `400 invalid_audio_job_action`（未知操作值）；`404 audio_job_not_found`；`409 invalid_audio_job_action`（當前狀態不允許）、`diff_stale` 等版本或替換衝突；`503 storage_disabled`。恢復及重試也可能因原請求人、書籍、章節或版本校驗回 `403 admin_required`、`404 book_not_found`／`chapter_not_found`、`409 content_changed`／`analysis_changed`／`cast_changed`／`regeneration_overlap` 等 |
| 水位設定 | `400 invalid_audio_watermarks` |
| 清理預覽 | `400 invalid_audio_recordings`、`409 audio_recordings_changed` |
| 清理執行 | `400 invalid_audio_cleanup_preview`、`409 audio_cleanup_preview_stale` |
| 書籍錄音列表 | `400 invalid_cast`、`404 book_not_found` |
| 單章詳情 | `400 invalid_request` 或 `invalid_anchor`；`404 chapter_not_found` 或 `book_not_found`；`409` 計劃、版本、媒體衝突（如 `plan_changed`、`diff_stale`、`content_changed`、`layout_mismatch`）；`422 unsplittable` |
| 片段讀取 | `400 invalid_request` 或 `invalid_range`；`404 chapter_not_found` 或 `audio_not_found`；`416 invalid_range` |
| 刪除單章 | `400 invalid_request`；`404 chapter_not_found` 或 `audio_not_found`；`409 media_changed` 或 `chapter_audio_conflict` |

管理員讀取庫存、任務清單和儲存報告使用既有資料。無庫存或任務登記時仍可回成功及空陣列。未配置可儲存的托管 TTS 帳戶時，媒體檢視及儲存清理依舊可用。 [通用錯誤碼](README.md)

## 實現依據

- 路由分派、JSON 解析、跨源、管理員校驗與錯誤映射由 [http.ts](../../server/src/http.ts)、[admin-tts.ts](../../server/src/routes/admin-tts.ts)、[admin-tts-books.ts](../../server/src/routes/admin-tts-books.ts)、[access.ts](../../server/src/routes/access.ts)、[io.ts](../../server/src/routes/io.ts)、[errors.ts](../../server/src/routes/errors.ts) 及 [http-response.ts](../../server/src/http-response.ts) 實現。
- 自動庫存清單與任務狀態、操作及生成範圍見 [audio-inventory.ts](../../server/src/tts/audio-inventory.ts) 和 [audio-jobs.ts](../../server/src/tts/audio-jobs.ts)，發布版本校驗見 [book-cast.ts](../../server/src/tts/book-cast.ts)。
- 儲存報告、回收與預覽有效期見 [shared-audio.ts](../../server/src/tts/shared-audio.ts)、[storage-settings.ts](../../server/src/tts/storage-settings.ts)、[storage-titles.ts](../../server/src/tts/storage-titles.ts)。
- 章節列表、媒體詳情、片段定位與範圍解析見 [admin-book-audio.ts](../../server/src/tts/admin-book-audio.ts)、[admin-chapter-media.ts](../../server/src/tts/admin-chapter-media.ts)、[chapter-audio-reader.ts](../../server/src/tts/chapter-audio-reader.ts) 和 [reading-plan-store.ts](../../server/src/tts/reading-plan-store.ts)。
