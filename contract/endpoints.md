# API 端點清單（盤點版）

> 盤點基準：`develop`（2026-12-20）。本清單由逐行核查 `server/src/http.ts`
> 及其子路由（`admin-tasks.ts`、`admin-book-tasks.ts`、`tts/admin-reading-plan.ts`、
> `tts/playback-sessions.ts`）得出，共 **184 個端點**（同一路徑不同 method 分開計）。
> 認證欄：`公開` 無需 token；`公開*` 不要求有效 access token（見 auth 契約）；
> `Bearer` 需有效 access token；`Bearer+ACL` 另經書籍 ACL（不可讀回 404）；
> `admin` 需 Bearer 且 role=admin。
> 「契約狀態」：`已契約化` 指已有 OpenAPI schema（見 `contract/paths/`）；
> `待契約化` 指目前只有本清單一行，schema 待按域補齊。

## system（2）

| Method | 路徑 | 認證 | 用途 | 契約狀態 |
|---|---|---|---|---|
| GET | `/api/health` | 公開 | 存活檢查，探測核心表並回 API/analyzer 版本 | 已契約化 |
| GET | `/api/capabilities` | 公開 | 服務名稱、版本、授權、source URL 與功能旗標 | 已契約化 |

## auth（3）

| Method | 路徑 | 認證 | 用途 | 契約狀態 |
|---|---|---|---|---|
| POST | `/api/auth/login` | 公開 | 以 username/password 登入，簽發 access/refresh token | 已契約化 |
| POST | `/api/auth/logout` | 公開* | 以 Bearer 和/或 body refresh token 撤銷登入族 | 已契約化 |
| POST | `/api/auth/refresh` | 公開* | 以 refresh token 輪換 access/refresh token | 已契約化 |

## books（22）

| Method | 路徑 | 認證 | 用途 | 契約狀態 |
|---|---|---|---|---|
| GET | `/api/books` | Bearer | 列出目前使用者可見的書 | 已契約化 |
| GET | `/api/books/{bookId}` | Bearer+ACL | 書籍詳情，header 帶 content version | 已契約化 |
| GET | `/api/books/{bookId}/chapters` | Bearer+ACL | 列出章節摘要 | 已契約化 |
| GET | `/api/books/{bookId}/chapters/{ordinal}` | Bearer+ACL | 取得單章全文 | 已契約化 |
| GET | `/api/books/{bookId}/cover` | Bearer+ACL | 取得書封面（二進制） | 已契約化 |
| GET | `/api/books/{bookId}/file` | Bearer+ACL | 下載 EPUB 閱讀檔（二進制） | 已契約化 |
| POST | `/api/books/{bookId}/analysis:ensure` | Bearer+ACL | 確保角色分析任務存在並回狀態 | 已契約化 |
| POST | `/api/books/{bookId}/analysis:retry` | Bearer+ACL | 重試角色分析任務 | 已契約化 |
| GET | `/api/books/{bookId}/analysis` | Bearer+ACL | 分析狀態與結果 | 已契約化 |
| GET | `/api/books/{bookId}/analysis/status` | Bearer+ACL | 只取分析狀態 | 已契約化 |
| POST | `/api/books/{bookId}/speech-plan` | Bearer+ACL | 依錨點建立單人聲 speech plan | 已契約化 |
| GET | `/api/books/{bookId}/cast/prepare` | Bearer+ACL | 查詢章節 cast 是否就緒（query） | 已契約化 |
| POST | `/api/books/{bookId}/cast/prepare` | Bearer+ACL | 準備/查詢章節 cast（body） | 已契約化 |
| GET | `/api/books/{bookId}/book-cast` | Bearer+ACL | book-cast 播放狀態 | 已契約化 |
| POST | `/api/books/{bookId}/book-cast/activity` | Bearer+ACL | 上報 book-cast 播放 activity | 已契約化 |
| POST | `/api/books/{bookId}/book-cast/plan` | Bearer+ACL | 建立 book-cast 播放計劃 | 已契約化 |
| POST | `/api/books/{bookId}/book-cast/speak` | Bearer+ACL | book-cast 合成/播放（永不自動重試） | 已契約化 |
| GET | `/api/books/{bookId}/book-cast/available-audio` | Bearer+ACL | 查詢可用 book-cast 音頻 | 已契約化 |
| POST | `/api/books/{bookId}/playback-quality/batches` | Bearer+ACL | 上報一批播放品質資料 | 已契約化 |
| POST | `/api/books/{bookId}/playback-sessions` | Bearer | 建立/開啟播放 session | 已契約化 |
| GET | `/api/books/{bookId}/listening-processes/{processId}` | Bearer | 查詢 listening process 狀態 | 已契約化 |
| DELETE | `/api/books/{bookId}/listening-processes/{processId}` | Bearer | 關閉 listening process | 已契約化 |

