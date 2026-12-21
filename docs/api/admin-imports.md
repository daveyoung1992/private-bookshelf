# 管理端書籍匯入與清理設定檔

管理員使用此組 API 上傳原件、核對章節與文字清理結果，再確認入庫或發布內容修訂。清理設定檔（cleanup profile）保存可重用的全書清理規則。完整欄位型別及可空性見 [OpenAPI](../../contract/paths/admin-imports.yaml)，契約對應服務端基線 `e2f0db8`。

所有操作均須有效的 `Authorization: Bearer <access_token>` 且帳號角色為 `admin`。匯入草稿及確認回執另以管理員帳號 id 限制所有者，其他管理員存取回 `404`。清理設定檔是全站管理資源，所有管理員均可讀寫。這些操作直接使用管理員權限及草稿所有權，不依賴讀者書籍 ACL 或 `/api/capabilities` 的功能旗標。匯入草稿更新與確認在讀取 JSON 後重新認證，長時間的上傳、預覽與發布亦在實作指定的階段重新檢查管理員身份。跨源瀏覽器請求依站點的精確 origin allowlist 獲得 CORS 響應頭。

| 操作 | 成功響應 |
| --- | --- |
| `POST /api/admin/imports` | `201`，`{import}` TXT 草稿 |
| `GET /api/admin/imports/{importId}` | `200`，`{import}` TXT 預覽或試跑 |
| `DELETE /api/admin/imports/{importId}` | `200`，`{"ok":true}` |
| `PUT /api/admin/imports/{importId}/preview` | `200`，`{import}` 更新後的 TXT 預覽 |
| `POST /api/admin/imports/{importId}/confirm` | `201` 新書或 `200` 修訂及確認回執，`{book}` |
| `POST /api/admin/epub-imports` | `201`，`{import}` EPUB 草稿 |
| `GET /api/admin/epub-imports/{importId}` | `200`，`{import}` EPUB 預覽或試跑 |
| `DELETE /api/admin/epub-imports/{importId}` | `200`，`{"ok":true}` |
| `GET /api/admin/epub-imports/{importId}/cover` | `200`，封面圖片位元組 |
| `PUT /api/admin/epub-imports/{importId}/preview` | `200`，`{import}` 更新後的 EPUB 預覽 |
| `POST /api/admin/epub-imports/{importId}/confirm` | `201` 新書或 `200` 修訂及確認回執，`{book}` |
| `GET /api/admin/cleanup-profiles` | `200`，`{profiles}` 全部設定檔 |
| `GET /api/admin/cleanup-profiles/{profileId}` | `200`，`{profile}` 單一設定檔 |
| `POST /api/admin/cleanup-profiles` | `201`，`{profile}` 新設定檔 |
| `PUT /api/admin/cleanup-profiles/{profileId}` | `200`，`{profile}` 更新後設定檔 |
| `DELETE /api/admin/cleanup-profiles/{profileId}` | `200`，`{"ok":true}` |

## 上傳與草稿生命週期

兩種上傳皆使用 `Content-Type: application/octet-stream`（允許大小寫差異及媒體型別參數），請求體直接傳檔案位元組。檔名由 URL 編碼的 `filename` query 或 `X-Upload-Filename` header 傳入，query 存在時優先（包括空值）。去除首尾空白後須是帶受支援副檔名的 basename，最長 255 個 UTF-16 碼元，不得含路徑分隔符 `/`、`\` 或 Unicode 控制字元。副檔名不分大小寫。

| 上傳入口 | 原件格式 | 大小上限 | 全站同時草稿及準備中工作數 |
| --- | --- | --- | --- |
| `/api/admin/imports` | `txt` | 20 MiB（20,971,520 bytes） | 4 |
| `/api/admin/epub-imports` | `epub`、`mobi`、`azw`、`azw3`、`pdf`、`cbz`、`fb2`、`md`、`markdown`、`html`、`htm`、`xhtml`、`docx` | 64 MiB（67,108,864 bytes） | 2 |

空檔案回 `400`。宣告的 Content-Length 或實際讀取大小超限回 `413`。EPUB 入口會先把其他支援文件轉換為 EPUB，再以伺服器解析器產生安全的閱讀包。轉換工作逾時上限為 90 秒，EPUB 預覽 worker 為 20 秒。轉換及 EPUB 解析失敗回 `422`，TXT 解碼或分章失敗則仍可建立 `201` 的無效草稿，供重新設定。TXT 解析、清理及試跑 worker 的逾時上限各為 8 秒，確認時產生 EPUB 的 worker 為 30 秒。

上傳成功獲得 UUID `import.id`，後續直接用此值作為 `importId`。草稿為服務端暫存狀態，初始 `revision=1`，有效閒置時間為一小時，更新、試跑與確認處理結束時重新安排到期（成功確認移除草稿）。單純讀取已有預覽或封面不延長到期。草稿在服務重啟時失效；成功確認的回執保存於 SQLite。修訂草稿也佔用相同容量，修訂入口回傳同一種預覽結構。

刪除草稿成功回 `{"ok":true}`，移除暫存狀態及檔案。TXT 更新、試跑或確認中以及 EPUB 清理預覽、試跑或確認中回 `409 import is busy`。已確認、丟棄或過期的草稿再次讀取或刪除回 `404 import not found`。具回執的確認請求可按下文規則取得結果。

## 預覽響應

`GET`、上傳及 `PUT preview` 成功響應均為 `{ "import": ... }`。提供兩個可供書籍修訂等其他域直接引用的 schema，分別是 `admin-imports.yaml#/components/schemas/TxtImportPreview` 和 `admin-imports.yaml#/components/schemas/EpubImportPreview`，兩者描述 `import` 屬性內的物件。

