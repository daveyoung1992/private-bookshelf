# HTTP 接口契约

[接口清单](endpoints.md) 按方法和路径列出已实现的接口、认证要求及覆盖状态。[OpenAPI 3.1 入口](openapi.yaml) 通过相对 `$ref` 引用 `paths/`，请用支持多文件的工具从入口加载。分文件内的 `components` 供该文件的路径复用。

[客户端协议](../client/contract/private-bookshelf.v1.json) 记录客户端行为、权限与隐私约定。[接口说明](../docs/api/README.md) 补充调用示例与注意事项。标准 JSON 错误保留原有 `error` 并提供 `code`。领域错误码优先，其余使用 HTTP 状态对应的稳定码。

## 修改与验证

按[协作约定](../CONTRIBUTING.md#5-前后端协作)随实现更新清单。补充契约时，在 `paths/` 中定义操作，从入口引用相应路径，为每个方法指定唯一、稳定的 `operationId`，并在清单中标为 `已契約化`。复用主文件中的通用错误响应。不同业务域中结构不同的组件采用可区分的名称，以便合并为单文件。设计提案留在文档中，落地时再登记。

在 `server/` 安装锁定的开发依赖后运行 `node --test test/http-route-contract.test.ts test/openapi-responses.test.ts`。测试按方法和路径双向核对清单与 OpenAPI，解析跨文件引用，检查路径参数、认证声明和成功状态，并从分发入口和路由目录反查静态路径。OIDC 回调的成功响应为 303 重定向，响应体为空。

认证接口的字段与办理用途见 [公开认证与邀请](paths/authentication.yaml)、[本人安全](paths/account.yaml)、[认证策略及邀请管理](paths/admin-auth.yaml)。Passkey / OIDC 的登录与本人操作共用公开入口，通过用途区分是否需要原登录族的 Bearer。本站正式会话沿用 Bearer，OIDC 和邀请办理使用短期浏览器绑定 Cookie。各认证方式的开关、成员审批、切换和恢复规则见[认证实施方案](../docs/authentication-plan.md)。

隔离服务使用临时数据库与模拟供应商。测试逐项验证管理操作拒绝未登录和非管理员请求。Ajv 按 JSON Schema 2020-12 校验代表性的请求与响应，包括阅读器、导入、整章播放及管理查询。格式注解不参与校验，媒体字节和响应头由对应的集成测试检查。操作登记完整并不表示所有参数组合都已经实测。
