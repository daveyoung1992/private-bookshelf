# API 端點清單

> 共 **210 個端點**（同一路徑不同 method 分開計）。
> 認證欄：`公開` 無需 token；`公開*` 登入、刷新、登出或公開流程無需有效 access token，按用途辦理的本人操作須核驗 Bearer（見 auth 契約）；
> `Bearer` 需有效 access token；`Bearer+ACL` 另經書籍 ACL（不可讀回 404）；
> `admin` 需 Bearer 且 role=admin。
> 各操作的請求和響應見 [OpenAPI 入口](openapi.yaml)，使用說明見 [API 文件](../docs/api/README.md)。

## system（2）

| Method | 路徑 | 認證 | 用途 | 契約狀態 |
|---|---|---|---|---|
| GET | `/api/health` | 公開 | 存活檢查，探測核心表並回 API 版本 | 已契約化 |
| GET | `/api/capabilities` | 公開 | 服務名稱、版本、授權、source URL 與功能旗標 | 已契約化 |

## auth（13）

| Method | 路徑 | 認證 | 用途 | 契約狀態 |
|---|---|---|---|---|
| POST | `/api/auth/login` | 公開 | 以 username/password 登入，簽發 access/refresh token | 已契約化 |
| POST | `/api/auth/logout` | 公開* | 以 Bearer 和/或 body refresh token 撤銷登入族 | 已契約化 |
| POST | `/api/auth/refresh` | 公開* | 以 refresh token 輪換 access/refresh token | 已契約化 |
| GET | `/api/auth/methods` | 公開 | 當前登入方式、OIDC 名稱、自動跳轉與切換目標 | 已契約化 |
| POST | `/api/auth/passkeys/options` | 公開* | Passkey 登入、本人登記或重新認證的挑戰 | 已契約化 |
| POST | `/api/auth/passkeys/verify` | 公開* | 驗證 Passkey 響應，完成指定用途 | 已契約化 |
| POST | `/api/auth/oidc/start` | 公開* | 發起 OIDC 登入、本人綁定或普通成員本人重新認證 | 已契約化 |
| GET | `/api/auth/oidc/callback` | 公開* | OIDC 回調，驗證事務並以 303 重定向至本站 | 已契約化 |
| POST | `/api/auth/oidc/exchange` | 公開* | 兌換回調結果或取得首次加入事務 | 已契約化 |
| POST | `/api/auth/oidc/complete-profile` | 公開 | 填寫本站用戶名，建立新 OIDC 成員 | 已契約化 |
| POST | `/api/auth/invitations/resolve` | 公開 | 解析邀請，取得短期事務 | 已契約化 |
| POST | `/api/auth/invitations/options` | 公開 | 邀請 Passkey 註冊參數 | 已契約化 |
| POST | `/api/auth/invitations/complete` | 公開 | 完成新成員、激活或恢復邀請 | 已契約化 |

## account（7）

| Method | 路徑 | 認證 | 用途 | 契約狀態 |
|---|---|---|---|---|
| GET | `/api/account/security` | Bearer | 本人登入方式、憑據、會話、登入歷史及管理員二次驗證方式與 Passkey 配置可用性 | 已契約化 |
| POST | `/api/account/reauth` | Bearer | 以本人密碼取得近期重新認證證明 | 已契約化 |
| POST | `/api/account/local-credentials` | Bearer | 設定、修改或移除本人密碼 | 已契約化 |
| POST | `/api/account/passkeys/rename` | Bearer | 重新命名本人 Passkey | 已契約化 |
| POST | `/api/account/passkeys/delete` | Bearer | 刪除本人 Passkey 並撤銷相應會話 | 已契約化 |
| POST | `/api/account/oidc/unlink` | Bearer | 解除本人 OIDC 身份關聯 | 已契約化 |
| POST | `/api/account/sessions/revoke` | Bearer | 撤銷指定登入族或本人其他登入族 | 已契約化 |

## books（16）

