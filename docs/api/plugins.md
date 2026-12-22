# 阅读器插件 API

[插件列表契约](../../contract/paths/plugins.yaml)和[端点清单](../../contract/endpoints.md)中的插件操作都要求 `Authorization: Bearer <token>`，响应带 `Cache-Control: no-store`。认证信息由宿主处理。插件只能调用清单声明的操作。

## `GET /api/plugins`

`200 application/json` 返回当前账号可用的插件 ID 数组。站点只列出已安装、已启用且所需能力可用的插件。没有可用插件时返回 `{"plugins":[]}`。缺少有效会话返回 `401`。

阅读器将返回的 ID 与随客户端构建的面板取交集，按清单展示工具栏和划词入口。只有声明相应权限的插件能读取选文。账号、书籍或面板切换时，宿主取消未完成的请求。

## 书籍操作

`GET` 和 `POST` 使用 `/api/plugins/{id}/books/{bookId}/{resource}`。`id` 和 `resource` 由清单确定，宿主对当前书籍的 `bookId` 做 URL 编码。服务端每次校验会话、启用状态、操作和书籍权限。插件不可用、操作未声明、书籍不存在或不可读时返回 `404`。错误采用[标准 JSON 格式](README.md)，流开始后的终止规则见各操作契约。

客户端仅对幂等 GET 做有限重试。POST 即使刷新会话也不得自动重发。浏览器不得持久保存私有内容。

[OpenAPI 入口](../../contract/openapi.yaml)按插件 ID 引用 `server/plugins/<id>/openapi.yaml` 中的请求和响应定义。插件可在同目录的 `api.md` 中提供调用示例。新增或移除插件后，按[契约生成说明](../../contract/README.md)更新清单与类型。
