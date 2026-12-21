# 管理員朗讀計劃與配音

本域包含 19 個操作。所有路徑均以 `/api/admin/tts/books/{bookId}` 開頭，`bookId` 使用 URL 編碼。每次請求須提供 `Authorization: Bearer <access_token>`，且帳號目前為啟用的 `admin`。管理端依書籍是否存在查詢，可處理未上架或停用的書籍。實際向語音供應商傳送內容仍須符合服務端的音色路由及書籍傳送許可。 [OpenAPI 3.1](../../contract/paths/admin-cast.yaml)

POST 和 PUT 使用 JSON 物件，請求體上限 64 KiB。JSON 與路徑編碼錯誤可回 400。所有成功 JSON、錯誤 JSON 及試聽音頻均使用 `Cache-Control: no-store`。跨源瀏覽器請求依站點的精確 Origin allowlist 取得 CORS 響應頭。讀取及寫入均由管理員認證保護。管理寫入記錄審計元資料。客戶端只對冪等 GET 有限重試，兩個試聽 POST 均可能產生 TTS 用量，禁止自動重發。

| 操作（相對於書籍管理路徑） | 成功返回 |
| --- | --- |
| `GET /reading-plan` | `200` 章節審閱分頁、基礎版本及回滾資訊 |
| `POST /reading-plan/audition` | `200` 單一片段 WAV 及實際表達響應頭 |
| `GET /reading-plan/jobs/{jobId}` | `200` 補充分析任務 |
| `POST /reading-plan/jobs/{jobId}/action` | `200` 操作後的補充分析任務 |
| `PUT /reading-plan/annotations` | `200` 標註草稿 ID、受影響章節 |
| `POST /reading-plan/diff` | `200` 差異 ID、到期時間、逐章差異與估算 |
| `POST /reading-plan/analyze` | `202` 補充分析 `job_id` |
| `POST /reading-plan/apply` | `200` 同步套用（`job_id: null`）或 `202` 音頻任務 ID |
| `POST /reading-plan/rollback` | `200` 回滾後的代次、計劃及清單 ID |
| `GET /cast` | `200` 配音管理檢視、過時音色角色及建議 |
| `PUT /cast` | `200` 儲存草稿或直接發布後的配音檢視 |
| `POST /cast` | `200` 發布指定草稿後的配音檢視 |
| `PUT /cast/binding` | `200` 更新角色綁定後的配音檢視及過時音色角色 |
| `PUT /cast/fallback` | `200` 更新音色切換策略後的配音檢視及過時音色角色 |
| `GET /cast/preview` | `200` 試聽樣本文字及來源 |
| `POST /cast/preview` | `200` 試聽 WAV 及實際音色名稱 |
| `POST /cast/regeneration/preview` | `200` 角色既有錄音重錄估算 |
| `POST /cast/regeneration` | `202` 角色錄音任務及綁定結果，或章節範圍重錄的 `job_id`（可空） |
| `POST /cast/regenerate` | `200` 新發布配音版本的管理檢視 |

## 章節朗讀計劃

`GET /reading-plan?chapter_ordinal=1&offset=0&limit=50` 的分頁欄位預設為 1、0、50。三者須為安全整數，`chapter_ordinal >= 1`、`offset >= 0`、`1 <= limit <= 100`。服務端以 JavaScript `Number` 轉換 query 值，顯式空 `offset` 等同 0，空章序號或 limit 無效。`total` 為全章片段數，`parts` 為本頁陣列，`offset` 超出總數時為空陣列。

回應中的 `content_version`、`content_hash`、`analysis_revision_id`、`cast_revision_id`、`dictionary_revision_id` 是寫入時的五個基礎版本欄位。最後三個 ID 可為 `null`，分析 ID 也可能是 `progressive:<jobId>`。請原樣使用回應值。`draft_id` 為目前正文版本的標註草稿，`review_digest` 是本次審閱輸入摘要，`generation` 是已發布計劃代次（無 head 時為 0）。`status` 為 `missing`、`partial` 或 `ready`，表示朗讀提示完備程度。`analysis_pending_audio` 表示最新章節分析修訂尚未套用至有效音頻清單。

