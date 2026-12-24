# 部署说明（私有书架，草案）

> 仅使用占位配置。请在仓库之外管理实际站点参数。

## 1. 前置条件

- Node.js 24（开发机实测 Node 24.22.3；使用原生 TS 类型剥离、`node:sqlite`、
  `node:test`，服务端在 `server/` 执行 `npm ci --ignore-scripts` 安装文档解析依赖）。
- 客户端构建：`corepack prepare pnpm@11.1.1 --activate`；Web 静态导出路径
  **不需要 Rust**（Rust 仅用于 Tauri 壳与 `check:rust`）。
- 两个进程：后端 API（默认 `:8787`）与静态前端（默认 `:3001`）。

## 2. 部署与后台配置

只更新 Web 时，构建本地静态页面后运行 `deploy/private-bookshelf/deploy.sh --web-only`。脚本先在网关保存 `out.before-web-<UTC 时间>`，再依次同步静态资源和 HTML，保留旧页面加载所需的资源，两个容器均保持运行。

完整部署在同步源码前和重建容器前检查媒体进程、播放租约、即时合成及播放质量记录。检测到近期播放时每 10 秒复查，等待近 90 秒的活动消退、在途即时请求结束和播放租约释放或到期。锁屏可能延迟上报，最后一次检查后也可能开始新会话，因此仍应尽量选择无人收听的时间重建服务。

发布脚本用远端目录锁串行执行。先暂存静态文件，完整发布还会将服务端暂存到独立目录，默认在播放空闲后替换源码目录，避免旧进程启动新版 Worker。允许中断播放的站点可在本地发布包装脚本中设置 `PBS_DEPLOY_ALLOW_PLAYBACK_INTERRUPT=1`，跳过两次播放空闲检查。发布锁、健康检查和静态文件发布顺序不变。新 API 的健康与能力接口通过后，检查静态服务和 nginx，先同步带指纹资源，最后更新 HTML。公开指纹脚本、样式缓存一年，入口重新验证。私有 API 和正文仍使用 `no-store`。若进程被强制终止，先确认没有发布进程并检查远端 `.deploy-lock` 与 `server.before-*`，不要覆盖运行数据。

使用站点专用 Compose 配置时，将 `PBS_COMPOSE_DIR` 指向仓库外的配置目录，内含 `docker-compose.vm.yml`。按运行时顺序用 `PBS_COMPOSE_OVERRIDES` 指定逗号分隔的附加文件名，例如 `docker-compose.media.yml,docker-compose.local.yml`。两项均应在部署环境长期保存，更新前与当前运行配置对照。脚本不会复制站点凭据。

```bash
cd server
cp .env.example .env        # 不要提交 .env；模板只有占位值
```

关键项：

| 变量 | 说明 |
| --- | --- |
| `HOST` / `PORT` | 监听地址，默认 `127.0.0.1:8787` |
| `PBS_DB_PATH` | SQLite 文件路径；`:memory:` 仅供测试，生产用仓库外的绝对路径 |
| `PBS_ADMIN_USERNAME` / `PBS_ADMIN_PASSWORD` | **部署前必须改掉** PoC 默认口令 |
| `PBS_TRUSTED_PROXIES` | 登录限流信任的直连反向代理 IP，逗号分隔，默认为空。见下文 |
| `PBS_CORS_ORIGINS` | 精确 http(s) origin 白名单，逗号分隔；禁止通配符/路径/凭据 |
| `PBS_SOURCE_URL` | AGPL §13 的源码入口，客户端设置页展示 "Source" 链接 |
| `PBS_TTS_ACCOUNTS_FILE` | 托管 TTS 账号目录文件，仅在部署机挂载，永不进仓 |
| `PBS_TTS_MONTHLY_CHAR_LIMIT` | 每用户 UTC 月度字符上限。跨供应商合计，派发时预约，成功时按派发月记账。`0` 为不限，仍记录用量 |
| `PBS_ANALYZER_VERSION` | 参与 AI 章节分析配置指纹。沿用已有值以复用缓存，修改前评估重新分析成本 |

凭据红线：任何 `.env`、`tts.env`、`tokens.json`、`usage.jsonl`、密钥、
订阅地址、书源、示例书、封面、模型权重、真实用户数据都**不提交**
（见 `.gitignore` 与 `CONTRIBUTING.md`）。误提交按 `SECURITY.md` 轮换处理。

### 认证方式与首次发布

首次安装只开放密码登录。请先完成管理员登录，再从管理后台的「认证与安全」开始配置。服务端环境只提供可选能力，填写配置不会自动开放登录。账号、邀请码和成员授权规则见[认证实施方案](authentication-plan.md)。站点任何认证开关切换均保留所有人的密码哈希、Passkey、OIDC 映射和验证记录。关闭方式时仅撤销该方式签发的会话族，保留其他有效会话。重新开启后有效历史凭据恢复登录可用性。批量清除历史密码功能已从目标契约移除。

**已有站点先停写并备份。** 本版本直接使用新认证表结构，不会升级旧库。不要把旧库直接挂载给新版本。在隔离副本上按 P7 人工处理唯一管理员，保留用户 ID、权限、业务数据，旧会话不沿用。核对外键、登录、阅读与听书进度、音频和恢复副本后，再按受管发布流程切换。验证失败时用匹配的代码和发布前数据一起恢复，避免用旧代码直接打开新库。