## me（8）

| Method | 路徑 | 認證 | 用途 | 契約狀態 |
|---|---|---|---|---|
| GET | `/api/me/books/{bookId}/open` | Bearer+ACL | 開書快照（書、版本、進度、reader state） | 已契約化 |
| GET | `/api/me/books/{bookId}/resume` | Bearer+ACL | 續讀位置 | 已契約化 |
| GET | `/api/me/books/{bookId}/progress` | Bearer+ACL | 個人閱讀進度 | 已契約化 |
| PUT | `/api/me/books/{bookId}/progress` | Bearer+ACL | 保存個人閱讀進度 | 已契約化 |
| GET | `/api/me/books/{bookId}/reader-state` | Bearer+ACL | 個人 reader state | 已契約化 |
| PUT | `/api/me/books/{bookId}/reader-state` | Bearer+ACL | 更新 reader state delta | 已契約化 |
| GET | `/api/me/books/{bookId}/cast` | Bearer+ACL | 個人 cast 設定 | 已契約化 |
| PUT | `/api/me/books/{bookId}/cast` | Bearer+ACL | 更新個人 cast 設定 | 已契約化 |

## playback（7）

| Method | 路徑 | 認證 | 用途 | 契約狀態 |
|---|---|---|---|---|
| GET | `/api/playback-sessions/{sessionId}` | Bearer | 播放 session 綁定資訊 | 待契約化 |
| DELETE | `/api/playback-sessions/{sessionId}` | Bearer | 關閉播放 session | 待契約化 |
| GET | `/api/playback-sessions/{sessionId}/timeline` | Bearer | 播放 session timeline | 待契約化 |
| GET | `/api/playback-sessions/{sessionId}/audio` | Bearer | 播放 session 音頻（支援 Range） | 待契約化 |
| HEAD | `/api/playback-sessions/{sessionId}/audio` | Bearer | 播放 session 音頻頭（支援 Range） | 待契約化 |
| GET | `/api/playback-sessions/{sessionId}/next-audio` | Bearer | 播放 session 下一段音頻 | 待契約化 |
| POST | `/api/playback-sessions/{sessionId}/activity` | Bearer | 上報播放 session activity | 待契約化 |

## tts（4）

| Method | 路徑 | 認證 | 用途 | 契約狀態 |
|---|---|---|---|---|
| GET | `/api/voices` | Bearer | 公開音色目錄（lang/gender/provider 篩選） | 待契約化 |
| POST | `/api/tts/speak` | Bearer | 合成語音（永不自動重試） | 待契約化 |
| POST | `/api/tts/stream` | Bearer | 串流合成語音（永不自動重試） | 待契約化 |
| GET | `/api/tts/usage` | admin | TTS 用量報告與月份摘要 | 待契約化 |

## admin-imports（11）

