# 托管音色、語音合成與管理

本契約依 `e2f0db8` 的 HTTP 路由及托管 TTS 實作整理，涵蓋音色目錄、單人聲合成、管理標籤、帳戶、音色群組、用量與固定文本試聽，共 23 個操作。 [OpenAPI](../../contract/paths/voices.yaml)

## 操作與權限

所有操作都需要有效的 `Authorization: Bearer <access token>`。`admin` 需額外符合 `role=admin`。帶書籍識別碼的讀者合成檢查目前的書籍 ACL，並在供應商派發及音頻交付前重新驗證登入和正文版本。角色標籤的書籍使用管理檢視，普通讀者無法呼叫該接口。

| 操作 | 權限 | 成功響應 |
| --- | --- | --- |
| `GET /api/voices` | Bearer | `200` 淨化後的音色目錄 |
| `POST /api/tts/speak` | Bearer，帶書籍時另經 ACL | `200` 完整音頻 |
| `POST /api/tts/stream` | Bearer+ACL | `200` PCM 位元組流 |
| `GET /api/tts/usage` | admin | `200` 個人用量報告 |
| `POST /api/admin/tts/impact` | admin | `200` 設定變更影響試算 |
| `GET /api/admin/tts/tags` | admin | `200` 目標標籤綁定 |
| `POST /api/admin/tts/tags` | admin | `200` 解析或新建標籤 |
| `PUT /api/admin/tts/tags` | admin | `200` 更新後的標籤 |
| `PUT /api/admin/tts/tags/bindings` | admin | `200` 更新後的標籤綁定及修訂 |
| `GET /api/admin/tts/accounts` | admin | `200` `{managed, accounts}` |
| `POST /api/admin/tts/accounts` | admin | `201` `{config}` |
| `GET /api/admin/tts/accounts/{accountId}/config` | admin | `200` `{config}` |
| `PUT /api/admin/tts/accounts/{accountId}/config` | admin | `200` `{config}` |
| `POST /api/admin/tts/accounts/{accountId}/voices` | admin | `201` `{voice}` |
| `PUT /api/admin/tts/accounts/{accountId}/voices/{voiceId}/config` | admin | `200` `{voice}` |
| `PUT /api/admin/tts/accounts/{accountId}` | admin | `200` `{account}` |
| `PUT /api/admin/tts/voices/{voiceId}` | admin | `200` `{voice}` |
| `GET /api/admin/tts/groups` | admin | `200` `{groups}` |
| `POST /api/admin/tts/groups` | admin | `201` `{group}` |
| `PUT /api/admin/tts/groups/{groupId}` | admin | `200` `{group}` |
| `DELETE /api/admin/tts/groups/{groupId}` | admin | `200` `{"ok":true}` |
| `GET /api/admin/tts/usage` | admin | `200` 帳戶配額、官方快照與派發報告 |
| `POST /api/admin/tts/preview` | admin | `200` 固定文本 WAV |

JSON 請求使用 `Content-Type: application/json`，上限 64 KiB，頂層須為物件。服務端直接解析 POST/PUT 的請求體，空請求體按 `{}` 處理。路徑中的管理識別碼使用 URL encoding。JSON 與音頻響應均帶 `Cache-Control: no-store`。只對冪等 GET 做有界重試。合成與試聽可能發生計費，收到 401、429、503 或網路中斷均禁止自動重發。管理寫入及個人用量查詢有審計記錄。跨源瀏覽器僅在配置的精確 origin 下獲得 CORS 響應頭，認證仍使用 Bearer。

`GET /api/capabilities` 的 `voices` 表示目錄是否有項目，`tts_provider` 為 `managed`，`anchor_speech` 和 `reading_plan_v1` 表示錨點與計劃協議。原始 PCM 能力由個別音色的 `stream_format` 宣告。管理接口直接按 admin 權限及托管配置狀態處理。

## 讀者音色目錄

`GET /api/voices` 接受可選 query `lang`（忽略大小寫的語言前綴），`gender` 和 `provider`（精確比對）。空值不篩選，未匹配值回空陣列，其他 query 欄位忽略。

成功響應為 `voices` 陣列及 `default_format: riff-24khz-16bit-mono-pcm`。每個音色項目包含下表欄位。

| 欄位 | 類型與語義 |
| --- | --- |
| `id`, `label`, `language` | 字串，本站識別碼、顯示名稱及語言標籤 |
| `gender` | `male` / `female` / `neutral` / `unknown` |
| `provider` | `qwen` / `azure` / `mock` / `fish` / `speechify` / `group` |
| `kind` | `voice` 或 `group` |
| `enabled` | boolean，直接音色已啟用，群組是否仍有合適候選 |
| `formats` | 支援的緩衝式輸出格式字串陣列 |
| `max_text_codepoints` | 整數，Qwen 240、Fish/Speechify 500、Azure/mock 2000，群組取可用成員最小值 |
| `stream_format` | 可選字串，僅直接公開 Azure 音色提供 `pcm_s16le_24000_mono` |

