# 任務、供應商用量與播放品質報表

本文件依 `e2f0db8` 的服務端實作描述 18 個操作。完整欄位型別、必填項目、列舉與上下限見 [OpenAPI 路徑契約](../../contract/paths/reports.yaml)。所有成功或失敗的 JSON 回應使用 `Content-Type: application/json; charset=utf-8` 和 `Cache-Control: no-store`。

17 個管理操作均須有效的 `Authorization: Bearer <access_token>` 且角色為 `admin`。管理報表以全站資料為範圍，包含停用書籍，不套用一般讀者的書籍 ACL。唯一的讀者操作 `POST /api/books/{bookId}/playback-quality/batches` 要求有效 Bearer，並以目前帳號的書籍 ACL 檢查該書。即使管理員呼叫讀者上報，書籍也須已上架。帳號停用或會話失效回 `401`。管理操作角色不足回 `403`，讀者的書籍不存在或不可讀均回 `404`。跨源請求適用站點 CORS allowlist，`OPTIONS` 直接回 `204`。

所有 GET 可有限重試。POST 與 PUT 不自動重發。服務端在讀取 POST/PUT 的 JSON 後再認證一次，空請求體視為 `{}`，無效 JSON 回 `400`。一般請求體上限為 64 KiB，品質批次上限為 16 KiB。未知 query 欄位忽略，同名 query 取第一個值。詳情見 [通用約定](README.md)。

## 任務看板（2 個操作）

| 操作 | 參數（query） | 成功回應（200） |
| --- | --- | --- |
| `GET /api/admin/tasks` | `category`、`status`、`limit`、`offset` | `TaskPage`，含 `tasks`、`next_offset`、`reading_file_queue` |
| `GET /api/admin/tasks/books` | `book_id`、`limit`、`offset` | `BookTaskPage`，含 `books`、`next_offset`、`checked_at` |

兩者皆為管理員只讀查詢，無能力開關。

### 跨類別任務列表

`category` 可為 `import`、`cleanup`、`ai`、`audio`、`reclaim`。`status` 可為 `queued`、`running`、`awaiting_confirmation`、`paused`、`waiting`、`ready`、`failed`、`partial`、`canceled`、`superseded`。省略或空字串均表示不篩選。數值參數須為十進位數字字串，`limit` 為 1–100，預設 30。`offset` 為 0–9007199254740991，預設 0。數值參數可有前導零，空字串不合法。按 `updated_at`、`id` 降冪，下一頁使用 `next_offset`，末頁為 `null`。

匯入草稿只列當前管理員所有的未發布草稿。已發布版次、歷史匯入與回收審計、AI 人物分析、補充朗讀分析與音頻任務使用全站資料。AI 的 `waiting_quota` 映射為 `waiting`，配音已被取代的音頻任務映射為 `superseded`。

每個 `tasks` 元素含 `id`、`category`、`operation`、`format`、`status`、`book_id`、`book_title`、`content_version`、`updated_at`、`job_id`。其中格式只有 TXT/EPUB 任務使用，值為 `txt` 或 `epub`，其他為 `null`。無關聯書籍、版次或底層任務時相應欄位為 `null`。`operation` 的完整列舉由 `Task` schema 定義，可用來識別草稿預覽、正式匯入、修訂、恢復、分析、音頻生成及回收。能取到底層任務時另有 `progress: {completed,total}` 和 `retry_at`，音頻任務另有 `analysis_revision_id`、`cast_revision_id`。發生錯誤時 `reason` 僅輸出服務端允許的原因碼，其他原因轉為 `task_error`。

回收審計可解析時另附 `reclaim`。閱讀檔回收含 `removed`、`referenced`、`retrying`，音頻回收含 `bytes`、`remaining_bytes`、`chapters`。只有 `category` 省略、為空或為 `reclaim` 時，`reading_file_queue` 才回傳 `pending`（待回收檔數）、`due`（已到期數）及 `next_eligible_at`（最早可回收時間，可為 null）。其他類別的 `reading_file_queue` 為 `null`。

範例請求 `GET /api/admin/tasks?category=ai&status=waiting&limit=1`。

```json
{
  "tasks": [{
    "id": "ai:job-1", "category": "ai", "operation": "analysis",
    "format": null, "status": "waiting", "book_id": "book-1", "book_title": "範例書",
    "content_version": 2, "updated_at": "2026-01-01T08:00:00.000Z", "job_id": "job-1",
    "progress": {"completed": 1, "total": 4},
    "retry_at": "2026-01-01T08:05:00.000Z", "reason": "rate_limited"
  }],
  "next_offset": null,
  "reading_file_queue": null
}
```

### 按書任務看板

`book_id` 為精確書籍 id，省略或空字串表示全部書籍，上限為 200 UTF-16 碼元，不接受 U+0000–U+001F 或 U+007F。`limit` 預設 50，其餘分頁規則同任務列表。按書籍建立時間及 rowid 降冪。未知 `book_id` 回 `200` 空陣列。

每本書提供 `book_id`、`book_title`、`content_version`、`enabled` 及六組狀態。`checked_at` 是本次看板觀測的 UTC 時間。