| Method | 路徑 | 認證 | 用途 | 契約狀態 |
|---|---|---|---|---|
| GET | `/api/books` | Bearer | 列出目前使用者可見的書 | 已契約化 |
| GET | `/api/books/{bookId}` | Bearer+ACL | 書籍詳情，header 帶 content version | 已契約化 |
| GET | `/api/books/{bookId}/chapters` | Bearer+ACL | 列出章節摘要 | 已契約化 |
| GET | `/api/books/{bookId}/chapters/{ordinal}` | Bearer+ACL | 取得單章全文 | 已契約化 |
| GET | `/api/books/{bookId}/characters` | Bearer+ACL | 讀者向人物與關係（全本或 ?chapter= 章節視圖） | 已契約化 |
| GET | `/api/books/{bookId}/cover` | Bearer+ACL | 取得書封面（二進制） | 已契約化 |
| GET | `/api/books/{bookId}/file` | Bearer+ACL | 下載 EPUB 閱讀檔（二進制） | 已契約化 |
| POST | `/api/books/{bookId}/speech-plan` | Bearer+ACL | 依錨點建立單人聲 speech plan | 已契約化 |
| GET | `/api/books/{bookId}/cast/prepare` | Bearer+ACL | 查詢章節 cast 是否就緒（query） | 已契約化 |
| POST | `/api/books/{bookId}/cast/prepare` | Bearer+ACL | 準備/查詢章節 cast（body） | 已契約化 |
| GET | `/api/books/{bookId}/book-cast` | Bearer+ACL | book-cast 播放狀態 | 已契約化 |
| POST | `/api/books/{bookId}/book-cast/activity` | Bearer+ACL | 上報 book-cast 播放 activity | 已契約化 |
| POST | `/api/books/{bookId}/book-cast/plan` | Bearer+ACL | 建立 book-cast 播放計劃 | 已契約化 |
| POST | `/api/books/{bookId}/book-cast/speak` | Bearer+ACL | book-cast 合成/播放（永不自動重試） | 已契約化 |
| GET | `/api/books/{bookId}/book-cast/available-audio` | Bearer+ACL | 查詢可用 book-cast 音頻 | 已契約化 |
| POST | `/api/books/{bookId}/playback-quality/batches` | Bearer+ACL | 上報一批播放品質資料 | 已契約化 |

## me（6）

| Method | 路徑 | 認證 | 用途 | 契約狀態 |
|---|---|---|---|---|
| GET | `/api/me/books/{bookId}/open` | Bearer+ACL | 開書快照（書、版本、進度、reader state） | 已契約化 |
| GET | `/api/me/books/{bookId}/resume` | Bearer+ACL | 續讀位置 | 已契約化 |
| GET | `/api/me/books/{bookId}/progress` | Bearer+ACL | 個人閱讀進度 | 已契約化 |
| PUT | `/api/me/books/{bookId}/progress` | Bearer+ACL | 保存個人閱讀進度 | 已契約化 |
| GET | `/api/me/books/{bookId}/reader-state` | Bearer+ACL | 個人 reader state | 已契約化 |
| PUT | `/api/me/books/{bookId}/reader-state` | Bearer+ACL | 更新 reader state delta | 已契約化 |

## plugins（3）

| Method | 路徑 | 認證 | 用途 | 契約狀態 |
|---|---|---|---|---|
| GET | `/api/plugins` | Bearer | 列出目前帳號可用的插件 | 已契約化 |
| GET | `/api/plugins/ask-book/books/{bookId}/chat` | Bearer+ACL | 讀取本人在該書最近 50 輪問答 | 已契約化 |
| POST | `/api/plugins/ask-book/books/{bookId}/chat` | Bearer+ACL | 依全書內容直接回答，逐行回傳 NDJSON | 已契約化 |

## playback（10）