`plan_revision_id`、`manifest_id` 可為 `null`。`rollback` 為可回滾的上一版 `{plan_revision_id, manifest_id}` 或 `null`。`chapter_count` 為全書章數。

每個片段帶全章 `position`、`source`（`heading` 或 `text`）、原文 `start`、`end`、`text`、`character_id`（旁白為 `null`）、`pronunciations` 和 `unresolved_count`，並可帶 `pause_after_ms`、`pauses`、`expression`、`expressionOrigin`、`expressionEvidence`、`expressionEvidenceText` 和 `expressionBoundaryConflict`。原文範圍依 source 使用 UTF-16 半開區間 `[start, end)`。讀音錨點包含 `source`、`start`、`end`、`original`、`pinyin`、`replacement`，可帶 `origin`。音頻清單與審閱計劃摘要相同時，`unresolved_count` 來自清單對應片段，否則為 0。停頓規則另帶 `apply_to` 和 `pause_after_ms`，邊界衝突時有 `conflict: true`。

### 儲存標註

`PUT /reading-plan/annotations` 需提供五個基礎版本欄位、`expected_draft_id`（目前 `draft_id`，無草稿時傳 `null`）及非空 `operations`。所有操作均包含 `op: set|remove`、`scope`、`chapter_ordinal`、`source`、`start`、`end`、`original`。

| scope | 其餘欄位及規則 |
| --- | --- |
| `occurrence` | `pinyin` 字串陣列與 `replacement` 字串或 `null`，兩者在 remove 時也須提供 |
| `book` | 同 occurrence，另可帶 `context: {before, after}` 或 `null`。至少兩個漢字碼點的完整詞語，指定 context 時至少一側非空並與原文匹配 |
| `expression` | `source` 固定為 `text`，錨點須完全匹配有角色的審閱片段，set 時提供 `expression` |
| `pause` | `apply_to: occurrence|book`，set 時提供 `pause_after_ms: 0|200|600|null`，remove 時省略該欄位。原文為最多 240 個純漢字碼點的完整詞語，全書規則至少兩字。禁止 pinyin、replacement、context |

原文須匹配且不可切開字素。set 讀音時，漢字與含數字聲調的拼音須逐字符合服務端已驗證的讀音規則，`ü` 會正規化為 `v`。替代文字須符合等長且已驗證的替換規則。停頓中的 `null` 恢復自然停頓，`0` 表示零額外靜音，200、600 為 1 倍速時附加的毫秒數。單次位置停頓優先於全書規則。

表達物件可包含 `volume`（`soft|normal|loud`）、`delivery`（`normal|whisper|shout|restrained`）、`speed`（`slow|normal|fast`）、`emotion`（`neutral|calm|happy|sad|angry|fearful|excited|anxious`）。服務端正規化中性值及衝突維度。草稿寫入成功回 `{draft_id, affected_chapters}`，後者為升序去重章序號陣列。草稿與目前發布的音頻分開保存，套用差異後才切換指定章節。

### 補充分析與任務

`POST /reading-plan/analyze` 需五個基礎版本欄位、UUID `request_id`、閉區間章序號 `start`、`end`。`202` 回 `{job_id}`，可用 `GET /reading-plan/jobs/{jobId}` 查詢。相同書籍、內容版本已有活動分析任務時回 409。背景任務按章保留檢查點，補足朗讀提示，已有完備提示可跳過。分析版本存在時只處理符合該版本分析的章節。

任務回應包含 `id`、`book_id`、`status`、`completed`、`total`、`error`、`retry_at`、`retry_count`、`model_id`、`actions`。`completed`、`total` 為章數，`error`、`retry_at`（ISO 時間）、`model_id` 可為 null。任務狀態為 `queued`、`running`、`paused`、`waiting_quota`、`ready`、`failed`、`canceled`。查詢和操作均要求任務屬於 URL 指定書籍。