| 區塊 | 狀態與欄位 |
| --- | --- |
| `analysis` | `state` 為 `none/waiting/running/paused/ready/failed/canceled/stale`。另有 `job_id`、`progress`、`retry_at`、`updated_at`、`stale`、選填 `reason`，以及同形狀的 `reading` 補充朗讀分析任務（可為 null） |
| `cast` | `state` 為 `waiting/draft/ready/outdated`，含 `revision_id`、`updated_at`，選填 `waiting_for`（`analysis/voice`）或 `reason`（`content_changed/analysis_changed`） |
| `synthesis` | `state` 為 `idle/queued/running/waiting/paused/failed/stale`，含 `job_id`、`kind`（`replenishment/targeted/regeneration/plan_diff` 或 null）、`automatic`、`progress`、`retry_at`、`updated_at`、`stale`，選填 `reason`。進度含章、片段完成數與總數，以及 `current_chapter_ordinal`（可為 null） |
| `replenishment` | `state` 為 `none/paused/running/waiting/failed/pending/satisfied`，含 `paused`、`target`、`allocated`、`continuous_ready`、`continuous_end`、`priority`、`next_ordinal`、`playable_ms`，選填 `reason`。缺少庫存資料時各指標為 null |
| `immediate` | `state` 為 `idle/reserved/running/committing/stale`，含有效工作數 `active`、失效工作數 `stale`、`updated_at` |
| `playback` | `state` 為 `idle/playing/waiting/starting/paused/stale`，`report` 為 `none/reported/unreported/stale`。含 `quality_sessions`、`stale_quality_sessions`、`activity_sessions`、`activity_stale_sessions`、`stale_sessions`、`sources`（shared、live、unknown 三個計數）、`chapters`（有效章序的聯集）、`reported_at`、`activity_at` |

分析及批次音頻任務依目前內容版次和雜湊篩選。執行中任務失去租約時顯示 `stale`。品質及收聽活動只組合最近 30 分鐘的記錄，活動品質會話逾 120 秒未更新視為失效。收聽進度的 playing 與 paused 分別採 6 分鐘和 5 分鐘有效期。沒有有效品質上報但有收聽活動時可顯示 `unreported`。兩類來源各自計數，可能對應同一次收聽。

範例請求 `GET /api/admin/tasks/books?book_id=book-1&limit=1`。

```json
{
  "books": [{
    "book_id": "book-1", "book_title": "範例書", "content_version": 2, "enabled": true,
    "analysis": {"state":"waiting","job_id":null,"progress":null,"retry_at":null,"updated_at":null,"stale":false,"reading":null},
    "cast": {"state":"waiting","waiting_for":"analysis","revision_id":null,"updated_at":null},
    "synthesis": {"state":"idle","job_id":null,"kind":null,"automatic":false,"progress":null,"retry_at":null,"updated_at":null,"stale":false},
    "replenishment": {"state":"none","paused":null,"target":null,"allocated":null,"continuous_ready":null,"continuous_end":null,"priority":null,"next_ordinal":null,"playable_ms":null},
    "immediate": {"state":"idle","active":0,"stale":0,"updated_at":null},
    "playback": {"state":"idle","report":"none","quality_sessions":0,"stale_quality_sessions":0,"activity_sessions":0,"activity_stale_sessions":0,"stale_sessions":0,"sources":{"shared":0,"live":0,"unknown":0},"chapters":[],"reported_at":null,"activity_at":null}
  }],
  "next_offset": null,
  "checked_at": "2026-01-01T08:00:00.000Z"
}
```

兩個路徑均在認證和角色檢查之後才檢查篩選條件。無效參數回 `400`，`error` 為 `invalid task filters`、`code` 為 `bad_request`。其餘 `401`、`403`、`500` 見下方錯誤表。實作見 [任務列表](../../server/src/admin-tasks.ts)、[按書看板](../../server/src/admin-book-tasks.ts)、[閱讀檔佇列](../../server/src/reading-file-gc.ts)。

## 供應商用量（8 個操作）

以下 `providerId` 是 URL 編碼的 AI 帳戶或 TTS 路由帳戶 id。管理員才可呼叫，無能力旗標。停用帳戶仍可讀取設定與快照。沒有 query 參數。

| 操作 | 請求 | 成功回應（200） |
| --- | --- | --- |
| `GET /api/admin/usage/ai/{providerId}` | 無 body | `{"usage": ProviderUsageSnapshot}` |
| `POST /api/admin/usage/ai/{providerId}/refresh` | 無 body | `{"usage": ProviderUsageSnapshot}` |
| `GET /api/admin/usage/ai/{providerId}/config` | 無 body | `{"config": AiUsageConfig}`（三種來源形狀） |
| `PUT /api/admin/usage/ai/{providerId}/config` | `AiUsageConfigInput` | 同 AI 設定 GET |
| `GET /api/admin/usage/tts/{providerId}` | 無 body | `{"usage": ProviderUsageSnapshot}` |
| `POST /api/admin/usage/tts/{providerId}/refresh` | 無 body | `{"usage": ProviderUsageSnapshot}` |
| `GET /api/admin/usage/tts/{providerId}/config` | 無 body | `{"config": TtsUsageConfig}`（兩種來源形狀） |
| `PUT /api/admin/usage/tts/{providerId}/config` | `TtsUsageConfigInput` | 同 TTS 設定 GET |