目錄包含啟用帳戶且 `visibility=public` 的音色，以及 `enabled=true` 且 `listed=true` 的群組。群組的格式取可用成員交集，沒有候選時仍列出 `enabled=false`、預設 WAV 格式及 2000 字上限。實際合成仍會檢查供應商配額、併發及渲染後上限。讀者只取得本站音色 ID 與淨化資訊。

例如 `GET /api/voices?lang=zh&provider=mock` 可返回以下虛構目錄。

```json
{
  "voices": [{
    "id": "demo-voice", "label": "示例旁白", "language": "zh-CN",
    "gender": "neutral", "provider": "mock", "kind": "voice", "enabled": true,
    "formats": ["riff-16khz-16bit-mono-pcm", "riff-24khz-16bit-mono-pcm", "riff-48khz-16bit-mono-pcm"],
    "max_text_codepoints": 2000
  }],
  "default_format": "riff-24khz-16bit-mono-pcm"
}
```

## 單人聲合成與 PCM 串流

### 請求

`POST /api/tts/speak` 支援直接文字和錨點兩種模式。`POST /api/tts/stream` 固定為錨點模式。speak 一旦出現 `chapter_ordinal`、`source`、`start`、`end` 任一欄位便按錨點請求校驗。

| body 欄位 | 類型 | 直接文字 speak | 錨點 speak / stream |
| --- | --- | --- | --- |
| `voice_id` | 非空字串 | 必填，可選直接音色或群組 | 必填，stream 只可選直接公開 Azure 音色 |
| `text` | 字串 | 必填，trim 後 1–2000 Unicode code points | 禁止 |
| `book_id` | 非空字串 | 可選，帶入時檢查 ACL | 必填 |
| `content_version` | 非空字串，最多 128 UTF-16 單元 | 有 book_id 才可提供，書籍版本大於 1 時必填 | 必填，令牌形如 `v<version>:<hash>` |
| `chapter_ordinal` | 正安全整數 | 禁止 | 必填 |
| `source` | `heading` / `text` | 禁止 | 必填，章標題或正文 |
| `start`, `end` | 安全整數 | 禁止 | 必填，UTF-16 半開區間 `[start,end)`，0 ≤ start < end ≤ 原文長度 |
| `rate` | number，0.5–2 | 可選，預設 1 | 可選，預設 1 |
| `format` | 字串 | 可選，預設 WAV，使用目錄中的格式 | 禁止，speak 固定預設 WAV，stream 固定 raw PCM |
| `playback_id` | UUID 形式字串 | 禁止 | 可選，與 `plan_revision_id` 成對提供 |
| `plan_revision_id` | 字串 | 禁止 | 可選，從單人聲 speech-plan 取得 |

直接文字模式忽略其他未知欄位，非數字 rate、非字串 format 使用預設值。錨點模式嚴格拒絕未知欄位（包括 `text`、`format`）。服務端從原文切片，拒絕切開 Unicode 代理對、全空白及超長的片段。speak 最多 4000 UTF-16 單元且不超過 2000 code points，stream 最多 480 UTF-16 單元且不超過 240 code points。供應商或其渲染後請求限制可返回更嚴格的結果。提供計劃綁定時，須符合本人、書籍、章節及 `single` 模式的有效計劃會話與允許片段；計劃租期 6 分鐘，解析後延續租期，過期或修訂改變返回 409。

直接文字不帶書籍時屬於 preview 來源，仍需活躍登入且計入個人用量。帶書籍時，服務端按 ACL 校驗可讀性，缺失與不可讀均回 404。正文版本大於 1 時即使省略版本也會回 409。個人月度字數上限由站點配置，按 UTC 月份檢查已成功及當前預留字數，配置為 0 時不限制字數。計費字數以 Unicode code points 計。

直接文字請求示例（音色 ID 為虛構值）。

```json
{"voice_id":"demo-voice","text":"你好，世界。","rate":1,"format":"riff-24khz-16bit-mono-pcm"}
```

### 媒體響應

speak 回 `200` 和完整音頻，`Content-Length` 為位元組數，`X-TTS-Provider` 為實際供應商，`X-Content-Type-Options: nosniff`。啟用播放品質觀測且採用書籍錨點時可有 `X-PBS-Delivery-Id`（UUID）。

| format | 響應 Content-Type |
| --- | --- |
| `riff-{16,24,48}khz-16bit-mono-pcm` | `audio/x-wav` |
| `audio-16khz-{32,64,128}kbitrate-mono-mp3` | `audio/mpeg` |
| `audio-24khz-{48,96,160}kbitrate-mono-mp3` | `audio/mpeg` |
| `audio-48khz-{96,192}kbitrate-mono-mp3` | `audio/mpeg` |
| `webm-{16,24}khz-16bit-mono-opus` | `audio/webm; codec=opus` |
| `ogg-{16,24,48}khz-16bit-mono-opus` | `audio/ogg; codecs=opus; rate=16000`、`24000` 或 `48000`（對應採樣率） |

花括號表示該位置的多個合法值。Azure 支援表中全部格式，mock 支援三種 WAV，Qwen/Fish/Speechify 僅支援預設 24 kHz WAV。以所選音色的 `formats` 為準。

