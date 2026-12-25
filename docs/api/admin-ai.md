# AI 供應商、用量與人物分析管理

本域共 22 項操作，全部位於 `/api/admin/ai/`。每次請求須帶有效的 `Authorization: Bearer <access_token>`，並由服務端校驗 `role=admin`。提供書籍 id 的管理操作檢查資源存在性，無須經讀者書籍 ACL，可處理停用書籍或讀取歷史分析。這些接口無需能力旗標。回應為 JSON，帶 `Cache-Control: no-store`。跨源瀏覽器請求受站點 CORS allowlist 約束。 [OpenAPI](../../contract/paths/admin-ai.yaml)

POST、PUT 請求以 `application/json` 傳送，大小上限 64 KiB，服務端按 JSON 解析（未按 Content-Type 拒絕請求），空請求體視為 `{}`。路徑參數使用 URL 編碼，尤其是含 `/` 的模型 id。客戶端僅對冪等 GET 作有限重試。連線測試可能計費，分析任務可能啟動新的供應商呼叫，寫入與測試均不得自動重發。成功的管理寫入和測試結果均有審計元資料。等候供應商的目錄、連線測試及模型選擇操作在回應或提交前重新校驗管理員會話。

## 操作一覽

| 操作 | 成功回應 |
| --- | --- |
| `GET /api/admin/ai/catalog` | `200` `{accounts}`，各帳戶目錄與失敗原因 |
| `GET /api/admin/ai/usage/calls` | `200` `{calls, summary, next_cursor}` |
| `GET /api/admin/ai/usage/calls/{callId}` | `200` `{call}` |
| `GET /api/admin/ai/accounts` | `200` `{accounts}`，帳戶、模型、測試及用量 |
| `POST /api/admin/ai/accounts` | `201` `{config}` |
| `GET /api/admin/ai/accounts/{accountId}/config` | `200` `{config}` |
| `PUT /api/admin/ai/accounts/{accountId}/config` | `200` `{config}` |
| `GET /api/admin/ai/accounts/{accountId}/available-models` | `200` `{models}` |
| `POST /api/admin/ai/accounts/{accountId}/models` | `201` `{model}` |
| `PUT /api/admin/ai/accounts/{accountId}/models/{modelId}/config` | `200` `{model}` |
| `PUT /api/admin/ai/accounts/{accountId}` | `200` `{account}` |
| `PUT /api/admin/ai/accounts/{accountId}/models/{modelId}` | `200` `{model}` |
| `POST /api/admin/ai/accounts/{accountId}/test` | `200` `{result}`，包含成功或失敗狀態 |
| `GET /api/admin/ai/settings` | `200` `{selection, models}` |
| `PUT /api/admin/ai/settings` | `200` `{selection, models}` |
| `GET /api/admin/ai/books/{bookId}/policy` | `200` `{policy}` |
| `PUT /api/admin/ai/books/{bookId}/policy` | `200` `{policy}` |
| `GET /api/admin/ai/jobs` | `200` `{jobs}` |
| `POST /api/admin/ai/jobs` | `202` `{job}`，接受分析任務 |
| `GET /api/admin/ai/jobs/{jobId}` | `200` 完整結果或指定檢視 |
| `POST /api/admin/ai/jobs/{jobId}/action` | `200` `{job}` |
| `PUT /api/admin/ai/jobs/{jobId}/result` | `200` `{revision}`，新修訂 |

## 帳戶與模型

`GET /catalog` 和 `GET /accounts/{accountId}/available-models` 以服務端儲存的連線設定向供應商 `/models` 查詢。模型目錄查詢最多並行 8 個供應商請求，單次上游回應上限 512 KiB、逾時 12 秒，不跟隨重新導向。停用帳戶仍可查詢目錄。