### 快照和手動刷新

GET 只讀取目前連線設定所對應的已保存快照。POST 的 body 可省略，即使帶合法 JSON（任意 JSON 型別）也會忽略其內容。手動刷新合併相同帳戶、相同連線設定的進行中查詢，兩種供應商共用最多 3 個刷新工作，每帳戶在上次實際查詢後有 10 秒冷卻期。當上限、冷卻、來源不可用或已停用等條件成立時直接回既有快照。自動查詢正常間隔 5 分鐘，失敗指數退避至最多 60 分鐘。有讀值但滿 15 分鐘未取得新讀值或上次查詢失敗時，若仍有查詢來源則狀態為 `stale`。上游錯誤保留前次同設定的成功資料，在 `usage.error` 表示，HTTP 仍為 `200`。手動刷新寫入 `admin.ai.usage.refresh` 或 `admin.tts.usage.refresh` 審計，依 `usage.error` 決定結果。

`usage` 含以下必備欄位。

| 欄位 | 型別及語義 |
| --- | --- |
| `source` | `none/gateway/balance_url/azure_monitor/fish/speechify`。AI 使用 none、gateway 或 balance_url。TTS 的 Azure 使用 azure_monitor，Fish、Speechify 自動使用原帳戶連線，其餘為 none |
| `status` | `known` 完整、`partial` 部分、`stale` 舊讀值、`unavailable` 尚無讀值、`not_configured` 未配置可用來源、`unsupported` 不支援 |
| `as_of`、`checked_at`、`next_check_at` | ISO 日期時間或 null，分別為觀測時間、實際查詢時間及下一次自動查詢最早時間 |
| `windows` | 額度視窗陣列。每個視窗必有 `period`（`1h/5h/day/week/month/other`）、`unit`（`characters/seconds/credits/requests/tokens/percent/currency`），選填 `label`、`currency`、`starts_at`、`reset_at`、`used`、`limit`、`used_percent`、`exhausted`。過重設時間後省略 `used`、`used_percent`、`exhausted` |
| `balance` | null 或含 `remaining` 的物件，`currency` 與 `unit` 二選一，選填 `insufficient`。餘額可為負數 |
| `metrics` | 指標陣列，每項必有 `id`、`label`、`value`（數值或字串），選填 `unit`、`period`、`currency` |
| `error` | null 或 `auth/rate_limit/unavailable/invalid_response` |

`GET /api/admin/usage/ai/example-ai` 或其刷新操作的回應範例。

```json
{
  "usage": {
    "source": "balance_url", "status": "known",
    "as_of": "2026-01-01T08:00:00.000Z", "checked_at": "2026-01-01T08:00:01.000Z",
    "next_check_at": "2026-01-01T08:05:01.000Z",
    "windows": [{"period":"week","unit":"tokens","used":100,"limit":1000}],
    "balance": {"currency":"USD","remaining":12.4},
    "metrics": [{"id":"spend","label":"用量费用","value":0.71,"currency":"USD","period":"month"}],
    "error": null
  }
}
```

TTS 的 Fish 可能回傳 API 錢包餘額、套餐剩餘額度，Speechify 可能回傳工作區餘額、各模型成本和並行限制。Azure Monitor 提供 UTC 日曆月合成字符視窗與資料狀態。gateway 統計範圍可能涵蓋全域帳戶池。只有經適配器驗證、仍有效的 TTS 額度資料才可參與路由。快照不包含原始上游回應、帳戶憑據或內部 routing 欄位。

### 用量設定

PUT 以 `application/json` 送出物件，`source` 必填。來源設定完整替換，未知欄位一律拒絕。各來源的請求和成功回應如下，回應中的物件均放在外層 `config` 欄位內。

| 來源 | PUT 請求欄位 | GET / PUT 回應的 config |
| --- | --- | --- |
| AI、TTS `none` | `source` | `source`、`credential_configured` |
| AI `gateway` | `source`、選填 `credential` | `source`、`credential_configured` |
| AI `balance_url` | `source`、`url`、選填 `credential` | `source`、`url`、`credential_configured` |
| TTS `azure_monitor`（僅 Azure 帳戶） | `source`、`tenant_id`、`client_id`、`resource_id`、選填 `monthly_limit`、`credential` | `source`、`tenant_id`、`client_id`、`resource_id`、選填 `monthly_limit`、`credential_configured` |

`credential` 省略表示保留專用憑據，`null` 或 `""` 清除，非空值僅接受 ASCII U+0021–U+007E 且最多 4096 字元。已有專用憑據時，改變來源或連線目標須顯式提供 credential。`none` 自動清除專用憑據且只接受 `source`。`credential_configured` 僅表示是否儲存專用憑據，實際連線可沿用原帳戶的憑據。服務端加密儲存憑據。PUT 成功寫入 `admin.ai.usage.config` 或 `admin.tts.usage.config` 審計。

