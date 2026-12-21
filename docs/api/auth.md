# system / auth 域契約（人類閱讀版）

[OpenAPI 路徑契約](../../contract/paths/auth.yaml)以服務端行為為準。

## 端點

| 端點 | 認證 | 說明 |
|---|---|---|
| `GET /api/health` | 公開 | 使用獨立的 `status` 與 `api_version` 結構。核心表可讀回 `200`（`ok`），否則回 `503`（`degraded`） |
| `GET /api/capabilities` | 公開 | 回傳 `name`、`api_version`、`source_url`、`license` 和 `capabilities` |
| `POST /api/auth/login` | 公開 | username/password → access+refresh；限流 429 帶 `Retry-After`；失敗 401 不區分原因 |
| `POST /api/auth/refresh` | 公開* | refresh token 輪換；單次使用，重放撤銷整個登入族 |
| `POST /api/auth/logout` | 公開* | Bearer 和/或 body refresh_token 撤銷登入族；皆缺仍 200 |

\* 不要求有效 access token。

## 要點

- `capabilities` 固定回傳 `reader_open_v1`、`voices`、`multi_voice`、`upstream_sources`、
  `anchor_speech`、`reading_plan_v1` 與 `tts_provider`。`virtual_chapter_v1`、
  `playback_quality_v1` 在對應功能啟用時才出現，值為 `true`。
- 登入響應含 `user`（`id`、`username`、`display_name`、`role`、`policy`、
  `access_scope`、`age_limit`、`include_unknown`）與能力端點路徑字串 `"/api/capabilities"`。
  能力物件需另行 GET。
- refresh 成功回傳 `access_token`、`refresh_token`、`token_type`、`access_expires_in_ms`。
- 登入、刷新與登出的請求 JSON 格式錯誤時回 `400 bad_request`。登入與刷新收到非物件也回 `400 bad_request`。憑證欄位缺失或值非字串時按空字串處理。
- 登入憑證或 refresh token 無效時回 `401 unauthorized`，`error` 分別為 `invalid credentials` 和 `invalid refresh token`。登入限流回 `429 too_many_requests`，`error` 為 `too many login attempts`，`Retry-After` 提供等待秒數。
- token 明文不入日誌；服務端只存 SHA-256 hash。