| Method | 路徑 | 認證 | 用途 | 契約狀態 |
|---|---|---|---|---|
| POST | `/api/books/{bookId}/playback-sessions` | Bearer+ACL | 建立整章播放會話或回傳逐段播放模式 | 已契約化 |
| GET | `/api/books/{bookId}/listening-processes/{processId}` | Bearer+ACL | 查詢收聽過程及其代次 | 已契約化 |
| DELETE | `/api/books/{bookId}/listening-processes/{processId}` | Bearer+ACL | 按 If-Match 代次關閉收聽過程 | 已契約化 |
| GET | `/api/playback-sessions/{sessionId}` | Bearer+ACL | 整章播放會話綁定資訊 | 已契約化 |
| DELETE | `/api/playback-sessions/{sessionId}` | Bearer+ACL | 關閉單章播放會話 | 已契約化 |
| GET | `/api/playback-sessions/{sessionId}/timeline` | Bearer+ACL | 分頁讀取整章時間軸 | 已契約化 |
| GET | `/api/playback-sessions/{sessionId}/audio` | Bearer+ACL | 讀取整章 WAV（支援單段 Range） | 已契約化 |
| HEAD | `/api/playback-sessions/{sessionId}/audio` | Bearer+ACL | 讀取完整 WAV 的響應頭（忽略 Range） | 已契約化 |
| GET | `/api/playback-sessions/{sessionId}/next-audio` | Bearer+ACL | 預取下一章 WAV | 已契約化 |
| POST | `/api/playback-sessions/{sessionId}/activity` | Bearer+ACL | 上報整章播放進度與狀態 | 已契約化 |

## tts（4）

| Method | 路徑 | 認證 | 用途 | 契約狀態 |
|---|---|---|---|---|
| GET | `/api/voices` | Bearer | 公開音色目錄（lang/gender/provider 篩選） | 已契約化 |
| POST | `/api/tts/speak` | Bearer | 合成語音（永不自動重試） | 已契約化 |
| POST | `/api/tts/stream` | Bearer | 串流合成語音（永不自動重試） | 已契約化 |
| GET | `/api/tts/usage` | admin | TTS 用量報告與月份摘要 | 已契約化 |

## admin-imports（11）

| Method | 路徑 | 認證 | 用途 | 契約狀態 |
|---|---|---|---|---|
| POST | `/api/admin/imports` | admin | 上傳 TXT 建立導入草稿 | 已契約化 |
| GET | `/api/admin/imports/{importId}` | admin | TXT 導入詳情/預覽 | 已契約化 |
| DELETE | `/api/admin/imports/{importId}` | admin | 丟棄 TXT 導入草稿 | 已契約化 |
| PUT | `/api/admin/imports/{importId}/preview` | admin | 更新 TXT 導入預覽設定 | 已契約化 |
| POST | `/api/admin/imports/{importId}/confirm` | admin | 確認 TXT 導入建書 | 已契約化 |
| POST | `/api/admin/epub-imports` | admin | 上傳 EPUB 建立導入草稿 | 已契約化 |
| GET | `/api/admin/epub-imports/{importId}` | admin | EPUB 導入詳情/預覽 | 已契約化 |
| DELETE | `/api/admin/epub-imports/{importId}` | admin | 丟棄 EPUB 導入草稿 | 已契約化 |
| GET | `/api/admin/epub-imports/{importId}/cover` | admin | EPUB 導入草稿封面（二進制） | 已契約化 |
| PUT | `/api/admin/epub-imports/{importId}/preview` | admin | 更新 EPUB 導入預覽設定 | 已契約化 |
| POST | `/api/admin/epub-imports/{importId}/confirm` | admin | 確認 EPUB 導入建書 | 已契約化 |

## admin-books（16）

