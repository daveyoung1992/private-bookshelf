# 维护指南

先阅读 [项目约定](AGENTS.md)、[设计说明](docs/design.md) 和 [已确认的决策](docs/decisions.md)。

- 服务端使用 Node 24 和 SQLite。客户端及第三方依赖来源见 [PROVENANCE](client/PROVENANCE.md) 和 [NOTICE](NOTICE.md)。
- 开发和验证命令见 [README](README.md) 与 [发布清单](docs/RELEASE_CHECKLIST.md)。
- 部署、备份及恢复见 [部署说明](docs/deployment.md)。仅在仓库外管理实际站点配置、凭据和运行记录。
- 合并贡献前核对目标分支、变更范围、隐私和 CI 结果。历史重写后请从最新 develop 创建分支，只移植自己的改动。