`POST /reading-plan/jobs/{jobId}/action` 傳 `{ "action": "pause" }` 等單一欄位，回操作後的同一任務結構。依 `actions` 提供允許的操作。

| action | 可操作狀態 | 目標狀態 |
| --- | --- | --- |
| `pause` | queued、running、waiting_quota | paused |
| `resume` | paused、waiting_quota | queued |
| `cancel` | queued、running、paused、waiting_quota、failed | canceled |
| `retry` | failed、waiting_quota | queued（重置 retry_count） |

已處於目標狀態時可回原狀態。恢復及重試前仍檢查正文與分析版本、原任務建立者的管理員資格及其他活動任務。

### 預覽、發布與回滾

`POST /reading-plan/diff` 需五個基礎版本欄位、`draft_id`、章節閉區間 `start`、`end`、`purpose: migrate|regenerate`。可用 `character_id` 限定角色，省略選擇全部、`null` 選擇旁白。`migrate` 計算兼容錄音復用，`regenerate` 強制重錄選中片段。回應包含 `diff_id`、Unix 毫秒 `expires_at`（15 分鐘）、`chapters`、`estimated_chars`、`unresolved_count`。每個章節帶 `chapter_ordinal`、`reuse`、`replace`、`missing`、`retire` 片段數、`chars`（須合成的 Unicode 碼點數）、`estimates` 和 `unknown_estimates`。每項估算含 `unit`（計量單位或幣別）、`min`、`max`、`incomplete`。`unknown_estimates` 統計缺少可靠估算的片段，費用估算可能不完整。

`POST /reading-plan/apply` 傳 `request_id`、`diff_id`、`confirm: true`。差異由建立該預覽的管理員確認。服務端重新驗證有效期、基礎版本、草稿、配置、代次及依賴錄音。無有效配音或無須補錄時可同步發布，回 `200 {"job_id":null}`。需要合成時建立暫存清單並回 `202 {"job_id":"…"}`，透過 `GET /api/admin/tts/audio-jobs/{jobId}` 查詢音頻任務。每章驗證清單完成後才切換，故障時原有效錄音仍可使用。

`POST /reading-plan/rollback` 需五個基礎版本欄位、`request_id`、`confirm: true`、`chapter_ordinal`、`expected_generation` 及審閱頁 `rollback` 中的 `plan_revision_id`、`manifest_id`。有配音時須為目前有效清單的相容 retained 前版且物件雜湊仍匹配。無相容發布配音時只可回滾至符合當前分析版本的上一版非 legacy 計劃，`manifest_id` 為 null。成功回 `{generation, plan_revision_id, manifest_id}`，代次加 1。

`analyze`、`apply`、`rollback` 使用 UUID `request_id` 作命令去重。在同一管理員、書籍及操作下，相同 ID 及相同請求內容回傳原狀態碼和結果，內容不同回 `409 diff_stale`。`apply` 也可識別已執行的 diff。客戶端在使用者確認同一命令結果時保留原 request_id。版本或指紋已過期時重新讀取審閱頁並預覽。

### 單段試聽

`POST /reading-plan/audition` 需五個基礎版本欄位、`draft_id`、`chapter_ordinal` 及 `position`，可帶 `voice_id`、`natural` 和 `review_digest`。不提供 voice_id 時從有效清單的章級配音或目前發布版尋找角色綁定，未綁定角色使用旁白音色。可選的 review_digest 用於防止分析更新後以舊 position 試聽到其他片段。開啟 `natural: true` 時仍套用讀音標註及停頓，省略表達控制。

成功返回 `audio/x-wav`（`riff-24khz-16bit-mono-pcm`，1 倍速試聽）。`X-PBS-Expression` 為實際套用的表達 JSON 物件字串，無控制時為 `{}`。有降級原因時 `X-PBS-Expression-Reason` 以逗號分隔列出 `quiet_priority`、`basic_only`、`voice_style`、`unsupported`、`delivery_priority` 中的適用值。正文片段由服務端取出，請求中的自訂文字欄位會被拒絕。供應商請求前及交付前再次驗證版本及管理員資格，途中會話失效回 403。