- `gateway` 使用當前 AI 帳戶的 `base_url`，不接受客戶端另外指定地址，回應也不公開此地址及服務端查詢命名空間。缺少專用憑據時使用已啟用模型解析出的 API key。帳戶地址和已保存地址不符時停止查詢，須重新儲存設定。
- `balance_url` 的 URL 長度最多 1024，接受 HTTPS 或 HTTP 的 `localhost`、`localhost.`、IPv4 回環 `127.0.0.0/8`、私有位址 `10.0.0.0/8`、`172.16.0.0/12`、`192.168.0.0/16`、RFC 6598 規定的共享位址網段、IPv6 `::1`、`fc00::/7`。禁止帳密、query、fragment、空白、控制字元和反斜線。回應為 URL 正規化後的值。
- `azure_monitor` 的 `tenant_id`、`client_id` 須為 UUID。`resource_id` 須符合 `/subscriptions/<UUID>/resourceGroups/<group>/providers/Microsoft.CognitiveServices/accounts/<account>`，固定路徑段不分大小寫。group 長度 1–90，只接受 Unicode 字母、十進位數字、底線、點、圓括號、連字號，結尾不可為點。account 長度 2–64，首尾須為英數字，其餘允許英數字及連字號。`monthly_limit` 若提供須為正安全整數。更換 tenant、client 或 resource id 屬於更換連線目標。`credential` 是 Azure 應用程式的 client secret。
- Fish 與 Speechify 的快照自動使用 TTS 帳戶原連線。即使專用設定為 `none`，仍可自動查詢用量。

範例 `PUT /api/admin/usage/ai/example-ai/config`。

```json
{"source":"balance_url","url":"https://usage.example.org/balance","credential":null}
```

回應。

```json
{"config":{"source":"balance_url","url":"https://usage.example.org/balance","credential_configured":false}}
```

範例 `PUT /api/admin/usage/tts/example-azure/config`。

```json
{
  "source": "azure_monitor",
  "tenant_id": "11111111-1111-4111-8111-111111111111",
  "client_id": "22222222-2222-4222-8222-222222222222",
  "resource_id": "/subscriptions/33333333-3333-4333-8333-333333333333/resourceGroups/demo/providers/Microsoft.CognitiveServices/accounts/example",
  "monthly_limit": 1000000,
  "credential": null
}
```

回應。

```json
{
  "config": {
    "source": "azure_monitor",
    "tenant_id": "11111111-1111-4111-8111-111111111111",
    "client_id": "22222222-2222-4222-8222-222222222222",
    "resource_id": "/subscriptions/33333333-3333-4333-8333-333333333333/resourceGroups/demo/providers/Microsoft.CognitiveServices/accounts/example",
    "monthly_limit": 1000000,
    "credential_configured": false
  }
}
```

所有用量操作皆可能回 `400`（路徑編碼不合法）、`401`、`403`、`404`（帳戶不存在）、`500`。POST/PUT 另有無效 JSON 的 `400` 和超出 64 KiB 的 `413`。PUT 另有來源欄位、憑據、URL、Azure 設定、連線目標變更未重填憑據等 `400`。具體訊息見錯誤表。實作見 [用量路由](../../server/src/routes/admin-usage.ts)、[用量服務](../../server/src/provider-usage/service.ts)、[Azure 來源](../../server/src/provider-usage/azure-source.ts)、[餘額來源](../../server/src/provider-usage/balance-source.ts)。

## 管理播放品質（7 個操作）

依賴 `GET /api/capabilities` 的 `playback_quality_v1: true`。品質服務關閉或初始化失敗時，已通過認證與角色檢查的操作回 `503`。GET 只讀已處理資料，唯一的管理寫入是標記事件已審閱。

| 操作 | 有效查詢參數／請求 | 成功回應（200） |
| --- | --- | --- |
| `GET /api/admin/playback-quality/overview` | `from`、`to`、`mode`、`source` | `QualityOverview`，含 `as_of`、`pending`、`totals`、`sources`、`days` |
| `GET /api/admin/playback-quality/live` | `from`、`to`、`book_id`、`user_id`、`mode`、`source`、`limit`、`cursor` | `QualitySessionPage`，含 `as_of`、`pending`、`sessions`、`next_cursor` |
| `GET /api/admin/playback-quality/sessions` | 同 live，另有 `reason` | 同 `QualitySessionPage` |
| `GET /api/admin/playback-quality/sessions/{id}` | `id` 為品質會話 id，`limit`、`cursor` | `QualitySessionDetail`，含 `as_of`、`pending`、`session`、`events`、`next_cursor` |
| `GET /api/admin/playback-quality/incidents` | `from`、`to`、`book_id`、`user_id`、`mode`、`source`、`reason`、`kind`、`recovered`、`min_ms`、`limit`、`cursor` | `QualityIncidentPage`，含 `as_of`、`pending`、`incidents`、`next_cursor` |
| `GET /api/admin/playback-quality/incidents/{id}` | `id` 為事件 event_id，無有效篩選 | `QualityIncidentDetail`，含 `as_of`、`pending`、`incident` |
| `PUT /api/admin/playback-quality/incidents/{id}` | `id` 為事件 event_id，body 必為 `{"reviewed":true}` | `{"reviewed_at":"2026-01-01T08:00:00.000Z"}` |