| Method | 路徑 | 認證 | 用途 | 契約狀態 |
|---|---|---|---|---|
| POST | `/api/admin/imports` | admin | 上傳 TXT 建立導入草稿 | 待契約化 |
| GET | `/api/admin/imports/{importId}` | admin | TXT 導入詳情/預覽 | 待契約化 |
| DELETE | `/api/admin/imports/{importId}` | admin | 丟棄 TXT 導入草稿 | 待契約化 |
| PUT | `/api/admin/imports/{importId}/preview` | admin | 更新 TXT 導入預覽設定 | 待契約化 |
| POST | `/api/admin/imports/{importId}/confirm` | admin | 確認 TXT 導入建書 | 待契約化 |
| POST | `/api/admin/epub-imports` | admin | 上傳 EPUB 建立導入草稿 | 待契約化 |
| GET | `/api/admin/epub-imports/{importId}` | admin | EPUB 導入詳情/預覽 | 待契約化 |
| DELETE | `/api/admin/epub-imports/{importId}` | admin | 丟棄 EPUB 導入草稿 | 待契約化 |
| GET | `/api/admin/epub-imports/{importId}/cover` | admin | EPUB 導入草稿封面（二進制） | 待契約化 |
| PUT | `/api/admin/epub-imports/{importId}/preview` | admin | 更新 EPUB 導入預覽設定 | 待契約化 |
| POST | `/api/admin/epub-imports/{importId}/confirm` | admin | 確認 EPUB 導入建書 | 待契約化 |

## admin-books（16）

| Method | 路徑 | 認證 | 用途 | 契約狀態 |
|---|---|---|---|---|
| GET | `/api/admin/books/{bookId}/cover` | admin | 書封面（二進制） | 待契約化 |
| PUT | `/api/admin/books/{bookId}/cover` | admin | 以 raw bytes 設定/替換封面 | 待契約化 |
| DELETE | `/api/admin/books/{bookId}/cover` | admin | 刪除封面 | 待契約化 |
| POST | `/api/admin/access-preview` | admin | 預覽書籍存取權限配置 | 待契約化 |
| POST | `/api/admin/books` | admin | 建立書籍記錄 | 待契約化 |
| GET | `/api/admin/books` | admin | 列出全部書籍（帶 page 時分頁） | 待契約化 |
| PUT | `/api/admin/books/{bookId}` | admin | 更新書籍記錄 | 待契約化 |
| DELETE | `/api/admin/books/{bookId}` | admin | 停用書籍 | 待契約化 |
| GET | `/api/admin/books/{bookId}/analysis-inventory` | admin | 該書分析任務 inventory | 待契約化 |
| GET | `/api/admin/books/{bookId}/reprocess` | admin | 章節 reprocess 詳情 | 待契約化 |
| POST | `/api/admin/books/{bookId}/reprocess` | admin | 預覽/啟動 reprocess | 待契約化 |
| GET | `/api/admin/books/{bookId}/content` | admin | 目前內容資訊與 EPUB 可修訂狀態 | 待契約化 |
| GET | `/api/admin/books/{bookId}/content/file` | admin | 下載目前內容檔案 | 待契約化 |
| POST | `/api/admin/books/{bookId}/txt-revision` | admin | 建立 TXT 修訂導入草稿 | 待契約化 |
| POST | `/api/admin/books/{bookId}/epub-revision` | admin | 建立 EPUB 修訂導入草稿 | 待契約化 |
| POST | `/api/admin/books/{bookId}/delete-permanently` | admin | 永久刪除書籍 | 待契約化 |

## admin-users（3）

| Method | 路徑 | 認證 | 用途 | 契約狀態 |
|---|---|---|---|---|
| GET | `/api/admin/users` | admin | 列出用戶及 active session 數 | 待契約化 |
| POST | `/api/admin/users` | admin | 建立用戶 | 待契約化 |
| PUT | `/api/admin/users/{userId}` | admin | 更新用戶 | 待契約化 |

## admin（1）

