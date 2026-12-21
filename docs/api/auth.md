# system / auth 域契約（人類閱讀版）

機器版見 `contract/paths/auth.yaml`，以 `16f0cf8` 的服務端行為為基準。

## 端點

| 端點 | 認證 | 說明 |
|---|---|---|
| `GET /api/health` | 公開 | 回傳 `status` 與 `api_version`。核心表可讀回 `200`（`ok`），否則回 `503`（`degraded`） |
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
- 登入、刷新與登出的請求 JSON 格式錯誤時回 `400`。登入與刷新收到非物件也回 `400`，
  物件缺少憑證欄位或欄位值非字串時按空字串處理，回 `401`。登入限流 `429` 帶 `Retry-After`。
- token 明文不入日誌；服務端只存 SHA-256 hash。