路徑 `id` 取列表回傳的原始字串，服務端對未解碼的路徑片段作精確比對。品質會話 id 與整章媒體 sid 為獨立識別碼。一般讀者不能讀取品質報表，即使 id 屬於本人。

### 查詢參數與游標

所有品質 GET 共用同一個查詢解析器，會驗證下列已知參數的格式，即使該參數未列在上方有效參數欄。顯式空值不合法。篩選條件只依上表套用。overview 與 live 帶額外路徑 id 會回 `404`。PUT 不解析此組 query。

| 參數 | 約束 |
| --- | --- |
| `from`、`to` | 各為合法 UTC `YYYY-MM-DD`，含起始日與結束日整日。`from` 不可晚於 `to`，各自省略表示沒有該側界限。overview 按彙總日，live 按更新日，sessions 列表按開始日，incidents 列表按事件日 |
| `book_id`、`user_id` | 非空字串，最多 200 UTF-16 碼元，禁止 U+0000–U+001F 與 U+007F，精確比對 |
| `mode` | `chapter/cast/single/pcm/web_audio` |
| `source` | `shared/live/unknown`。shared 另匹配舊資料 inventory，live 另匹配 synthesis，unknown 匹配 null、空字串或 unknown |
| `reason` | 不分大小寫的原因碼，符合 `[A-Za-z][A-Za-z0-9_.:-]{0,127}`。sessions 的 `lost` 另匹配逾 120 秒未更新的 starting、playing、waiting，`incomplete` 另匹配有丟棄、缺失或失敗批次的會話。incidents 是事件原因精確匹配 |
| `kind` | 不分大小寫的事件種類，符合 `[A-Za-z][A-Za-z0-9_.:-]{0,63}` |
| `recovered` | 字面 `true` 或 `false`，篩選明確有對應值的事件 |
| `min_ms` | 非負安全整數毫秒數，0 或省略不篩選，十進位且不允許前導零 |
| `limit` | 十進位整數 1–100，預設 50，不允許前導零 |
| `cursor` | 非空 base64url 字串，最多 320 字元，只含 ASCII 英數字、底線與連字號。分頁使用同一端點、相同篩選條件的 `next_cursor` |

列表游標為 base64url 編碼的 JSON 陣列 `[時間戳, id]`，時間戳為 Unix 毫秒非負安全整數，id 非空、最多 200 字元且無控制字元。live 與 sessions 列表按 `(updated_at,id)` 降冪，incidents 列表按 `(at,event_id)` 降冪，session 詳情事件按 `(at,event_id)` 升冪。末頁 `next_cursor` 為 `null`。overview 不解碼游標內容，incident 詳情雖不分頁仍驗證解碼內容。列表或 session 詳情使用游標時才檢查解碼形狀。

### 總覽

`GET /api/admin/playback-quality/overview?from=2026-01-01&to=2026-01-01&mode=chapter` 將 UTC 日、模式、音頻來源的已處理資料彙總，`totals` 是全體篩選結果。`sources` 只列有資料的來源，依 shared、live、unknown 排序。`days` 依 UTC 日升冪，只列有資料的日期。每筆均含相同統計欄位，分組另附 `source` 或 `day`。

- `played_ms` 為實播增量總毫秒數，`observed_ms` 為有觀測證據的實播總毫秒數。
- `stalls` 與 `waiting_ms` 是至少 500 毫秒的 stall、handover、chapter_change 次數和等待毫秒數。`hits`、`misses` 為命中及未命中數，`chapter_hits`、`chapter_misses` 只計 chapter 模式。
- `first_audio_count` 為首聲樣本數，每會話只計首次。`first_audio_p50_ms`、`first_audio_p95_ms`、`first_audio_max_ms` 分別為首聲延遲分位數與最大值，`handover_p95_ms`、`chapter_change_p95_ms` 為交接及跨章延遲 P95。分位數以合併直方圖的最近秩及桶中點估算，無樣本時為 null。
- `interruptions` 計未標記已恢復的 interruption 次數，`dropped` 為上報丟棄數。

例（無資料）。

```json
{
  "as_of": null,
  "pending": 0,
  "totals": {
    "played_ms":0,"observed_ms":0,"stalls":0,"waiting_ms":0,"hits":0,"misses":0,
    "chapter_hits":0,"chapter_misses":0,"first_audio_count":0,"first_audio_p50_ms":null,
    "first_audio_p95_ms":null,"first_audio_max_ms":null,"handover_p95_ms":null,
    "chapter_change_p95_ms":null,"interruptions":0,"dropped":0
  },
  "sources": [],
  "days": []
}
```