| Method | 路徑 | 認證 | 用途 | 契約狀態 |
|---|---|---|---|---|
| GET | `/api/admin/books/{bookId}/cover` | admin | 書封面（二進制） | 已契約化 |
| PUT | `/api/admin/books/{bookId}/cover` | admin | 以 raw bytes 設定/替換封面 | 已契約化 |
| DELETE | `/api/admin/books/{bookId}/cover` | admin | 刪除封面 | 已契約化 |
| POST | `/api/admin/access-preview` | admin | 預覽書籍存取權限配置 | 已契約化 |
| POST | `/api/admin/books` | admin | 建立書籍記錄 | 已契約化 |
| GET | `/api/admin/books` | admin | 列出全部書籍（帶 page 時分頁） | 已契約化 |
| PUT | `/api/admin/books/{bookId}` | admin | 更新書籍記錄 | 已契約化 |
| DELETE | `/api/admin/books/{bookId}` | admin | 停用書籍 | 已契約化 |
| GET | `/api/admin/books/{bookId}/analysis-inventory` | admin | 該書分析任務 inventory | 已契約化 |
| GET | `/api/admin/books/{bookId}/reprocess` | admin | 章節 reprocess 詳情 | 已契約化 |
| POST | `/api/admin/books/{bookId}/reprocess` | admin | 預覽/啟動 reprocess | 已契約化 |
| GET | `/api/admin/books/{bookId}/content` | admin | 目前內容資訊與 EPUB 可修訂狀態 | 已契約化 |
| GET | `/api/admin/books/{bookId}/content/file` | admin | 下載目前內容檔案 | 已契約化 |
| POST | `/api/admin/books/{bookId}/txt-revision` | admin | 建立 TXT 修訂導入草稿 | 已契約化 |
| POST | `/api/admin/books/{bookId}/epub-revision` | admin | 建立 EPUB 修訂導入草稿 | 已契約化 |
| POST | `/api/admin/books/{bookId}/delete-permanently` | admin | 永久刪除書籍 | 已契約化 |

## admin-users（3）

| Method | 路徑 | 認證 | 用途 | 契約狀態 |
|---|---|---|---|---|
| GET | `/api/admin/users` | admin | 列出用戶、啟停及審批狀態、active session 數 | 已契約化 |
| POST | `/api/admin/users` | admin | 密碼方式開啟時建立密碼用戶及初始授權 | 已契約化 |
| PUT | `/api/admin/users/{userId}` | admin | 更新用戶屬性、書籍授權或重設既有密碼 | 已契約化 |

## admin-auth（9）

| Method | 路徑 | 認證 | 用途 | 契約狀態 |
|---|---|---|---|---|
| GET | `/api/admin/auth/settings` | admin | 認證策略、配置就緒及成員切換進度 | 已契約化 |
| GET | `/api/admin/auth/oidc` | admin | 查詢 OIDC 配置摘要、密鑰存在性及鎖定狀態 | 已契約化 |
| POST | `/api/admin/auth/oidc/test` | admin | 測試 OIDC Discovery，無需重新認證 | 已契約化 |
| POST | `/api/admin/auth/oidc` | admin | 按管理員本地二次驗證規則確認後測試 Discovery 並保存配置 | 已契約化 |
| POST | `/api/admin/auth/preview` | admin | 預檢目標方式及影響範圍 | 已契約化 |
| POST | `/api/admin/auth/transition` | admin | 開始、完成、取消切換或直接保存策略 | 已契約化 |
| POST | `/api/admin/auth/approve` | admin | 審批指定成員 | 已契約化 |
| POST | `/api/admin/auth/revoke` | admin | 撤銷指定成員會話或憑據 | 已契約化 |
| GET | `/api/admin/auth/member` | admin | 查詢指定成員的可管理憑據（query id） | 已契約化 |

## admin-invitations（3）

| Method | 路徑 | 認證 | 用途 | 契約狀態 |
|---|---|---|---|---|
| GET | `/api/admin/invitations` | admin | 列出邀請用途、期限及狀態 | 已契約化 |
| POST | `/api/admin/invitations/create` | admin | 簽發或重簽新成員、激活或恢復邀請 | 已契約化 |
| POST | `/api/admin/invitations/revoke` | admin | 撤銷邀請及派生事務 | 已契約化 |

## admin（1）

| Method | 路徑 | 認證 | 用途 | 契約狀態 |
|---|---|---|---|---|
| GET | `/api/admin/audit` | admin | audit 記錄（paged=1 分頁） | 已契約化 |

## admin-library（8）

