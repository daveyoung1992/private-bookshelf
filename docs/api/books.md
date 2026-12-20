# books / me 域契約（人類閱讀版）

機器版：`contract/paths/books.yaml`。盤點基準 develop（2026-12-20），現狀如實版。
全部需 Bearer；書籍端點經 ACL，書不存在或不可讀一律 404（不洩漏存在性）。

## 端點

| 端點 | 說明 |
|---|---|
| `GET /api/books` | 可見書單（PublicBook 列表） |
| `GET /api/books/{bookId}` | 詳情；header `X-PBS-Content-Version` |
| `GET /api/books/{bookId}/chapters` | 章節摘要 |
| `GET /api/books/{bookId}/chapters/{ordinal}` | 單章全文；可帶 `content_version` 校驗（不符 409） |
| `GET /api/books/{bookId}/cover` | 封面 bytes |
| `GET /api/books/{bookId}/file` | EPUB bytes；header 帶 SHA256 與內容版本；不可用 422 |
| `GET /api/books/{bookId}/analysis` | 狀態+結果（未就緒時 characters/segments 為空） |
| `GET /api/books/{bookId}/analysis/status` | 只取狀態 |
| `POST /api/books/{bookId}/analysis:ensure` / `:retry` | 確保/重試分析任務 |
| `POST /api/books/{bookId}/speech-plan` | 單人聲計劃；請求欄位嚴格白名單 |
| `GET/POST /api/books/{bookId}/cast/prepare` | cast 就緒查詢/準備 |
| `GET /api/books/{bookId}/book-cast` | book-cast 可用狀態 |
| `POST /api/books/{bookId}/book-cast/activity` | 播放 activity 上報 |
| `POST /api/books/{bookId}/book-cast/plan` | book-cast 計劃（欄位白名單） |
| `POST /api/books/{bookId}/book-cast/speak` | 合成/播放，永不自動重試 |
| `GET /api/books/{bookId}/book-cast/available-audio` | 輸入經 `X-PBS-Cast-Range` header |
| `GET /api/me/books/{bookId}/open` | 開書快照（書、版本、進度、state） |
| `GET /api/me/books/{bookId}/resume` | 續讀位置 |
| `GET/PUT /api/me/books/{bookId}/progress` | 閱讀進度 |
| `GET/PUT /api/me/books/{bookId}/reader-state` | reader state；含 bookmarks 時須帶 content_version |
| `GET/PUT /api/me/books/{bookId}/cast` | 個人 cast 設定 |

## 現狀差異（只記錄，不改行為）

- `analysis` 結果的 characters/segments 為 camelCase 欄位，
  與 API 其餘 snake_case 不一致。
- `me/cast` 響應 camelCase（characterId/voiceId/rate），請求 snake_case。
- 錯誤形狀多種並存，`code` 不保證存在；目標 `{error, code}`。
- book-cast plan/speak/available-audio 響應形狀隨狀態變化，
  契約過渡期以 additionalProperties 容忍，後續逐欄位收緊。
