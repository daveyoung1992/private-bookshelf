# API 文檔（人類閱讀版）

機器可讀契約在 `contract/openapi.yaml`（OpenAPI 3.1），全部端點清單在
`contract/endpoints.md`。本目錄按域寫人類閱讀版，與契約對賬；
兩者不一致時以契約為準並修文檔。

| 域 | 文檔 | 狀態 |
|---|---|---|
| system / auth | `auth.md` | 已契約化 |
| books / me | `books.md` | 已契約化 |
| playback / tts / admin | — | 待按域補齊，先看 `contract/endpoints.md` |

寫新域文檔時複製 `template.md` 的結構。變更流程見 `CONTRIBUTING.md`
的「前後端協作」一節：先契約 PR，後實現 PR。