| Method | 路徑 | 認證 | 用途 | 契約狀態 |
|---|---|---|---|---|
| GET | `/api/admin/categories` | admin | 列出分類 | 已契約化 |
| POST | `/api/admin/categories` | admin | 建立分類 | 已契約化 |
| PUT | `/api/admin/categories/{categoryId}` | admin | 更新分類 | 已契約化 |
| DELETE | `/api/admin/categories/{categoryId}` | admin | 刪除分類 | 已契約化 |
| GET | `/api/admin/book-groups` | admin | 列出書籍分組 | 已契約化 |
| POST | `/api/admin/book-groups` | admin | 建立書籍分組 | 已契約化 |
| PUT | `/api/admin/book-groups/{groupId}` | admin | 更新書籍分組 | 已契約化 |
| DELETE | `/api/admin/book-groups/{groupId}` | admin | 刪除書籍分組 | 已契約化 |

## admin-cleanup（5）

| Method | 路徑 | 認證 | 用途 | 契約狀態 |
|---|---|---|---|---|
| GET | `/api/admin/cleanup-profiles` | admin | 列出文本清理 profile | 已契約化 |
| GET | `/api/admin/cleanup-profiles/{profileId}` | admin | 單個清理 profile | 已契約化 |
| POST | `/api/admin/cleanup-profiles` | admin | 建立清理 profile | 已契約化 |
| PUT | `/api/admin/cleanup-profiles/{profileId}` | admin | 更新清理 profile | 已契約化 |
| DELETE | `/api/admin/cleanup-profiles/{profileId}` | admin | 刪除清理 profile（帶 revision query） | 已契約化 |

## admin-tasks（2）

| Method | 路徑 | 認證 | 用途 | 契約狀態 |
|---|---|---|---|---|
| GET | `/api/admin/tasks` | admin | 跨類別任務列表 | 已契約化 |
| GET | `/api/admin/tasks/books` | admin | 按書的任務看板 | 已契約化 |

## admin-usage（8）

| Method | 路徑 | 認證 | 用途 | 契約狀態 |
|---|---|---|---|---|
| GET | `/api/admin/usage/ai/{providerId}` | admin | AI provider 用量快照 | 已契約化 |
| POST | `/api/admin/usage/ai/{providerId}/refresh` | admin | 刷新 AI provider 用量 | 已契約化 |
| GET | `/api/admin/usage/ai/{providerId}/config` | admin | AI 用量查詢設定 | 已契約化 |
| PUT | `/api/admin/usage/ai/{providerId}/config` | admin | 保存 AI 用量查詢設定 | 已契約化 |
| GET | `/api/admin/usage/tts/{providerId}` | admin | TTS provider 用量快照 | 已契約化 |
| POST | `/api/admin/usage/tts/{providerId}/refresh` | admin | 刷新 TTS provider 用量 | 已契約化 |
| GET | `/api/admin/usage/tts/{providerId}/config` | admin | TTS 用量查詢設定 | 已契約化 |
| PUT | `/api/admin/usage/tts/{providerId}/config` | admin | 保存 TTS 用量查詢設定 | 已契約化 |

## admin-quality（7）

| Method | 路徑 | 認證 | 用途 | 契約狀態 |
|---|---|---|---|---|
| GET | `/api/admin/playback-quality/overview` | admin | 播放品質 overview | 已契約化 |
| GET | `/api/admin/playback-quality/live` | admin | 播放品質 live | 已契約化 |
| GET | `/api/admin/playback-quality/sessions` | admin | 播放品質 sessions | 已契約化 |
| GET | `/api/admin/playback-quality/sessions/{id}` | admin | 播放品質 sessions（帶 id） | 已契約化 |
| GET | `/api/admin/playback-quality/incidents` | admin | 播放品質 incidents | 已契約化 |
| GET | `/api/admin/playback-quality/incidents/{id}` | admin | 播放品質 incidents（帶 id） | 已契約化 |
| PUT | `/api/admin/playback-quality/incidents/{id}` | admin | 標記 incident 已審閱 | 已契約化 |

## admin-ai（23）

