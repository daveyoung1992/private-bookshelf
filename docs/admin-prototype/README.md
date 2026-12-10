# 私有书架管理后台 · 高保真原型

按最新界面简化方案更新的[可交互原型和截图](../admin-prototype-v2/README.md)另有一套。

[打开可点击原型](index.html) · [桌面概览](screens/01-home.png) · [窄屏导入](screens/17-mobile.png) · [窄屏音色组](screens/38-mobile-voice-group.png)

新版依据[后端功能清单](../backend-feature-list.md)和[后端设计](../backend-redesign.md)，包含 40 张截图。原型使用虚构书籍和账号。切换权限、音色可见性、音色组和分析配置可观察到示例状态变化；上传预览、试听、发布和后台任务使用示例数据。刷新会重置示例状态。

## 从哪里开始看

| 任务 | 推荐浏览顺序 | 页面行为 |
| --- | --- | --- |
| 从文件准备一本书 | [选择文件](screens/03-upload.png) → [核对拆章](screens/04-preview.png) → [删改对照](screens/23-cleanup.png) → [发布与权限](screens/05-publish.png) → [完成](screens/06-done.png) | 拆章负责目录与正文起点；单书清理负责规则和删改对照。原件保留。发布前查看哪些成员能通过访问范围及年龄条件 |
| 编辑单书清理 | [清理配置](screens/23-cleanup.png) → [规则列表与顺序](screens/24-cleanup-rule.png) → [新增规则](screens/40-cleanup-rule-editor.png) | 可新增、编辑、删除和启停多条规则，通过上移、下移调整执行顺序，查看每条的输出和最终结果。内置三条「保留『好的。』」顺序示例 |
| 维护已有书库 | [书库](screens/02-books.png) → [书籍资料](screens/07-book.png) → [正文版本](screens/25-versions.png) → [可读范围](screens/08-access.png) | 管理封面、分类、标签与适龄。正文发布有独立确认，提示对分角色听书的影响。可从书反查看授权结果 |
| 设置分类和家庭授权 | [分类与分组](screens/21-collections.png) → [分组详情](screens/22-collection.png) → [成员列表](screens/10-users.png) → [新增成员](screens/11-new-member.png)或[成员详情](screens/12-member.png) | 分类用于浏览，分组用于授权。成员页组合直接授权、分组与年龄限制，预览每本书通过或被排除的原因 |
| 配置 AI 并审核人物 | [AI 供应商](screens/26-ai-providers.png) → [AI 账号与模型](screens/27-ai-provider.png) → [用量与账期](screens/39-ai-usage.png) → [人物分析设置](screens/28-analysis-settings.png) → [人物与证据](screens/29-characters.png) | 管理账号与具体模型，配置本书的外发许可。查看任务所用模型，修正角色、别名、属性和对白，核对配音后联合发布 |
| 配置 TTS 账号与音色组 | [TTS 供应商](screens/13-speech.png) → [账号音色目录](screens/30-provider.png) → [统一音色与组列表](screens/31-voice-groups.png) → [组详情](screens/32-voice-group.png) | 账号内逐音色设独立可见、仅组内使用或关闭。管理员可新建音色组、添加及排序候选，分组路由采用 Gateway 策略。统一列表展示公开独立音色和公开组 |
| 给一本书配置朗读 | [管理员角色配音](screens/33-cast.png) → [读者分角色](screens/36-listen-demo.png)或[读者单音色](screens/37-listen-solo.png) | 后台配置角色绑定和实时换声偏好。分角色用全书共享配音表，单音色由读者选声、从当前句实时播放 |
| 生成和回收音频 | [音频任务](screens/34-audio-jobs.png) → [音频存储](screens/35-storage.png) → [合成与用量](screens/14-usage.png) | 按正文、分析和配音版本生成部分章节或全书。回收前查看冷书、已听完旧章、暂停保护、读写租约和仍保有其他引用的对象。用量归实际供应商 |
| 处理异常和追查操作 | [跨书分析任务](screens/15-jobs.png) · [分析失败](screens/20-retry-analysis.png) · [操作记录](screens/16-audit.png) | 任务的主操作直接进入人物结果与证据，失败详情和重试仍提供。操作记录按时间、操作者、动作和结果查找 |

其他操作包括[手动录入](screens/09-manual.png)、[下架确认](screens/18-unpublish.png)和[重置密码确认](screens/19-reset-password.png)。权限变更从成员或分组发起，书籍页负责解释访问结果。

## 界面与交互

- 延续纸色内容区、深绿侧栏和一致的表单控件。列表用于找对象，详情页承载修改、影响说明与确认。状态用文字和颜色同时区分。
- 窄屏将配置和预览按阅读顺序堆叠。供应商用量和音频库存等宽表格可在表格区域横向滚动。
- AI 与 TTS 的用量页共用 Gateway 的套餐窗口、余额和按量付费展示。窗口和重置时间按供应商读数显示；配置页保留启停和并发等操作。组详情可选 Gateway 的分组路由并设置权重或手动成员。
- 浏览器已复点导入及上架、三条规则新增与排序、AI/TTS 用量切换、按权重与手动选成员、人物结果和书籍标签页。书库及后续页面在同一 HTML 内切换。

## 实施参照

现有产品已经有 TXT 导入、管理员页面、成员与书单基础能力、现行 Qwen 与 Azure 合成，以及用量和操作记录接口。新版原型还覆盖计划中的 EPUB 与封面、可逆下架、组合授权、AI 模型管理、跨供应商音色组、共享预生成与空间回收。下架的保留行为应先完成服务端改造，再接原型里的下架操作。 [当前后台](../../client/apps/readest-app/src/pages/admin.moke.tsx) · [现有接口](../../server/src/http.ts) · [实施顺序](../backend-redesign.md#7-实现切分与验收)
