# 書庫、帳號與審計管理

這 28 個操作供管理後台使用，均須 `Authorization: Bearer <access_token>` 及啟用中的 `admin` 帳號，無額外的 `/api/capabilities` 開關。[OpenAPI 欄位與響應](../../contract/paths/admin-library.yaml)

- 管理書目、封面、內容與章節任務可存取下架書籍。管理操作按角色授權，只有權限試算會逐書計算目標帳號的閱讀 ACL。讀者介面仍執行閱讀 ACL，管理員在讀者介面同樣看不到下架書籍。
- 路徑 ID 為單一 URL 編碼片段。除封面上傳外，`POST`、`PUT` 使用 UTF-8 JSON，整體上限 64 KiB。空請求體按 `{}` 處理，非空請求體即使未宣告 `application/json` 也會解析。兩個修訂操作忽略解析結果，其餘要求物件。僅重處理及永久刪除拒絕額外欄位。
- 成功響應除兩項檔案讀取外均為 `application/json`。響應使用 `Cache-Control: no-store`。管理寫入記錄審計，下載完成與查詢審計也會留下記錄。只對冪等 `GET` 做有限重試。寫入、試算與預覽均不自動重送。啟動任務後遇到連線中斷，先查詢最近一次任務。

## 書目、封面與永久刪除

| 操作 | 請求 | 成功響應 |
| --- | --- | --- |
| `GET /api/admin/books` | 省略 `page` 取全部，提供 `page` 啟用分頁與篩選 | `200` 回 `books`，分頁另有 `total`、`page`、`per_page` |
| `POST /api/admin/books` | 必填 `title`、`chapters`，可給書目欄位 | `201` 回 `book`，包含 `enabled` |
| `PUT /api/admin/books/{bookId}` | 只傳變更欄位，`chapters` 整批替換 | `200` 回 `ok: true`、`book`，書籍另含 `content_hash` |
| `DELETE /api/admin/books/{bookId}` | 無請求體，下架，保留授權及閱讀狀態 | `200` 回 `{"ok":true}`，重複下架亦同 |
| `GET /api/admin/books/{bookId}/cover` | 無請求體 | `200` 完整 `image/png`、`image/jpeg` 或 `image/webp`，無封面回 `404` |
| `PUT /api/admin/books/{bookId}/cover` | 原始 PNG、JPEG 或 WebP，最多 2 MiB | `200` 回 `{"ok":true}` |
| `DELETE /api/admin/books/{bookId}/cover` | 無請求體，清除封面與標記 | `200` 回 `{"ok":true}`，書籍存在但無封面時亦同 |
| `POST /api/admin/books/{bookId}/delete-permanently` | 只收 `title`、`expected_current_version`、`expected_content_hash` | `200` 回 `{"ok":true}`，永久刪除並停止工作 |

`book` 的共同欄位為 `id`、`title`、`author`、`summary`、`language`、字串陣列 `tags`、可空的 `age_min`、`category_id`、`category_name`、布林 `has_cover`、`enabled` 以及 `created_at`、`updated_at`。兩種書目清單都增加 `format`、`content_version`、`content_hash`，只有分頁的每本書另有 `chapter_count`。依建立時間與資料列順序升冪排列。

### 查詢書目

例如 `GET /api/admin/books?page=1&per_page=32&status=listed&age=12&format=txt` 取得已上架、有適齡標註且最低年齡不超過 12 歲的 TXT 書籍。各條件取交集。省略 `page` 時其他參數全部忽略，`page=` 則回 `400`。

| 分頁參數 | 限制與比對方式 |
| --- | --- |
| `page`、`per_page` | 十進位正整數，無前導零。頁碼上限 9999999，每頁預設 32、最多 100。超過末頁回空陣列 |
| `id` | 唯一一次，非空白，最多 200 個 UTF-16 碼元，按原值精確比對 |
| `q` | 去除首尾空白後最多 300 個 UTF-16 碼元，在書名或作者中搜尋，不分大小寫，`%`、`_` 按字面比對 |
| `status` | `listed` 上架、`unlisted` 下架 |
| `category` | 分類 ID 或 `uncategorized`，最多 100 個 UTF-16 碼元 |
| `age` | `unknown` 查未標註者，或 `0` 至 `120` 無前導零的整數，篩選 `age_min` 不超過該值者 |
| `format` | 原件副檔名，不分大小寫。回傳值為 `TXT`、`EPUB`、`MOBI`、`AZW`、`AZW3`、`PDF`、`CBZ`、`FB2`、`MD`、`MARKDOWN`、`HTML`、`HTM`、`XHTML`、`DOCX`，無法判定時為 `null` |