| Method | 路徑 | 認證 | 用途 | 契約狀態 |
|---|---|---|---|---|
| GET | `/api/admin/ai/catalog` | admin | AI 供應商目錄 | 已契約化 |
| GET | `/api/admin/ai/usage/calls` | admin | AI 用量呼叫紀錄 | 已契約化 |
| GET | `/api/admin/ai/usage/calls/{callId}` | admin | 單筆 AI 用量呼叫詳情 | 已契約化 |
| GET | `/api/admin/ai/accounts` | admin | 列出 AI 帳戶 | 已契約化 |
| POST | `/api/admin/ai/accounts` | admin | 建立 AI 帳戶 | 已契約化 |
| GET | `/api/admin/ai/accounts/{accountId}/config` | admin | 讀 AI 帳戶完整配置 | 已契約化 |
| PUT | `/api/admin/ai/accounts/{accountId}/config` | admin | 儲存 AI 帳戶完整配置 | 已契約化 |
| GET | `/api/admin/ai/accounts/{accountId}/available-models` | admin | 向供應商查可用模型 | 已契約化 |
| POST | `/api/admin/ai/accounts/{accountId}/models` | admin | 建立模型 | 已契約化 |
| PUT | `/api/admin/ai/accounts/{accountId}/models/{modelId}/config` | admin | 儲存模型完整配置 | 已契約化 |
| PUT | `/api/admin/ai/accounts/{accountId}` | admin | 更新帳戶啟用狀態 | 已契約化 |
| PUT | `/api/admin/ai/accounts/{accountId}/models/{modelId}` | admin | 更新模型啟用狀態 | 已契約化 |
| POST | `/api/admin/ai/accounts/{accountId}/test` | admin | 測試帳戶連線 | 已契約化 |
| GET | `/api/admin/ai/settings` | admin | 目前模型選擇與分析模型狀態 | 已契約化 |
| PUT | `/api/admin/ai/settings` | admin | 選定分析模型 | 已契約化 |
| GET | `/api/admin/ai/books/{bookId}/policy` | admin | 該書 AI 分析政策 | 已契約化 |
| PUT | `/api/admin/ai/books/{bookId}/policy` | admin | 設定該書 AI 分析政策 | 已契約化 |
| POST | `/api/admin/ai/books/{bookId}/character-brief` | admin | 重新產出該書人物簡介與關係（202） | 已契約化 |
| GET | `/api/admin/ai/jobs` | admin | 列出人物分析任務 | 已契約化 |
| POST | `/api/admin/ai/jobs` | admin | 啟動分析任務（202） | 已契約化 |
| GET | `/api/admin/ai/jobs/{jobId}` | admin | 任務結果/狀態 | 已契約化 |
| POST | `/api/admin/ai/jobs/{jobId}/action` | admin | 任務操作 pause/resume/cancel/retry | 已契約化 |
| PUT | `/api/admin/ai/jobs/{jobId}/result` | admin | 儲存/發布分析結果修訂版 | 已契約化 |

## admin-tts（53）