stream 回 `200`，`Content-Type: application/octet-stream`、`X-PBS-Audio-Format: pcm_s16le_24000_mono`、`X-Accel-Buffering: no`、`X-TTS-Provider: azure`，可有 `X-PBS-Delivery-Id`。資料為無 WAV 標頭的 24 kHz、單聲道、little-endian signed 16-bit PCM，傳輸無固定 Content-Length，最多 16 MiB，成功結束時總位元組數為正偶數。兩種合成都回 `Cache-Control: no-store`。音頻已開始交付後若權限、版本、供應商輸出或傳輸失效，會中斷連線，錯誤不再以 JSON 取代音頻。

### 個人用量

`GET /api/tts/usage` 只供 admin 使用。可選 query `month` 為月份字串（通常 `YYYY-MM`）。空值或省略彙總全部月份，其他非空值直接精確比對。`usage` 陣列始終包含全部月份的個人成功用量，按月份倒序、username、provider 排序。每筆為 `user_id`、`username`、`provider`、`month`（字串）、`chars`、`requests`（整數）。

`summary` 包含 `total_chars`、`total_requests`、`by_user`（`username`、`chars`、`requests`）、`by_provider`（`provider`、`chars`、`requests`）、`by_month`（`month`、`chars`、`requests`）。`month` 篩選僅作用於 `summary`。沒有符合資料時兩個總數為 0 且各陣列為空。例如空資料庫的響應為 `{"usage":[],"summary":{"total_chars":0,"total_requests":0,"by_user":[],"by_provider":[],"by_month":[]}}`。管理員讀取記錄審計。

## 管理員影響試算

`POST /api/admin/tts/impact` 讀取同一 SQLite 快照試算下列設定變更。JSON 只接受對應種類的欄位，`id` 為非空字串，最多 200 UTF-16 單元。

| `kind` | 必填欄位（另帶 `id`） | 可試算內容 |
| --- | --- | --- |
| `account` | `enabled` boolean | 帳戶啟停 |
| `voice` | `visibility`（`public` / `group` / `off`） | 音色可見性 |
| `group` | 至少一項 `enabled`、`listed`、`routing`、`members`、`manual_voice_id` | 群組路由變更，欄位與群組更新相同 |
| `group` | `delete: true` | 刪除群組 |

`delete` 不能與其他變更欄位並用。群組試算依目前群組合併設定後校驗，不能在此改標籤、語言、性別。請求如 `{"kind":"account","id":"demo-account","enabled":false}`。

`200` 回應包含以下欄位。

| 欄位 | 類型與語義 |
| --- | --- |
| `reader_targets_hidden` | 整數，讀者目錄將隱藏的目標數 |
| `group_count` | 受影響群組總數 |
| `groups` | 陣列，最多 50 筆，內含 `id`、`label`（字串）、`effect`、`candidates_before`、`candidates_after`（整數）、`reader_visible_before`、`reader_visible_after`（boolean） |
| `bindings` | 陣列，最多 50 筆，每項為 `book_id`、`book_title`、`state`（`published` / `draft`）、`voice_id`、`character_id`（字串或 null）、`target_label`、`effect`、`character_name`（字串或 null） |
| `book_count` | 受影響書籍去重後總數 |
| `binding_counts` | `{published, draft}`，各狀態的受影響綁定數 |

`effect` 為 `unavailable`（由可用變為不可用）、`already_unavailable`（原本已無可用候選或目標）、`routing_changed`（候選或路由改變）、`routing_unchanged`（仍有其他設定影響）。旁白綁定的 `character_id` 為 null；角色名稱須匹配當前分析修訂才能提供，否則 `character_name` 為 null。群組可見性與候選數分別計算。明細截斷時總數依完整結果計算。試算完成後才可另外呼叫相應的設定接口。

## 音色標籤與綁定

標籤物件 `VoiceTag` 包含 `id`、`name`、`category`（字串）、`required`、`builtin`（boolean）與 `aliases`（字串陣列）。`category` 的傳輸值保留服務端簡體名稱，完整枚舉為 `性别`、`年龄`、`音高`、`音质`、`性格`、`气质`、`表达`、`用途`、`其他`。

- `GET /api/admin/tts/tags` 的 query 帶 `kind`（`account`、`voice`、`group` 或 `character`）和目標 `id`。`character` 額外必填 `book_id` 和當前 `analysis_revision_id`，其他種類禁止這兩欄。各字串非空白且最多 256 UTF-16 單元。不能帶額外 query 欄位。
- `POST /api/admin/tts/tags` 的 body 僅有 `name` 字串，原始名稱最多 128 UTF-16 單元，拒絕控制等 Unicode 其他類字元及行、段落分隔符。NFKC 正規化、去首尾空白、合併內部空白後為 1–32 code points，以字母或數字開頭，之後允許字母、組合符、數字、空格、底線、中點、連字號。既有名稱或別名直接解析，未知名稱可由服務端 AI 分類、以至少 0.98 的置信度辨認同類未標為 required 的嚴格同義標籤；無判斷時建立 `其他` 類標籤。成功返回 `200` 和單個 `VoiceTag`，交付前再次驗證 admin。
- `PUT /api/admin/tts/tags` 的 body 僅有 `id`（符合 `[a-z0-9-]{1,64}`）與 `required`（boolean）。未知 ID 回 400，性別標籤不能取消 required，嘗試時回 409。成功回單個 `VoiceTag`。
- `PUT /api/admin/tts/tags/bindings` 的 body 必填 `target`、`revision`、`added`、`removed` 四欄。`target` 物件使用 GET query 的相同目標欄位，`revision` 為 GET 響應中的字串。兩個增減陣列均最多 256 項，只接受現有標籤 ID，陣列內不可重複，兩陣列互斥，服務端排序後保存。帳戶禁止新增性別或年齡標籤，其他目標每類最多新增一項。交易內比較修訂，不符時回 409；成功用指定集合完整替換原自訂增減集合。

