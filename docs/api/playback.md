# 整章播放与收听过程

建立整章会话、读取时间轴和预取下一章都使用已有录音。客户端通过 `GET /api/capabilities` 的 `virtual_chapter_v1` 判断是否尝试整章播放。每次请求均须提供 Bearer，并重新校验书籍权限。会话和收听过程限原账号的同一登录族使用，刷新 access token 后仍可继续使用。跨源请求只接受站点允许的来源。 [OpenAPI](../../contract/paths/playback.yaml)

| 操作 | 返回 |
| --- | --- |
| `POST /api/books/{bookId}/playback-sessions` | `200` 整章绑定或逐段播放指示 |
| `GET /api/playback-sessions/{sessionId}` | `200` 当前整章绑定及到期时间 |
| `GET /api/playback-sessions/{sessionId}/timeline` | `200` 一页时间轴和 `next_cursor` |
| `GET /api/playback-sessions/{sessionId}/audio` | `200` 完整 WAV 或 `206` 单段字节范围 |
| `HEAD /api/playback-sessions/{sessionId}/audio` | `200` 完整 WAV 的类型、长度和范围支持，所有状态都无响应体 |
| `GET /api/playback-sessions/{sessionId}/next-audio` | `200` 下一章完整 WAV、`206` 字节范围或 `204` 无可交付音频 |
| `POST /api/playback-sessions/{sessionId}/activity` | `200` 已确认的序号及租约时间或完成结果 |
| `DELETE /api/playback-sessions/{sessionId}` | `200` 和 `{"ok":true}`，释放单章资源 |
| `GET /api/books/{bookId}/listening-processes/{processId}` | `200` 过程状态和代次 |
| `DELETE /api/books/{bookId}/listening-processes/{processId}` | `200` 已关闭的过程状态和代次 |

## 建立会话并读取音频

建立请求带 UUID `request_id`、`playback_id` 和 `cast_revision_id`、整数 `chapter_ordinal` 和 `content_version`、版本令牌 `reader_version`，以及 `source`（`text` 或 `heading`）和 UTF-16 `offset`。`plan_revision_id` 和 `manifest_id` 可成对提供以固定版本。服务端拒绝未知字段。相同登录族内，原会话仍有效时，相同 `request_id` 和输入会返回原会话。变更输入时使用新的 `request_id`。

`mode: virtual` 返回 `sid`、`audio_path`、绑定版本、`media_revision`、`duration_ms`、`start_position_ms` 和 Unix 毫秒 `expires_at`。启用播放品质观测时，创建响应还会提供 `delivery_id` 和同值的 `X-PBS-Delivery-Id`。缺少可用整章录音时返回 `mode: segmented`，客户端进入逐段播放。

时间轴每页最多 128 个片段。第一页可省略 `cursor`，后续直接使用返回的整数 `next_cursor`，末页为 `null`。`start`、`end` 和 `sentence_start` 是原文 UTF-16 偏移，`start_sample`、`end_sample` 是 24 kHz 的整章采样坐标。`start_position_ms` 指定在完整 WAV 中的起播位置。

音频 `GET` 支持 `Range: bytes=0-1023` 等单段范围。`206` 带 `Content-Range`，完整 `200` 带 `X-Playback-Revision`。`HEAD` 忽略 Range，返回完整版的 `Content-Length` 和 `Accept-Ranges: bytes`。下一章预取保留当前会话及其租约，拿到新章绑定后，只有 `media_revision` 与预取响应的 `X-Playback-Revision` 一致时才可复用已取字节。

## 上报与关闭

`activity` 接受 `playing`、`paused`、`completed` 和 `ended`。`sequence` 从 1 递增。同一有效会话中，重复或更早的序号返回已确认的序号。`position_sample` 是当前采样位置，`played_ms` 是本会话累计实播毫秒。每次最多上报 256 对新增已听采样区间，采用 `[start, end)`。可提供 `rate`，省略时按 1 统计。客户端仅在收到 `401` 确认请求被拒后，才用同一登录族刷新的凭证重发。

结束上报时释放单章资源。若要关闭整个收听过程，用创建时的 `playback_id` 作为 `processId`，将服务端返回的 `process_generation` 连同双引号原样传入 `If-Match`。同一代次重复关闭会返回 `state: closed`。若代次已变化，先查询当前状态和代次，再决定是否关闭。

## 错误响应

| 状态 | 响应 |
| --- | --- |
| `400` | JSON 请求或路径编码错误为 `bad_request`。播放字段、游标或锚点错误使用领域码。音频 Range 格式错误时响应体为空 |
| `401` / `403` / `404` | 登录无效为 `authentication_required`，来源被拒为 `forbidden`。资源不存在、属于其他登录族或失去书籍权限时为 `not_found`。创建时章序号对应资源缺失可返回 `chapter_not_found` |
| `409` | 版本、租约或请求冲突，常见码有 `content_changed`、`session_expired`、`request_conflict`、`revision_changed`。活动上报的租约或版本校验还会在 `X-Playback-Error` 返回领域码 |
| `412` / `428` | 关闭过程时代次不符为 `generation_changed`，缺少 `If-Match` 为 `generation_required` |
| `413` | JSON 请求超过 64 KiB，`payload_too_large` |
| `416` | 请求范围无法满足，响应体为空，`Content-Range` 为 `bytes */<length>` |

标准 JSON 错误必有 `error` 和 `code`。音频传输开始后，撤权或版本失效会中断传输。 [通用错误码](README.md)