所有品質 GET 的 `as_of` 是全站會話及日彙總記錄的最大更新時間（ISO 時間或 null），`pending` 是全站待處理批次數，均不受當次查詢篩選影響。

### 即時與歷史會話

`live` 僅查最近 30 分鐘更新且原始狀態未終止的會話，`sessions` 包含已終止與失聯的歷史會話。starting、playing、waiting 超過 120 秒未更新時顯示 `lost`，paused 保留。歷史來源 inventory、synthesis 映射為 shared、live，其餘未知來源映射為 unknown。章節標題只在目前書籍版次匹配時取得，對應資料缺失時可回空字串。`username` 優先採用目前的 display_name，再採 username。

`GET /api/admin/playback-quality/live?source=shared&limit=50` 及 sessions 列表使用相同回應形狀。

```json
{
  "as_of": "2026-01-01T08:00:00.000Z", "pending": 0,
  "sessions": [{
    "id":"44444444-4444-4444-8444-444444444444","book_id":"book-1","book_title":"範例書",
    "username":"範例讀者","user_id":"reader-1","chapter_ordinal":1,"chapter_title":"第一章",
    "mode":"chapter","source":"shared","state":"playing","rate":1,
    "started_at":"2026-01-01T07:59:50.000Z","updated_at":"2026-01-01T08:00:00.000Z",
    "played_ms":8000,"observed_ms":8000,"first_audio_ms":500,"stalls":1,"waiting_ms":1200,"dropped":0,
    "reason":null,"position_ms":8000,"local_buffer_ms":1000,"server_buffer_ms":null,"min_buffer_ms":500
  }],
  "next_cursor": null
}
```

`dropped` 包含上報丟棄、缺失批次、失敗批次之和。`reason` 為最近的結束或中斷原因。無對應觀測時 `first_audio_ms`、`reason`、`position_ms`、`local_buffer_ms`、`server_buffer_ms`、`min_buffer_ms` 為 null。服務端緩衝依匹配交付的原緩衝毫秒值減目前媒體位置，再除以倍速、四捨五入並限制最低為 0。缺少匹配交付、位置或有效倍速時為 null。

`GET /api/admin/playback-quality/sessions/44444444-4444-4444-8444-444444444444?limit=50` 回傳 `{as_of,pending,session,events,next_cursor}`，其中 `session` 是上述陣列內單一會話的完整形狀，`events` 是下節的事件 DTO 陣列，涵蓋該會話所有事件種類及正常事件。詳情的 `limit` 與 `cursor` 只分頁事件。id 不存在回 `404/session_not_found`。事件保留期通常短於會話保留期，詳情可能回空事件陣列。

### 異常事件與審閱

incidents 列表只顯示符合下列任一條件的事件，再套用指定篩選條件。

| `kind` | 門檻 |
| --- | --- |
| `stall`、`handover`、`chapter_change` | `duration_ms >= 500` |
| `first_audio` | shared 或舊 inventory 來源 `duration_ms >= 2000`，其餘來源 `>= 6000` |
| `interruption`、`web_audio_fallback`、`system_interruption`、`clock_stall`、`media_state_desync`、`prefetch_failure` | 任意時長 |

`GET /api/admin/playback-quality/incidents?kind=stall&min_ms=1000&recovered=true` 的回應範例。

```json
{
  "as_of":"2026-01-01T08:00:00.000Z","pending":0,
  "incidents":[{
    "event_id":"55555555-5555-4555-8555-555555555555","kind":"stall","offset_ms":8400,"duration_ms":1200,
    "reason":"network","recovered":true,"session_id":"44444444-4444-4444-8444-444444444444",
    "chapter_ordinal":1,"chapter_title":"第一章","book_id":"book-1","book_title":"範例書","username":"範例讀者",
    "at":"2026-01-01T07:59:58.400Z","reviewed_at":null,"mode":"chapter","source":"shared","confidence":"unknown"
  }],
  "next_cursor":null
}
```

事件選填 `reason`、`delivery_id`、`recovered`、`local_buffer_ms`、`request_ms`、`decode_ms`、`planned_ms`。服務端只以 `delivery_id` 和同一使用者、書籍、章序關聯交付資料，匹配後才可附 `server_ms`、`queue_ms`、`synthesis_ms`、`attempt_ids`、`account_id`。缺少選填資料時省略欄位。`confidence` 為 `observed/inferred/unknown`。原始 observed 且有匹配交付或屬已知診斷事件時保留 observed，有客戶端時長證據的 inferred 保留，其餘為 unknown。事件種類與原因的現行值見讀者上報章節。

`GET /api/admin/playback-quality/incidents/55555555-5555-4555-8555-555555555555` 回傳 `{as_of,pending,incident}`，`incident` 為上述單一事件完整形狀。任何仍存在的事件 id 均可讀取，即使未達異常列表門檻。不存在回 `404/incident_not_found`。

`PUT /api/admin/playback-quality/incidents/55555555-5555-4555-8555-555555555555` 使用 JSON。

```json
{"reviewed":true}
```

成功回應。

```json
{"reviewed_at":"2026-01-01T08:00:00.000Z"}
```

