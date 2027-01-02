# NOTICE — 私有书架 / Private Bookshelf

本作品采用 **AGPL-3.0-only**。第三方组件保留其原许可证和版权声明。 [LICENSE](LICENSE)

## Readest Reader

客户端源自 [hehetoshang/readest-reader](https://github.com/hehetoshang/readest-reader) 固定提交 `ab068bd8afcaadd757a2ca4f724113a4b1067ba2`，AGPL-3.0-only，版权归 Bilingify LLC 与 Readest contributors。上游记录的迁移基线为 Readest `b2b5d2f16ae5c76f8b71fec55ba1eef9713cf195` 和 Reader follow-up `cf41c5ae5682ac6a85dcd3fb77eb7911ce8ab300`。复制范围及上游更新流程见[客户端来源](client/PROVENANCE.md)。许可和第三方声明随代码保留。 [客户端许可证](client/LICENSE) · [上游第三方声明](client/THIRD_PARTY_NOTICES.md)

| 随客户端提供的代码 | 来源与固定版本 | 许可证与版权 |
| --- | --- | --- |
| `vendor/foliate-js` | `hehetoshang/foliate-js` @ `49eb512ced79` | MIT，Copyright (c) 2022 John Factotum · [许可证](client/vendor/foliate-js/LICENSE) |
| `vendor/simplecc-wasm` | `readest/simplecc-wasm` @ `5e5b56f5b823` | MIT，Copyright (c) 2021 fengkx · [许可证](client/vendor/simplecc-wasm/LICENSE) |
| `vendor/js-mdict` | `readest/js-mdict` @ `d01bf62af872` | AGPL-3.0-only · [许可证](client/vendor/js-mdict/LICENSE) |

客户端还使用 PDF.js（Apache-2.0）、zip.js（BSD-3-Clause）、fflate、React、Next.js、Tauri、daisyUI 和 marked（MIT）。管理后台使用 [`@headlessui/react` 2.2.10](https://github.com/tailwindlabs/headlessui/tree/d13526d02a2de92c4ad7b62c15cd980636543fe2)，MIT，Copyright (c) 2020 Tailwind Labs。

## 移动端列表虚拟化

[TanStack Virtual](https://github.com/TanStack/virtual) 的 `@tanstack/react-virtual` 3.14.32 和 `@tanstack/virtual-core` 3.19.17 采用 MIT 许可，Copyright (c) 2021-present Tanner Linsley。发行时保留包内 LICENSE。

## 身份认证依赖

| 包与版本 | 来源 | 许可与版权 |
| --- | --- | --- |
| `@simplewebauthn/server` 14.2.1、`@simplewebauthn/browser` 14.2.0 | [SimpleWebAuthn](https://github.com/MasterKale/SimpleWebAuthn) | MIT，Copyright (c) 2020 Matthew Miller |
| `openid-client` 6.9.1 | [openid-client](https://github.com/panva/openid-client) | MIT，Copyright (c) 2016 Filip Skokan |
| `qrcode.react` 4.2.0 | [qrcode.react](https://github.com/zpao/qrcode.react) | ISC，Copyright (c) 2015, Paul O’Shannessy。内含 MIT 许可的 QR Code Generator |

## 同项目贡献

本仓吸收并调整了 [youngwawapro 的同项目分支](https://github.com/youngwawapro/private-bookshelf)中的贡献。© youngwawapro，AGPL-3.0-only。听书与音频任务对应 `1ade90a`、`401a775`、`3ab2508`、`90ae16a`。登录与会话部分参考或改编自 `91be83e`、`d8af3ea`、`4e94a20`。

接口清单、OpenAPI 文档、路由测试与协作说明改编自 youngwawapro 的 PR #6–#9（`feb0117`、`9c5e2cf`、`d321a14`、`958fde3`）。

## 服务端文档转换、类型检查与契约测试

npm 安装版本及传递依赖见 [server/package-lock.json](server/package-lock.json)。发行时随依赖保留各包许可文件。

| 来源 | 版本 | 许可 | 版权 |
| --- | --- | --- | --- |
| [TypeScript](https://github.com/microsoft/TypeScript)（仅开发） | 5.9.3 | Apache-2.0 | Microsoft Corporation |
| [@types/node、@types/jsdom](https://github.com/DefinitelyTyped/DefinitelyTyped)（仅开发） | 24.19.5、30.0.0 | MIT | Microsoft Corporation |
| [Ajv](https://github.com/ajv-validator/ajv)（仅测试） | 8.20.0 | MIT | Copyright (c) 2015–2021 Evgeny Poberezkin |
| [yaml](https://github.com/eemeli/yaml)（仅测试） | 2.9.0 | ISC | Eemeli Aro |
| [jsdom](https://github.com/jsdom/jsdom) | 31.3.0 | MIT | Elijah Insua and jsdom contributors |
| [marked](https://github.com/markedjs/marked) | 18.4.2 | MIT | Christopher Jeffrey and Marked contributors |
| [pdfjs-dist](https://github.com/mozilla/pdf.js) | 6.5.438 | Apache-2.0 | Mozilla Foundation and PDF.js contributors |
| [@napi-rs/canvas](https://github.com/Brooooooklyn/canvas) | 1.2.1 | MIT | 2020 lynweklm@gmail.com and contributors |

Kindle 转换复用上述锁定版本的 foliate-js `mobi.js`。`server/vendor/xmldom/` 保留了 [`@xmldom/xmldom` 0.9.12](https://github.com/xmldom/xmldom/tree/0af8cf829d8a92bbac612903422c6947f5458f06) npm 发布包中的运行时代码、类型和许可。上游为 MIT，版权归 Christopher J. Brody 及贡献者（2019 至今）和 @jindw 及贡献者（2012–2017）。 [xmldom 许可证](server/vendor/xmldom/LICENSE)

## 客户端接口契约代码生成（仅开发）

| 来源 | 版本 | 许可 | 版权 |
| --- | --- | --- | --- |
| [openapi-typescript](https://github.com/openapi-ts/openapi-typescript)（仅开发） | 7.13.0 | MIT | Drew Powers 与 openapi-typescript contributors |

由 `contract/openapi.yaml` 生成的 TypeScript 类型位于
`client/apps/readest-app/src/contract-types/generatedApiTypes.ts`，
以 `pnpm gen:api-types` 重新生成，CI 以 `pnpm check:api-types` 核对差异。

## 语音内核来源

服务端语音模块参考了 TTS core 的部分实现。TTS core 源于 `yy4382/read-aloud`，两者的 `package.json` 均声明 ISC。

| 本仓位置 | 参考来源 |
| --- | --- |
| `server/src/tts/formats.ts`、`ssml.ts` | `source/src/lib/tts/synthesis.ts` 的格式映射及 `buildSsml.ts` 的结构 |
| `server/src/tts/provider.ts` | `synthesis.ts`、`qwen.node.mjs` 的供应商分派。Azure 调用按官方 REST 接口重写 |
| `server/src/tts/usage.ts` | `source/src/lib/tts/usage.ts`、`admin/reports.py` 的用量统计 |
| `server/src/tts/catalog.ts`、`server/src/db.ts` | `source/src/api/voices.ts`、`azureVoices.ts`、`qwen.node.mjs` 的目录和音色元数据 |

上游资料尚未给出明确的 ISC 版权持有人或单独的许可文件。正式公开发布前由维护者核实版权行。以下保留 ISC 标准文本。

```text
ISC License

Copyright (c) <year> <copyright holder>

Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted, provided that the above
copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF
OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.
```

## 网络实例的源码入口

按 AGPL §13，部署者通过 `PBS_SOURCE_URL` 为远程交互用户提供实例实际运行版本的对应源码。`GET /api/capabilities` 返回 `source_url`，客户端展示 **Source** 链接。 [源码说明](README.md#许可证与源码)