### 編輯、上下架與刪除

文字輸入先去除首尾空白，再按 Unicode 碼點檢查長度。建立書籍的最小請求可寫成 `{"title":"範例","chapters":[{"text":"第一段。"}]}`。章節依陣列排序，限 1 至 500 章。章名 `title` 最多 300 字，空白、`null` 或省略時產生「第 N 章」。`text` 必填且非空白，最多 100000 字，整體請求仍受 64 KiB 限制。

| 欄位 | 建立與更新規則 |
| --- | --- |
| `title` | 書名最多 300 字。建立時不可空白，更新時空白或 `null` 沿用舊名 |
| `author`、`summary` | 最多各 300、5000 字，預設空字串，`null` 清空 |
| `language` | 最多 40 字，建立時預設 `zh-CN`，空白或 `null` 亦設為 `zh-CN` |
| `tags` | 最多 50 個非空白字串，每個至多 100 字，預設 `[]` |
| `age_min` | 整數 0 至 120，預設 `null`，傳 `null` 或 `""` 清除 |
| `category_id`、`chapter_rule` | 既有分類 ID 最多 100 字，章節規則最多 2000 字，均可為 `null` |
| `enabled` | 布林值，預設 `true`。下架後可傳 `{"enabled":true}` 恢復 |

更新時省略欄位保留原值。只有章名或正文有變更才重算本機書籍的 `content_hash`。已有閱讀檔案的書籍若直接修改章節會回 `400`，須走對應修訂流程。封面上傳使用 `application/octet-stream` 或實際圖片類型，直接送位元組。服務端檢查圖片結構，讀完後再次驗證管理員。兩項二進位下載均提供 `Content-Length` 及 `X-Content-Type-Options: nosniff`。

永久刪除可直接用於上架或下架書籍。從最新書目取原樣書名、正整數 `content_version`、32 至 64 位小寫十六進位 `content_hash`，依序填入三個確認欄位。書名不可全為空白，最多 300 個 UTF-16 碼元，逐字比對。`409 book_changed` 時重新載入並再次確認。成功後移除書籍、直接授權、閱讀進度與媒體引用，停止分析與錄音，草稿及無引用媒體另行回收。

## 內容、下載與匯入修訂

| 操作 | 請求與成功響應 |
| --- | --- |
| `GET /api/admin/books/{bookId}/content` | `200` 直接回 `content_version`、`chapter_count`、`can_download`、`can_revise_txt`、`can_revise_epub` |
| `GET /api/admin/books/{bookId}/content/file` | `200` 完整 `application/epub+zip`，`Content-Disposition: attachment; filename="book.epub"`，忽略 `Range` |
| `POST /api/admin/books/{bookId}/txt-revision` | 無須請求體，`201` 回 `import`，使用 `TxtImportPreview`，含 `book_id`、`base_version`、`start_ordinal` |
| `POST /api/admin/books/{bookId}/epub-revision` | 無須請求體，`201` 回 `import`，使用 `EpubImportPreview`，含 `book_id`、`base_version`、`trial_required: true` |

`can_download` 表示目前內容雜湊對應的閱讀 EPUB 已儲存且非空。本機直接建書沒有這個檔案。下載只傳送已儲存的閱讀版，開檔後複核管理員，檔案缺失或版本記錄不符回 `404`，檢查後開檔失敗或檔案變空回 `409`。已開始傳輸時發生錯誤會中斷連線。

修訂依據保存的原件、閱讀檔及該版規則建立，無須重新上傳。`can_revise_txt` 與 `can_revise_epub` 只供事前判斷，建立草稿時還會檢查檔案、重現章節、複核版本及管理員。TXT 從原起始章預覽。EPUB 路徑也適用於其他可轉換文件，從首章預覽，清理失敗可能回 `201` 且 `import.status` 為 `invalid`。