| 共用欄位 | 含義 |
| --- | --- |
| `id`, `filename`, `size_bytes`, `sha256` | 草稿 UUID、原始檔名、原件位元組數、原件 SHA-256（64 位小寫十六進位） |
| `duplicate_book_ids` | 原件 hash 相同的已入庫書籍 id（含下架書籍，按 id 排序）；可繼續匯入 |
| `status`, `revision` | `ready` 或 `invalid`；正整數預覽版次 |
| `chapter_count`, `chapters` | 章節數與有序摘要，每章含 `ordinal`（從 1 開始）、`title`、`word_count`（正文 Unicode 碼點數） |
| `cleanup_rules`, `cleanup_stats` | 已保存的清理規則、全書逐規則統計，沒有清理或清理失敗時統計為空陣列 |
| `cleanup_error`, `error` | 字串或 `null`，TXT 的 `error` 優先指向解析錯誤，EPUB 與 `cleanup_error` 相同 |
| `book_id`, `base_version` | 僅修訂草稿提供，原書 id 與基礎內容版本 |

TXT 還有 `encoding`（`auto`、`utf-8`、`gb18030`）、`chapter_rule`（`auto`、`paragraphs`、`none` 或 `{pattern}`）、`detected_encoding`（`utf-8`、`gb18030` 或 `null`）、`suggested_author`（字串或 `null`）、`parse_error`（字串或 `null`）。修訂草稿另提供 `start_ordinal`。最多 5000 章；解析失敗時 `chapters` 為空、`sample` 為 `null`。

EPUB 還有字串 `suggested_title`、`suggested_author`、`language`、`summary`，字串陣列 `warnings`，以及布林 `has_cover`、`trial_required`。作者或簡介缺失為空字串，語言缺失或無效為 `und`。警告涵蓋淨化、連結、樣式、圖片、封面、字型及目錄。`trial_required` 在修訂草稿的第一版為 true，須先更新預覽才能發布。EPUB 預覽至少有一章，最多 5000 章，`sample` 始終為物件。

`sample` 包含 `ordinal`、`title`、`text`、`truncated`、`original_title`、`original_text`、`original_truncated`。正文樣本最多 2000 個 Unicode 碼點，截斷旗標表示實際樣本是否短於完整正文。清理失敗時預覽回原始章節。TXT 樣本額外包含 `cleanup_stats`（該章逐規則統計），兩種樣本均包含 `cleanup_trace` 與可空的 `trial`。

統計項目是 `rule_index`（從 1 開始）、`matches`（比對次數）、`changed`（內容有變化的替換次數）、`chapters_changed`（因該規則而使目標欄位改變的章節數）。每章追蹤項目包含 `rule_index`、`matches`、`changed`、`before`、`after`、`before_truncated`、`after_truncated`，前後文字樣本上限各 500 個碼點。`trial` 為 `null` 或 `{rule_index, error, sample}`；試跑成功時內層 `sample` 含 `title`、`text`、`truncated`、`title_truncated`，失敗時為 `null` 並提供字串 `error`。TXT 試跑章名亦可截斷至 2000 個碼點，EPUB 的 `title_truncated` 固定為 false。