| Method | 路徑 | 認證 | 用途 | 契約狀態 |
|---|---|---|---|---|
| POST | `/api/admin/tts/impact` | admin | 預覽 TTS 設定變更影響 | 已契約化 |
| GET | `/api/admin/tts/tags` | admin | 語音標籤綁定狀態 | 已契約化 |
| POST | `/api/admin/tts/tags` | admin | 解析/建立語音標籤 | 已契約化 |
| PUT | `/api/admin/tts/tags` | admin | 設定標籤是否必填 | 已契約化 |
| PUT | `/api/admin/tts/tags/bindings` | admin | 儲存標籤—音色綁定 | 已契約化 |
| POST | `/api/admin/tts/books/{bookId}/reading-plan/audition` | admin | 試聽閱讀計劃單段音頻 | 已契約化 |
| GET | `/api/admin/tts/books/{bookId}/reading-plan` | admin | 閱讀計劃審閱（分頁） | 已契約化 |
| GET | `/api/admin/tts/books/{bookId}/reading-plan/jobs/{jobId}` | admin | 查閱讀計劃補充分析任務 | 已契約化 |
| POST | `/api/admin/tts/books/{bookId}/reading-plan/jobs/{jobId}/action` | admin | 操作補充分析任務 | 已契約化 |
| PUT | `/api/admin/tts/books/{bookId}/reading-plan/annotations` | admin | 儲存閱讀計劃標註草稿 | 已契約化 |
| POST | `/api/admin/tts/books/{bookId}/reading-plan/diff` | admin | 預覽閱讀計劃差異 | 已契約化 |
| POST | `/api/admin/tts/books/{bookId}/reading-plan/analyze` | admin | 啟動補充分析（202） | 已契約化 |
| POST | `/api/admin/tts/books/{bookId}/reading-plan/apply` | admin | 套用閱讀計劃 diff | 已契約化 |
| POST | `/api/admin/tts/books/{bookId}/reading-plan/rollback` | admin | 回滾閱讀計劃 | 已契約化 |
| GET | `/api/admin/tts/accounts` | admin | 列出 TTS 帳戶 | 已契約化 |
| POST | `/api/admin/tts/accounts` | admin | 建立 TTS 帳戶 | 已契約化 |
| GET | `/api/admin/tts/accounts/{accountId}/config` | admin | 讀 TTS 帳戶完整配置 | 已契約化 |
| PUT | `/api/admin/tts/accounts/{accountId}/config` | admin | 儲存 TTS 帳戶完整配置 | 已契約化 |
| POST | `/api/admin/tts/accounts/{accountId}/voices` | admin | 建立音色 | 已契約化 |
| PUT | `/api/admin/tts/accounts/{accountId}/voices/{voiceId}/config` | admin | 儲存音色完整配置 | 已契約化 |
| PUT | `/api/admin/tts/accounts/{accountId}` | admin | 更新帳戶啟用狀態 | 已契約化 |
| PUT | `/api/admin/tts/voices/{voiceId}` | admin | 設定音色可見性 | 已契約化 |
| GET | `/api/admin/tts/groups` | admin | 列出音色群組 | 已契約化 |
| POST | `/api/admin/tts/groups` | admin | 建立音色群組 | 已契約化 |
| PUT | `/api/admin/tts/groups/{groupId}` | admin | 更新音色群組 | 已契約化 |
| DELETE | `/api/admin/tts/groups/{groupId}` | admin | 刪除音色群組 | 已契約化 |
| GET | `/api/admin/tts/usage` | admin | TTS 用量（含官方快照） | 已契約化 |
| GET | `/api/admin/tts/inventory` | admin | 各書音頻庫存進度 | 已契約化 |
| POST | `/api/admin/tts/inventory/{bookId}/pause` | admin | 暫停該書庫存音頻生成 | 已契約化 |
| POST | `/api/admin/tts/inventory/{bookId}/resume` | admin | 恢復該書庫存音頻生成 | 已契約化 |
| GET | `/api/admin/tts/audio-jobs` | admin | 列出音頻生成任務 | 已契約化 |
| POST | `/api/admin/tts/audio-jobs` | admin | 建立範圍音頻任務（202） | 已契約化 |
| GET | `/api/admin/tts/audio-jobs/{jobId}` | admin | 單一音頻任務 | 已契約化 |
| POST | `/api/admin/tts/audio-jobs/{jobId}/action` | admin | 任務操作 pause/resume/cancel/retry | 已契約化 |
| GET | `/api/admin/tts/audio-storage` | admin | 音頻儲存報告 | 已契約化 |
| PUT | `/api/admin/tts/audio-storage/policy` | admin | 設定儲存水位政策 | 已契約化 |
| POST | `/api/admin/tts/audio-storage/cleanup/preview` | admin | 預覽錄音清理 | 已契約化 |
| POST | `/api/admin/tts/audio-storage/cleanup` | admin | 執行錄音清理 | 已契約化 |
| GET | `/api/admin/tts/books/{bookId}/audio` | admin | 列出該書音頻 | 已契約化 |
| GET | `/api/admin/tts/books/{bookId}/audio/{ordinal}` | admin | 該章音頻媒體詳情 | 已契約化 |
| GET | `/api/admin/tts/books/{bookId}/audio/{ordinal}/clips/{clipId}` | admin | 串流章節音頻片段（Range） | 已契約化 |
| DELETE | `/api/admin/tts/books/{bookId}/audio/{ordinal}` | admin | 刪除該章音頻媒體 | 已契約化 |
| GET | `/api/admin/tts/books/{bookId}/cast` | admin | cast 管理檢視與建議 | 已契約化 |
| PUT | `/api/admin/tts/books/{bookId}/cast` | admin | 存 cast 草稿 | 已契約化 |
| POST | `/api/admin/tts/books/{bookId}/cast` | admin | 以 draft_id 發布 cast | 已契約化 |
| PUT | `/api/admin/tts/books/{bookId}/cast/binding` | admin | 儲存角色—音色綁定 | 已契約化 |
| PUT | `/api/admin/tts/books/{bookId}/cast/fallback` | admin | 設定 cast 備援策略 | 已契約化 |
| GET | `/api/admin/tts/books/{bookId}/cast/preview` | admin | cast 試聽樣本（文字/角色） | 已契約化 |
| POST | `/api/admin/tts/books/{bookId}/cast/preview` | admin | 合成 cast 試聽音頻 | 已契約化 |
| POST | `/api/admin/tts/books/{bookId}/cast/regeneration/preview` | admin | 預覽角色錄音重生成 | 已契約化 |
| POST | `/api/admin/tts/books/{bookId}/cast/regeneration` | admin | 執行角色錄音重生成（202） | 已契約化 |
| POST | `/api/admin/tts/books/{bookId}/cast/regenerate` | admin | 重新生成 cast 並排入音頻 | 已契約化 |
| POST | `/api/admin/tts/preview` | admin | 固定文本音色試聽 | 已契約化 |

