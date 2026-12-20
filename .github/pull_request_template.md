<!-- 贡献前请读 CONTRIBUTING.md。PR 描述请保留以下各节。 -->

## 变更说明

<!-- 做什么、为什么。涉及接口变更的，引用契约 PR；契约 PR 本身注明「只改契约」。 -->

## 类型

- [ ] 契约变更（只改 `contract/` 与 `docs/api/`）
- [ ] 实现（引用契约 PR：#）
- [ ] 修复 / 重构 / 测试 / 文档

## 前后端对接 checklist（涉及接口时必填）

- [ ] 契约已合并，字段表、错误表、示例齐全
- [ ] 认证方式与 ACL 写明，无权限回 403 还是 404 已确认
- [ ] 幂等性与客户端重试策略写明（speak 类永不自动重试）
- [ ] 错误回统一格式 `{error, code}`，code 在契约错误表内
- [ ] 契约/对賬測試新增或更新，CI 通过
- [ ] 前端只经 API client 层调用，无手写 fetch / 手写 DTO
- [ ] 敏感边界复核：响应不含 TTS 内部、provider key、raw voiceName；
      token 明文不入日志；审计只记元数据

## 验证

<!-- 跑了什么测试、结果如何。提交前：node scripts/scan-hygiene.mjs -->

## DCO

DCO: Signed-off-by: Name <email>
