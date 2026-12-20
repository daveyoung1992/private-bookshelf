# system / auth 域契約（人類閱讀版）

機器版：`contract/paths/auth.yaml`。盤點基準 develop（2026-12-20），現狀如實版。

## 端點

| 端點 | 認證 | 說明 |
|---|---|---|
| `GET /api/health` | 公開 | 存活檢查；不健康回 503 且形狀同 200（`status: degraded`），非 Error 形狀 |
| `GET /api/capabilities` | 公開 | 名稱、版本、授權、source URL、功能旗標（條件旗標僅啟用時出現） |
| `POST /api/auth/login` | 公開 | username/password → access+refresh；限流 429 帶 `Retry-After`；失敗 401 不區分原因 |
| `POST /api/auth/refresh` | 公開* | refresh token 輪換；單次使用，重放撤銷整個登入族 |
| `POST /api/auth/logout` | 公開* | Bearer 和/或 body refresh_token 撤銷登入族；皆缺仍 200 |

\* 不要求有效 access token。

## 要點

- 登入響應含 `user`（PublicUser：id、username、display_name、role、
  policy、access_scope、age_limit、include_unknown）與
  `capabilities: "/api/capabilities"`——是路徑字串不是物件，需另行 GET。
- refresh 響應不含 user/capabilities。
- 現狀差異：login/refresh 缺欄位或非 string 按空串處理走 401
  （目標 400 `invalid_input`）；錯誤響應無 `code`（目標補齊）。
  客戶端應按狀態碼分流提示，尤其 429 要提示等待 `Retry-After`。
- token 明文不入日誌；服務端只存 SHA-256 hash。