| 欄位 | 類型與語義 |
| --- | --- |
| `accounts[].account_id`、`label` | 字串，帳戶識別碼與名稱 |
| `accounts[].enabled` | 布林，帳戶啟用狀態 |
| `accounts[].error` | `null` 或 `auth`、`rate_limit`、`unavailable`、`invalid_response` |
| `models[].id`、`label` | 字串，模型識別碼與顯示名稱 |
| `models[].structured` | 選填布林，省略表示供應商未回報結構化輸出能力 |
| `models[].lowEffort` | 選填 `true`，表示支援 low reasoning effort |
| `models[].enabled` | 目錄彙總特有的布林欄位，表示此目錄項目目前可選 |
| `models[].source` | 目錄彙總選填 `deployment` 或 `saved`，表示降級或已儲存的來源 |

即時目錄過濾不合法、重複及含憑據的模型 id，不合法或含憑據的顯示名稱以模型 id 代替。總目錄查詢遇單一帳戶失敗時仍回 `200`，該帳戶的 `error` 帶原因並補入部署及已儲存的模型。已選定但找不到的目錄項目保留為 `enabled: false`。單帳戶即時目錄的模型項目只有 `id`、`label` 和選填能力欄位，查詢失敗直接回 `502`（`error: AI model catalog unavailable`，`code` 為上述四種原因之一）。

### 帳戶設定

`GET /accounts` 列出部署及管理後台設定的所有帳戶，每項有 `id`、`label`、布林 `local`、`enabled`、`models`、`last_test` 和 `usage`。模型項目含 `id`、`label`、布林 `structured` 和 `enabled`。`last_test` 為 `null` 或 `{status, checked_at}`，只顯示符合目前連線目的地的測試紀錄。時間欄位為 ISO 8601 字串。`usage` 包含固定字串 `quota: unknown`、`balance: unknown`，以及本月 `recorded` 陣列和官方快照 `official`。用量形狀見下節。

`POST /accounts` 建立帳戶，`PUT /accounts/{accountId}/config` 儲存完整連線設定，兩者均拒絕未知欄位。

| 請求欄位 | 類型與約束 |
| --- | --- |
| `id` | 字串，建立時必填且唯一；更新時可省略，提供時去除首尾空白後須與路徑相同 |
| `label` | 必填字串，非空且不含控制字元，儲存時去除首尾空白 |
| `local` | 必填布林，本地帳戶須使用 localhost 或回環、私有、overlay IP |
| `base_url` | 必填絕對 HTTP(S) URL，不得含 userinfo、query、fragment、空白或反斜線；外部帳戶須使用 HTTPS |
| `api_key` | 選填，僅寫入。提供非空可列印 ASCII 字串（不含空格，最多 4096 字元）時儲存新值，`null` 或 `""` 清除，省略保留既有設定 |

`GET /accounts/{accountId}/config` 和建立、儲存設定的成功回應均為 `{config}`。完整設定只包含 `id`、`label`、`local`、正規化後的 `base_url` 和布林 `credential_configured`，憑據值、環境變數名稱與連線識別雜湊均不回傳。原先有憑據設定且變更目的地或 `local` 時，須明確重新提供或清除 `api_key`。目的地或憑據存在性變更會使舊授權、測試狀態及舊連線綁定失效。

例如建立一個帳戶的請求與 `201` 回應（僅使用保留的示例網域，無憑據值）。

```json
{
  "id": "example-ai",
  "label": "示例帳戶",
  "local": false,
  "base_url": "https://ai.example.invalid/v1"
}
```

```json
{
  "config": {
    "id": "example-ai",
    "label": "示例帳戶",
    "base_url": "https://ai.example.invalid/v1",
    "local": false,
    "credential_configured": false
  }
}
```

`PUT /accounts/{accountId}` 只接受 `{ "enabled": false }` 形狀的布林更新（也可為 true），回傳 `{account}`，其 `usage` 只有 `quota`、`balance`，不含 `recorded`、`official`。帳戶停用會影響模型解析及調度，各模型原來的啟用設定仍保留。

### 模型設定與測試

