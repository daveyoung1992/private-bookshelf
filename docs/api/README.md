# API 使用说明

[接口清单](../../contract/endpoints.md) 按方法标明覆盖状态。[OpenAPI 入口](../../contract/openapi.yaml) 描述已有契约的请求、响应和认证要求。

| 范围 | 使用说明 |
| --- | --- |
| 健康检查、能力和会话 | [认证](auth.md) |
| 书架、章节、配音与个人阅读状态 | [书籍](books.md) |
| 可用插件和按书注册的操作 | [插件接口](plugins.md) |
| 整章播放与收听过程 | [播放](playback.md) |
| 读者合成、音色目录和托管账号 | [音色与合成](voices.md) |
| 文档导入、预览和清理规则 | [导入](admin-imports.md) |
| 书籍、成员、分类、分组和审计 | [书库管理](admin-library.md) |
| 任务、用量和播放质量 | [任务与报表](reports.md) |
| AI 账号、模型和分析任务 | [AI 管理](admin-ai.md) |
| 朗读计划和角色配音 | [朗读与配音](admin-cast.md) |
| 库存、音频任务和录音管理 | [音频管理](admin-audio.md) |

标准 JSON 错误包含原有 `error` 和机器可读的 `code`。服务端优先返回领域码。没有领域码时使用状态对应的稳定码。

| HTTP 状态 | 通用 `code` |
| --- | --- |
| 400 | `bad_request` |
| 401 | `unauthorized` |
| 403 | `forbidden` |
| 404 | `not_found` |
| 409 | `conflict` |
| 413 | `payload_too_large` |
| 429 | `too_many_requests` |
| 503 | `service_unavailable` |

[插件接口](plugins.md)的流式操作按各自契约处理终止事件。健康检查的降级响应使用独立的状态结构。播放媒体也可能返回空响应体。 [认证](auth.md) · [播放](playback.md)

新增说明可参考[模板](template.md)。日常变更按[贡献指南](../../CONTRIBUTING.md#5-前后端协作)与实现、测试一并更新。
