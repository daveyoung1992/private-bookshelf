# books / me 域契約（人類閱讀版）

[OpenAPI 路徑契約](../../contract/paths/books.yaml)以服務端行為為準。
全部端點需 Bearer。書籍端點經 ACL，書不存在或不可讀一律回 `404`。

## 端點

| 端點 | 說明 |
|---|---|
| `GET /api/books` | 可見書單（PublicBook 列表） |
| `GET /api/books/{bookId}` | 詳情；header `X-PBS-Content-Version` |
| `GET /api/books/{bookId}/chapters` | 章節摘要 |
| `GET /api/books/{bookId}/chapters/{ordinal}` | 單章全文；可帶 `content_version` 校驗（不符 409） |
| `GET /api/books/{bookId}/characters` | 人物與關係；`?chapter={ordinal}` 為章節視圖 |
| `GET /api/books/{bookId}/cover` | 封面 bytes |
| `GET /api/books/{bookId}/file` | EPUB bytes；header 帶 SHA256 與內容版本；不可用 422 |
| `POST /api/books/{bookId}/speech-plan` | 單人聲計劃，請求欄位採白名單 |
| `GET/POST /api/books/{bookId}/cast/prepare` | 章節共用配音就緒查詢與準備 |
| `GET /api/books/{bookId}/book-cast` | book-cast 可用狀態 |
| `POST /api/books/{bookId}/book-cast/activity` | 播放狀態上報，版本或播放會話衝突回 `409` |
| `POST /api/books/{bookId}/book-cast/plan` | book-cast 計劃，請求欄位採白名單 |
| `POST /api/books/{bookId}/book-cast/speak` | 回傳單一片段的音頻，永不自動重試 |
| `GET /api/books/{bookId}/book-cast/available-audio` | 以 `X-PBS-Cast-Range` 查庫存，命中回 `200` 音頻，未命中回 `204` |
| `GET /api/me/books/{bookId}/open` | 開書快照（書、版本、進度、state） |
| `GET /api/me/books/{bookId}/resume` | 續讀位置 |
| `GET/PUT /api/me/books/{bookId}/progress` | 閱讀進度 |
| `GET/PUT /api/me/books/{bookId}/reader-state` | 讀取或更新 reader state，更新 `bookmarks` 時須帶 `content_version` |

## 人物與關係

`GET /api/books/{bookId}/characters` 回全書重要人物關係；帶 `?chapter={ordinal}`
回該章重要人物關係（逐章對白推導）。人物頁是用戶主動進入的入口，默認界面不
推送，接口不設進度門檻。`brief_status` 為 `ready`（已產出正式簡介）/
`not_triggered`（未觸發或簡介已過期）/`pending`（產出中）/`failed`（產出失敗）；
`analysis_incomplete` 為 `true` 表示分析未全部完成、尚不可產出；
`brief_updated_at` 在 `ready` 時為生成完成時間，在 `pending`/`failed` 時為狀態
更新時間，`not_triggered` 時為 `null`。

目前正文版本的有效分析完成全書所有章節後，服務端自動生成人物簡介與關係，
漸進式分析也無須手動發布。發布完整分析修訂或合併角色後亦會自動生成。
部分分析不生成簡介。全書及章節 GET 均只讀，換聲也不觸發生成。
[簡介生成](admin-ai.md#人物簡介與關係)失敗不影響閱讀。

同版重生成 `pending`/`failed` 時仍回上一份簡介，成功後才替換；無上一份
簡介且未 ready 時 `tier`/`identity`/`intro` 為 `null`，關係邊為「同章对白」共現
fallback；ready 時只回語義關係邊（全本無語義邊、或章節視圖子集為空時回共現 fallback），
兩者不混列。人物 `id` 為公開人物 id，與臨時換聲共用，不回內部角色 id。
`voice_id` 只暴露公開目錄 id，隱藏群組目標回 `null` 且 `has_voice` 為 `true`。
`chapter` 非單一正整數回 `400 invalid_chapter`，章節不存在回 `404`。

## 共用配音的播放請求

- `plan` 與 `speak` 都需要 `chapter_ordinal`、`source`、`start`、`end`、`content_version`。
  `[start, end)` 採 UTF-16 偏移。`plan_protocol: 1` 只用於 `plan`，且要求 `playback_id`。
  此時若指定 `cast_revision_id`，還須帶 `plan_revision_id`，否則回 `409`。
- `speak` 另須提供 `cast_revision_id`、UUID `playback_id`、`rate`（0.5 至 2）及 `sentence_start`
  （小於 `end` 的非負整數）。`plan_revision_id` 和 `manifest_id` 可用來指定播放計劃與錄音清單。
  `200` 回傳音頻 bytes，`X-PBS-Audio-Source` 為 `shared` 或 `live`，`X-PBS-Audio-Rate` 為 `client`。
- `available-audio` 將 `speak` 請求物件用 `encodeURIComponent(JSON.stringify(input))` 編入
  `X-PBS-Cast-Range`，並要求 `plan_revision_id`、`manifest_id` 均為非空字串。帶查詢字串回 `400`。
  命中時回共享錄音 bytes，`X-PBS-Audio-Source` 為 `shared`。庫存查詢不觸發合成或計費。
- `activity` 接受 `playing`、`paused`、`completed`、`ended`。帶 `sequence` 且有有效播放計劃租約時會計入收聽進度。
  內容、分析、配音、播放計劃版本衝突或播放會話過期時可能回 `409`。

標準 JSON 錯誤保留原 `error` 並帶 `code`。例如章節準備請求的無效章節序號回 `400 invalid_chapter`，無效閱讀進度回 `400 bad_request`，`error` 為 `invalid progress`。 [通用錯誤碼](README.md)