GET 標籤綁定、PUT bindings 成功回 `200` 和同一結構。

| 欄位 | 類型與語義 |
| --- | --- |
| `tags` | 完整 `VoiceTag` 目錄陣列 |
| `inherited` | 字串陣列，繼承及推導的標籤 ID |
| `added`, `removed` | 字串陣列，自訂新增及排除的標籤 ID |
| `effective` | 字串陣列，套用增減後的有效標籤 ID |
| `revision` | 64 個小寫十六進位字元，綁定狀態雜湊 |
| `official` | 僅 voice 目標提供，官方音色標籤 ID 陣列 |

音色繼承帳戶、官方標籤和音色性別。群組的繼承資料來自路由範圍內已啟用的成員，required 標籤需全體共有，其他標籤至少三分之二成員具備即可繼承。角色繼承當前正文版本的分析性別、年齡及已知性格。自訂 `added` 中的性別、年齡替換有效集合中同類標籤，`removed` 可排除繼承標籤。

例如 `POST /api/admin/tts/tags` 傳 `{"name":"男性"}` 會解析內建的 `male` 標籤，回應包含 `id: male`、`name: 男性`、`category: 性别`、`required: true`、`builtin: true` 及完整別名陣列。編輯某音色的綁定時，先以 `GET /api/admin/tts/tags?kind=voice&id=demo-voice` 取得 `revision`，再將原修訂字串及欲保存的增減陣列送至 bindings。衝突時重新取得目前狀態，核對差異後再提交。

## TTS 帳戶與音色配置

### 帳戶請求

`GET /api/admin/tts/accounts` 回傳全部帳戶及其音色（含停用與隱藏），`managed` 表示存在托管配置或帳戶。

建立 `POST /api/admin/tts/accounts` 須帶 `id`、`provider`、`label`、`local`，依供應商補充連線及憑據欄位。`id` 為符合 `[A-Za-z0-9][A-Za-z0-9._-]{0,127}` 的唯一部署 ID。`PUT /api/admin/tts/accounts/{accountId}/config` 接受下表配置欄位的部分更新，省略欄位保留原值，id 和 provider 不可修改。兩者都拒絕額外欄位。

| body 欄位 | 類型與約束 | 建立預設值／說明 |
| --- | --- | --- |
| `label` | 非空白且無控制字元的字串 | 必填，trim |
| `local` | boolean | 必填 |
| `base_url` | 絕對 HTTP(S) URL | Qwen 必填，其他供應商禁止。不可帶 userinfo、query、fragment、空白或反斜線，外部須 HTTPS，本地須 localhost 或私有 IP |
| `region` | 符合 `[a-z0-9]+(?:-[a-z0-9]+)*` 且 ≤63 字元的字串 | Azure 必填，其他禁止 |
| `model` | 部署 ID 形式字串 | 只供 Fish、Speechify，預設分別為 `s3-pro-free`、`simba-3.5` |
| `model_label` | 非空白且無控制字元的字串 | 可選顯示名稱 |
| `api_key` | 非空可列印 ASCII，不含空白，≤4096 字元 | Azure、Fish、Speechify 建立時必填，Qwen 可選，mock 禁止。僅寫入 |
| `max_parallel` | 正安全整數 | 1，帳戶最大併發 |
| `allow_storage` | boolean | false，是否允許保存共享錄音 |
| `billing` | `auto` / `plan` / `payg` | auto |
| `free` | boolean | false，已知付費模型禁止 true |
| `background_reserve_chars` | 非負安全整數 | 0，留給即時朗讀的字數 |
| `max_rendered_chars` | 正安全整數或 null | 可選，渲染後字數限制，null 清除 |
| `max_request_bytes` | 正安全整數或 null | 可選，供應商請求位元組限制，null 清除 |
| `speech_meters` | 陣列或 null | 可選，最多 16 筆，null 清除自訂計量 |

計量項目 `speech_meters[]` 包含必填 `unit`（`characters`、`seconds`、`credits`、`requests`、`tokens`、`currency`）、`basis`（`text_codepoints`、`request_bytes`、`requests`）、`multiplier`（正有限數，≤9007199254740991）。僅 `unit=currency` 時必填 `currency`（三位大寫英文字母），其他單位禁止該欄。相同單位或貨幣不得重複。