`POST /accounts/{accountId}/models` 接受必填 `id`、`label`、`structured`。前兩欄為非空且不含控制字元的字串，去除首尾空白後儲存，`id` 在帳戶內唯一。`structured` 為布林。`PUT /accounts/{accountId}/models/{modelId}/config` 必填 `label`、`structured`，`id` 選填。省略 `id` 表示更新原模型。指定不同 id 時建立新模型，保留原模型及其啟用設定供既有引用使用。新 id 最長 256 字元，須匹配 `^[A-Za-z0-9_][A-Za-z0-9._:@+-]*(/[A-Za-z0-9_][A-Za-z0-9._:@+-]*)*$`，且未被使用。若原模型是已選定的非目錄模型，選擇列表會遷移到新 id，新模型須支援結構化輸出且未被選定。

`PUT /accounts/{accountId}/models/{modelId}` 只接受必填布林 `enabled`。三個模型寫入均拒絕未知欄位，成功回 `{model}`，包含 `id`、`label`、布林 `structured`、`enabled`。帳戶或模型設定寫入後喚醒分析排程。

`POST /accounts/{accountId}/test` 無需請求體，提供合法 JSON 時忽略內容。帳戶不存在回 `404`，已停用回 `409`。若第一個已啟用的分析模型（限該帳戶）可解析連線，使用固定短句要求供應商輸出 JSON 並紀錄呼叫用量，否則以模型目錄查詢測試連線。此操作不傳送書籍內容。測試完成回 `200`，成功時 `result` 包含 `status: ok`、`checked_at` 和整數 `latency_ms`，失敗時包含 `status: failed`、`checked_at` 和淨化後的 `reason`，可能為 `auth`、`quota`、`rate_limit`、`unavailable`、`timeout`、`invalid_request`、`invalid_output`、`output_limit`、`chapter_too_large` 或 `invalid_response`。若測試中目的地已變更，完成的舊測試不覆蓋目前連線的紀錄。

## AI 用量

`GET /usage/calls` 查詢本地呼叫及歷史分析批次紀錄。所有條件以 AND 合併，未知 query 參數忽略。以下參數均選填。

| Query | 類型與約束 |
| --- | --- |
| `limit` | 十進位整數 1–100，不接受前導零，預設 25 |
| `cursor` | 上一頁的 `next_cursor`，base64url 字串，1–96 字元，內含 UTC 毫秒精度時間戳、帳本編號與正的安全整數資料列 id |
| `month` | `YYYY-MM`（UTC 月份），與 `from`、`to` 互斥 |
| `from`、`to` | `YYYY-MM-DD` 有效 UTC 日期，包含 from 當日、排除 to 當日，兩者同時提供時 from 須早於 to |
| `account_id`、`model_id`、`book_id`、`chapter_id`、`job_id`、`plugin_id`、`operation` | 非空白字串，最多 512 字元，無控制字元，按原值精確比對 |
| `book_id_missing` | 字串 `1`，篩選 `book_id IS NULL`，與 `book_id` 互斥 |
| `source` | `chapter_analysis`、`reading_supplement`、`analysis_unknown`、`connection_test`、`voice_tag_classification`、`character_brief`、`plugin` |
| `status` | `unknown`、`succeeded`、`failed`、`canceled` |

按時間及內部帳本、資料列 id 降序分頁。`calls` 陣列中每筆有字串 `id`（`analysis:<row id>` 或 `request:<row id>`）、ISO 8601 `at`、`account_id`、`model_id`、`source`、`status`。`error` 為淨化後的錯誤碼或 `null`，`job_id`、`book_id`、`chapter_id` 各為字串或 `null`。獨立呼叫無任務、書籍、章節資料，原分析任務刪除後仍可保留對應的用量與 `chapter_id`，`source` 轉為 `analysis_unknown`，`book_id` 為 `null`。歷史分析紀錄的 `status` 為 `unknown`。`input_tokens`、`output_tokens`、`total_tokens` 為非負整數或 `null`，未回報以 `null` 表示（舊分析帳本中零亦視為未回報）。`calls` 為非負整數，等於 1 時 `granularity: call`，其餘為 `aggregate`。`GET /usage/calls/{callId}` 回同一形狀的 `{call}`，不存在、id 格式不符或資料列 id 超出安全整數時回 `404`。