兩類草稿都歸建立者所有，初始 `revision` 為 1。使用 `import.id` 接續[匯入預覽與確認](admin-imports.md)。EPUB 修訂必須先更新清理預覽，再以新 `revision` 確認。草稿建立本身不會發布新版。

## 分析庫存與章節重處理

| 操作 | 成功響應 |
| --- | --- |
| `GET /api/admin/books/{bookId}/analysis-inventory` | `200` 回 `active`、`current`、`audio`、`analysis`、`ready` |
| `GET /api/admin/books/{bookId}/reprocess` | `200` 回最近一次任務及 `chapters`，從無任務時直接回 JSON `null` |
| `POST /api/admin/books/{bookId}/reprocess` | `200` 回預覽，`confirm: true` 時 `202` 回已啟動或接續的任務，兩種響應均直接回物件 |

庫存的 `active` 表示有目前收聽位置。其餘四個欄位都是從 1 開始的章序號陣列，依序代表目前收聽、錄音目標、分析目標與最新相符分析任務已有候選結果的章節。無排程視窗時，錄音取首章，分析取前四章或至書末。暫停的視窗可回空目標。無相符任務時 `ready` 為 `[]`。

先送預覽，例如 `{"start":1,"end":2,"mode":"update","force":false}`。這四欄必填，章序號為正安全整數，首尾皆含，範圍內每章都須存在。`update` 重新分析並更新錄音，`analysis` 只重做分析且 `force` 必須為 `false`，`audio` 沿用現有分析更新錄音。`force: true` 要求強制重錄。只有布林 `true` 的 `confirm` 會啟動，省略或其他值都進入預覽。

1. 預覽回傳四個選取欄位、`chapters`、`missing`、`expires_at`（Unix 毫秒）、`unknown_usage`。頂層 `missing` 是尚無已完成分析的章序號。每章有 `ordinal`、`ai_chars`、`conflict`。只做分析、缺少分析、工作衝突或沒有已發布配音時省略錄音估算。
2. 完整估算另有 `chapter_ordinal`、可沿用 `reuse`、須替換 `replace`、缺錄 `missing`、將移除 `retire` 的片段數、待合成字元數 `chars`、`estimates` 與無法完整估算的片段數 `unknown_estimates`。各估算含 `unit`、`min`、`max`、`incomplete`。接續失敗任務時，已完成章節只附 `chars: 0`、`estimates: []`、`unknown_estimates: 0`。需要分析或有估算缺漏時 `unknown_usage` 為 `true`。
3. 確認前檢查 `missing`、`conflict` 與用量。由同一管理員在 15 分鐘內重送相同四欄，加入 `"confirm":true`。所有模式都要求已有分析，涉及錄音的模式還須有已發布配音。`202` 回 `id`、`status: running`、`start`、`end`、`mode`、`completed` 和 `error: null`，不含 `force` 或章節陣列。接續任務可沿用原 ID 和已完成章數。
4. 查詢任務時，`status` 為 `running`、`waiting`、`ready` 或 `failed`。`completed` 是已完成章數，`error` 為錯誤碼或 `null`。`chapters` 按 `ordinal` 排序，每章有 `status`（另可為 `pending`）、可空的 `error`、`diff_id`、`audio_job_id`、差異到期時間 `expires_at`（Unix 毫秒）、`usage`、`changes`。分析用量含 `input_tokens`、`output_tokens`、`total_tokens`、`calls`。變更物件可含對白的 `added`、`reassigned`、`unresolved`，也可含完整錄音估算欄位，兩者可合併出現。

## 帳號與閱讀權限試算

| 操作 | 請求與成功響應 |
| --- | --- |
| `GET /api/admin/users` | `200` 回 `users`，含停用帳號，各帳號另有 `active_session_count` |
| `POST /api/admin/users` | 必填 `username`、`password`，`201` 回 `user` |
| `PUT /api/admin/users/{userId}` | 可局部更新，`200` 回 `ok: true` 和 `user` |
| `POST /api/admin/access-preview` | 可傳 `user_id` 與五個授權欄位，`200` 回 `books`，含下架書籍，不儲存變更 |

