# AI 问书

[问书契约](openapi.yaml)遵循[插件 API](../../../docs/api/plugins.md)。站点启用 `PBS_PLUGINS=ask-book` 且有可用的流式对话模型时，`GET /api/plugins` 才包含 `ask-book`。客户端不持久保存选文和问答。

## `GET /api/plugins/ask-book/books/{bookId}/chat`

调用两个聊天操作时，客户端都要对 `bookId` 做 URL 编码。服务端每次请求都校验当前账号的书籍阅读权限。书籍不存在或不可读统一返回 `404`。历史按账号和书籍隔离，切章或换版后仍可继续对话，新问题依据当前版本回答。

`200 application/json` 返回本人在这本书最近最多 50 轮完整问答，按时间从旧到新排列。首次打开时返回 `{"turns":[]}`。每轮只有 `question` 和 `answer` 两个字符串。去除首尾空白后，若选文非空，历史中的 `question` 为 `「${selection}」\n${question}`，其中 `\n` 表示换行。没有选文时只返回问题。客户端可直接显示历史中的 `question`。

```json
{"turns":[{"question":"「灯又亮了。」\n结尾是谁点亮的灯？","answer":"守塔人点亮了灯。"}]}
```

## `POST /api/plugins/ask-book/books/{bookId}/chat`

服务端可直接依据全书内容回答，包括结局，无需提供阅读进度或再次确认。选文用于补充上下文。请求使用 `application/json`，只接受下列字段。长度在去除首尾空白前按 JavaScript `string.length` 计算，`😀` 占两个 UTF-16 码元。OpenAPI 的 `maxLength` 按 Unicode 码点计数，客户端仍需检查 UTF-16 长度。

| 字段 | 类型 | 要求 |
| --- | --- | --- |
| `question` | string | 必填，1 至 2000 个 UTF-16 码元，不能全为空白 |
| `selection` | string | 可省略，0 至 4000 个 UTF-16 码元 |

```json
{"question":"结尾是谁点亮的灯？","selection":"灯又亮了。"}
```

`200 application/x-ndjson` 使用 UTF-8。按换行拆分后逐行解析 JSON，网络分块可能跨行或只包含半行。生成类型 `components["schemas"]["AskBookChatEvent"]` 描述单行。按顺序拼接每个 `delta`，最后一行只会是 `done` 或 `error` 之一。

```ndjson
{"delta":"守塔人"}
{"delta":"点亮了灯。"}
{"done":true}
```

`{"done":true}` 表示完整问答已保存。流开始后若失败，最后一行可为 `{"error":"stream_interrupted"}`。收到 `error` 或在终止行前断开时，按未完成处理。客户端不得自动重发 POST，即使刷新了会话也一样。

### 开始串流前的错误

错误使用[标准 JSON 格式](../../../docs/api/README.md)，包含 `error` 和 `code`。插件列表要求有效会话。聊天 GET 和 POST 共用认证、插件和书籍权限检查。

| HTTP 状态 | 含义 |
| --- | --- |
| 400 | 路径编码、JSON 或字段无效，包括问题或选文超长 |
| 401 | 缺少有效会话 |
| 403 | 禁止使用问书功能 |
| 404 | 插件未启用、没有可用模型，或书籍不存在、不可读 |
| 409 | 同一账号已有问题正在处理，或书籍没有可用正文 |
| 413 | JSON 请求体超过 64 KiB |
| 429 | 提问受到限流 |
| 503 | 问书服务暂不可用 |