列表及詳情每筆均含 `plugin_id` 和 `operation`。`source=plugin` 時，兩者來自宿主驗證過的插件及操作，插件停用或移除後仍可按原值查詢。舊版獨立呼叫中的非核心來源會轉為 `plugin`，來源名稱中的底線改為短橫線後作為 `plugin_id`，未記錄的 `operation` 為 `null`。非插件呼叫的兩個欄位均為 `null`。

`summary` 有三個各自包含 `input_tokens`、`output_tokens`、`total_tokens`、`calls` 的整數計數物件，按篩選條件合計全部符合的紀錄，與頁次無關。

- `detailed` 為獨立呼叫帳本，包含插件用量。
- `analysis_batches` 為分析帳本（含批次用量）。
- `monthly` 為相容的月份帳本，與 `detailed` 可能重疊。只有月份、帳戶、模型篩選或無篩選時提供合計。使用自訂日期或其他細粒度篩選時四個計數皆為零。

例如 `GET /api/admin/ai/usage/calls?limit=25&source=connection_test`（示例資料）。末頁 `next_cursor` 為 `null`，其他頁將其原樣作為 `cursor`。

```json
{
  "calls": [
    {
      "id": "request:1",
      "at": "2026-01-01T00:00:00.000Z",
      "account_id": "example-ai",
      "model_id": "example-model",
      "source": "connection_test",
      "plugin_id": null,
      "operation": null,
      "status": "succeeded",
      "error": null,
      "job_id": null,
      "book_id": null,
      "chapter_id": null,
      "input_tokens": 12,
      "output_tokens": 4,
      "total_tokens": 16,
      "calls": 1,
      "granularity": "call"
    }
  ],
  "summary": {
    "detailed": { "input_tokens": 12, "output_tokens": 4, "total_tokens": 16, "calls": 1 },
    "analysis_batches": { "input_tokens": 0, "output_tokens": 0, "total_tokens": 0, "calls": 0 },
    "monthly": { "input_tokens": 0, "output_tokens": 0, "total_tokens": 0, "calls": 0 }
  },
  "next_cursor": null
}
```

### 帳戶列表附帶的用量

`accounts[].usage.recorded` 返回 UTC 本月本系統按帳戶及模型合併的用量，每項有字串 `account_id`、`model_id`、`month` 和整數 `input_tokens`、`output_tokens`、`total_tokens`、`calls`。本地月份帳本與分析帳本合併，獨立呼叫只在不存在對應月份紀錄時加入統計。

`usage.official` 為已儲存的供應商用量快照，不會在此 GET 中主動刷新。快照含以下欄位。

| 欄位 | 類型與語義 |
| --- | --- |
| `source` | `gateway`、`balance_url`、`none` |
| `status` | `known`、`partial`、`stale`、`unavailable`、`not_configured`、`unsupported` |
| `as_of`、`checked_at`、`next_check_at` | ISO 8601 時間字串或 `null` |
| `windows` | 陣列，視窗有 `period`、`unit`，可含 `label`、`currency`、`starts_at`、`reset_at`、數值 `used`、`limit`、`used_percent` 和布林 `exhausted` |
| `balance` | `null` 或物件，含 `remaining` 數值，及 `currency` 或 `unit`，可含布林 `insufficient` |
| `metrics` | 陣列，項目含 `id`、`label`、字串或數值 `value`，可含 `unit`、`period`、`currency` |
| `error` | `null` 或 `auth`、`rate_limit`、`unavailable`、`invalid_response` |

`period` 為 `1h`、`5h`、`day`、`week`、`month`、`other`。視窗 `unit` 支援 `characters`、`seconds`、`credits`、`requests`、`tokens`、`percent`、`currency`，餘額單位使用前五種或以 `currency` 記幣別。視窗到達重置時間時服務端省略舊 `used`、`used_percent`、`exhausted`。網關用量可能涵蓋整個網關帳戶池及其他呼叫方，統計範圍可見 `metrics` 的 `scope` 項目。

## 分析模型選擇與書籍政策