同源部署用 `PBS_PUBLIC_URL` 指定公开 HTTPS origin，例如 `https://read.example.org`，不含路径。配置保存在仓库外的服务端环境中。网关须转发原始 Host、Authorization、Cookie 与 Set-Cookie。应用、代理和监控均应排除 `/api/auth/oidc/callback` 的查询串，不记录邀请片段、凭据、Cookie、请求正文或认证响应。仓库两份 nginx 模板已排除回调访问日志。

| 环境变量 | 作用 |
| --- | --- |
| `PBS_WEBAUTHN_RP_ID` | 默认采用公开主机名。保持稳定，即使关闭 Passkey 登录，仍可能用于管理员本人本地二次验证。变更前先让管理员验证备用登录方式 |
| `PBS_WEBAUTHN_RP_NAME` | 通行密钥显示的站点名称，默认「私有书架」 |
| `PBS_WEBAUTHN_ORIGINS` | 允许的精确 origin，逗号分隔。默认使用公开 origin，显式配置时须包含本站 |
| `PBS_OIDC_ISSUER` | 标准 OIDC 发行方的精确 HTTPS 标识，须支持 Discovery、授权码与 PKCE S256 |
| `PBS_OIDC_CLIENT_ID`、`PBS_OIDC_CLIENT_SECRET` | 书架服务端的客户端标识及密钥，固定回调为 `${PBS_PUBLIC_URL}/api/auth/oidc/callback` |
| `PBS_OIDC_LABEL`、`PBS_OIDC_MAX_HOURS` | 登录按钮名称与本站 OIDC 会话绝对期限，默认「统一账号」和 24 小时 |

### 管理员本地二次验证

所有角色的登录与普通成员开户仍遵循站点开关。已登录管理员可在「账号与安全」独立于密码及 Passkey 登录开关登记和管理本人本地凭据。纯 OIDC 模式也支持此操作，Passkey 仍需正确的 HTTPS origin 和 RP ID 配置。`GET /api/account/security` 的 `passkey_available` 表示服务端配置可用性，`admin_verification` 返回 `passkey`、`password` 或 `none`，普通成员为 `null`。

