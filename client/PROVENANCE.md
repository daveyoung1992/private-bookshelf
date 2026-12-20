# Provenance — 私有 Reader 的上游来源

`client/` 基于 [hehetoshang/readest-reader](https://github.com/hehetoshang/readest-reader) 的 Reader-only 快照，按 **AGPL-3.0-only** 并入私有书架。Readest 代码版权归 Bilingify LLC 与 Readest contributors，各第三方作者保留原有版权。 [许可证](LICENSE) · [上游第三方声明](THIRD_PARTY_NOTICES.md) · [整仓第三方声明](../NOTICE.md)

## 固定基线

| 项 | 记录 |
| --- | --- |
| 固定提交 | `ab068bd8afcaadd757a2ca4f724113a4b1067ba2` |
| 复制日期 | 2026-11-26 |
| 上游迁移基线 | Readest `b2b5d2f16ae5c76f8b71fec55ba1eef9713cf195` 与 follow-up `cf41c5ae5682ac6a85dcd3fb77eb7911ce8ab300` |
| 导出方式 | 主树及各 vendor 按锁定提交分别使用 `git archive` |

| 路径 | 来源 | 固定提交 | 许可证与版权 |
| --- | --- | --- | --- |
| `vendor/foliate-js` | `hehetoshang/foliate-js` | `49eb512ced79` | MIT，Copyright (c) 2022 John Factotum · [许可证](vendor/foliate-js/LICENSE) |
| `vendor/simplecc-wasm` | `readest/simplecc-wasm` | `5e5b56f5b823` | MIT，Copyright (c) 2021 fengkx · [许可证](vendor/simplecc-wasm/LICENSE) |
| `vendor/js-mdict` | `readest/js-mdict` | `d01bf62af872` | AGPL-3.0-only · [许可证](vendor/js-mdict/LICENSE) |

三个 vendor 均以普通目录保存。`client/.gitmodules` 是来源记录，请勿在此目录运行 `git submodule`。`simplecc-wasm` 保留上游预构建的 `dist/web/` 作为 vendor 准备脚本的输入，所引用的 OpenCC 源码未复制。`js-mdict/tests/data/` 的词典测试数据、示例音频、上游凭据模板以及本地生成物均排除。

## 私有 Web 接线

- `apps/readest-app/.env.private-bookshelf` 提供公开构建参数。`pnpm build` 委派给 `@readest/readest-app` 的 `build:reader`，`pnpm start` 从 `out/readest/` 提供静态页面。Web 导出无需 Rust。
- `src/pages/` 下的 `index.moke.tsx`、`reader.moke.tsx` 和 `admin.moke.tsx` 分别提供书架、私有 Reader 宿主和管理后台。`ReaderHost`、`readerAppService.ts` 及 `services/privateBookshelf/` 的协议适配层提供已授权 EPUB、CFI 续读、书签、偏好和会话绑定。重型 Foliate 模块由客户端动态加载。
- 私有宿主显式注册 `PrivateBookshelfTTSClient` 交给原 `TTSController`。controller 与 Reader 组件接入实际播放时钟、片段预取、正文高亮、音色目录、跨页播放和 Media Session。`reader-audio-sw.js` 在同源会话内转发已登记的整章音频请求，服务端逐次鉴权。
- `vendor/foliate-js/tts.js` 增加只读范围及预览接口 `getRangeForMark()`、`peekNextBlock()`、`peekNextBlocks()`。`paginator.js` 在后台跟读翻页时尊重前台对话框与宿主焦点。其余宿主、阅读控件、设置和样式适配见 Git 历史。
- 私有宿主关闭 OPDS、云同步、外部 TTS 和客户端 AI 入口。`edgeTTS.ts` 的 `EDGE_API_TOKEN` 已置空。`mokeBridge` 属上游宿主边界，私有 Reader 由自己的 API 保存进度。保留上游源码中仍服务于 Reader 依赖链的模块。 [私有协议](contract/private-bookshelf.v1.json) · [工程决策](../docs/decisions.md)

## 上游更新

按 [Updating from Readest](README.md#updating-from-readest) 的路径限定 diff 流程同步，并保留各组件版权头、许可和 NOTICE。记录新的上游提交、受影响路径及三个 vendor 的锁定提交，逐一复核相应许可，更新本文件和根 `NOTICE.md`。完成私有 Reader 构建、边界审计和端到端验证。 [发布清单](../docs/RELEASE_CHECKLIST.md)