Azure/Fish/Speechify 只允許 `local=false`；Fish/Speechify 使用固定服務端 HTTPS 端點；mock 無連線設定。Qwen 的憑據可選。已存憑據的帳戶變更服務目標（base_url 或 region）須顯式重填 `api_key`，省略時保留舊憑據。接口不接受空值或 null 清除 `api_key`。`max_parallel` 等整數的安全上限為 9007199254740991。服務端管理配置與憑據儲存須可用，建立帳戶時預設 enabled=true。配置及音色寫入均有審計。

虛構本地 mock 帳戶建立示例，不含供應商憑據。

```json
{"id":"demo-account","provider":"mock","label":"示例帳戶","local":true,"allow_storage":true}
```

返回 `201`，配置物件也可由 `GET /api/admin/tts/accounts/{accountId}/config` 取得（200）。

```json
{
  "config": {
    "id":"demo-account","label":"示例帳戶","provider":"mock","local":true,
    "enabled":true,"max_parallel":1,"free":false,"billing":"auto","allow_storage":true,
    "background_reserve_chars":0,"credential_configured":false
  }
}
```

### 帳戶響應及狀態修改

`TtsAccount` 與 `TtsAccountConfig` 都包含 `id`、`label`、`provider`、`local`、`enabled`、`max_parallel`、`free`、`billing`、`allow_storage`，可選 `model_label`（字串）。`TtsAccount` 額外包含 `voices` 陣列。`TtsAccountConfig` 額外包含 `background_reserve_chars` 整數、`credential_configured` boolean、Azure 的 `region` 或 Fish/Speechify 的 `model`（只在對應供應商存在）。配置的 GET、POST 和 PUT 回應用 `{config}` 包裹，不包含 voices、base_url、api_key、內部渲染限制、speech_meters 或 quota_file。

`PUT /api/admin/tts/accounts/{accountId}` 僅接受 `{"enabled":false}` 或 true，要求已配置托管 TTS，回 `{account}`（含該帳戶所有音色及其最新 enabled）。停用會讓該帳戶音色退出後續合成候選。可以先呼叫 impact 核對影響。

### 帳戶下的音色

`POST /api/admin/tts/accounts/{accountId}/voices` 建立音色，`PUT /api/admin/tts/accounts/{accountId}/voices/{voiceId}/config` 部分更新同帳戶下現有音色。兩者均拒絕未知欄位，更新省略欄位保留原設定。

| body 欄位 | 約束 |
| --- | --- |
| `id` | 建立時必填且全域唯一，部署 ID 形式，更新時禁止 |
| `label` | 建立時必填，非空白、無控制字元，trim |
| `language` | 建立時必填，Intl.Locale 可解析的語言標籤 |
| `gender` | 建立時必填，`male` / `female` / `neutral` / `unknown` |
| `provider_voice_id` | 建立時必填，非空白、無控制字元的供應商原始音色識別碼，僅寫入 |
| `visibility` | `public` / `group` / `off`，建立預設 public |
| `pronunciation` | 可選物件或 null，null 清除。物件必填 `mode`、`model`、`language`、`voice`，拒絕其他欄位 |

`pronunciation.mode` 為 `azure-ipa`、`fish-pinyin` 或 `speechify-sub`，必須與帳戶供應商相符；`model` 為部署 ID 形式，`language` 為語言標籤，`voice` 為非空白、無控制字元的適用供應商音色識別碼。該能力設定只供服務端渲染使用。

`PUT /api/admin/tts/voices/{voiceId}` 只接受 `{"visibility":"group"}` 等單欄物件。`public` 可直接選取及加入群組，`group` 只能透過群組或管理員試聽選取，`off` 退出候選。此操作要求托管 TTS。

以上三個音色寫入接口成功均回 `{voice}`。其欄位為讀者目錄音色的 `id`、`label`、`language`、`gender`、`provider`、`kind: voice`、`formats`、`max_text_codepoints`、`enabled`，額外包含 `visibility`。`enabled` 由帳戶啟用狀態及音色是否 off 決定；管理音色項目省略 `stream_format`。配置響應不回傳 `provider_voice_id` 或 `pronunciation`。供應商憑據、連線與原始音色識別碼僅保存在服務端配置。

## 音色群組

`GET /api/admin/tts/groups` 返回 `{groups}`，包含全部群組，按 label、id 排序。未配置托管 TTS 時返回空陣列。

`POST /api/admin/tts/groups`、`PUT /api/admin/tts/groups/{groupId}` 分別建立與更新群組，建立須提供 label、language、gender，其他欄位可省略。更新依現值合併，提供 members 時整體取代。所有寫入拒絕額外欄位。成功返回 `201` 或 `200`，響應 `{group}` 包含服務端生成的 `id`（`group:<uuid>`）及下表全部欄位。群組 ID 在 path 中使用 URL encoding。

| 欄位 | 類型與約束 | 建立預設值 |
| --- | --- | --- |
| `label` | 非空白、無控制字元字串，trim | 必填 |
| `language` | Intl.Locale 可解析的語言標籤 | 必填 |
| `gender` | `male` / `female` / `neutral` / `unknown` | 必填 |
| `enabled` | boolean，群組是否啟用 | true |
| `listed` | boolean，是否列入讀者可選目錄 | true |
| `routing` | `smart` / `order` / `rotate` / `usage` / `pace` / `weight` / `fast` / `manual` / `free` | smart |
| `members` | 依設定次序的 `{voice_id, weight}` 陣列，可為空 | [] |
| `manual_voice_id` | 成員音色 ID 或 null，manual 路由必須指定成員，其他路由也須符合成員引用約束 | null |

