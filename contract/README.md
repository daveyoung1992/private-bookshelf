# HTTP 接口契约

[接口清单](endpoints.md) 按方法和路径列出已实现的接口、认证要求及覆盖状态。[OpenAPI 3.1 入口](openapi.yaml) 通过相对 `$ref` 引用 `paths/`，请用支持多文件的工具从入口加载。分文件内的 `components` 供该文件的路径复用。

[客户端协议](../client/contract/private-bookshelf.v1.json) 记录客户端行为、权限与隐私约定。[接口说明](../docs/api/README.md) 补充调用示例与注意事项。标准 JSON 错误保留原有 `error` 并提供 `code`。领域错误码优先，其余使用 HTTP 状态对应的稳定码。

## 修改与验证

按[协作约定](../CONTRIBUTING.md#5-前后端协作)随实现更新清单。补充契约时，在 `paths/` 中定义操作，从入口引用相应路径，将已覆盖的方法标为 `已契約化`。设计提案留在文档中，落地时再登记。

在 `server/` 安装锁定的开发依赖后运行 `node --test test/http-route-contract.test.ts`。测试从服务端分发入口和路由目录反查静态路由是否登记，并检查 OpenAPI 引用和清单覆盖状态。测试也通过本地隔离服务核验认证、书籍、阅读状态和整章播放的请求。各域的业务行为由相应的模块测试覆盖。
