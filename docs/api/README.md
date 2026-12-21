# API 使用说明

[接口清单](../../contract/endpoints.md) 按方法标明覆盖状态。[OpenAPI 入口](../../contract/openapi.yaml) 描述已有契约的请求、响应和认证要求。

| 范围 | 使用说明 |
| --- | --- |
| 健康检查、能力和会话 | [认证](auth.md) |
| 书架、章节、配音与个人阅读状态 | [书籍](books.md) |
| 整章播放与收听过程 | [播放](playback.md) |
| 质量上报、TTS 和管理接口 | 暂见接口清单及服务端实现 |

标准 JSON 错误包含原有 `error` 和机器可读的 `code`。服务端优先返回领域码。没有领域码时使用状态对应的稳定码。

| HTTP 状态 | 通用 `code` |
| --- | --- |
| 400 | `bad_request` |
| 401 | `unauthorized` |
| 403 | `forbidden` |
| 404 | `not_found` |
| 409 | `conflict` |
| 429 | `too_many_requests` |
| 503 | `service_unavailable` |

健康检查的降级响应使用独立的状态结构。播放媒体也可能返回空响应体。 [认证](auth.md) · [播放](playback.md)

新增说明可参考[模板](template.md)。日常变更按[贡献指南](../../CONTRIBUTING.md#5-前后端协作)与实现、测试一并更新。