`members[].voice_id` 必填且在群組內唯一，引用已配置的音色。更新時可保留早先已存在但失去配置的音色。`weight` 可省略（預設 1），須為正有限數且不超過 9007199254740991，響應總會提供。群組不能巢狀引用其他群組。啟用狀態、可見性、格式、配額、權重及路由策略參與候選選擇。`order` 依成員次序，`rotate` 輪轉，`smart` 優先近期已知配額重設，`usage` 優先較低配額使用率，`pace` 依週配額剩餘消耗速度排序，`weight` 平滑加權輪轉，`fast` 依近期延遲並有限探索，`manual` 固定成員，`free` 優先已知免費模型。對於非 manual 的群組，服務端可在確認適合備援的失敗後嘗試其他帳戶，同一緩衝合成請求最多派發 3 次。`listed=false` 隱藏群組直接選取入口，管理員試聽仍可選擇啟用的隱藏群組。

`DELETE /api/admin/tts/groups/{groupId}` 刪除群組與群組成員關係，成功回 `{"ok":true}`，再次刪除回 404。建立、更新與刪除皆需要已配置托管 TTS，並寫入審計。

## 托管 TTS 派發用量與官方快照

`GET /api/admin/tts/usage` 為 admin 的只讀報表。個人用量接口按成功的個人預算合成計量，本報表則包含實際派發的嘗試（包括背景、試聽、失敗及結果不確定的請求）。未派發的預留不出現在 attempts 中，帳戶配額計算仍會考慮預留。報表不即時呼叫供應商、不修改配額及預留狀態。

### Query 篩選

所有篩選條件可省略。未知 query 欄位忽略。

| 欄位 | 約束與語義 |
| --- | --- |
| `limit` | 1–100 的十進位整數、無前導零，預設 100 |
| `cursor` | 上一頁的 `next_cursor`，1–96 字元 base64url，內容為 `[派發時間毫秒,rowid]` 兩個安全整數，rowid ≥1 |
| `account_id` | 非空字串精確匹配 |
| `provider`, `book_id`, `group_id` | 字串精確匹配，空字串查 NULL |
| `provider_missing`, `book_id_missing`, `group_id_missing` | 字串 `1` 查相應 NULL，與對應非空欄位互斥 |
| `status` | `pending` / `succeeded` / `rejected` / `uncertain` |
| `source` | `immediate` / `background` / `preview` |
| `budget` | `personal` / `public` / `admin` |
| `month` | `YYYY-MM`（有效月份），UTC 月份，與 from、to 互斥 |
| `from`, `to` | 含起點、不含終點，`YYYY-MM-DD`（UTC 零時）或帶時區的 ISO 8601 時間，秒必填，小數秒 1–3 位；兩者皆提供時 from < to |

識別碼、provider 字串最多 128 UTF-16 單元且不能含控制字元。無效游標、枚舉、日期或互斥參數回 `400`、`error` 與 `code` 均為 `invalid_tts_usage_query`。

### 響應

`200` 回 `accounts`、`attempts`、`summary`、`next_cursor`。`accounts` 是目前所有托管帳戶配額快照，未配置時為空，與明細篩選獨立。`attempts` 依派發時間、rowid 倒序分頁。`summary` 包含 `requests`、`chars` 及 `by_status`，四種狀態分別含 `requests`、`chars`（未出現狀態為 0）。統計涵蓋全部符合篩選的派發資料，游標與頁大小只影響明細。`next_cursor` 是下一頁字串或末頁 null。

每筆 `attempts` 包含下列欄位，舊資料中部分新增欄位可能為 null。

| 欄位 | 類型與語義 |
| --- | --- |
| `id`, `account_id`, `voice_id` | 字串，嘗試、實際帳戶、實際本站音色 ID |
| `group_id`, `book_id`, `provider` | 字串或 null |
| `source`, `budget` | 上述 query 的對應枚舉或 null |
| `requested_chars` | 整數，請求原文字數（Unicode code points） |
| `work_key`, `render_digest` | 字串或 null，共享工作識別碼及渲染摘要 |
| `request_bytes` | 整數或 null，供應商請求大小 |
| `estimates` | 陣列或 null，每筆含 `unit`、`amount`（number 或 null）及可選 `currency` 字串；unit 為 `characters`、`seconds`、`credits`、`requests`、`tokens`、`percent`、`currency` |
| `status` | pending、succeeded、rejected、uncertain |
| `error` | 供應商失敗碼、`canceled` 或 null，見下方 |
| `started_at`, `finished_at` | ISO 8601 時間字串，started_at 為實際派發時間，finished_at 可為 null |

供應商失敗碼完整枚舉為 `rate_limit`、`quota`、`auth`、`unavailable`、`timeout`、`invalid_output`、`pronunciation_unsupported`、`invalid_input`、`invalid_request`、`voice_unavailable`、`model_unavailable`。`pending` 為尚未完結的派發，`succeeded` 成功，`rejected` 已拒絕，`uncertain` 表示可能已計費但結果不確定。