`user` 含 `id`、`username`、`display_name`、`role`、`disabled`、`policy` 及下表五個授權欄位。清單依建立時間與資料列順序升冪排列。每個登入族只要 access 或 refresh 仍有效便計一次，停用帳號計 0。回應不含密碼或會話憑證。

- `username`、`display_name` 最多 100 字。建立時登入名不可空白，省略顯示名稱則沿用登入名。更新時空白或 `null` 登入名保留原值，顯示名稱傳 `null` 會清空。`password` 去除首尾空白後限 8 至 200 字。重設密碼或更新後為停用狀態會撤銷全部會話。
- `role` 可為 `member`（預設）或 `admin`，`disabled` 預設 `false`。新管理員必須為 `all` 且無年齡上限。更新時若變更角色、範圍或年齡上限也會檢查。不可停用或降級最後一位啟用中的管理員。

| 授權欄位 | 規則 |
| --- | --- |
| `access_scope` | `all` 取全部上架書籍，`selected` 取直接授權與分組授權的聯集 |
| `age_limit` | 另疊加整數 0 至 120 的上限，`null` 或 `""` 清除 |
| `include_unknown` | 有年齡上限時是否納入未標註書籍，預設 `false` |
| `allowed_book_ids` | 直接授權的既有書籍 ID 陣列 |
| `allowed_group_ids` | 已授權的既有分組 ID 陣列 |

建立預設 `all`、無年齡上限、兩個授權陣列皆空。更新省略欄位沿用舊值。未提供 `access_scope` 時才套用舊欄位 `policy`。`all` 與 `allowlist` 分別對應 `all` 和 `selected`，並清除上限。`age` 對應 `all` 且使用指定或既有上限，空值按 0 計。寫入時由有效範圍與上限推導 `policy`，`selected` 優先對應 `allowlist`。

試算可用 `{"access_scope":"all","age_limit":12,"include_unknown":false}`。指定 `user_id` 時沿用該帳號的角色、停用狀態及未覆蓋的授權，否則以預設的啟用成員試算。`role`、`disabled`、`policy` 不參與覆蓋。每筆結果含 `book_id`、`readable`、`sources`、`reason`。來源可為 `admin`、`all`、`direct` 或 `group:<組別 ID>`，遭拒時仍可有來源。依序檢查 `account_disabled`、`unpublished`、`not_granted`、`age_unknown`、`age_limit`，取首個拒絕原因。管理員免年齡限制，可讀時 `reason` 為 `null`。

## 分類與書籍分組

分類僅用於整理書目。分組可直接授權給帳號，書籍可加入多組。兩類名稱 `name` 去除首尾空白後限 1 至 100 字，可重名。兩種清單按名稱、ID 排序。所有 `book_ids`、`allowed_book_ids`、`allowed_group_ids` 輸入陣列各限 500 項，每個 ID 去除首尾空白後限 1 至 100 字，須存在，去重後整批替換。省略保留，`[]` 清空，回應按 ID 排序。

| 操作 | 請求與成功響應 |
| --- | --- |
| `GET /api/admin/categories` | `200` 回 `categories`，每項含 `id`、`name` |
| `POST /api/admin/categories` | 必填 `name`，`201` 回 `category`，含 `id`、`name` |
| `PUT /api/admin/categories/{categoryId}` | 可傳 `name`，`200` 回 `category` |
| `DELETE /api/admin/categories/{categoryId}` | `200` 回 `{"ok":true}`，原屬書籍的 `category_id` 變為 `null` |
| `GET /api/admin/book-groups` | `200` 回 `groups`，每項含 `id`、`name`、`book_ids` |
| `POST /api/admin/book-groups` | 必填 `name`，`book_ids` 預設 `[]`，`201` 回 `group`，含 `id`、`name`、`book_ids` |
| `PUT /api/admin/book-groups/{groupId}` | 可傳 `name`、`book_ids`，`200` 回 `group` |
| `DELETE /api/admin/book-groups/{groupId}` | `200` 回 `{"ok":true}`，移除成員關聯和該組授權，保留書籍 |

## 審計查詢

`GET /api/admin/audit` 依時間與資料列順序降冪回傳 `200`。每筆 `entries` 記錄含 `at`、`action`、`outcome` 和可空的 `actor_id`、`actor_username`、`target`、`detail`。查詢本身記為 `audit.read`。