只有符合異常列表門檻的事件可以標記。首次標記寫入 `admin.playback_quality.incident.review` 審計。再次標記保留原時間並回 `200`，無取消審閱操作。`reviewed` 缺少、為 false、型別錯誤或有額外欄位回 `400/invalid_review`，事件不存在或未達門檻回 `404/incident_not_found`。

品質報表 GET 的無效 query 回 `400/invalid_query`。PUT 的 JSON 錯誤、非物件、超長請求體另有 `400/bad_request`、`413/payload_too_large`。所有管理品質操作均有 `401`、`403`、`500`、`503`。不支援的方法通過 admin 檢查後回 `405/method_not_allowed`，無 `Allow` 響應頭。實作見 [品質路由](../../server/src/routes/playback.ts)、[報表查詢](../../server/src/tts/quality-reports.ts)、[審閱及批次處理](../../server/src/tts/playback-quality.ts)。

## 讀者播放品質批次（1 個操作）

`POST /api/books/{bookId}/playback-quality/batches` 使用 URL 編碼的 `bookId`，須帶 Bearer 且通過目前書籍的 `requireBook` ACL。依 `playback_quality_v1` 能力啟用。只接受本站讀者的播放品質資料，`quality_session_id` 由客戶端建立，服務端依認證使用者、書籍及內容版次確定歸屬。無 query 參數。JSON 原始位元組、重新序列化及正規化後的大小皆不得超過 16 KiB，拒絕批次或事件中的任何未知欄位。

### 請求欄位

| Body 欄位 | 必填 | 型別及約束 |
| --- | --- | --- |
| `quality_session_id` | 是 | UUID，服務端轉小寫 |
| `generation`、`batch_seq` | 是 | 整數 1–1000000。代次區分章節或媒體，批次序號在會話內跨代次遞增 |
| `content_version`、`chapter_ordinal` | 是 | 整數 1–1000000000，與當前書籍版次一致且章序存在 |
| `mode` | 是 | `chapter/cast/single/pcm/web_audio` |
| `state` | 是 | `starting/playing/waiting/paused/ended/error` |
| `source` | 是 | `shared/live/unknown` |
| `rate` | 是 | 有限數值 0.25–5 |
| `offset_ms` | 是 | 整數 0–2592000000（30 天），會話開始後的累計時間偏移 |
| `played_ms`、`observed_ms` | 是 | 各為整數 0–86400000（24 小時）的批次增量，且 `observed_ms <= played_ms <= offset_ms` |
| `hits`、`misses`、`dropped` | 是 | 各為整數 0–1000000 的批次增量 |
| `local_buffer_ms`、`min_buffer_ms` | 否 | 整數 0–2592000000，兩者均提供時 min 不得大於 local |
| `position_ms` | 否 | 整數 0–1000000000000000，當前媒體位置毫秒數 |
| `events` | 是 | 陣列，最多 32 筆事件，可為空 |

所有事件必須含以下四欄。

| 事件欄位 | 規則 |
| --- | --- |
| `event_id` | UUID，單批內不分大小寫不得重複，轉為小寫 |
| `kind` | `start/first_audio/resume/pause/seek/handover/chapter_change/stall/interruption/end/gap/buffer_low/web_audio_fallback/system_interruption/clock_stall/media_state_desync/prefetch_failure/background/foreground/inventory_recovery` |
| `offset_ms` | 非負整數，不得超過本批 offset_ms |
| `duration_ms` | 整數 0–2592000000，事件 offset_ms 加 duration_ms 不得超過本批 offset_ms + 1 |

一般事件可另帶 `reason`（`network/decode/provider/capacity/empty/system/auth/unknown/user/completed/canceled/ready/timeout/quota/slow_start`）、`delivery_id`（UUID，可取自音頻交付響應的 `X-PBS-Delivery-Id`）、`recovered`（布林）、`local_buffer_ms`（0–2592000000 的整數）、`request_ms`、`decode_ms`、`planned_ms`（各為 0–86400000 的整數）。診斷種類 `web_audio_fallback/system_interruption/clock_stall/media_state_desync/prefetch_failure/background/foreground/inventory_recovery` 只允許必填四欄且 duration_ms 為 0。選填欄位缺少時可省略，顯式 null 不合法。只上傳數值、列舉、識別碼等診斷元資料。

範例 `POST /api/books/book-1/playback-quality/batches`。

```json
{
  "quality_session_id":"44444444-4444-4444-8444-444444444444",
  "generation":1,"batch_seq":1,"content_version":2,"chapter_ordinal":1,
  "mode":"chapter","state":"playing","source":"shared","rate":1,
  "offset_ms":9700,"played_ms":8000,"observed_ms":8000,"hits":1,"misses":0,"dropped":0,
  "local_buffer_ms":1000,"min_buffer_ms":500,"position_ms":8000,
  "events":[
    {"event_id":"66666666-6666-4666-8666-666666666666","kind":"first_audio","offset_ms":500,"duration_ms":500},
    {"event_id":"55555555-5555-4555-8555-555555555555","kind":"stall","offset_ms":8400,"duration_ms":1200,"reason":"network","recovered":true}
  ]
}
```