## 讀取、試跑和更新預覽

兩種 `GET /{importId}` 可選 `chapter` 和 `rule` query。`chapter` 是正安全整數的章序號，TXT 預設為草稿起始章（新書為 1），EPUB 預設為 1。超出章節範圍回 `404 preview chapter not found`，TXT 解析失敗時仍可讀取無樣本的預覽。`rule` 必須為 1 至目前規則數的整數，指定從第一條到第 N 條規則試跑。兩個 query 都經 JavaScript `Number` 轉換後檢查（空值、非安全整數或非正數回 `400`）。

有章節樣本時，指定 `rule` 的試跑回傳 `sample.trial` 以及相應 `sample.cleanup_trace`，保留整書預覽與版次。TXT 只執行選中章的規則，允許暫時產生空章或無效標題以供比對；同時最多四個 TXT 試跑或追蹤工作，超出回 `429`。EPUB 使用整書清理流程再返回指定章的樣本，需執行清理且草稿忙碌時回 `409`。未傳 `rule` 時，服務端視所選章及清理狀態重新計算追蹤，失敗回 `422`；明確指定 `rule` 的試跑失敗在成功響應的 `sample.trial.error` 提供。

`PUT /preview` 使用 JSON 物件，以下欄位皆可省略，未知欄位忽略。JSON 上限 64 KiB，空請求體按 `{}` 處理。

| 欄位 | TXT | EPUB |
| --- | --- | --- |
| `encoding` | `auto`、`utf-8`、`gb18030`，省略沿用 | 忽略 |
| `chapter_rule` | `auto`、`paragraphs`、`none` 或 `{"pattern":"^Chapter [0-9]+"}`，省略沿用 | 忽略 |
| `cleanup_rules` | 完整規則陣列，省略沿用 | 完整規則陣列，省略沿用 |
| `chapter` | 正安全整數，省略或超出新章節數時用起始章 | 正安全整數，省略為 1，超出範圍回 404 |

TXT 上傳初始解碼、分章設定均為 `auto`。自訂標題 pattern 必須非空白且最多 300 個 UTF-16 碼元，使用 JavaScript `u` 旗標比對單行標題。`auto` 依標題慣例辨識，`paragraphs` 依空行切章，`none` 使用全書正文。自動解碼先嘗試 UTF-8，再嘗試 GB18030（UTF-8 BOM 時使用 UTF-8）。修改解碼或分章時，若原有任一章節範圍規則，需同時重新提交 `cleanup_rules`。修訂的起始章會依原始行位置對應。

成功更新 revision 加 1，且清理或解析執行失敗時可正常回 `200` 並保存 `status: invalid`。設定格式不合法回 `400`。更新不要求或比對請求中的舊版次。EPUB 修訂若發現基礎版本變更，回 `409` 並移除該草稿。

### EPUB 封面

`GET /api/admin/epub-imports/{importId}/cover` 須本人管理權限，`has_cover=true` 表示有可用封面。成功回完整圖片，媒體型別按實際檔案為 `image/png`、`image/jpeg` 或 `image/webp`，最大 2 MiB。響應頭包括 `Content-Length`、`Cache-Control: no-store`、`X-Content-Type-Options: nosniff`。Range 不影響回傳，沒有可用封面回 JSON `404 cover not found`。

## 清理規則

`cleanup_rules` 順序執行，最多 20 條，可傳空陣列清除原有規則。每條必須提供全部九個欄位，長度按 UTF-16 碼元計，文字欄位必須為有效 Unicode。匯入預覽忽略規則中的其他欄位。

| 欄位 | 型別與約束 |
| --- | --- |
| `name` | 非空白字串，最多 80 碼元 |
| `find` | 非空字串，最多 300 碼元 |
| `replacement` | 字串，最多 1000 碼元，可為空。不得含 U+0000–0008、U+000B、U+000C、U+000E–001F、U+FFFE、U+FFFF |
| `regex` | 布林，true 使用 JavaScript 正規表示式，false 使用字面比對 |
| `multiline` | 布林，正規表示式比對使用 `m` 旗標 |
| `crossline` | 布林，true 整段比對（正規表示式加 `s` 旗標），false 逐 LF 行比對 |
| `enabled` | 布林，false 跳過規則 |
| `target` | `text` 或 `title` |
| `chapter_ordinal` | `null` 代表全書，或 1–5000 的整數指定章序號 |