例如無帳戶及派發資料時的響應。

```json
{
  "accounts": [], "attempts": [], "next_cursor": null,
  "summary": {"requests":0,"chars":0,"by_status":{
    "pending":{"requests":0,"chars":0},"succeeded":{"requests":0,"chars":0},
    "rejected":{"requests":0,"chars":0},"uncertain":{"requests":0,"chars":0}
  }}
}
```

### 帳戶配額

每個 `accounts[]` 包含 `account_id`（字串）、`billing`（`auto`、`plan`、`payg`）、`status`（`known` 或 `unknown`）、`as_of`（ISO 8601 或 null）、`windows`（陣列）、`balance`（物件或 null）、`holds`（陣列）、`official`（官方用量快照）。`known` 表示具有有效的配額窗口或餘額資訊。配額來源為帳戶配置的可信服務端檔案或官方適配器驗證後的快照。

每筆 `windows[]` 的完整欄位如下。

| 欄位 | 類型與語義 |
| --- | --- |
| `period` | `1h` / `5h` / `day` / `week` / `month` / `other` |
| `unit` | characters、seconds、credits、requests、tokens、percent、currency |
| `currency` | 字串或 null |
| `starts_at`, `reset_at` | ISO 8601 字串或 null |
| `used`, `limit`, `used_percent` | number 或 null，已知用量、上限及用量百分比 |
| `exhausted` | boolean 或 null，已知是否耗盡 |
| `local_chars`, `reserved_chars` | number 或 null，字數窗口中的本地用量及預留 |
| `local_usage`, `reserved_usage` | number 或 null，對應單位中的本地用量及預留 |
| `effective_used` | number 或 null，合併已知值、本地估算及預留後的用量 |
| `usage_unknown` | boolean，本地嘗試中是否存在無法計量的用量 |

`balance` 存在時含 `currency`（字串或 null）、`unit`（characters、seconds、credits、requests、tokens 或 null）、`remaining`（number 或 null）、`insufficient`（boolean 或 null）、`effective_remaining`（number 或 null，可為負數）、`usage_unknown`（boolean）。貨幣餘額使用 currency，unit 可為 null。`holds[]` 含上述供應商失敗 `code` 及 `retry_at`（ISO 8601 時間或 null），表示帳戶仍有效的封鎖。無已知配額時可回 `status: unknown`、`as_of: null`、`windows: []`、`balance: null`，仍可能帶封鎖資訊。

### 官方快照

`official` 是服務端最近一次官方用量觀測，所有下列頂層欄位都存在。讀取此報表不觸發刷新。

| 欄位 | 類型與語義 |
| --- | --- |
| `source` | `fish` / `speechify` / `azure_monitor` / `none` |
| `status` | `known` / `partial` / `stale` / `unavailable` / `not_configured` / `unsupported` |
| `as_of`, `checked_at`, `next_check_at` | ISO 8601 字串或 null，資料時間、查詢時間及下次排程時間 |
| `windows` | 陣列，每筆必含 `period`、`unit`（同配額窗口），可選 `label`、`currency`、`starts_at`、`reset_at`（字串）、`used`、`limit`、`used_percent`（number）、`exhausted`（boolean） |
| `balance` | null 或物件，可含 `currency`、`unit`（字串，unit 同配額餘額非空枚舉）、`remaining`（number）、`insufficient`（boolean） |
| `metrics` | 陣列，必含 `id`、`label`（字串）、`value`（字串或 number），可選 `unit`、`period`、`currency`（字串） |
| `error` | `auth` / `rate_limit` / `unavailable` / `invalid_response` / null |

Fish、Speechify 自動讀取官方用量，Azure 依其 Monitor 設定，Qwen/mock 的官方來源為 `none`、狀態為 `unsupported`。已逾重設時間的官方窗口省略 `used`、`used_percent`、`exhausted`。官方快照可能是過期或不完整的展示資料，路由配額僅採用有效且經適配器驗證的資料。回應不包含原始供應商錯誤文本、連線位址、憑據或正文。

## 全域固定文本試聽

`POST /api/admin/tts/preview` 僅供 admin，已配置托管 TTS 時接受 `voice_id` 非空字串，最多 160 UTF-16 單元。其他欄位忽略。服務端固定使用「这是私有书架的语音试听。」、rate=1 及預設 WAV。可選公開、群組專用音色及啟用的隱藏群組；停用帳戶、off 音色、停用群組均不能選擇。每次派發與音頻交付前重新驗證 admin。此試聽記入 `source=preview`、`budget=admin` 的派發用量，並記錄審計。

請求示例為 `{"voice_id":"demo-voice"}`。`200` 回 `audio/x-wav` 完整 24 kHz 單聲道 PCM16 WAV，`X-TTS-Provider`、`Content-Length`、`Cache-Control: no-store`、`X-Content-Type-Options: nosniff`。可有 `X-PBS-Preview-Voice-Label`，表示實際合成音色名稱，群組則為實際選用成員。服務端將超過 256 UTF-16 單元的名稱截至 255 單元並加省略號，修正不完整的 Unicode 後 URI component 編碼。客戶端用 decodeURIComponent 解碼名稱；允許的跨源請求會獲得該響應頭的 CORS expose 設定。合成請求永不自動重發。