## 全域行為（現狀）

- OPTIONS：任何路徑直接回 204，不做認證。CORS 只對 allowlist 內完全相等的 Origin 生效，業務會話憑證走 `Authorization: Bearer`。OIDC 以短期瀏覽器綁定 Cookie 完成同源往返，跨源認證需驗證精確 origin 和瀏覽器綁定。
- 登入、邀請、本人憑據及認證策略寫入不自動重試。所有角色登入及普通成員開戶、登記與本人重新認證均受站點開關限制。關閉方式只撤銷該方式簽發的全部登入族，任何開關切換均保留所有人的憑據及驗證記錄。停用或待審批帳號無業務會話。
- 已登入管理員可獨立於開關管理本人本地憑據。敏感操作按 `GET /api/account/security` 的 `admin_verification` 判定，優先有效 Passkey，其次已有密碼。要求證明時沿用當前登入族及策略版本下 5 分鐘內的本地驗證證明，缺少或逾期回 403。兩者皆無時僅需原業務確認及有效管理員會話，記錄無本地驗證的審計，在管理後台共享區域單處強提醒，經 `/readest/#security` 連結引導至「帳號與安全」，無額外時限或重複提示。失敗或取消不得降級。普通成員沿用原重新認證規則。管理員 OIDC 只用於登入與綁定。切換目標就緒獨立檢查，當前與目標沒有共同登入方式時須先開始過渡。
- OIDC 回調為協議要求的 GET 重定向，其他讀取操作不改變認證策略或核銷邀請。邀請連結及 OIDC 兌換碼僅在靜態入口的 URL 片段傳遞，讀取後立即清除，本站 access/refresh token 僅在 JSON 與 Bearer 中傳輸。
- 未匹配路由通常在未登入時回 401，已登入時回 404，`error` 為 `not found`。admin playback-quality、playback-quality batches 和播放會話建立與收聽過程路徑明確回應不支援的方法為 405，沒有 `Allow` header。
- 標準 JSON 錯誤必含字串 `error` 和 `code`。保留原 `error`，`code` 優先取領域錯誤碼，否則取 HTTP 狀態對應的穩定碼。健康檢查降級時的 503 使用 `status` 和 `api_version`。播放媒體的部分狀態以空響應體表示，見[播放契約](../docs/api/playback.md)。
- JSON body 上限一般 64 KiB（playback-quality batches 16 KiB）；imports/epub-imports/cover 走 raw body。
- `/api/tts/speak`、`/api/tts/stream` 與 book-cast speak 永不自動重試（避免重複計費）。