所有規則使用全域 Unicode 比對 `gu`。正規表示式替換支援 JavaScript 的捕獲組等替換語法，replacement 內的 CRLF/CR 正規化為 LF。清理時檢查啟用規則的語法與目標章是否存在，每條最多 1,000,000 次比對，每階段輸出上限為 24 × 1024² 個 UTF-16 碼元。完整清理禁止將原本非空的章正文清空或將修改後的章名變成空白、超過 300 碼元或含 LF。EPUB 還限制跨 XHTML 文字節點、區塊邊界、插入換行及造成鄰近文字變化的替換，並檢查 XHTML 與閱讀包大小。

以下 `PUT preview` 示例可套用 TXT 和 EPUB 草稿，試跑時再用 `GET /{importId}?chapter=1&rule=1` 查看第一條規則的影響。

```json
{
  "chapter": 1,
  "cleanup_rules": [
    {
      "name": "移除行尾空格",
      "find": "[ \\t]+$",
      "replacement": "",
      "regex": true,
      "multiline": false,
      "crossline": false,
      "enabled": true,
      "target": "text",
      "chapter_ordinal": null
    }
  ]
}
```

## 確認新書或內容修訂

兩個 `POST /confirm` 都在服務端使用已預覽的章節和規則，正常發布時若請求含 `chapters` 或 `cleanup_rules` 回 `400 confirm uses the previewed chapters and rules`。請求為 JSON 物件，上限 64 KiB，其他未識別欄位忽略。

- TXT 須提供與當前預覽相同的正整數 `revision`。可提供 `start_ordinal`，範圍為 1 至預覽章節數，省略時使用草稿起始章。從指定起始章入庫，已入庫章序號重新從 1 編排。新書可傳 `enabled`（布林，預設 false），`chapter_rule` 由預覽設定決定。
- EPUB 初始新書草稿 revision 為 1 時可省略 `revision`（服務端此時不比對），更新過的草稿及修訂草稿必須提交當前 revision。EPUB 修訂必須先完成一次 `PUT preview`。新書固定初始 `enabled=false`，`use_cover` 為布林，省略或 true 時使用可用的內嵌封面，false 時略過。`chapter_rule` 可提供字串（去除首尾空白後最多 2000 碼點）或 null；`start_ordinal` 忽略。

新書另可提交下列共用書目欄位。字串去除首尾空白後按 Unicode 碼點數計長度。TXT 省略 `title` 時採用原始檔名去掉 `.txt`，作者與簡介預設空字串、語言預設 `zh-CN`，`suggested_author` 供管理員選擇填入。EPUB 的 `title`、`author`、`summary`、`language` 缺失或為 null 時使用預覽建議值。

| 欄位 | 型別與約束 |
| --- | --- |
| `title` | 字串，最終標題必須非空，最多 300 碼點 |
| `author` | 字串或 null，最多 300 碼點 |
| `summary` | 字串或 null，最多 5000 碼點 |
| `language` | 字串或 null，最多 40 碼點，空字串按 `zh-CN` 處理 |
| `tags` | 最多 50 個字串，去除首尾空白後各非空且最多 100 碼點，預設空陣列 |
| `age_min` | 0–120 的整數、null 或空字串，後兩者表示未標註年齡 |
| `category_id` | 字串或 null；有值須指向現存分類，字串非空且最多 100 碼點 |

確認修訂時沿用原書書目與封面，TXT 可改變起始章，EPUB 發布整書。服務端校驗基礎內容版本與原件及閱讀檔的完整性，發布時遞增內容版本。正文變更會替換章節並使相關舊派生資料失效。基礎版本已變更時回 `409` 並移除過時的修訂草稿。成功回應前會嘗試排入自動人物分析，排程失敗不影響已完成的發布。

例如 TXT 新書確認請求及成功響應如下。

```json
{
  "revision": 2,
  "start_ordinal": 1,
  "title": "示例書籍",
  "enabled": false
}
```

```json
{
  "book": {
    "id": "book-64b5c438-f455-44b6-9337-4b5f6eb3be57",
    "title": "示例書籍",
    "enabled": false,
    "start_ordinal": 1
  }
}
```