## 錯誤響應

所有操作的 JSON 錯誤均使用入口 `Error` schema，必含 `error` 和 `code`。POST、PUT 的 JSON 解析及大小檢查在路由認證前進行。下列通用狀態適用於表中的相應操作，具體每個操作響應與 schema 見 [OpenAPI](../../contract/paths/voices.yaml)。

| 狀態 | `error` / `code` | 適用情形 |
| --- | --- | --- |
| 400 | `invalid JSON body`、`body must be a JSON object`、`invalid URL encoding` 等 / `bad_request` | JSON、路徑編碼或欄位校驗錯誤 |
| 401 | `authentication required` / `unauthorized` | 登入缺失、過期、撤銷（讀者合成重新驗證失敗亦同） |
| 403 | `admin only` 或 `admin session no longer valid` / `forbidden` | admin 權限不足，或試聽、解析標籤時再次驗證失敗 |
| 413 | `request body too large` / `payload_too_large` | POST、PUT 超過 64 KiB |
| 500 | `internal error` / `internal_error` | 未知服務端錯誤 |

合成與固定文本試聽額外具有如下領域錯誤。

| 狀態 | `error` / `code` | 觸發條件 |
| --- | --- | --- |
| 400 | `invalid book_id`、`book_id required for content version`、`invalid book content version`、`invalid speech anchor`、`rate must be 0.5–2`、`text must be 1–2000 characters`（stream 為 240）或 `invalid voice_id` / `bad_request` | 請求無效，最後一項用於全域 preview |
| 400 | `invalid_anchor` / `invalid_anchor` | 計劃綁定或計劃片段無效 |
| 400 | `speech unavailable` / `voice_not_found`、`unsupported_format` | 目標不可直接選取、不啟用或格式不支援；stream 選取非公開 Azure 直接音色時亦回 voice_not_found |
| 404 | `book not found`、`chapter not found` / `not_found` | speak/stream 書籍 ACL 拒絕、書籍或章節缺失 |
| 409 | `book content version changed` / `conflict`，或計劃領域碼（如 `plan_changed`） | speak/stream 正文版本不符或固定計劃失效 |
| 422 | `speech unavailable` / `speech_too_long`、`pronunciation_unsupported` | 供應商字數、渲染或發音能力拒絕 |
| 429 | `speech unavailable` / `quota`、`rate_limit` | 個人或供應商用量超限、供應商限流 |
| 503 | `managed TTS is not configured` / `service_unavailable` | 未配置托管 TTS |
| 503 | `speech unavailable` / `no_candidate`、`capacity`、`auth`、`unavailable`、`timeout`、`invalid_output`、`invalid_input`、`invalid_request`、`voice_unavailable`、`model_unavailable` | 候選不可用、併發受限或供應商/網路/輸出錯誤 |

供應商或路由錯誤具有可解析的 retryAt 時，響應可帶 `Retry-After`，值為向上取整且最小為 0 的等待秒數。合成、PCM 串流及試聽即使有 Retry-After 也不自動重發。串流響應頭已送出時的故障會中斷連線。

管理請求的其他錯誤如下。

| 操作 | 狀態、code 與觸發條件 |
| --- | --- |
| impact | 400 `bad_request`（如 `invalid TTS impact operation` 或設定值錯誤），404 `not_found`（目標不存在） |
| GET tags / PUT bindings | 400 `bad_request` 無效目標或增減集合，404 `not_found` 目標不存在、`book_not_found` 書籍不存在，409 `conflict` 分析或綁定修訂過期 |
| POST tags | 400 `bad_request`，名稱不合法 |
| PUT tags | 400 `bad_request`，標籤 ID 或 required 不合法；409 `conflict`，性別必要條件不能取消 |
| 帳戶 POST / config PUT、音色 POST / config PUT | 400 `bad_request`，額外欄位、重複 ID、連線或欄位配置不合法；404 `not_found`，帳戶/音色不存在、音色不屬於該帳戶，或帳戶配置儲存不可用（帳戶 POST/config PUT） |
| 帳戶 config GET | 404 `not_found`，帳戶不存在 |
| 帳戶啟停 PUT、音色可見性 PUT、群組 POST/PUT/DELETE | 400 `bad_request`，設定或編碼不合法；404 `not_found`，需更新或刪除的目標不存在；503 `service_unavailable`，未配置托管 TTS |
| GET admin/tts/usage | 400 `invalid_tts_usage_query`，篩選、時間或游標不合法 |

標籤領域校驗的 `error` 統一為 `invalid or stale voice tag`，由狀態碼及通用 `code` 區分原因；書籍不存在的 `book_not_found` 保留領域碼。設定不存在時 `error` 為 `TTS account not found`、`TTS voice not found`、`TTS voice group not found` 或 `TTS account configuration is unavailable` 等。配置錯誤保留服務端欄位校驗訊息。管理員遇到 409 應重新取目前修訂，確認後提交新請求。