`GET /settings` 返回已儲存的 `selection` 和有序 `models`。`selection` 是第一個啟用項目的 `{account_id, model_id}` 或 `null`。`models` 的每項另有布林 `enabled`、`active`，ISO 8601 字串或 `null` 的 `cooldown_until`，以及字串或 `null` 的 `reason`。首個可解析且未冷卻的啟用模型標記 `active: true`。暫時無法解析的啟用模型帶 `reason: model_unavailable`，冷卻模型帶相應原因。`selection` 可能指向暫時不可用的模型。

`PUT /settings` 可接受有序模型列表、舊版單項 `{account_id, model_id}`（自動啟用），或 JSON `null` 清空設定。空 `models` 陣列亦清空。每項須包含字串 `account_id`、`model_id` 和布林 `enabled`，同一帳戶與模型組合唯一。各層拒絕未知欄位。新增、重新啟用及舊版單項保存會驗證帳戶啟用狀態與可選模型，使用近期（30 秒）快取目錄或部署設定，必要時重新查詢供應商。目錄明確標記不支援結構化輸出時拒絕；能力未回報時允許。保留或停用已存在列表的項目可在帳戶或目錄不可用時完成。提交前發現選擇列表或已校驗連線有變更時回 `400`，應重新讀取再決定是否儲存。目錄查詢失敗回 `502`。

排序例（假設兩個示例模型皆已通過校驗）。

```json
{
  "models": [
    { "account_id": "example-ai", "model_id": "model-a", "enabled": true },
    { "account_id": "example-ai", "model_id": "model-b", "enabled": true }
  ]
}
```

```json
{
  "selection": { "account_id": "example-ai", "model_id": "model-a" },
  "models": [
    { "account_id": "example-ai", "model_id": "model-a", "enabled": true, "active": true, "cooldown_until": null, "reason": null },
    { "account_id": "example-ai", "model_id": "model-b", "enabled": true, "active": false, "cooldown_until": null, "reason": null }
  ]
}
```

帳戶內的模型設定與分析模型有序選擇為兩層設定。即時目錄已儲存模型的解析以帳戶啟用狀態及分析列表啟用狀態為準；配置模型還要符合本地模型啟用設定。排程每次分段呼叫前重新選擇模型，冷卻與失敗可觸發候選切換。已發出的供應商呼叫可繼續完成。

`GET /books/{bookId}/policy` 回 `{policy: {book_id, allowed_account_ids}}`。`PUT` 接受且只接受 `{"allowed_account_ids":["example-ai"]}` 形狀的物件，陣列中的 id 必須指向已配置的外部帳戶，允許停用帳戶，重複項合併。空陣列清空授權。回傳的有效授權 id 按字典序排列，連線目的地變更後先前的授權不再返回。書籍不存在回 `404`，非法欄位、本地帳戶或不存在的帳戶回 `400`。