`book` 回執始終含 `id`、`title`、`enabled`，TXT 始終另有 `start_ordinal`（原預覽中的起始章）。內容修訂成功另有 `version`（新內容版本，至少為 2），初次建書省略。首次建立新書返回 `201`，修訂或取回既有回執返回 `200`。成功後草稿刪除，相同帳號用原草稿 id 確認可取得保存的回執（含服務重啟後）。TXT 回執若含非零預覽版次，須傳相同 revision；EPUB 回執在已更新的新書或修訂時保存預覽版次，未更新的新書和沒有版次的舊回執可省略 revision。重複確認使用保存的書名與上架狀態，並行確認可共用正在執行的發布結果。

## 清理設定檔

`GET /api/admin/cleanup-profiles` 返回 `{profiles: [...]}`，包括停用設定檔，按 `created_at`、`id` 排序，無分頁。`GET /api/admin/cleanup-profiles/{profileId}` 返回 `{profile}`，`profileId` 為 UUID（路由對路徑片段進行 URL 解碼）。不存在回 404。

建立與更新使用 `application/json`，請求上限 64 KiB。建立必須提供 `name` 和 `rules`，可選 `description`（預設空字串）與 `enabled`（預設 true）。更新必須提供當前正安全整數 `revision`，其他四個欄位可選，省略沿用原值。`rules` 一經提交即完整替換。兩者都拒絕未知頂層欄位及未知規則欄位。

- `name` 必須為非空白有效 Unicode 字串，最多 100 個 UTF-16 碼元，不含 U+0000–001F 或 U+007F，保存時去除首尾空白。
- `description` 為有效 Unicode 字串，最多 1000 個 UTF-16 碼元，不含 NUL。
- `enabled` 為布林。
- `rules` 使用上述清理規則欄位，但必須有 1–20 條，每條 `chapter_ordinal` 必須為 null。即使停用的正規表示式也須能按 worker 使用的旗標編譯。規則正規化後的 JSON 須不超過 65536 bytes。

建立和更新響應為 `{profile}`，內含 `id`、`name`、`description`、`enabled`、`rules`、`revision`、`created_at`、`updated_at`。所有欄位皆存在，時間為 ISO 8601 UTC 字串。建立 revision 為 1，即使只提交 revision 的更新也會遞增版次並更新 `updated_at`。清理設定檔是規則模板，匯入預覽直接提交 `cleanup_rules` 陣列。

刪除使用 `DELETE /api/admin/cleanup-profiles/{profileId}?revision=2`，revision 必須為無前導零的十進位正整數字串，數值不超過 `9007199254740991`。成功回 `200 {"ok":true}`。更新及刪除使用同一版次條件寫入，舊版次回 `409 cleanup profile revision changed`，資源已不存在回 `404 cleanup profile not found`。

## 錯誤、媒體及重試

JSON 響應均使用 `application/json; charset=utf-8`，包括標準錯誤 `{error, code}`，並帶 `Content-Length` 和 `Cache-Control: no-store`。下表列出本組操作的公開錯誤訊息及對應的通用碼，另有 EPUB 上傳專用領域碼。JSON POST/PUT 無效語法回 `400 invalid JSON body`，非物件回 `400 body must be a JSON object`。非空 JSON 的讀取器不校驗 Content-Type，客戶端應使用 `application/json`。