| Method | 路徑 | 認證 | 用途 | 契約狀態 |
|---|---|---|---|---|
| GET | `/api/admin/audit` | admin | audit 記錄（paged=1 分頁） | 待契約化 |

## admin-library（8）

| Method | 路徑 | 認證 | 用途 | 契約狀態 |
|---|---|---|---|---|
| GET | `/api/admin/categories` | admin | 列出分類 | 待契約化 |
| POST | `/api/admin/categories` | admin | 建立分類 | 待契約化 |
| PUT | `/api/admin/categories/{categoryId}` | admin | 更新分類 | 待契約化 |
| DELETE | `/api/admin/categories/{categoryId}` | admin | 刪除分類 | 待契約化 |
| GET | `/api/admin/book-groups` | admin | 列出書籍分組 | 待契約化 |
| POST | `/api/admin/book-groups` | admin | 建立書籍分組 | 待契約化 |
| PUT | `/api/admin/book-groups/{groupId}` | admin | 更新書籍分組 | 待契約化 |
| DELETE | `/api/admin/book-groups/{groupId}` | admin | 刪除書籍分組 | 待契約化 |

## admin-cleanup（5）

| Method | 路徑 | 認證 | 用途 | 契約狀態 |
|---|---|---|---|---|
| GET | `/api/admin/cleanup-profiles` | admin | 列出文本清理 profile | 待契約化 |
| GET | `/api/admin/cleanup-profiles/{profileId}` | admin | 單個清理 profile | 待契約化 |
| POST | `/api/admin/cleanup-profiles` | admin | 建立清理 profile | 待契約化 |
| PUT | `/api/admin/cleanup-profiles/{profileId}` | admin | 更新清理 profile | 待契約化 |
| DELETE | `/api/admin/cleanup-profiles/{profileId}` | admin | 刪除清理 profile（帶 revision query） | 待契約化 |

## admin-tasks（2）

| Method | 路徑 | 認證 | 用途 | 契約狀態 |
|---|---|---|---|---|
| GET | `/api/admin/tasks` | admin | 跨類別任務列表 | 待契約化 |
| GET | `/api/admin/tasks/books` | admin | 按書的任務看板 | 待契約化 |

## admin-usage（8）

| Method | 路徑 | 認證 | 用途 | 契約狀態 |
|---|---|---|---|---|
| GET | `/api/admin/usage/ai/{providerId}` | admin | AI provider 用量快照 | 待契約化 |
| POST | `/api/admin/usage/ai/{providerId}/refresh` | admin | 刷新 AI provider 用量 | 待契約化 |
| GET | `/api/admin/usage/ai/{providerId}/config` | admin | AI 用量查詢設定 | 待契約化 |
| PUT | `/api/admin/usage/ai/{providerId}/config` | admin | 保存 AI 用量查詢設定 | 待契約化 |
| GET | `/api/admin/usage/tts/{providerId}` | admin | TTS provider 用量快照 | 待契約化 |
| POST | `/api/admin/usage/tts/{providerId}/refresh` | admin | 刷新 TTS provider 用量 | 待契約化 |
| GET | `/api/admin/usage/tts/{providerId}/config` | admin | TTS 用量查詢設定 | 待契約化 |
| PUT | `/api/admin/usage/tts/{providerId}/config` | admin | 保存 TTS 用量查詢設定 | 待契約化 |

## admin-quality（9）