章節人物分析及閱讀補充分析直接使用站點啟用的模型池，選擇模型時不使用逐書授權清單。[人物簡介](#人物簡介與關係)使用外部模型時須校驗逐書授權。管理員啟用外部分析模型時，服務端可向該供應商傳送分析所需書籍內容。 [部署說明](../deployment.md)

## 人物分析任務

`GET /jobs` 可選 query `book_id` 精確篩選，其餘 query 忽略。省略時返回所有任務，以建立時間倒序排列，無分頁。不存在的書籍篩選返回空 `jobs`。`POST /jobs` 接受 `{"book_id":"example-book"}`（必填、非空字串、最多 100 字元），未知欄位忽略。固定書籍目前的正文雜湊及版本建立任務，或返回同版本已有的活動任務，未完成的自動庫存分析亦可轉為全書手動分析。`202` 表示接受請求，可查詢任務進度。無法開始時返回 `404 book_not_found` 或 `409`（`active_job_exists`、`no_chapters`、`not_configured`、`model_unavailable`）。

所有任務列表、建立及操作回應中的 `job` 使用下列欄位（保留實作的 camelCase 命名）。

| 欄位 | 類型與語義 |
| --- | --- |
| `id`、`bookId` | 字串，任務 UUID、書籍 id |
| `contentHash`、`contentVersion` | 字串、整數，任務綁定的正文雜湊與版本 |
| `accountId`、`modelId` | 字串，最近呼叫所用的帳戶和模型，建立時取初始選擇，未配置模型的自動任務可能為空字串 |
| `status` | `queued`、`running`、`paused`、`waiting_quota`、`ready`、`failed`、`canceled` |
| `error` | 字串或 `null`，淨化後的錯誤或等待原因碼 |
| `retryAt` | ISO 8601 時間字串或 `null` |
| `retryCount`、`maxRetry` | 整數，目前未完成分段的自動重試次數與上限（10） |
| `chapterResponseTimeoutMs` | 整數，當前重試次數對應的單次回應逾時毫秒，首輪 90000，每次重試乘 1.25 後取整秒，上限 180000 |
| `requestedBy` | 字串，任務原建立者 |
| `createdAt`、`updatedAt`、`finishedAt` | ISO 8601 時間字串，`finishedAt` 可為 `null` |
| `totalChapters`、`completedChapters` | 整數，任務章節總數及已完成章數 |
| `current` | 布林，正文版本及雜湊仍符合現行書籍時為 true |

自動庫存分析可能在目標章節就緒後標記 `ready`，此時 `completedChapters` 仍小於 `totalChapters`。結果修訂須另檢查完成章數。

### 任務操作

`POST /jobs/{jobId}/action` 請求物件含必填字串 `action`，其他欄位忽略。成功回 `200 {job}`。

| action | 原狀態 | 目標狀態 |
| --- | --- | --- |
| `pause` | queued、running、waiting_quota | paused |
| `resume` | paused、waiting_quota | queued |
| `cancel` | queued、running、paused、waiting_quota、failed | canceled |
| `retry` | failed、waiting_quota | queued |

已處於目標狀態時回原任務。`resume`、`retry` 先檢查正文是否仍為目前版本，以及是否有其他互斥分析或閱讀補充任務。`retry` 實際轉換狀態時重置重試次數。暫停、取消中止目前程序的活動呼叫，取消清除閱讀檢查點。非法 `action` 回 `400`，任務不存在回 `404`，正文版本變更、互斥任務或不允許的狀態轉換回 `409`（`book_changed`、`active_job_exists`、`invalid_transition`）。

### 查詢狀態及結果

`GET /jobs/{jobId}` 有四種回應，僅 `view=page` 使用 `page` 和 `character`。不接受其他 `view` 值，`page` 須可轉換為非負安全整數，預設 0。頁碼超出範圍時限制為末頁。`character` 指定要展開的人物 id，其餘人物仍有 id 與名稱。未提供或找不到指定人物時顯示第一位人物，無人物時為 `null`。

| Query | 回應欄位 |
| --- | --- |
| 省略 `view` | `job`、`chapters`（已完成的單章候選，含 `chapterId`、`ordinal`、`characters`、`dialogue`）、`candidate`（合併候選）、`revision`（最新完整修訂或 null）、`revisions`（修訂元資料列表，新到舊）、`publishedRevisionId`（此任務目前發布修訂或 null） |
| `view=status` | `job`、`completedSequence`、`latestRevisionId`、`publishedRevisionId`、`resultVersion` |
| `view=review` | `resultVersion`、`chapters`（`chapterId`、`ordinal`、`title`）、`revision`、`publishedRevision`（修訂元資料或 null）、`result`（合併結果） |
| `view=page` | 與 review 相同的 `resultVersion`、章節摘要及修訂元資料，另含 `page`、`pageSize`（20）、`dialogueCount`、`character`、`characters`（全書 `{id,name}` 索引）、`dialogue`（本頁最多 20 條）；沒有對白時 page 為 0 |

`completedSequence` 是最大章節完成序號，未完成任何章節時為 0。`resultVersion` 為包含正文版本、任務狀態、完成序號及修訂等資訊的服務端字串令牌，按原值比對以判斷結果是否變更。審閱與分頁使用最新修訂，若無修訂則使用合併候選。歷史角色修訂可即時併入後續已完成章節。任務的正文版本過時時仍可讀取結果，`job.current` 為 false。

單章人物候選含 `name`、`aliases`（字串陣列）、`gender`（字串或 null）、`age`（字串、非負數值或 null）、`personality`（字串陣列）、`confidence`（0–1 數值或 null）、`evidence`（證據陣列）。單章對白的發言者欄位為 `speaker`（姓名或 null）。全書合併人物另有穩定的 `id`，全書對白使用 `characterId`（id 或 null）。證據與對白均含 `chapterId`、`start`、`end`、`quote`、`paragraphIndex`、`endParagraphIndex`，座標為章節正文 UTF-16 半開區間 `[start,end)`，段落索引從 0 起算。修訂元資料為 `id`、`baseRevisionId`（字串或 null）、`userId`、`createdAt`、`published`（建立時是否發布）和 `note`（字串或 null），完整修訂另含 `characters` 和 `dialogue`。

## 儲存與發布分析修訂

`PUT /jobs/{jobId}/result` 接受下列兩種編輯形式（互斥）。

- 完整結果提供 `characters`、`dialogue` 陣列。人物必填 `id`、`name`（非空白、至多 200 字元），id 唯一。`aliases`、`evidence` 選填，省略或 null 轉為空陣列；`gender`、`age`、`confidence` 省略或 null 轉為 null。`personality` 可為字串、字串陣列、null 或省略，輸出一律正規化為字串陣列。別名、性別、文字年齡最多 200 字元，性格每項最多 500 字元，去除首尾空白且不可為空白；數字年齡須非負，信心值介於 0 至 1。對白 `characterId` 必須指向本次人物列表的 id 或為 null。
- 增量結果提供 `patch` 物件，可含 `characters` 和 `dialogue` 陣列（省略或 null 視為空陣列）。每個人物 patch 須有既有人物 `id`，其餘可選 `name`、`aliases`、`gender`、`age`、`personality`、`confidence`、`evidence`、`mergeInto`，未提供的欄位沿用基礎結果。提供 `aliases` 時須為陣列。`mergeInto` 須為另一既有人物 id，不能自我或鏈式合併，同一人物不可重複編輯。對白 patch 只接受 `chapterId`、`start`、`end`、`characterId`，須精確匹配既有對白且不可重複，人物 id 須在合併後仍存在或為 null。patch 及其人物、對白項目拒絕未知欄位。

完整修訂及新證據均要求 `chapterId` 指向任務所含且正文雜湊吻合的章節，`start`、`end` 為安全整數，`0 <= start < end <= text.length`。首尾須落在非空白段落內，截取結果須為完整 UTF-16 字串。可選 `quote` 若提供須與原文完全一致；段落索引與 quote 由服務端生成。編輯涉及的姓名和別名以 NFKC、小寫與 trim 檢查衝突，拒絕空名稱、保留名稱 `旁白`、不完整的字串或重複歸屬，回 `409 alias_conflict`。

共用頂層欄位如下。

| 欄位 | 類型與規則 |
| --- | --- |
| `baseRevisionId` | 最新修訂 id，字串或 null；無修訂時可省略，須與目前最新修訂比對 |
| `publish` | 選填布林，預設 false。true 時儲存並發布至目前正文版本 |
| `note` | 選填字串或 null，非空白、最多 2000 字元，預設 null |
| `expectedCastRevisionId` | 狹義角色發布必須提供現行已發布配音 id 或 null |
| `expectedDraftRevisionId` | 狹義角色合併發布須符合目前配音草稿 id，無草稿時可省略或 null |
| `expectedCompletedChapters` | 狹義角色發布選填非負整數，提供時須等於目前完成章數 |

頂層未知欄位及完整人物、證據、對白中的額外欄位會被忽略，作者 `userId` 一律由當前管理員決定。一般修訂須符合目前正文版本、任務為 `ready` 且全部章節已完成。若已有至少一章完成，服務端也接受狹義角色發布。該操作要求 `publish: true`，`patch.characters` 恰有一項且只含 `id` 與 `aliases` 或 `id` 與 `mergeInto`，`patch.dialogue` 省略或空陣列。此時還須符合當前分析來源與發布修訂，並校驗上述配音版本及可選章數。狹義別名修訂延續原分析識別，合併人物會遷移對白及適用的配音角色綁定和版本，避免使用不再符合角色映射的錄音。

例如初次發布已完成部分章節的人物別名修訂（假設已有此人物、尚無分析或配音發布修訂）。

```json
{
  "baseRevisionId": null,
  "publish": true,
  "expectedCastRevisionId": null,
  "expectedDraftRevisionId": null,
  "expectedCompletedChapters": 1,
  "patch": {
    "characters": [
      { "id": "example-character", "aliases": ["小林"] }
    ]
  }
}
```

成功回 `200 {revision}`，內含新修訂 id、父修訂 id、使用者 id、建立時間、`published`、`note`、完整人物與對白。儲存新修訂與更新目前發布指標在同一交易執行。若正文已變更、任務未就緒、基礎修訂或分析進度已變更、別名衝突、已發布配音或草稿變更，分別回 `409 book_changed`、`job_not_ready`、`revision_conflict`、`alias_conflict`、`cast_changed` 或 `draft_changed`。收到衝突時重新查詢目前章節結果、配音和修訂版本後再次核對。無效欄位或原文座標回 `400 invalid_revision`，任務不存在回 `404`。

## 人物簡介與關係

目前正文版本的有效分析完成全書所有章節後，服務端自動排程生成人物簡介與關係。漸進式分析完成最後一章時同樣適用，無須管理員手動發布。發布完整分析修訂或合併角色後，服務端也會依有效的全書分析自動生成。若分析只覆蓋部分章節，即使任務已標記 `ready` 或已合併角色，也不生成。

換聲及[讀者查詢](books.md#人物與關係)不建立簡介任務。服務啟動時不為存量書籍補建任務。重啟只恢復能確定尚未向供應商發送請求的 `pending` 任務，可能已發送或發送狀態不明時不重發。

服務端從啟用的模型池選擇模型，向外部帳戶發送前重新校驗逐書授權、連線目的地及分析版本。呼叫用量可用 `GET /api/admin/ai/usage/calls?source=character_brief` 查詢。簡介生成失敗不影響閱讀。

## 錯誤回應

所有本域的 HTTP 錯誤均為 JSON `{error, code}`，`error` 保留既有訊息或領域碼。共用錯誤與各操作的額外錯誤如下，完整欄位及對應狀態見 OpenAPI。

| 狀態 | `code` 與發生條件 |
| --- | --- |
| `400` | `bad_request`（JSON 或路徑編碼錯誤、欄位不符、重複設定、無效篩選、帳戶/模型設定及選擇驗證等）。分析修訂驗證用 `invalid_revision` |
| `401` | `unauthorized`，`error: authentication required`，無有效登入或等待供應商期間失效 |
| `403` | `forbidden`，`error: admin only`，登入角色非 admin 或等待期間已降權 |
| `404` | `not_found`（帳戶、模型、政策書籍、呼叫紀錄、任務不存在），啟動任務書籍不存在時為 `book_not_found` |
| `409` | 連線測試帳戶停用為 `conflict`。任務及修訂的領域碼見前述各操作 |
| `413` | `payload_too_large`，POST/PUT JSON 請求超過 64 KiB；body 解析在路由管理員校驗之前 |
| `502` | 單帳戶目錄查詢或模型選擇中供應商目錄查詢失敗，`auth`、`rate_limit`、`unavailable` 或 `invalid_response` |
| `500` | `internal_error`，內部錯誤，回應不含上游原始診斷或連線憑據 |

目錄彙總及連線測試的供應商失敗由 `200` 回應中的 `error` 或 `result.reason` 表示。管理員登入後未匹配的本域操作回 `404`。OPTIONS 由全域處理回 `204`。