## 全書配音配置

`GET /cast` 回傳 `book_id`、`content_version`、`analysis_revision_id`、`cast_revision_id`、`ready`、`reason`、`characters`、`analyzed_chapters`、`chapter_results` 與 `voice_options`。`ready: false` 時 `cast_revision_id` 為 null，`reason` 說明未就緒原因（正文、分析變更、未發布、章節待分析、音色不可用等，完整枚舉見 schema）。相容的發布配音仍可能因音色不可用而顯示未就緒。`published`、`draft` 在存在時提供，即使版本已過時。每個版本具有 `id`、`content_version`、`analysis_revision_id`、`narration_voice_id`、`assignments`、`fallback`、`updated_at` 和 `stale_reason`（`content_changed|analysis_changed|null`）。

`characters` 帶人物 ID、名稱、別名、性別、年齡、個性、置信度及已完成分析章節的 `evidence`。證據含 `chapterId`、`paragraphIndex`、`endParagraphIndex`、`start`、`end`、`quote`。有來源時提供 `role_source: {jobId, baseRevisionId}`。`chapter_results` 逐章回 `chapter_ordinal`、`analysis_ready`、`ready`、`reason`，`analyzed_chapters` 是已分析的章序號陣列。`voice_options` 為本站音色或音色群組的 `id`、`label`、`kind`、`language`、`provider` 及可選 `gender`。

`GET /cast` 另返回 `outdated_voice_roles`（繼承的錄音實際音色與目前角色綁定不符的角色 ID，旁白為 null）、`match_notes`（`{character_id, reasons}` 陣列），並在可選出旁白時提供 `suggested` 配音配置。建議依已有配音、語言、共享儲存許可、標籤及免費偏好生成。只有確認發布後才成為共享配音。

### 草稿、發布與局部更新

`PUT /cast` 需 `content_version`、`analysis_revision_id`、`narration_voice_id`、`fallback`，可帶 `assignments`（預設空陣列）和 `publish`（預設 false）。每項 assignment 為 `{character_id, voice_id}`，角色 ID 不得重複，`voice_id: null` 指定由旁白代讀。省略角色綁定亦使用旁白。可先儲存草稿，再用 `POST /cast` 傳 `{ "draft_id": "…" }` 發布。也可在 PUT 使用 `publish: true` 同時儲存與發布。發布驗證正文和人物分析版本及音色路由，可嘗試排入自動音頻庫存任務。重送已發布且仍相容的 draft_id 回 200。

`PUT /cast/binding` 需 `content_version`、`analysis_revision_id`、`expected_revision_id`、`character_id`、`voice_id`。`expected_revision_id` 優先採用相容的發布版 ID，其次相容的草稿 ID，兩者均無時為 null。`character_id: null` 更新旁白且 voice_id 必須為有效非空音色；非旁白角色可指定 voice_id 為 null。有相容發布版時發布新綁定並更新相容草稿，繼承既有錄音及章級配音，供管理員另行確認重錄。沒有相容發布版時更新草稿，先有可用旁白才能儲存角色綁定。

`PUT /cast/fallback` 需 `content_version`、`analysis_revision_id`、`expected_revision_id` 和 `fallback`。expected_revision_id 必須是相容發布版或相容草稿的非空 ID。`sentence` 允許在句界選擇替代音色，`hold` 保持本章收聽過程中已選擇的角色音色。服務端更新相容的草稿及發布版 ID，若有相容發布版則嘗試排入自動庫存任務。

這四個操作均回配音管理檢視。binding 與 fallback 另外回 `outdated_voice_roles`，完整草稿寫入與發布回應的具體欄位見 `CastAdmin`。`match_notes` 和 `suggested` 由 GET 提供。配音寫入使用站內 ID，音色群組和直接音色皆可選，旁白須有效且可用才能發布。

