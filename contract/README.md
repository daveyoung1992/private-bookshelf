# 接口契約（contract/）

前後端對接的單一事實來源。改接口先改這裡，review 通過再改前後端代碼。

| 文件 | 內容 |
|---|---|
| `openapi.yaml` | OpenAPI 3.1 主文件：info、servers、安全方案、統一錯誤組件、tags |
| `paths/*.yaml` | 按域拆分的路徑契約（path item 片段，由主文件或工具引用） |
| `endpoints.md` | 全部端點清單（盤點版）：method、路徑、認證、用途、契約狀態 |

相關：人類閱讀版在 `docs/api/`；原則約定（ACL、TTS 不外洩、speak 不重試等）
在 `client/contract/private-bookshelf.v1.json`，本目錄不取代它。

## 現狀與推進方式

- 端點總數見 `endpoints.md`（盤點基準 develop，2026-12-20）。
- 已契約化：system / auth / books / me 域（`paths/` 下）。
- 待契約化：playback、tts、admin 各域，逐域以小 PR 補 schema；
  補齊前以 `endpoints.md` 清單 + 服務端實現為準。
- 錯誤形狀目標為 `{error, code}`；現狀多形狀並存，收斂另行處理，
  契約中已標註差異，客戶端過渡期須容忍缺 `code`。

## 變更規則

1. 新增端點或改參數/響應/錯誤碼：先開契約 PR（只改 `contract/` 與 `docs/api/`）。
2. 兼容：新增端點、新增可選請求欄位、響應新增欄位、新增錯誤 code。
3. 破壞性：刪/改名欄位、改類型、收緊約束、改狀態碼或錯誤 code 語義、
   改 ACL 可見性（403↔404）。須在契約 PR 標註並給遷移期
   （capabilities flag 或新舊端點並行至少一個發布週期）。
4. 客戶端必須容忍響應中的未知欄位；未知請求欄位策略逐端點寫明，不默認。
5. 敏感邊界不因契約化放寬：響應不含 TTS 內部、provider key、raw voiceName；
   token 明文不入日誌；審計只記元數據。
