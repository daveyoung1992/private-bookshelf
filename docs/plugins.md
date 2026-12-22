# 官方插件接入与验收

[插件标准 v1](plugin-standard.md)定义宿主职责。插件开发者只维护 `server/plugins/<id>/`。同一目录包含插件清单、前端、后端、接口契约和测试。站点加载经过审查的本地代码。安装或移除需要重新构建及重启，暂不支持第三方上传和热加载。

## 新增插件

1. 在 `server/plugins/` 下新建一个 ID 目录，按照标准填写 `plugin.json`。可运行的非 AI 样例在 [portability-probe](../scripts/fixtures/portability-probe/)，它只申请个人数据存储。复制样例到正式目录时清单 ID、目录名及 OpenAPI 路径必须一致。
2. 有服务端操作时，实现 `server.ts` 并提供 `openapi.yaml`。入口默认导出 `PluginRoutes` 处理器表。导入公共 [SDK 类型](../server/src/plugins/sdk.ts) 即可。`body` 由宿主解析，具体字段由插件校验。只在 `POST` 处理器里写入或调用模型。
3. 需要阅读器入口时，在 `client/index.tsx` 默认导出接收 `PluginPanelProps` 的 React 组件，可选导出 `Icon`。插件使用现有组件库和主题。面板拿到的是本插件的 `api.json`、`api.stream` 和获准的选文。开发者不需修改工具栏或菜单。
4. 在 `client/` 运行 `pnpm gen:api-types`，提交时包含生成的 OpenAPI 入口、端点清单、客户端协议操作和 TypeScript 类型。Next、Vitest 和 `pnpm typecheck` 自动生成前端注册表，`build/reader-plugins` 是可重建的本地副本，不入库。开发服务运行时增加、移除或修改插件源码后需重新启动开发服务以刷新副本。
5. 在服务端配置 `PBS_PLUGINS`，以逗号列出要启用的 ID，重启服务并重新打开阅读器。默认全部停用。`GET /api/plugins` 返回当前可用 ID，具体操作仍须通过对应书籍的在线授权。需要模型的插件沿用启用的模型池和限流，检查供应商兼容性、内容外送与费用后再启用。

## 验证步骤

| 入口 | 检查内容 |
| --- | --- |
| `cd server && npm run typecheck && node --test test/*.test.ts` | 宿主、清单、路由、授权、能力隔离、用量及各插件的 `tests/*.test.ts` |
| `cd client && pnpm check:api-types && pnpm typecheck` | 检查生成文件漂移与面板类型 |
| `cd client && pnpm --filter @readest/readest-app exec vitest run` | 注册表生成、请求范围、宿主交互及插件 `client/` 内的测试 |
| `node scripts/verify-plugin-portability.mjs --build` | 使用预装依赖在临时副本中验证空目录及非 AI 插件的生产构建，再替换 ID、移除和恢复，核实数据隔离、服务端代码未进入浏览器、输出可重复生成。省略参数时使用类型检查 |
| `node scripts/verify-plugin-portability.mjs --browser` | 包含两次生产构建。使用本地 Playwright Chromium 进入阅读器，在非 AI 样例面板写入、关闭、重开后读回。可用 `PBS_E2E_CHANNEL=chrome` 指定本机 Chrome |
| `cd client && pnpm build && pnpm start` | 构建并启动静态站，另一个终端在仓库根运行 `node client/tests/e2e/plugins.mjs`，自动执行插件 `e2e/*.mjs` |

## 发布和回退

受管脚本同步整个 `server/`，因此服务端与构建用的插件包必须来自同一源码。容器部署使用仓库根目录作为上下文。输出的静态站不需要服务端源码。使用 [Source](deployment.md) 提供对应源码。

部署前备份数据库、密钥和配置。启用旧数据导入的包时，宿主把符合该 ID 的旧记录一次性复制到通用存储。旧用量表在事务中升级，保留历史 ID 与统计。切换旧代码前核对新写入记录是否可读，旧版不自动读取通用存储。需要完整还原时按[恢复流程](deployment.md)操作，先单独保全升级后新增的数据。

停用从 `PBS_PLUGINS` 去掉相应 ID 并重启。移除时再删除该插件包，重新生成契约、构建和部署，验证插件 ID 不再出现，原接口返回 404。停用和移除均不自动删除历史数据。