- 省略 `paged` 或值不等於字串 `1` 時，只使用 `limit`。轉為數值後截去小數，零或非數值使用 100，最後限制在 1 至 500。先寫入讀取審計再查詢，響應只有 `entries`，每筆不含 `id`。
- `paged=1` 時先查詢再寫入審計。每筆另有 `id`，頂層另有 `next_cursor`，末頁為 `null`。`limit` 預設 50，限整數 1 至 100。首頁省略 `cursor`，下一頁沿用篩選條件並原樣傳回游標。游標為不帶填充的 base64url，最多 160 字元。

| 分頁篩選 | 規則 |
| --- | --- |
| `category` | `account` 包含 `auth.*`、`admin.user.*`。`books` 包含 `book.*` 及 `admin.` 下的 `book`、`book_group`、`category`、`import`、`epub`、`cleanup_profile` 動作。`ai` 包含 `analysis.*`、`admin.ai.*`。`tts` 包含 `tts.*`、`cast.*`、`admin.tts.*`、`usage.*`。其他為 `system` |
| `outcome` | `success`、`denied` 或 `failure` |
| `query` | 去除首尾空白後最多 120 個 UTF-16 碼元，不得含 ASCII 控制字元。用 SQLite `lower()` 在登入名、動作和目標中搜尋字面子字串 |
| `from`、`to` | UTC 時間，須與 `Date.toISOString()` 一致，如 `2026-01-01T00:00:00.000Z`。含起點、不含終點，兩者皆有時須 `from < to` |

查詢和顯示使用相同的遮蔽規則。無帳號 ID 的登入失敗隱去登入名，`book.denied` 和 `tts.denied` 會隱去已不存在的書籍目標，`usage.read` 僅保留符合年月格式的詳情。

## 錯誤處理

所有操作的錯誤均使用 JSON `error` 與 `code`。一般 JSON 請求先檢查大小與解析，再驗證管理員。封面先解碼路徑，再驗證管理員與書籍，最後才讀取上傳位元組。

| 狀態 | 判斷與處理 |
| --- | --- |
| `400` | `bad_request` 包括路徑編碼、JSON、欄位、查詢或引用 ID 無效。重處理選取無效為 `invalid_selection`，永久刪除確認欄位錯誤為 `invalid_book_confirmation` |
| `401` / `403` | 未登入、過期或已撤銷為 `unauthorized`，非管理員為 `forbidden`。開檔、生成修訂草稿後複核失敗也回 `403 forbidden`。重處理另可回 `403 admin_required` |
| `404` | 資源不存在為 `not_found`。庫存、重處理、永久刪除找不到書籍時為 `book_not_found`。找不到試算帳號回 `404`，未知的授權 ID 回 `400` |
| `409` | 建立帳號重名為 `conflict`，更新重名為 `username_exists`，最後一位管理員受保護為 `last_admin`。修訂原件或規則不可用、無法重現內容、版次變更為 `conflict`。永久刪除確認不符為 `book_changed` |
| `409` 重處理 | `confirmation_required` 或 `diff_stale` 須重新預覽。`regeneration_overlap` 須等重疊工作結束。`chapter_analysis_pending`、`cast_not_published` 須先完成分析或發布配音 |
| `413` / `415` | `payload_too_large` 表示 JSON 超過 64 KiB 或封面超過 2 MiB。封面為空、格式無效或不支援時回 `unsupported_media_type` |
| `422` | 文件轉換、預覽或解析失敗可回 `DOCUMENT_CONVERSION_FAILED`、`DOCUMENT_ENCRYPTED`、`DOCUMENT_LIMIT`、`EPUB_INVALID_ZIP`、`EPUB_PARSE_FAILED` 等領域碼或 `unprocessable_entity`。重處理無法分段或超長可回 `unsplittable`、`speech_too_long` |
| `429` | `too_many_requests` 表示草稿與準備中的工作已達同類上限。TXT 為 4 個，EPUB 及可轉換文件合計 2 個。先完成或丟棄草稿 |
| `500` / `503` | 未預期錯誤為 `internal_error`。重處理服務關閉為 `service_closed`，重試時儲存不可用為 `storage_disabled` |