| Method | 路徑 | 認證 | 用途 | 契約狀態 |
|---|---|---|---|---|
| GET | `/api/admin/playback-quality/overview` | admin | 播放品質 overview | 待契約化 |
| GET | `/api/admin/playback-quality/overview/{id}` | admin | 播放品質 overview（帶 id） | 待契約化 |
| GET | `/api/admin/playback-quality/live` | admin | 播放品質 live | 待契約化 |
| GET | `/api/admin/playback-quality/live/{id}` | admin | 播放品質 live（帶 id） | 待契約化 |
| GET | `/api/admin/playback-quality/sessions` | admin | 播放品質 sessions | 待契約化 |
| GET | `/api/admin/playback-quality/sessions/{id}` | admin | 播放品質 sessions（帶 id） | 待契約化 |
| GET | `/api/admin/playback-quality/incidents` | admin | 播放品質 incidents | 待契約化 |
| GET | `/api/admin/playback-quality/incidents/{id}` | admin | 播放品質 incidents（帶 id） | 待契約化 |
| PUT | `/api/admin/playback-quality/incidents/{id}` | admin | 標記 incident 已審閱 | 待契約化 |

## admin-ai（22）

| Method | 路徑 | 認證 | 用途 | 契約狀態 |
|---|---|---|---|---|
| GET | `/api/admin/ai/catalog` | admin | AI 供應商目錄 | 待契約化 |
| GET | `/api/admin/ai/usage/calls` | admin | AI 用量呼叫紀錄 | 待契約化 |
| GET | `/api/admin/ai/usage/calls/{callId}` | admin | 單筆 AI 用量呼叫詳情 | 待契約化 |
| GET | `/api/admin/ai/accounts` | admin | 列出 AI 帳戶 | 待契約化 |
| POST | `/api/admin/ai/accounts` | admin | 建立 AI 帳戶 | 待契約化 |
| GET | `/api/admin/ai/accounts/{accountId}/config` | admin | 讀 AI 帳戶完整配置 | 待契約化 |
| PUT | `/api/admin/ai/accounts/{accountId}/config` | admin | 儲存 AI 帳戶完整配置 | 待契約化 |
| GET | `/api/admin/ai/accounts/{accountId}/available-models` | admin | 向供應商查可用模型 | 待契約化 |
| POST | `/api/admin/ai/accounts/{accountId}/models` | admin | 建立模型 | 待契約化 |
| PUT | `/api/admin/ai/accounts/{accountId}/models/{modelId}/config` | admin | 儲存模型完整配置 | 待契約化 |
| PUT | `/api/admin/ai/accounts/{accountId}` | admin | 更新帳戶啟用狀態 | 待契約化 |
| PUT | `/api/admin/ai/accounts/{accountId}/models/{modelId}` | admin | 更新模型啟用狀態 | 待契約化 |
| POST | `/api/admin/ai/accounts/{accountId}/test` | admin | 測試帳戶連線 | 待契約化 |
| GET | `/api/admin/ai/settings` | admin | 目前模型選擇與分析模型狀態 | 待契約化 |
| PUT | `/api/admin/ai/settings` | admin | 選定分析模型 | 待契約化 |
| GET | `/api/admin/ai/books/{bookId}/policy` | admin | 該書 AI 分析政策 | 待契約化 |
| PUT | `/api/admin/ai/books/{bookId}/policy` | admin | 設定該書 AI 分析政策 | 待契約化 |
| GET | `/api/admin/ai/jobs` | admin | 列出人物分析任務 | 待契約化 |
| POST | `/api/admin/ai/jobs` | admin | 啟動分析任務（202） | 待契約化 |
| GET | `/api/admin/ai/jobs/{jobId}` | admin | 任務結果/狀態 | 待契約化 |
| POST | `/api/admin/ai/jobs/{jobId}/action` | admin | 任務操作 pause/resume/cancel/retry | 待契約化 |
| PUT | `/api/admin/ai/jobs/{jobId}/result` | admin | 儲存/發布分析結果修訂版 | 待契約化 |

## admin-tts（53）

