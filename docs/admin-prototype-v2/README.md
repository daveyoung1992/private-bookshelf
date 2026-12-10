# 私有书架 · 管理后台交互原型

[在浏览器打开在线原型](https://read.example.org/readest/admin-prototype-v2.html) · [直接进入角色配音](https://read.example.org/readest/admin-prototype-v2.html#cast) · [本地独立 HTML](index.html) · [整改实施方案](../admin-ui-remediation.md)

原型可独立在浏览器打开，使用虚构书籍、账号和用量记录。选择、保存、排队和回收在当前浏览器会话内演示，刷新后回到样例初始状态。角色试听会尝试使用设备自带的中文语音，页面会显示设备是否提供该能力。

## 建议体验的流程

1. **给角色选声。** 打开《雾港来信》的「角色配音」，点林舟的音色，下拉会显示当前和最近使用的声音。搜索「长河」，点这条结果右侧的播放图标即可试听。再选中「长河」并点行内保存，保存之后才显示该角色的重生成图标。
2. **更新旧录音。** 点击林舟行内的循环图标，选择章节并确认。反馈里的「查看任务」会打开新建的那条任务。需要重做一段章节的全部声音时，从「章节音频」的「重新生成」进入同一个确认框。点「全部章节」可以用当前书的总章数填满起止范围，确认后才入队。
3. **导入并授权。** 从概览点「导入书籍」，选择 TXT 或 EPUB 的内置示例，阅读预览，按需打开清理。入库前可展开分组和直接授权，用「预览读者权限」核对年龄和书单条件。
4. **切换模型或处理异常。** 在「人物分析设置」搜索「白桥」并保存。在任务中心选择失败任务查看详情。TTS 用量的「待对账」和音频存储的「预览回收」都能看到确认与结果。

## 桌面截图

| 流程 | 页面和状态 |
| --- | --- |
| **总览与书库** | [概览](screens/home.png) · [书库](screens/books.png) · [书籍资料](screens/book.png) · [正文版本](screens/versions.png) · [重新清理](screens/cleanup.png) · [清理规则组](screens/profiles.png) |
| **导入与上架** | [选择文件](screens/upload.png) · [检查目录与原文](screens/import-preview.png) · [试跑清理](screens/import-cleanup.png) · [权限试算](screens/import-access-preview.png) · [入库结果](screens/import-result.png) |
| **分类与成员** | [分类与分组](screens/collections.png) · [分组详情](screens/group.png) · [成员列表](screens/members.png) · [成员详情](screens/member.png) · [访问结果](screens/access.png) |
| **分析与任务** | [AI 供应商](screens/ai-providers.png) · [AI 账号详情](screens/ai-provider.png) · [人物分析设置](screens/analysis-settings.png) · [任务中心](screens/tasks.png) · [任务详情](screens/task.png) · [分析任务](screens/analysis-jobs.png) · [人物结果](screens/characters.png) |
| **AI 用量** | [本站调用](screens/ai-usage.png) · [供应商额度、窗口与余额](screens/ai-usage-quota.png) |
| **角色配音** | [默认布局](screens/cast.png) · [最近使用](screens/cast-recent-voices.png) · [搜索试听候选](screens/cast-voice-search.png) · [试听对话框](screens/cast-audition.png) · [逐行保存](screens/cast-row-save.png) · [指定角色重生成](screens/cast-regeneration.png) |
| **章节音频与预生成** | [章节音频](screens/chapter-audio.png) · [按章重生成](screens/chapter-regeneration.png) · [预生成队列](screens/audio-jobs.png) |
| **TTS 与运营** | [供应商列表](screens/tts-providers.png) · [TTS 账号详情](screens/tts-provider.png) · [音色与分组](screens/voices.png) · [组内路由](screens/voice-group.png) · [按书用量](screens/usage.png) · [结清确认](screens/usage-settlement.png) · [存储与回收](screens/storage.png) · [回收确认](screens/storage-confirm.png) · [操作记录](screens/audit.png) |
| **读者端** | [书架](screens/reader-home.png) · [书籍详情](screens/reader-detail.png) · [阅读与播放器](screens/reader-player.png) |

## 390 像素宽的截图

[角色配音](screens/mobile-cast.png) · [角色试听](screens/mobile-cast-audition.png) · [章节音频](screens/mobile-chapter-audio.png) · [导入](screens/mobile-upload.png) · [人物分析设置](screens/mobile-analysis-settings.png) · [读者播放器](screens/mobile-reader-player.png)

## 重建和验证

标准音色／模型下拉和对话框复用项目已有的 Headless UI 组件。装好 `client` 的依赖后，从仓库根目录运行下列命令可重建独立 HTML、复点关键路径并更新截图。

```sh
node docs/admin-prototype-v2/build.mjs
node docs/admin-prototype-v2/capture.mjs
```