### 配音試聽

`GET /cast/preview` 可帶 query `character_id`（非空字串，最長 200 UTF-16 單位）。省略取最後一章的旁白樣本，提供有效角色 ID 時取其最近對白首句，無樣本時回固定句子。回 `{text, source}`，`source` 為 `narration`、`dialogue` 或 `fallback`，文字至多 120 個 Unicode 碼點。角色 ID 格式不合法回 400，角色在當前有效分析中不存在回 404。

`POST /cast/preview` 需 `voice_id`（非空字串，最長 160 UTF-16 單位），可帶 `character_id` 與 `text`。服務端仍檢查書籍及角色；text 省略或 trim 後為空則使用上述樣本。有效試聽文字須為合法 Unicode、最多 120 碼點，不允許 NUL 等控制字元（tab、LF、CR 除外）。合成及交付前重新驗證會話、管理員角色和正文版本與雜湊。成功回 `audio/x-wav` 24 kHz 單聲道 PCM16 WAV，`X-PBS-Preview-Voice-Label` 在實際音色有顯示名稱時提供該名稱的 URI 編碼字串（超過 256 UTF-16 單位時截為 255 並附省略號）。

兩個合成試聽操作均回 `X-TTS-Provider`、`Content-Length`、`Cache-Control: no-store` 及 `X-Content-Type-Options: nosniff`。音頻為完整二進制響應，使用 1 倍速合成規格，不支援 Range 取樣本。實際音色選擇由托管路由執行，可能受供應商限制、個人配額及音色可用性影響。試聽產生用量記錄，音頻不加入共享錄音庫存。

## 角色錄音重生成

`POST /cast/regeneration/preview` 需 `expected_cast_revision_id`、`character_id`（角色 ID 或 null 旁白）、`scope: chapter|all`。可帶 `voice_id` 指定目標音色，省略則使用當前綁定；非旁白角色可傳 null 改用旁白音色。`scope: chapter` 可帶正整數 `chapter_ordinal`，省略時取管理員自身在當前正文版本最近的實際收聽章節，無收聽記錄時回空估算；`scope: all` 禁止 chapter_ordinal。

專用預覽針對已有有效錄音的片段，略過回收和缺失片段。核對有效發布、角色、可用音色、書籍傳送及共享儲存許可，並檢查重錄衝突。返回 `diff_id`、Unix 毫秒 `expires_at`（15 分鐘）、`chapter_count`、`segment_count`、`estimated_chars`、`estimates`、`unknown_estimates`、`same_voice_count`。same_voice_count 計算原實際音色與新目標音色或群組成員相同的錄音數。估算欄位與朗讀計劃 diff 的含義一致。

`POST /cast/regeneration` 接受兩種請求形狀。

- 專用角色錄音確認傳 `diff_id`、`confirm: true`，same_voice_count 非零時還需 `confirm_same_voice: true`。服務端重新核對版本、配置、選擇及錄音指紋。空錄音選擇回 `409 no_recordings`。若音色綁定有變更，會與任務建立在同一交易內保存。`202` 回 `{job_id, cast_revision_id, binding_saved}`，job_id 非空。原管理員再次確認同一 diff_id 時可拿回原任務結果。
- 章節範圍相容請求傳 `start`、`end`、`expected_cast_revision_id`、`confirm: true`，可帶 `character_id`（省略全部、null 旁白）。服務端驗證發布版本，直接以目前已發布計劃做 regenerate 預覽及套用，容許補錄缺失片段。`202` 回 `{job_id}`，無須音頻任務時 job_id 可為 null。此形狀沒有 request_id 去重。

專用預覽的 diff_id 必須交由 `/cast/regeneration` 確認。兩種形式的非空 job_id 均可使用音頻任務介面查詢。新錄音完成驗證後才切換章節清單，同一章若出現重疊重錄則回 409。