管理员敏感操作先完成业务确认，再按返回的方式优先使用有效 Passkey、其次已有密码。两种本地凭据均无时仅需原业务确认并记录审计，管理后台共享区域单处强提醒，通过 `/readest/#security` 链接引导至「账号与安全」登记本地凭据，无额外时限或逐次提示。验证失败或取消不得降级。管理员 OIDC 用于登录和绑定，普通成员本人原有 OIDC 重新认证继续可用。管理员认证策略切换独立核对目标登录就绪情况，即使已有本地二次验证凭据也须完成目标实际认证。详见[认证实施方案](authentication-plan.md#24-管理员本地凭据与敏感操作二次验证)。

### 在后台配置 OIDC

进入「管理后台 → 认证与安全 → 配置 OIDC」。即使 OIDC 尚未启用，也可以打开配置页。页面显示本站回调地址，支持复制。填入完整的 HTTPS Issuer、Client ID 和 Client Secret，调整登录按钮名称和会话有效期。公开客户端可明确选择「无客户端密钥」，前提是发行方声明支持该模式。

「测试连接」只检查 Discovery 元数据与协议能力。点击「确认保存 OIDC」并按管理员本地二次验证规则确认后，服务端再次校验配置并保存，立即生效，无须修改环境文件或重启。回到「认证与安全」后单独勾选 OIDC，保留现有方式时直接确认保存。通过真实登录验证客户端凭据和回调。已有成员想沿用原账号时，请先在「账号与安全」绑定统一账号。

上表中的 OIDC 环境变量仅作为未在后台保存时的初始值。保存后以整套数据库配置为准。密钥使用本站凭据存储加密保护，页面只显示是否已设置。保留同一 Issuer 和 Client ID 时留空沿用原密钥，显式选择无密钥才清除。启用期间或目标策略包含 OIDC 时锁定连接参数，修改前先验证备用登录方式并关闭 OIDC。备份恢复时须同时保管数据库和配套的 `.providers.key` 文件。

收紧策略时，先完成[过渡期登记和验证](authentication-plan.md#3-运行中站点切换认证方式)。当前与目标没有共同登录方式时必须先开始过渡。纯 OIDC 要求所有在用成员已验证，可通过真实登录或绑定完成管理员 OIDC 就绪验证。敏感操作证明仍按管理员本地凭据选择，管理员不会通过 OIDC reauth 或管理弹窗证明操作。纯 Passkey 下遗漏的普通成员可通过原账号短期激活链接补办，丢失全部密钥时用恢复链接。邀请链接只展示一次，经可信渠道交付。成员审批及启用不会自动授予书籍访问权。

### 本机应急维护

以下命令在仓库根目录运行，要求 Node.js 24 和服务端依赖。显式指定已初始化的 `PBS_DB_PATH`，使用与运行服务一致的认证配置。容器工作目录为 `/app/server` 时，命令路径改为 `scripts/auth.mjs`。写操作需要交互式终端，请先备份，禁止录制或重定向输出。

```sh
node server/scripts/auth.mjs status
node server/scripts/auth.mjs recover-admin <用户名> passkey
node server/scripts/auth.mjs recover-admin <用户名> password
```

将 `<用户名>` 替换为目标管理员用户名。`status` 只读展示登记状态。`recover-admin` 仅支持当前已启用的方式，确认后交互设置新密码或一次性显示有效期 15 分钟的密钥恢复链接。恢复完成会撤销该管理员的旧会话，其他成员不受影响。新密钥还需实际登录验证。

若纯 OIDC 不可用且无法进入后台，可在核对 RP 配置后单独运行 `node server/scripts/auth.mjs set-methods passkey,oidc`。该命令只允许增加方式，预览受影响的历史凭据和成员人数，二次确认后才生效。随后为指定管理员办理通行密钥恢复。恢复访问后从后台重新预检并收紧策略。

### 登录失败保护与可信代理

登录密码通过异步 scrypt 验证。账号不存在、停用、密码哈希损坏或密码错误时均返回 `401`。每个来源 IP 与用户名组合在 5 分钟计数窗口内最多失败 5 次，每个来源 IP 跨账号最多失败 30 次。用户名按登录时的大小写精确区分，同一用户名从不同来源独立计数。达到限额后返回 `429` 和 `Retry-After`（秒），窗口到期恢复。成功登录清除该组合的失败计数。并发验证预占名额，每个服务进程最多同时处理 8 次密码验证，繁忙时可在 1 秒后重试。限额状态仅保存在进程内，并有容量上限。

已验证的失败写入审计，仅记录尝试用户名的 SHA-256 短指纹，成功登录记录实际身份。限流拒绝不新增审计行，历史审计保留。

- 默认使用 API 的直连 IP。仅当该 IP 在 `PBS_TRUSTED_PROXIES` 中时，才采用代理覆写的 `X-Real-IP`，缺失或无效时检查 `X-Forwarded-For` 最后一项，该项为有效 IP 才采用，否则仍使用直连地址。配置只接受字面 IPv4/IPv6 地址，回环代理也需要显式填写。代理必须覆盖 `X-Real-IP`、追加实际来访地址到 `X-Forwarded-For`，并限制其他来源直连 API。
- 托管 `deploy/private-bookshelf/nginx.conf` 已设置上述请求头。由于 API 在 Docker 容器内，即使 Nginx 连接宿主机 `127.0.0.1:8787`，容器观察到的直连地址也可能是网桥网关。核实容器实际收到的代理连接来源，再将其精确 IP 加入站点目录的 `.env` 中的 `PBS_TRUSTED_PROXIES`。托管 `docker-compose.vm.yml` 的 API `env_file` 已加载该 `.env`，无需新增 Compose 映射。使用站点专用 Compose 时核对 `env_file` 和 `environment` 覆盖项。根目录的示例 `docker-compose.yml` 也已显式映射该变量，未配置时保持为空。
- 若上游还有 CDN 或其他代理，应由 Nginx 的 `real_ip` 模块仅信任已核实的上游代理并还原读者地址，再将该地址写入转发头。同一 NAT 出口的读者共享 IP 维度限额，不同账号各有组合限额。

部署验收可使用隔离测试环境中的两个不同读者来源及测试账号。来源 A 连续输错 5 次应收到 `401`，第 6 次收到 `429` 和 `Retry-After`；来源 B 应仍可登录该账号，来源 A 应仍可登录另一账号。从未列入可信代理的直连地址发送不同的伪造转发头，仍应命中原来源限额。检查旧审计记录仍在，`429` 请求不增加审计行。

### TTS 多账号与音色组

在后台新增 TTS 账号或设置 `PBS_TTS_ACCOUNTS` 可启用托管目录。目录支持 Qwen、Azure、Fish Audio、Speechify 和用于本地验证的 mock。托管目录未配置时沿用单供应商配置。每个账号和音色需要稳定的 ID。TTS 地址、凭据及供应商原始音色名由服务端保存。管理员可启停账号和音色、选择独立可见或仅组内使用，并创建音色组。启用账号和音色后，具备书籍访问权限的读者可以直接使用。

```dotenv
PBS_TTS_ACCOUNTS='[{"id":"local-qwen","label":"本地 Qwen","provider":"qwen","base_url":"http://127.0.0.1:8001","local":true,"max_parallel":2,"billing":"auto","voices":[{"id":"warm-narrator","label":"温柔旁白","language":"zh-CN","gender":"female","provider_voice_id":"Serena"}]}]'
```

Qwen 按音色的语言标签选择中、英、德、意、葡、西、日、韩、法或俄语，其他标签请求自动检测。Qwen 的 `base_url` 对应 `/api/synthesis` 上一级路径。本地账号用 `localhost` 或私有 IP，外部账号用 HTTPS。Azure 使用 `region` 和 `api_key_env`。如果后台需要展示型号，可为账号填写公开的 `model_label`。`api_key_env` 是服务端凭据环境变量的名称。账号计费方式采用 `auto`、`plan` 或 `payg`。`quota_file` 可指定服务端生成的额度快照 JSON 文件，按账号读取。例如 `as_of` 记录本次读取时间，`valid_until` 可标明有效期限，`windows` 可同时记录多个用量窗口，窗口字段包括 `period`、`unit`、`used`、`limit` 和 `reset_at`。按量余额可提供 `balance.currency` 和 `balance.remaining`。字段和单位以供应商读数为准，缺少有效快照时显示未知。

字符额度窗口在发请求前计入在途预约和快照之后已发生的用量。资金或秒数余额显示原值。供应商状态会影响组内选择，成功合成按实际账号记账。短期限流按等待时间避让，结果未知的请求保留在本站用量中。

托管 Azure 的公开独立音色可在原 Reader 的单音色模式使用原生流。反向代理需逐块转发 `/api/tts/stream` 响应，应用会发送 `X-Accel-Buffering: no`，网关示例已关闭 `/api/` 响应缓冲。iPhone 和 iPad 优先使用原生媒体元素播放同章内合并的 WAV 块，其他支持 Web Audio 的浏览器将单音色朗读计划、即时角色对白和共享录音按顺序排入同一音频时间轴。网络仍分段请求，按当前倍速下剩余的可播秒数补充，以 18 秒为目标，最多排入 24 个音频片段。最后一个片段可能使总时长超出目标。已派发的预取可能在用户听到对应句子前计费。暂停会冻结当前队列，停止或切换音色会丢弃未播放的音频，不自动重发合成请求。浏览器未能解锁音频上下文时保留媒体元素播放和停滞恢复。原 Reader 的两种听书模式都按已授权正文的位置请求音频。

大目录可用 `PBS_TTS_ACCOUNTS_FILE` 指向只读 JSON 文件。共享录音需要账号明确允许保存。

分角色朗读在收到可恢复的 503 或 429 `rate_limit` 响应且已有朗读计划和音频清单时，最多约 24 秒内查询同一片段的共享库存。网关须向 `GET /api/books/{id}/book-cast/available-audio` 转发 `Authorization` 和 `X-PBS-Cast-Range`，不记录其内容。未命中返回 204，命中返回 200 和共享音频。该接口不派发合成。退出登录、撤权、内容或计划变更时终止原音频的恢复。没有后台补货或可共享音频时，可能仍需用户手动重试。

### 开发测试站整章播放

网关 Compose 直接启用 `PBS_CONTINUOUS_PLAYBACK_ENABLED` 和 `PBS_VIRTUAL_AUDIO_ENABLED`。所有有阅读权限的登录都可使用。浏览器需要支持 Web Locks。完整预生成的章节通过 Bearer 授权加载为单条 WAV，单章最大 96 MiB。同源 HTTPS 的阅读页先用 `/readest/reader-audio-sw.js` 做无缓存媒体转发。浏览器先读取两个探测字节，确认 206、长度和 WAV 签名后直接播放。若 Service Worker、媒体转发或探测不可用，回退为整章 Blob，需等该章下载完毕。最多预取下一章，预取未完成时不等待。跨章时重新鉴权并核对音频指纹。不缓存到离线书库，已交付的字节无法远程收回。

网关应透传 Authorization、Range、If-Match、206、Content-Range 和 X-Playback-Revision，禁止媒体缓存及压缩改写，脱敏媒体路径。手机验收见[连续音频方案](continuous-audio-playback-plan.md#72-手机真机对照)。

已有对象按需索引。在本地副本上可用 `node server/scripts/index-audio.mjs --db <已有库路径>` 只读预览。备份后显式追加 `--apply --batch-size 20 --delay-ms 100` 写入一批，按返回的 `next_cursor` 配合 `--cursor` 续跑。索引不会触发合成。发现损坏先核实原始对象，修复后重做校验，不自动调用供应商。数据库和录音迁移到新文件系统后要重新校验文件身份。

回退时关闭任一开关，按现有本地构建和人工发布流程重新加载配置，重新打开阅读器。避免删除音频和会话表。已发送的音频不会被撤回。旧部署无法识别新增的登录族记录，降级前按现有恢复手册验证数据兼容性。

### 共享语音存储

新导入的 TXT 和 EPUB 优先分析首章，自动发布默认配音并登记首章需求。无人收听时只分析前四章、合成首章，短书截到书尾。实际分角色收听时分析目标领先音频窗口三章，停止后不再扩大分析范围。主动回收的冷书首章和休眠续听章等待新的收听需求或管理员操作。升级前备份并核对旧任务来源，只有能关联导入回执且无手动开始记录的首个进行中任务自动收敛。见[分析库存与重建](tts-analysis-inventory.md)。服务端选择与书籍主语言一致、允许保存音频且可用于该书的音色，优先使用本地或免费候选。自动合成可能消耗供应商额度。未找到合适音色时等待配置更新或管理员手动发布。自动发布跳过已有草稿或已发布配音的书，后台审计记录 `tts.cast.auto_publish`。首次升级会接续当前版本仍在排队、运行或等待额度的分析任务。

「音频库存」显示最近实播位置、连续可播量、目标、实际分配、优先级与下一候选章。暂停和恢复按书控制自动补货，独立的指定范围补齐、纠音和角色重录仍可用。旧全书任务保留历史及成品，升级不会沿生成游标继续生产。背景合成只使用托管 TTS 中已通过 `allow_storage: true` 明确允许保存和复用的账号。可用 `background_reserve_chars` 保留一部分字符额度供实时朗读。并发上限大于一的账号给实时朗读留一个位置。并发上限为一的账号仍受单槽约束，即时请求优先，最近一次即时派发后预留 10 秒。需要严格隔离时请使用独立资源。即时通道不会等待后台文件租约。两路同时缺段仍可能产生两次真实请求，只有符合版本与声线要求的成品能发布。

共享语音默认写入 SQLite 文件旁的 `<db>.audio` 目录，可用 `PBS_AUDIO_DIRECTORY` 指向持久目录。`PBS_AUDIO_MAX_BYTES` 指定共享缓存容量，默认取音频所在卷总容量的 10%。`PBS_AUDIO_MIN_FREE_BYTES` 指定宿主卷最小保留空间，默认 512 MiB。容量达到 85% 时暂停后台写入并尝试回收，目标为 70%。后台「音频存储与回收」提供候选预览和手动操作。共享对象按实际引用计入容量。回收保护在听章节、分配的库存、写入与回滚等对象。容量不足时先保活跃书的近端需求，缺失文件可按需补齐。

预生成固定本章每个角色的实际音色。遇到明确的供应商失败或额度不足并且有符合权限、存储许可和额度要求的替补时，任务会把该角色在本章的片段全部生成后一次切换，任务列表显示重做进度。暂存期间已生成的旧片段仍可听。暂存默认保留 24 小时，过期后可手动重试，并沿用已选替补。一次自动切换后再次失败需要管理员处理。供应商处理结果不明时记录 `uncertain`，允许检查已有音频，后台失败后需人工确认再重试。服务重启也遵守此规则。可确认未产生费用的临时故障最多自动重试 10 轮，每个后台目标从首次尝试到有效提交最多派发 11 次，包含组内替补。并发、额度和空间等待不消耗失败轮次。若上一次请求已被供应商处理，重试可能额外消耗额度。客户端不会自动重发合成请求。

库存页按目录序号展示原书标题，目录中的序言、公告等也占序号。临近窗口按实有音频核验，超过窗口的连续截止位置按存储索引判断。升级后需要重新载入阅读页，旧标签页不会发送新的逐段实播位置。

跳入不完整的章节时，即时通道负责当前及下一片段，后台按实播位置补充更前方约 24 秒的内容。分角色缓冲合成遇到临时服务故障时，可在同一请求内短暂等待、复查成品，并按原音色最多重试一次。供应商可能已执行第一次请求，重试可能额外消耗额度。实际收听事件驱动缺货评估。每条有效告警加一，同分书籍按章轮转，下一次按最新位置选章。新书首章、活跃窗口和容量分配见[库存设计](tts-audio-inventory.md)。用量页可按即时朗读、后台生产或试听查看实际请求。

标准备份包含任务及章节索引。可重建的音频对象独立于书籍原件目录，恢复后缺段可实时补齐或重新安排预生成。

### 在后台配置供应商

管理后台的「AI 供应商」和「TTS 供应商」支持新增账号、编辑连接设置和轮换凭据。TTS 音色可逐条维护。AI 模型由供应商目录提供，在「人物分析设置」搜索并选择。设置生效后，正在运行的分析也会从下一次调用开始使用新模型。Fish Audio 和 Speechify 使用各自的官方地址，Azure 填区域，Qwen 可填写自有服务地址。

已有部署配置仍用于初始化目录。后台编辑按账号 ID 覆盖相应字段并保留既有绑定。凭据输入留空时沿用原凭据，新输入的凭据加密保存。带凭据的账号更换目标地址时需要重新填写凭据。Qwen 的现有地址与 TTS 音色的原始供应商 ID 只支持填写或替换。账号和音色的启停使用原有控制。

### 按书查看任务

「任务中心」和「音频库存」都提供「统一任务总览」，按入库时间从新到旧排列。后台合成和补货与正在播放的会话分别显示。只有播放活动时，页面会标明质量明细未上报。租约或活动过期时，先检查任务和客户端的最后更新时间，锁屏可能延迟上报。管理员接口 `GET /api/admin/tasks/books` 支持 `book_id`、`offset` 和 `limit`，只读取状态，不触发合成。

### 播放体验报表

在管理后台「播放体验」查看体验总览、实时播放、收听记录和卡顿分析。总览按 UTC 自然日显示，起播及交接分位数由每日直方图估算。客户端重新加载后，使用新会话实际听书才会产生监测数据。旧标签页、个人试听和仅有后台生产的时段可能没有样本。实时页显示最近上报，锁屏期间可能延迟，不能据此认定断播。

默认启用。可在受管服务环境设置 `PBS_PLAYBACK_QUALITY_ENABLED=false` 并按原流程更新服务，暂停采集、后台分析及报表访问。关闭不会删除历史数据，定期清理在启用时运行。详细事件和交付关联保留 14 天，会话保留 30 天，匿名日汇总保留 180 天。监测未初始化时本站不声明 `playback_quality_v1`，原播放流程仍可使用。排查顺序和验收方法见[播放体验说明](playback-quality.md)。

### 个人用量和供应商限制

个人月额度覆盖读者朗读、读者固定试听、书内配音试听与朗读计划试听。管理员固定连接试听归管理用量，自动生产归公共用量。试听来源和预算归属分别记录。命中已有音频不会重复计量。派发和个人预约在同一个 SQLite 事务内完成，未结束的请求占用余量。成功按派发月结算一次。拒绝、取消、超时或租约失效会释放个人预约，供应商侧仍保留真实尝试及不确定结果。

Fish 的免费和付费模型分开处理 402，鉴权和限流继续共用账号状态。旧记录缺少模型时，升级会将尚有效的 402 归入当时配置的计费类型。更换模型不会自动解除原类型的封锁。最快策略只利用真实请求补充延迟样本，遵守已选声线和账号限制。

### 供应商额度和费用

后台自动读取已启用账号的供应商用量。正常情况下每五分钟更新一次，失败时延后检查。也可从账号详情或「TTS 用量」立即刷新。页面显示读数时间和来源，读取失败时保留最近一次有值的快照并标为过期。本站 Token、字符数、请求次数及结果未知的请求独立保留。

- **用量网关**默认使用 `/v1/gateway/` 下的 `quotas` 与 `usage` 接口。使用其他路径时，将 `PBS_USAGE_NAMESPACE` 设置为替代 `gateway` 的单个路径段。此值也用于识别旧版已保存的同名用量来源。通过 AI 账号的服务地址读取网关额度和汇总。先在该账号配置「用量网关」，建议录入具备只读权限的专用 gateway key。各账号的用量窗口单独展示，费用标为 Gateway 的估算，可能包含其他客户端。
- **自定义 JSON**适用于自行部署的账号额度接口。返回 `as_of`、`windows`、`balance` 或 `spend`。窗口使用 `period`（`1h`、`5h`、`day`、`week`、`month`、`other`）、`unit` 以及可用的 `used`、`limit`、`used_percent`、`starts_at`、`reset_at`。余额使用 `remaining` 和 `currency` 或 `unit`，费用使用 `amount`、`currency` 和可选的 `period`。Bearer 令牌可单独填写。
- **Fish Audio**读取钱包余额和套餐用量，免费 `s3-pro-free` 继续按实际可用性路由。**Speechify**读取余额、月度费用、按模型字符数和套餐并发。两者沿用合成账号的凭据，由书架直接调用官方接口。
- **Azure Monitor**在 Azure 账号详情独立配置租户、客户端、Speech 资源 ID 和读取密钥。显示官方当月累计字符数。可选的本站字符上限参与路由，官方费用仍从 Azure 账单核对。**Qwen**展示本站合成记录。

部署端提供的 `quota_file` 继续优先用于路由。没有该文件时，路由只采用仍新鲜、适配器明确支持的官方额度。已有音频的播放量不重复计入合成请求。

### AI 人物分析供应商

#### 不确定合成的重试

供应商请求超时或连接中断时，无法确认上游是否已扣费。默认开启重试（`PBS_TTS_RETRY_UNCERTAIN` 未设置或不为 `false`）：后台任务按指数退避重发同一段，即时播放优先切到音色组内下一个成员再重试，以接受可能的重复计费换取稳定性。对费用敏感的站点可设置 `PBS_TTS_RETRY_UNCERTAIN=false`，此时不确定的发送直接使任务停下，等待人工重试。用户主动暂停永远不触发重发。重新创建容器使配置生效。

[官方插件](plugins.md)默认关闭。在服务端配置 `PBS_PLUGINS`，填写已安装的插件 ID，多个值用逗号分隔。重新创建容器使配置生效。查看 `server/plugins/<id>/` 中的清单和说明，核对正文外送及费用。关闭插件保留历史。更新前备份数据库和密钥。

`PBS_AI_ACCOUNTS` 可供现有部署保留 OpenAI-compatible 账号及模型初始目录。新账号可以直接从后台添加。`base_url` 应指向接口前缀，例如 `/v1`。本地账号使用 `localhost`、回环 IP 或私有网络 IP，可以通过 HTTP 或 HTTPS 连接。外部账号须使用 HTTPS。`api_key_env` 填写凭据环境变量的名称，凭据只保存在部署环境。没有配置账号时，管理后台会显示空状态。

```dotenv
PBS_AI_ACCOUNTS='[{"id":"local-model","label":"本地小说分析","base_url":"http://127.0.0.1:8000/v1","local":true,"models":[{"id":"local-chat","label":"本地模型","structured":true}]}]'
```

网关 Compose 可从 `/srv/private-bookshelf/.ai.env` 加载临时的 AI 接入配置。该文件由维护者保管，包含 `PBS_AI_ACCOUNTS` 及对应凭据变量。服务启动后，从「AI 供应商」测试连接，从「人物分析设置」添加模型，调整顺序和启用状态后点击「保存分析模型」。旧的单模型设置自动成为列表第一项。每次分段调用前重新选择首个可用模型，已发出的请求继续完成。模型故障时从未完成的分段切换，限流、额度不足和认证失败会跳过整个账号。所有候选都在冷却时，任务等待最早可用的模型，增加可用模型可以提前恢复。后台显示当前生效模型、冷却原因和最近使用的模型。导入的书籍会自动加入分析队列。启用的 AI 模型直接处理书籍，无需逐书授权。连接测试会检查目录。选定该供应商的分析模型后，测试会用固定短句验证所选模型的结构化输出。后台用量显示本系统收到的输入和输出 Token 与调用数。接入独立用量源后，还会展示该用量源提供的读数。

## 3. 构建与启动

```bash
# 后端（终端 1）
cd server && node --env-file-if-exists=.env src/main.ts

# 前端（终端 2）
cd client
corepack pnpm install --frozen-lockfile
corepack pnpm setup:vendors
corepack pnpm build            # 静态导出到 client/out/readest
READEST_READER_DIST=out node scripts/serve-reader.mjs
```

打开 `http://127.0.0.1:3001/readest/`。生产环境请用 TLS 反向代理同时暴露
前端与 `/api/*`，并保持 `PBS_CORS_ORIGINS` 与浏览器实际 origin 一致；
业务会话使用 `Authorization: Bearer`。仅同源 OIDC 和邀请办理使用短期 `Secure`、`HttpOnly` Cookie 绑定浏览器，分别使用 `SameSite=Lax` 和 `SameSite=Strict`。这些 Cookie 不授予业务访问权。跨源 API 仍不允许 `Access-Control-Allow-Credentials`。

会话已持久化到 SQLite：只存 token 的 SHA-256 哈希，access/refresh 有过期时间，
refresh 单次轮换且重放会撤销整族 token；`POST /api/auth/logout` 主动撤销。
重启服务不会让已登录用户失效。启动时 `Sessions.prune()` 清理过期记录。
`GET /api/health` 是公开存活探针（只返回状态/版本，不含配置或供应商信息），
适合做反向代理健康检查。

## 4. 验收

```bash
cd server && node --test test/*.test.ts
cd client && corepack pnpm typecheck && corepack pnpm test:contract
cd client && corepack pnpm --filter @readest/readest-app exec vitest run
node client/tests/boundary.test.mjs   # 从仓库根跑
# 浏览器端到端（需先起两个本地进程）
node client/tests/e2e/reader-host.mjs
node client/tests/e2e/ai-analysis.mjs
node client/tests/e2e/admin-crud.mjs
node client/tests/e2e/book-cast.mjs
node client/tests/e2e/mobile-listening.mjs
```

## 5. 运维

### 初始化持久实例

持久数据库首次启动时，用 `PBS_ADMIN_USERNAME` 和 `PBS_ADMIN_PASSWORD` 创建管理员，书架为空。`PBS_DEMO_MODE=1` 用于明确启用本地演示。旧库沿用原账号，开放给家庭前检查并重置或停用演示账号。

持久实例必须提供托管 TTS 账号目录。账号目录统一描述供应商、模型、凭据引用、音色、音色组和共享音频保存权限。部署后从管理后台的“设置 → 合成供应商”检查账号授权和音色目录，再使用普通读者账户从 Reader 试听原句并核对用量。

### 备份

```bash
node server/scripts/backup.mjs "$PBS_DB_PATH" ./backups
```

脚本用 SQLite `VACUUM INTO` 生成一致性快照，再按快照引用复制上传原件和阅读文件。
一份备份包括 `.db`、`.db.manifest.json`，以及有导入书籍时的 `.db.files/`。
清单记录数据库和各文件的 SHA-256。所有产物输出到 gitignored 的 `backups/`，默认保留最近 14 份
（`PBS_BACKUP_KEEP` 只接受正十进制安全整数）。同一目录的并发备份会被拒绝。快照通过 SQLite 完整性、文件摘要及必要密钥校验后才发布清单。轮换遇到残缺组会保留并告警。快照含用户数据与审计日志，**保持私有、绝不提交**。
可放到 cron/systemd timer，但不要让它写入仓库内或推送到远端。

### 后台管理

管理员登录后从书架页进入 `/readest/admin.html`：管理书名/作者/简介/适龄/
章节正文，以及用户与 `all` / `age` / `allowlist` 三种策略。
对应接口 `GET|POST /api/admin/books`、`PUT|DELETE /api/admin/books/{id}`、
`GET|POST /api/admin/users`、`PUT /api/admin/users/{id}`，**全部仅管理员**。
章节变更会更新 `content_hash` 并使旧分析失效。下架后拒绝新的读者请求，保留授权、进度、分析和配音供重新上架使用。只录入自有或已授权书籍，不提供书源/订阅/示例内容。

「书库 → 书籍详情 → 资料 → 永久删除书籍」需要输入完整书名。删除会立即移除在线书籍和关联记录，停止本书的后台分析与预生成。阅读原件和历史 EPUB 在最后一个引用移除后至少保留一小时，给已经开始的备份留出复制时间。回收队列随 SQLite 保留，重启后继续检查。已有备份按原保留策略处理。

### 任务、审计与用量

「任务中心」汇总导入、正文修订、人物分析、音频预生成和文件回收。可按类别和状态筛选，暂停、重试和发布仍在相应详情页操作。临时预览限当前管理员会话对应的账号和本次服务运行期间。

「TTS 用量」可按书、供应商、账号、音色组和 UTC 账期统计实际发出的合成请求。老记录缺少书籍标识时显示「未归属」。供应商汇总快照用于判断可用额度，不能逐笔推断请求结果。本站保留结果未知的请求并按原有配额规则估算消耗，生成任务无需人工确认。

在「TTS 供应商」或「音色与分组」执行停用、隐藏或删除前，可核对受影响的书籍旁白、角色和组内候选。已生成的共享音频仍按书籍权限和版本校验提供。

管理员可打开「操作记录」，按操作类别、结果、时间和账号或目标查询。系统显示操作元数据并记录每次成功查询。旧记录中未经核实的登录名、拒绝请求中的未知书籍标识和不符合月份格式的用量查询参数会隐藏，也不会参与搜索。

- `GET /api/admin/audit`（仅管理员）：登录、越权、合成、cast、分析等动作，
  只记元数据（不含书正文、口令、Token、供应商凭据）；`pruneAudit()` 可限制条数。
- `GET /api/tts/usage?month=YYYY-MM`（仅管理员）：明细 + 按用户/供应商/月份汇总。
- 排查合成失败时，在管理后台的「语音用量与额度 → 调用明细」按时间、书籍和账号找到请求，打开详情核对请求编号、错误码、上游 HTTP 状态、耗时、失败范围及具体原因。HTTP 429 表示限流，402 表示额度或付费问题。HTTP 200 仍可能收到空响应、文本或损坏的音频，需结合校验失败项判断。网络错误可能没有 HTTP 状态。缺失字段显示「—」，旧记录无法补推原因。
- 诊断只存固定类别和数值，不保存供应商响应原文、音频、正文或凭据。结果未知时可能已计费，禁止自动重发。
  本地 `usage.jsonl` 不进仓，用量以 SQLite 为准。

### 恢复

先选定同一时间生成的快照及清单，核对 `.db` 和文件目录内各文件的 SHA-256。
停掉后端并备份当前数据。将快照数据库复制到 `PBS_DB_PATH`，将快照的 `.db.files/`
复制到与目标数据库同名并加 `.files` 后缀的目录。例如目标是 `/data/bookshelf.db`，文件目录为
`/data/bookshelf.db.files/`。从空目录恢复或先移走目标数据库原有的 WAL、SHM 和文件目录，
若清单包含 `provider_key`，将对应密钥文件一并恢复为 `${PBS_DB_PATH}.providers.key`，权限设为 `0600`。后台录入的凭据需要该密钥才能解密。仍来自部署环境的凭据继续在恢复环境配置。启动服务后，用普通读者账户打开一本导入书并核对保存位置。

独立音频不随上述脚本复制。更新前另存 `PBS_AUDIO_DIRECTORY` 或默认 `<db>.audio`，对照快照的 `shared_audio_objects` 核对对象名称、大小与 SHA-256。恢复时先在隔离副本核验媒体引用，缺失时保持后台生成关闭，确认缺失清单后再处理，避免自动补货产生费用。

### 日志与失败处理

- 服务端错误只向客户端返回泛化信息，避免泄漏供应商诊断；详细原因进
  `console.error`，部署者自行收集日志。
- 客户端对幂等 GET 做有界退避重试（429/5xx/网络错误），
  **`/api/tts/speak` 永不自动重试**，避免重复消耗供应商额度。
- Media Session 提供锁屏/通知栏的播放/暂停/停止控制；不使用书籍封面 URL。

## 5a. 自托管示例

设置 `PBS_VM_HOST` 为 SSH 主机，设置 `PBS_SITE_HOST` 为站点域名，`PBS_CERT_NAME` 默认为同一域名。在服务器准备证书和 `/srv/private-bookshelf/.env`，配置管理员密码、`PBS_CORS_ORIGINS` 与 `PBS_SOURCE_URL`。发布脚本保留现有 `.env`，不会随 Git 分支自动更新源码链接。发布前将 `PBS_SOURCE_URL` 指向本次构建对应的可访问源码。修改该值后需重新创建 API 容器，仅发布网页不会加载新值。发布后核对 `GET /api/capabilities` 返回的 `source_url`。

更新流程（遵循「先改本地源再部署」）：

```bash
# 前端有改动时先在本机重新构建
(cd client && corepack pnpm build)
# 只有静态前端变化时，先同步资源再更新入口，保留正在播放的连接
bash deploy/private-bookshelf/deploy.sh --web-only
# 服务端、Web 服务脚本或部署配置有变化时，改用完整部署
bash deploy/private-bookshelf/deploy.sh
```

`deploy.sh` **不会覆盖或备份 VM 上的 `.env`**（可能含供应商凭据）；
首次部署时若 `.env` 不存在，才从 `.env.example` 复制一份占位模板。
切换或更新真实语音：更新 VM 上 gitignored 的托管 TTS 目录和凭据文件，然后执行完整部署，让 API 重新加载账号目录。

## 5b. 本地容器与 TLS 反向代理

仓库提供**仅用于本地/自托管构建**的文件，不含任何凭据，也不执行部署：

- `Dockerfile.server`：Node 24 alpine，根据锁文件安装依赖并运行 `src/main.ts`；
  数据卷 `/data` 存 SQLite。
- `client/Dockerfile.static`：两阶段构建，第一阶段用 pnpm 11.1.1 生成
  静态导出，第二阶段用仓库自带的 `scripts/serve-reader.mjs` 提供服务
  （Web 路径不需要 Rust）。
- `docker-compose.yml`：`api` + `web` 两个服务，`PBS_ADMIN_PASSWORD`
  用 `:?` 强制从部署环境提供，拒绝以 PoC 默认口令启动；
  API 只 `expose` 不 `publish`，由反向代理转发。
- `deploy/nginx.example.conf`：TLS 终止 + `/readest/` 与 `/api/` 分离代理
  示例；不记录请求体（可能含书籍正文或凭据）。
- `.dockerignore`：排除 `.env`、`node_modules`、构建产物、数据库、
  书/封面/音频/模型权重，避免把它们打进构建上下文。

```bash
PBS_ADMIN_PASSWORD='一个真实口令' \
PBS_CORS_ORIGINS='https://books.example.org' \
PBS_SOURCE_URL='https://example.org/your-fork' \
docker compose config          # 先验证配置
docker compose up --build      # 需本机 Docker daemon 运行
```

镜像构建需要可用的 Docker daemon。CI 不构建镜像，也不部署。`.github/workflows/ci.yml` 的浏览器作业在隔离的本地 API 和静态服务上运行 Playwright，使用 Chromium 验证阅读器与后台，并使用 WebKit 验证连续播放。

## 6. 明确不在本阶段

- 离线缓存、物理删除 upstream 外部入口、完整 upstream 播放链迁移、
  Tauri 多平台打包：均为**已关闭的正式决策**，理由与重新打开条件见
  [`docs/decisions.md`](decisions.md)。
- 后台播放验收通过当前 Reader 播放链的 metadata、playback state 和控制处理。
- CI 四个 job（`server` / `client` / `e2e` / `hygiene`）只做本地校验，
  不部署、不接触线上服务。
- 仍需人工提供：真实 TTS 凭据、专用联系邮箱（可选）、律师复核、
  真实部署与 Docker daemon 上的镜像构建。逐项见
  [`docs/RELEASE_CHECKLIST.md`](RELEASE_CHECKLIST.md)。

以上是工程说明，不是法律意见；公开发布前建议由律师复核
`README.md` / `NOTICE.md` / 默认配置。