`202 Accepted` 回應。

```json
{"accepted":true}
```

接收後以 SQLite 待處理批次儲存，背景工作非同步彙總。相同 `user_id, book_id, quality_session_id, generation, batch_seq` 的合法重複請求均回 202，已存在的批次內容維持首次值。事件依全域 event_id 去重。已存在的品質會話屬於其他帳號或書籍時回 `404/session_not_found`，會話內容版次與目前書籍版次不符時回 `409/session_conflict`。服務端每使用者滾動 60 秒最多接受 120 次通過批次格式驗證的呼叫（含重複及會話衝突），超出回 `429/rate_limited`，無 `Retry-After`。

202 表示批次已接收或此前已存在。批次序號缺口會納入資料缺失統計，較舊批次可補計數，較新的位置快照優先。背景工作會清理待處理超過 24 小時的批次、約 14 天的事件、30 天的會話及 180 天的每日彙總，屬分批盡力維護。上報與背景處理均獨立於收聽進度及音頻庫存，失敗不影響播放。服務端不支援其他方法，回 `405/method_not_allowed`。實作見 [上報路由](../../server/src/routes/playback.ts)、[批次驗證與處理](../../server/src/tts/playback-quality.ts)、[讀者書籍 ACL](../../server/src/routes/book-access.ts)。

## 錯誤回應

標準 JSON 錯誤重用主文件的 `Error`，含原始 `error` 及穩定 `code`。以下列出本域各類操作的具體回應。表中的「品質 GET」含六個管理報表讀取端點，「品質 PUT」為異常審閱，「批次」為讀者上報。

| 適用操作 | HTTP 狀態 | `error` | `code` |
| --- | --- | --- | --- |
| 全部 | 401 | `authentication required` | `unauthorized` |
| 17 個管理操作 | 403 | `admin only` | `forbidden` |
| 全部 | 500 | `internal error` | `internal_error` |
| 任務 GET | 400 | `invalid task filters` | `bad_request` |
| 用量操作、批次 | 400 | `invalid URL encoding` | `bad_request` |
| 用量 POST/PUT、品質 PUT、批次 | 400 | `invalid JSON body` | `bad_request` |
| 用量 PUT、品質 PUT、批次 | 400 | `body must be a JSON object` | `bad_request` |
| 用量 PUT | 400 | `invalid usage source fields` / `invalid usage credential` / `usage source is incompatible with this account` | `bad_request` |
| 用量 PUT | 400 | `use an HTTPS balance URL or an HTTP loopback or private IP, without query or credentials` | `bad_request` |
| 用量 PUT | 400 | `invalid Azure Monitor configuration` | `bad_request` |
| 用量 PUT | 400 | `enter the usage credential again when changing the connection target` | `bad_request` |
| 用量操作 | 404 | `provider account not found` | `not_found` |
| 用量 POST/PUT、品質 PUT | 413 | `request body too large`（64 KiB） | `payload_too_large` |
| 品質 GET | 400 | `invalid_query` | `invalid_query` |
| 品質 PUT | 400 | `invalid_review` | `invalid_review` |
| 品質會話詳情、批次 | 404 | `session_not_found` | `session_not_found` |
| 品質事件詳情、品質 PUT | 404 | `incident_not_found` | `incident_not_found` |
| 品質 GET 帶未支援的詳情路徑 | 404 | `not_found` | `not_found` |
| 管理品質、批次的不支援方法 | 405 | `method not allowed` | `method_not_allowed` |
| 管理品質、批次 | 503 | `quality reporting unavailable` | `service_unavailable` |
| 批次 | 400 | `invalid chapter` 或 `invalid_batch` | `bad_request` 或 `invalid_batch` |
| 批次 | 404 | `book not found` | `not_found` |
| 批次 | 409 | `book content version changed`（缺少或不符當前 content_version） | `conflict` |
| 批次 | 409 | `session_conflict` | `session_conflict` |
| 批次 | 413 | `request body too large` 或 `payload_too_large`（16 KiB） | `payload_too_large` |
| 批次 | 429 | `rate_limited` | `rate_limited` |

批次入口先比較 `content_version` 再執行底層正規化，因此版本不符的正常 HTTP 請求回通用 `conflict`，底層 `normalizeBatch` 另定義 `content_version_mismatch`。全域處理先解析 POST/PUT 的 body，再分發與檢查權限。供應商路徑 id 解碼在 `requireAdmin` 前；批次路徑先檢查方法、解碼書籍 id 後再認證和檢查 ACL。管理品質路徑則先檢查 admin、方法、品質功能可用性，再驗證查詢或審閱資料。任務和用量路徑的不支援方法經登入檢查後通常回 404。上游供應商的錯誤由快照欄位傳達。

實作核對入口為 [HTTP 分發](../../server/src/http.ts)、[會話與角色](../../server/src/routes/access.ts)、[JSON 讀取](../../server/src/routes/io.ts)、[錯誤映射](../../server/src/routes/errors.ts)、[穩定錯誤碼](../../server/src/http-response.ts)。