| HTTP | `code` | `error` 或觸發條件 |
| --- | --- | --- |
| 400 | `bad_request` | 上傳檔名不合法（`unsupported book filename`、`filename must be a .txt basename` 或相應副檔名）、空原件（`TXT upload is empty` / `EPUB upload is empty`） |
| 400 | `bad_request` | 預覽 `invalid chapter ordinal`、`invalid cleanup rule index`、`invalid encoding`、`invalid chapter rule`、`resubmit cleanup_rules when changing parsing settings with chapter-scoped rules`、規則陣列或單條規則格式不合法 |
| 400 | `bad_request` | 確認含章節或規則、`invalid import start ordinal`、`invalid cover selection`、書目驗證失敗（含 `title is required`、`category_id references an unknown id`） |
| 400 | `bad_request` | 清理設定檔欄位、名稱、描述、enabled、revision 或規則不合法（`invalid cleanup profile fields`、`revision must be a positive safe integer`、`cleanup profiles require at least one rule`、`invalid cleanup profile rule N fields`、`cleanup profile rule N must have chapter_ordinal set to null`、`invalid regex in cleanup rule N`、`rules JSON exceeds 65536 bytes`），刪除 query 無效為 `invalid cleanup profile revision`。設定檔 id 路徑編碼有誤為 `invalid URL encoding` |
| 401 | `unauthorized` | `authentication required`，access token 缺失、無效或讀取 JSON 後已失效 |
| 403 | `forbidden` | `admin only`，或非同步操作重新驗證失敗的 `admin session no longer valid` |
| 404 | `not_found` | `import not found`、`preview chapter not found`、`cover not found` 或 `cleanup profile not found` |
| 409 | `conflict` | `import is busy`、`import preview revision changed`、`run an EPUB cleanup preview before publishing`、`book content version changed; start a new revision`、`book metadata changed during publication; retry confirmation`、`cleanup profile revision changed`。TXT 確認另有 `current EPUB is missing or damaged`、`stored original TXT is missing or damaged`，EPUB 確認另有 `staged EPUB hash changed`、`staged reading EPUB is missing or damaged`、`stored EPUB original or current reading file is damaged`，兩者都有 `reading files changed; retry confirmation` |
| 413 | `payload_too_large` | `TXT upload exceeds 20 MiB`、`EPUB upload exceeds 64 MiB` 或 JSON 的 `request body too large` |
| 415 | `unsupported_media_type` | `expected application/octet-stream`，上傳媒體型別不符 |
| 422 | `unprocessable_entity` | 預覽追蹤重算錯誤、`import preview is invalid`、TXT 的 `EPUB generation timed out` / `EPUB generation worker failed`，EPUB 的 `EPUB preview timed out` / `unable to read EPUB` / `EPUB does not contain readable chapters` |
| 429 | `too_many_requests` | `too many active TXT imports`、`too many active cleanup trials` 或 `too many active EPUB imports` |
| 500 | `internal_error` | `internal error`，其他服務端錯誤 |

EPUB 上傳 `422` 還可能帶以下領域碼，原始 `error` 保留轉換或解析器公開的說明文字。

| `code` | 原因 |
| --- | --- |
| `DOCUMENT_ENCRYPTED` | 轉換文件加密或帶 DRM |
| `DOCUMENT_LIMIT` | 文件轉換超時或超過資源限制 |
| `DOCUMENT_CONVERSION_FAILED` | 文件轉換失敗 |
| `EPUB_INVALID_XML` | XML 無效或有不支援的宣告 |
| `EPUB_INVALID_PACKAGE` | EPUB 容器或書籍清單無效 |
| `EPUB_UNSUPPORTED_VERSION` | EPUB 版本非 2 或 3 |
| `EPUB_DRM` | EPUB 加密或帶 DRM |
| `EPUB_FIXED_LAYOUT` | EPUB 為固定版式 |
| `EPUB_EXTERNAL_CONTENT` | 書籍清單引用外部資源 |
| `EPUB_MISSING_CHAPTER` | 缺少章節或閱讀順序指向不存在的章節 |
| `EPUB_NO_TEXT` | 缺少可朗讀正文 |
| `EPUB_UNSUPPORTED_CHAPTER` | 閱讀順序含不支援的章節格式 |
| `EPUB_LIMIT_EXCEEDED` | 文件大小或結構超過解析限制 |
| `EPUB_INVALID_ZIP` | ZIP 結構或大小不符合限制 |
| `EPUB_PARSE_FAILED` | 其他 EPUB worker 解析失敗 |

客戶端僅對冪等 GET 做有界重試，試跑 GET 可能觸發清理工作並受容量或忙碌狀態限制。上傳或建立設定檔會建立新資源，更新預覽會遞增版次，刪除後再次請求可回 404，均禁止自動重發。確認有上述回執機制，可由管理員在未知結果時以原草稿 id 及預覽版次查取確認結果。遇到 409 設定檔版次衝突先讀取最新值；修訂基礎內容變更時重新建立修訂。未授權及角色不足處理依通用會話約定。 [通用錯誤碼](README.md)

服務端依據為 [HTTP 分發](../../server/src/http.ts)、[管理匯入路由](../../server/src/routes/admin-imports.ts)、[TXT 匯入](../../server/src/txt-imports.ts)、[EPUB 匯入](../../server/src/epub-imports.ts)、[清理規則](../../server/src/txt-cleanup.ts)、[清理設定檔](../../server/src/cleanup-profiles.ts)及[錯誤映射](../../server/src/routes/errors.ts)。