| Method | 路徑 | 認證 | 用途 | 契約狀態 |
|---|---|---|---|---|
| POST | `/api/admin/tts/impact` | admin | 預覽 TTS 設定變更影響 | 待契約化 |
| GET | `/api/admin/tts/tags` | admin | 語音標籤綁定狀態 | 待契約化 |
| POST | `/api/admin/tts/tags` | admin | 解析/建立語音標籤 | 待契約化 |
| PUT | `/api/admin/tts/tags` | admin | 設定標籤是否必填 | 待契約化 |
| PUT | `/api/admin/tts/tags/bindings` | admin | 儲存標籤—音色綁定 | 待契約化 |
| POST | `/api/admin/tts/books/{bookId}/reading-plan/audition` | admin | 試聽閱讀計劃單段音頻 | 待契約化 |
| GET | `/api/admin/tts/books/{bookId}/reading-plan` | admin | 閱讀計劃審閱（分頁） | 待契約化 |
| GET | `/api/admin/tts/books/{bookId}/reading-plan/jobs/{jobId}` | admin | 查閱讀計劃補充分析任務 | 待契約化 |
| POST | `/api/admin/tts/books/{bookId}/reading-plan/jobs/{jobId}/action` | admin | 操作補充分析任務 | 待契約化 |
| PUT | `/api/admin/tts/books/{bookId}/reading-plan/annotations` | admin | 儲存閱讀計劃標註草稿 | 待契約化 |
| POST | `/api/admin/tts/books/{bookId}/reading-plan/diff` | admin | 預覽閱讀計劃差異 | 待契約化 |
| POST | `/api/admin/tts/books/{bookId}/reading-plan/analyze` | admin | 啟動補充分析（202） | 待契約化 |
| POST | `/api/admin/tts/books/{bookId}/reading-plan/apply` | admin | 套用閱讀計劃 diff | 待契約化 |
| POST | `/api/admin/tts/books/{bookId}/reading-plan/rollback` | admin | 回滾閱讀計劃 | 待契約化 |
| GET | `/api/admin/tts/accounts` | admin | 列出 TTS 帳戶 | 待契約化 |
| POST | `/api/admin/tts/accounts` | admin | 建立 TTS 帳戶 | 待契約化 |
| GET | `/api/admin/tts/accounts/{accountId}/config` | admin | 讀 TTS 帳戶完整配置 | 待契約化 |
| PUT | `/api/admin/tts/accounts/{accountId}/config` | admin | 儲存 TTS 帳戶完整配置 | 待契約化 |
| POST | `/api/admin/tts/accounts/{accountId}/voices` | admin | 建立音色 | 待契約化 |
| PUT | `/api/admin/tts/accounts/{accountId}/voices/{voiceId}/config` | admin | 儲存音色完整配置 | 待契約化 |
| PUT | `/api/admin/tts/accounts/{accountId}` | admin | 更新帳戶啟用狀態 | 待契約化 |
| PUT | `/api/admin/tts/voices/{voiceId}` | admin | 設定音色可見性 | 待契約化 |
| GET | `/api/admin/tts/groups` | admin | 列出音色群組 | 待契約化 |
| POST | `/api/admin/tts/groups` | admin | 建立音色群組 | 待契約化 |
| PUT | `/api/admin/tts/groups/{groupId}` | admin | 更新音色群組 | 待契約化 |
| DELETE | `/api/admin/tts/groups/{groupId}` | admin | 刪除音色群組 | 待契約化 |
| GET | `/api/admin/tts/usage` | admin | TTS 用量（含官方快照） | 待契約化 |
| GET | `/api/admin/tts/inventory` | admin | 各書音頻庫存進度 | 待契約化 |
| POST | `/api/admin/tts/inventory/{bookId}/pause` | admin | 暫停該書庫存音頻生成 | 待契約化 |
| POST | `/api/admin/tts/inventory/{bookId}/resume` | admin | 恢復該書庫存音頻生成 | 待契約化 |
| GET | `/api/admin/tts/audio-jobs` | admin | 列出音頻生成任務 | 待契約化 |
| POST | `/api/admin/tts/audio-jobs` | admin | 建立範圍音頻任務（202） | 待契約化 |
| GET | `/api/admin/tts/audio-jobs/{jobId}` | admin | 單一音頻任務 | 待契約化 |
| POST | `/api/admin/tts/audio-jobs/{jobId}/action` | admin | 任務操作 pause/resume/cancel/retry | 待契約化 |
| GET | `/api/admin/tts/audio-storage` | admin | 音頻儲存報告 | 待契約化 |
| PUT | `/api/admin/tts/audio-storage/policy` | admin | 設定儲存水位政策 | 待契約化 |
| POST | `/api/admin/tts/audio-storage/cleanup/preview` | admin | 預覽錄音清理 | 待契約化 |
| POST | `/api/admin/tts/audio-storage/cleanup` | admin | 執行錄音清理 | 待契約化 |
| GET | `/api/admin/tts/books/{bookId}/audio` | admin | 列出該書音頻 | 待契約化 |
| GET | `/api/admin/tts/books/{bookId}/audio/{ordinal}` | admin | 該章音頻媒體詳情 | 待契約化 |
| GET | `/api/admin/tts/books/{bookId}/audio/{ordinal}/clips/{clipId}` | admin | 串流章節音頻片段（Range） | 待契約化 |
| DELETE | `/api/admin/tts/books/{bookId}/audio/{ordinal}` | admin | 刪除該章音頻媒體 | 待契約化 |
| GET | `/api/admin/tts/books/{bookId}/cast` | admin | cast 管理檢視與建議 | 待契約化 |
| PUT | `/api/admin/tts/books/{bookId}/cast` | admin | 存 cast 草稿 | 待契約化 |
| POST | `/api/admin/tts/books/{bookId}/cast` | admin | 以 draft_id 發布 cast | 待契約化 |
| PUT | `/api/admin/tts/books/{bookId}/cast/binding` | admin | 儲存角色—音色綁定 | 待契約化 |
| PUT | `/api/admin/tts/books/{bookId}/cast/fallback` | admin | 設定 cast 備援策略 | 待契約化 |
| GET | `/api/admin/tts/books/{bookId}/cast/preview` | admin | cast 試聽樣本（文字/角色） | 待契約化 |
| POST | `/api/admin/tts/books/{bookId}/cast/preview` | admin | 合成 cast 試聽音頻 | 待契約化 |
| POST | `/api/admin/tts/books/{bookId}/cast/regeneration/preview` | admin | 預覽角色錄音重生成 | 待契約化 |
| POST | `/api/admin/tts/books/{bookId}/cast/regeneration` | admin | 執行角色錄音重生成（202） | 待契約化 |
| POST | `/api/admin/tts/books/{bookId}/cast/regenerate` | admin | 重新生成 cast 並排入音頻 | 待契約化 |
| POST | `/api/admin/tts/preview` | admin | 固定文本音色試聽 | 待契約化 |

## 全域行為（現狀）

- OPTIONS：任何路徑直接回 204，不做認證。CORS 只對 allowlist 內完全相等的 Origin 生效，不用 cookie，憑證走 `Authorization` header。
- 未匹配路由：未登入先回 401（全域 requireUser 在分發中段），已登入回 404 `not found`；只有三處顯式 405（admin playback-quality、playback-quality batches、playback create/process），其餘 method 不匹配多落到 404。無 `Allow` header。
- 錯誤形狀現狀不統一：`{error: message}`、`{error: message, code}`、`{error: code, code}`、`{error: "speech unavailable", code}` 等並存（出口在 http.ts 的 catch）。目標形狀為 `{error, code}`，見 `contract/openapi.yaml` 的 `Error` 組件；收斂屬行為變更，另行處理，本清單不改行為。
- JSON body 上限一般 64 KiB（playback-quality batches 16 KiB）；imports/epub-imports/cover 走 raw body。
- `/api/tts/speak`、`/api/tts/stream` 與 book-cast speak 永不自動重試（避免重複計費）。