`POST /cast/regenerate` 是新建配音發布版本並刷新庫存的操作，傳 `start`、`end` 章序號閉區間及可選 `character_id`（省略全部、null 旁白）。服務端須有共享音頻能力及啟用且允許儲存的 TTS 帳戶。校驗發布版相容性及章節範圍，為配音產生新 ID，指定範圍的選中錄音不繼承，其餘相容錄音可繼承，再嘗試排入自動庫存任務。成功回 `200` 配音檢視，每次成功請求會產生新版本 ID。

## 錯誤響應與欄位校驗

本域標準錯誤一律為 JSON，帶字串 `error` 與 `code`。一般 HTTP 錯誤保留原訊息並使用通用 code，領域例外則提供其專用 code。所有讀取及寫入需要有效 admin 身分，補充分析任務的恢復或重試另檢查原申請者，角色錄音及音頻任務建立即時確認管理員資格。未匹配的已登入管理路徑或 method 通常回 404。各請求的額外欄位通常被拒絕，`POST /cast` 的 draft_id 以外欄位會被忽略，標註 operations 內各變體按服務端實際檢查的欄位解析。

| 狀態 | code 與發生條件 |
| --- | --- |
| `400` | `bad_request`（JSON、物件、路徑編碼、試聽文字等），`invalid_request`（朗讀欄位、分頁、命令 ID），`invalid_range`（分析範圍），`invalid_action`（任務操作），`invalid_annotation`、`invalid_anchor`（標註或錨點），`invalid_cast`（配音配置）、`invalid_character`、`invalid_voice`、`invalid_selection`、`invalid_audio_job`、`regeneration_confirmation_required`、`same_voice_confirmation_required`，或試聽的 `voice_not_found`、`unsupported_format` |
| `401` | `unauthorized`，登入無效或過期，`error` 為 `authentication required`。配音試聽期間原會話失效也可返回此狀態 |
| `403` | `forbidden`（角色不足，朗讀試聽期間會話失效）、`admin_required`（錄音或音頻任務管理員校驗）、`book_not_authorized`（補充分析原申請者失去管理員資格） |
| `404` | `book_not_found`、`chapter_not_found`、`job_not_found`（任務不存在或屬其他書）；配音試聽角色不存在為 `invalid_character`，合成期間書籍被刪除可為 `not_found` |
| `409` | `diff_stale`、`plan_changed`、`content_changed`、`analysis_changed`、`cast_changed`、`draft_changed`（版本、代次、依賴或確認衝突），`layout_mismatch`（閱讀檔與原文不符），`range_dependency`（選擇與其他錄音依賴衝突），`regeneration_overlap`、`no_recordings`、`storage_incomplete`、`voice_storage_disabled`（錄音流程衝突），`analysis_not_published`、`cast_not_published`、`chapter_analysis_pending`、`voice_unavailable`、`narrator_required`（配音未就緒），`active_job_exists`、`invalid_transition`、`book_changed`、`revision_conflict`、`not_configured`、`model_unavailable`（補充分析建立或操作衝突） |
| `413` | `payload_too_large`，JSON 請求體超過 64 KiB |
| `422` | `unsplittable`（無法安全切分朗讀片段）、`speech_too_long`（合成文字超過候選限制）、`pronunciation_unsupported`（供應商不支援讀音控制） |
| `429` | `rate_limit`、`quota`，合成請求頻率或配額受限 |
| `500` | `internal_error`，服務端內部錯誤 |
| `503` | `storage_disabled`（需要共享儲存的音頻操作），試聽未設定托管 TTS 時為 `service_unavailable`，路由或供應商故障可為 `no_candidate`、`capacity`、`auth`、`unavailable`、`timeout`、`invalid_output` 等領域碼 |

合成路由依實際錯誤給出 HTTP 狀態，存在有效的 retryAt 時提供 `Retry-After` 整數秒數。重新發送試聽應由管理員主動操作。版本衝突時重新讀取書籍管理檢視及朗讀計劃，根據新的版本值重新準備預覽或更新。 [通用錯誤碼](README.md)
