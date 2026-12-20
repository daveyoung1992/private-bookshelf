# 逐页操作与覆盖核对

点击页名进入原型。图为 Chrome 中的手机与桌面布局。

|页|实际入口|操作评审|覆盖与限制|图|
|---|---|---|---|---|
|[1 书库](index.html#0)|首页|书名进章节列表，右侧更多直接处理低频操作。|书名、作者、分类、上下架、导入、分组；不设书级中转页。|[手机](screens/m1.png) · [桌面](screens/d1.png)|
|[2 章节列表](index.html#0/0)|书库 → 雾港来信|上次听到的位置优先，未选择时桌面不展示可操作旧章节。|2168 章，可按标题、章号、状态查找。人物与配音只从章节列表进入。|[手机](screens/m2.png) · [桌面](screens/d2.png)|
|[3 已有录音](index.html#0/0/150/1)|章节列表 → 第147章|播放和重录优先，删除单独确认。|播放、定位、暂停、后退、详情、重录和删除。进度仅模拟。|[手机](screens/m3.png) · [桌面](screens/d3.png)|
|[4 录音详情](index.html#0/0/150/1/detail)|音频 → 录音详情|低频信息独立查看，不编辑绑定。|实际音色、大小、时长、生成日期和片段；旧录音不随换声改变。|[手机](screens/m4.png) · [桌面](screens/d4.png)|
|[5 重录范围](index.html#0/0/150/1/audio)|音频 → 重新生成音频|默认本章，连续范围用快捷章数或搜索。|本章、连续、全书。未分析时先补齐分析。|[手机](screens/m5.png) · [桌面](screens/d5.png)|
|[6 选择连续章节](index.html#0/0/150/1/range)|重录范围 → 连续章节|首尾显示原书标题，按章数选择包含起始章。|含跨章缺口提示，无法静默跳过未分析章节。|[手机](screens/m6.png) · [桌面](screens/d6.png)|
|[7 查找起始章](index.html#0/0/150/1/pickStart)|连续章节 → 起始章节|按章号、标题定位。|调整起点越过终点时同步向后移动终点。|[手机](screens/m7.png) · [桌面](screens/d7.png)|
|[8 查找截止章](index.html#0/0/150/1/pickEnd)|连续章节 → 结束章节|整屏查找，避免滚动数千项。|搜索标题或章号，手机滚动续载，桌面分页。早于起点不可选。|[手机](screens/m8.png) · [桌面](screens/d8.png)|
|[9 确认重录](index.html#0/0/150/1/confirmAudio)|重录范围 → 下一步|最后核对书名、章名、数量和费用。|重录已有音频，沿用最新分析；范围可返回修改。|[手机](screens/m9.png) · [桌面](screens/d9.png)|
|[10 更新变化的录音](index.html#0/0/150/1/sync)|音频 → 分析更新提示 → 更新音频|直接复用刚完成的分析。|只重录变化片段，费用确认；独立模拟该提示。|[手机](screens/m10.png) · [桌面](screens/d10.png)|
|[11 删除录音](index.html#0/0/150/1/delete)|音频 → 删除本章音频|危险操作独立，明确仅删除本章录音。|只删录音，播放或处理中受保护。|[手机](screens/m11.png) · [桌面](screens/d11.png)|
|[12 尚无录音](index.html#0/0/152/1)|章节列表 → 第149章|有分析即可直接生成。|保留分析，和未分析状态分开。|[手机](screens/m12.png) · [桌面](screens/d12.png)|
|[13 待分析](index.html#0/0/155/1)|章节列表 → 第152章|说明为什么不能录音，直接去分析。|允许先分析，初次分析需正式服务接入。|[手机](screens/m13.png) · [桌面](screens/d13.png)|
|[14 人物对白与语气](index.html#0/0/150/2)|选章 → 分析|逐条展示说话人、原文和语气。|重新分析、断句和纠音。切换角色查看本章人物。|[手机](screens/m14.png) · [桌面](screens/d14.png)|
|[15 分析范围](index.html#0/0/150/2/analysis)|分析 → 重新分析|与重录共用选章，默认只做分析。|可勾选更新变化录音，说明额外合成消耗。|[手机](screens/m15.png) · [桌面](screens/d15.png)|
|[16 核对分析](index.html#0/0/150/2/confirmAnalysis)|分析范围 → 下一步|明确操作是否涉及音频。|确认后转任务；成功自动更新，无额外人工步骤。|[手机](screens/m16.png) · [桌面](screens/d16.png)|
|[17 断句与纠音](index.html#0/0/150/2/pronounce)|分析 → 断句与纠音|按原文选位置，读音和停顿一起调整。|支持本处、全书同词、恢复默认，示例为固定词。|[手机](screens/m17.png) · [桌面](screens/d17.png)|
|[18 添加书籍](index.html#library/add)|书库 → 添加书籍|选文件或直接用示例|单本 TXT 本地读取，EPUB 模拟解析|[手机](screens/m18.png) · [桌面](screens/d18.png)|
|[19 批量导入](index.html#library/add/batch)|添加书籍 → 批量导入|默认全选，可移除或重试失败项|多文件演示仅使用文件名与样例正文，单本 TXT 支持本地读取|[手机](screens/m19.png) · [桌面](screens/d19.png)|
|[20 手动录入](index.html#library/add/manual)|添加书籍 → 手动录入|粘贴多章正文|按章标题拆分，可整篇录入|[手机](screens/m20.png) · [桌面](screens/d20.png)|
|[21 入库预览](index.html#library/add/preview)|添加书籍 → 示例|核对章节后直接入库|改标题、起始章、清理、资料和上架状态|[手机](screens/m21.png) · [桌面](screens/d21.png)|
|[22 单书操作](index.html#library/more/0)|书库 → ⋯|直接选择动作|上下架、下载 TXT 示例、查看授权来源|[手机](screens/m22.png) · [桌面](screens/d22.png)|
|[23 编辑资料](index.html#library/edit/0)|⋯ → 编辑资料|封面与资料一次保存|本地图片预览、分类、适龄和简介|[手机](screens/m23.png) · [桌面](screens/d23.png)|
|[24 更新正文](index.html#library/update/0)|⋯ → 更新正文|文件与粘贴共用入口|整书替换，保留原资料|[手机](screens/m24.png) · [桌面](screens/d24.png)|
|[25 核对新正文](index.html#library/update/0/preview)|更新正文 → 预览|对照章数后确认|清理与替换，模拟重新分析|[手机](screens/m25.png) · [桌面](screens/d25.png)|
|[26 永久删除](index.html#library/delete/0)|⋯ → 永久删除|核对书名防误删|移除书目、分组关联和任务|[手机](screens/m26.png) · [桌面](screens/d26.png)|
|[27 分类与分组](index.html#library/groups)|书库 → 分类与分组|分开浏览和授权|查看书量与授权人数|[手机](screens/m27.png) · [桌面](screens/d27.png)|
|[28 新增分类](index.html#library/category/new)|分类与分组 → 新增分类|填写名称|校验重名|[手机](screens/m28.png) · [桌面](screens/d28.png)|
|[29 编辑分类](index.html#library/category/0)|分类与分组 → 分类名|直接改名或移除|同步书目，移除后归入未分类|[手机](screens/m29.png) · [桌面](screens/d29.png)|
|[30 新增分组](index.html#library/group/new)|分类与分组 → 新增分组|同页选书和成员|可多选，使用示例成员|[手机](screens/m30.png) · [桌面](screens/d30.png)|
|[31 编辑分组](index.html#library/group/0)|分类与分组 → 分组名|勾选后统一保存|模拟分组授权，不计算成员其他权限|[手机](screens/m31.png) · [桌面](screens/d31.png)|
|[32 音色库](index.html#voices)|底栏 → 音色库|列表直接试听|标签搜索、模拟播放、供应商入口|[手机](screens/m32.png) · [桌面](screens/d32.png)|
|[33 添加音色](index.html#voices/new)|音色库 → 添加音色|账号、名称和标签同页填写|使用示例账号，不连接供应商|[手机](screens/m33.png) · [桌面](screens/d33.png)|
|[34 音色设置](index.html#voices/edit/1)|小禾 → 音色设置|低频启停放在详情内|展示停用影响范围|[手机](screens/m34.png) · [桌面](screens/d34.png)|
|[35 音色标签](index.html#voices/tags/1)|音色库 → 小禾|集中编辑|全局影响搜索和匹配|[手机](screens/m35.png) · [桌面](screens/d35.png)|
|[36 音色组](index.html#voices/groups)|音色库 → 音色组|顺序一览|查看首选与替补|[手机](screens/m36.png) · [桌面](screens/d36.png)|
|[37 新建音色组](index.html#voices/group/new)|音色组 → 新建|按选取顺序加入|至少两个音色|[手机](screens/m37.png) · [桌面](screens/d37.png)|
|[38 编辑音色组](index.html#voices/group/0)|音色组 → 沉稳叙述|置顶改首选|增删成员、解散组|[手机](screens/m38.png) · [桌面](screens/d38.png)|
|[39 人物与配音](index.html#cast/0)|雾港来信 → 人物与配音|直接换声|全书统一绑定|[手机](screens/m39.png) · [桌面](screens/d39.png)|
|[40 旁白](index.html#cast/0/role/0)|人物与配音 → 旁白|试听与重录|旁白独立，不合并|[手机](screens/m40.png) · [桌面](screens/d40.png)|
|[41 人物详情](index.html#cast/0/role/1)|人物与配音 → 林秋|按角色集中处理|换声、重录、别名|[手机](screens/m41.png) · [桌面](screens/d41.png)|
|[42 自动匹配](index.html#cast/0/auto)|人物与配音 → 自动匹配|对照后确认|标签评分与同组替补|[手机](screens/m42.png) · [桌面](screens/d42.png)|
|[43 换声试听](index.html#cast/0/pick/1)|林秋 → 换声|选择后确认如何处理已有录音|仅后续、本章或全部已有录音|[手机](screens/m43.png) · [桌面](screens/d43.png)|
|[44 角色录音](index.html#cast/0/record/1)|林秋 → 更多操作 → 用相同音色重录|换声后直接显示更新入口，同音色重录另需确认|全部仅处理该角色已有录音，跳过空缺和已删除章节|[手机](screens/m44.png) · [桌面](screens/d44.png)|
|[45 按组换声](index.html#cast/0/pickgroup/1)|换声试听 → 绑定音色组|直接预览首位成员|配音适用于全书，已有录音按选择处理|[手机](screens/m45.png) · [桌面](screens/d45.png)|
|[46 人物标签](index.html#cast/0/traits/1)|人物详情 → 人物标签|常用项点选，少量新词直接输入|保存仅影响本书匹配，模拟词表|[手机](screens/m46.png) · [桌面](screens/d46.png)|
|[47 别名与合并](index.html#cast/2/aliases/2)|温远 → 别名与合并|列表显示摘要，支持搜索、移除与批量添加|半角逗号或换行分隔，保留姓名空格，示例含 100 个别名|[手机](screens/m47.png) · [桌面](screens/d47.png)|
|[48 角色合并](index.html#cast/2/aliases/2/merge)|温远 → 别名与合并 → 角色合并|无需滚过别名列表，按姓名或别名查找|选择保留角色并核对音色；未保存的别名会阻止合并|[手机](screens/m48.png) · [桌面](screens/d48.png)|
|[49 任务中心](index.html#tasks)|底栏 → 任务|一处筛选所有任务，异常随列表显示|按书、状态和类型筛选|[手机](screens/m49.png) · [桌面](screens/d49.png)|
|[50 语音任务需处理](index.html#tasks/detail/1)|任务 → 重新生成音频|显示具体原因，直接重试|进度、失败恢复、取消及源章节|[手机](screens/m50.png) · [桌面](screens/d50.png)|
|[51 分析任务进行中](index.html#tasks/detail/2)|任务 → 分析章节|暂停在详情首要位置|暂停、恢复和取消|[手机](screens/m51.png) · [桌面](screens/d51.png)|
|[52 导入任务已完成](index.html#tasks/detail/3)|任务 → 导入书籍|完成结果可直接定位|查看导入书籍|[手机](screens/m52.png) · [桌面](screens/d52.png)|
|[53 取消任务确认](index.html#tasks/cancel/1)|任务详情 → 取消任务|确认后停止处理|保留完成结果，可重新提交|[手机](screens/m53.png) · [桌面](screens/d53.png)|
|[54 自动准备与库存](index.html#tasks/stock)|任务 → 自动准备|按书查看目标和库存|连续可播量、暂停恢复、定向补齐|[手机](screens/m54.png) · [桌面](screens/d54.png)|
|[55 全书分析](index.html#tasks/analysis/0)|任务 → 全书分析|选书后确认范围和用量|全书分析独立发起|[手机](screens/m55.png) · [桌面](screens/d55.png)|
|[56 范围定向补齐](index.html#tasks/fill/0)|自动准备 → 范围补齐|默认近期章节，明确显示缺口|按章节范围仅补缺失录音|[手机](screens/m56.png) · [桌面](screens/d56.png)|
|[57 设置](index.html#settings)|底栏|三组入口|服务页由独立模块提供|[手机](screens/m57.png) · [桌面](screens/d57.png)|
|[58 成员与权限](index.html#settings/members)|设置|权限与账号分开|添加、编辑、停启|[手机](screens/m58.png) · [桌面](screens/d58.png)|
|[59 添加成员](index.html#settings/members/edit/new)|成员 / 添加|同屏表单与试算|模拟口令与授权|[手机](screens/m59.png) · [桌面](screens/d59.png)|
|[60 编辑成员](index.html#settings/members/edit/1)|成员 / 权限|即时预览|直接与分组授权、年龄|[手机](screens/m60.png) · [桌面](screens/d60.png)|
|[61 账号安全](index.html#settings/members/account/0)|成员 / 账号|两项操作|重置口令与停用撤销会话|[手机](screens/m61.png) · [桌面](screens/d61.png)|
|[62 权限试算](index.html#settings/members/trial/1)|成员 / 权限试算|逐书给出原因|上架、范围与年龄交集|[手机](screens/m62.png) · [桌面](screens/d62.png)|
|[63 清理规则](index.html#settings/rules)|设置|直接启停|维护与文件导出|[手机](screens/m63.png) · [桌面](screens/d63.png)|
|[64 编辑规则](index.html#settings/rules/edit/0)|规则 / 规则名称|单条编辑|文字替换与删除|[手机](screens/m64.png) · [桌面](screens/d64.png)|
|[65 添加规则](index.html#settings/rules/edit/new)|规则 / 添加|单条表单|正文或标题|[手机](screens/m65.png) · [桌面](screens/d65.png)|
|[66 规则试算](index.html#settings/rules/test)|规则 / 试算|输入后查看结果|顺序替换|[手机](screens/m66.png) · [桌面](screens/d66.png)|
|[67 导入规则](index.html#settings/rules/import)|规则 / 导入|校验后确认|JSON 追加，文字规则|[手机](screens/m67.png) · [桌面](screens/d67.png)|
|[68 存储空间](index.html#settings/storage)|设置|空间总量与可回收量|样例章节音频|[手机](screens/m68.png) · [桌面](screens/d68.png)|
|[69 章节保护](index.html#settings/storage/protect)|存储 / 章节保护|只读查看自动保护范围及原因|播放、回退、预取、传输|[手机](screens/m69.png) · [桌面](screens/d69.png)|
|[70 回收预览](index.html#settings/storage/reclaim)|存储 / 预览回收|勾选并核对后确认|排除系统自动保护的章节|[手机](screens/m70.png) · [桌面](screens/d70.png)|
|[71 空间水位](index.html#settings/storage/policy)|存储 / 水位|单项设置|触发水位模拟|[手机](screens/m71.png) · [桌面](screens/d71.png)|
|[72 运行记录](index.html#settings/logs)|设置|概览直达详情|模拟体验指标|[手机](screens/m72.png) · [桌面](screens/d72.png)|
|[73 实时播放](index.html#settings/logs/live)|运行记录 / 实时播放|刷新快照与下钻|缓冲、库存、会话保护|[手机](screens/m73.png) · [桌面](screens/d73.png)|
|[74 收听记录](index.html#settings/logs/sessions)|运行记录 / 收听记录|读者书名筛选|会话列表|[手机](screens/m74.png) · [桌面](screens/d74.png)|
|[75 收听详情](index.html#settings/logs/session/0)|收听记录 / 林秋|时间线|卡顿关联|[手机](screens/m75.png) · [桌面](screens/d75.png)|
|[76 正常收听详情](index.html#settings/logs/session/1)|收听记录 / 小满|时间线|无异常会话|[手机](screens/m76.png) · [桌面](screens/d76.png)|
|[77 卡顿诊断](index.html#settings/logs/incident)|运行记录 / 卡顿诊断|证据与耗时|已阅与关联会话|[手机](screens/m77.png) · [桌面](screens/d77.png)|
|[78 操作审计](index.html#settings/logs/audit)|运行记录 / 操作审计|搜索及导出|本模块操作元数据|[手机](screens/m78.png) · [桌面](screens/d78.png)|
|[79 分析服务](index.html#settings/ai)|设置|当前模型与账号分开|新增、启停、访问配置|[手机](screens/m79.png) · [桌面](screens/d79.png)|
|[80 新增分析账号](index.html#settings/ai/add)|分析服务 → 新增|单表单|虚构地址，保存后授权|[手机](screens/m80.png) · [桌面](screens/d80.png)|
|[81 分析账号](index.html#settings/ai/account/ai-1)|分析服务 → 账号|状态与测试置顶|连接、列表、配置与用量|[手机](screens/m81.png) · [桌面](screens/d81.png)|
|[82 编辑分析账号](index.html#settings/ai/account/ai-1/edit)|分析账号 → 配置|单表单|名称、连接目标、本地推理|[手机](screens/m82.png) · [桌面](screens/d82.png)|
|[83 分析账号授权](index.html#settings/ai/account/ai-1/auth)|分析账号 → 授权|固定示例凭据|授权、替换、撤除|[手机](screens/m83.png) · [桌面](screens/d83.png)|
|[84 供应商模型列表](index.html#settings/ai/account/ai-1/catalog)|分析账号 → 模型列表|搜索与逐项添加|刷新列表、配置分析模型|[手机](screens/m84.png) · [桌面](screens/d84.png)|
|[85 分析模型顺序](index.html#settings/ai/models)|分析服务 → 模型顺序|即时调整，明确当前模型|跨账号排序、启停和移除|[手机](screens/m85.png) · [桌面](screens/d85.png)|
|[86 合成供应商](index.html#settings/tts)|设置|音色库入口独立|账号列表与新增|[手机](screens/m86.png) · [桌面](screens/d86.png)|
|[87 新增合成账号](index.html#settings/tts/add)|合成供应商 → 新增|配置集中|示例供应商、并发、计费、保存许可|[手机](screens/m87.png) · [桌面](screens/d87.png)|
|[88 合成账号](index.html#settings/tts/account/tts-1)|合成供应商 → 账号|高频状态与测试置顶|设置、授权、音色列表、标签、用量|[手机](screens/m88.png) · [桌面](screens/d88.png)|
|[89 编辑合成账号](index.html#settings/tts/account/tts-1/edit)|合成账号 → 配置|单表单|并发、预留、计费与保存许可|[手机](screens/m89.png) · [桌面](screens/d89.png)|
|[90 合成账号授权](index.html#settings/tts/account/tts-1/auth)|合成账号 → 授权|示例授权选择|替换与撤除示例凭据|[手机](screens/m90.png) · [桌面](screens/d90.png)|
|[91 账号通用标签](index.html#settings/tts/account/tts-1/tags)|合成账号 → 标签|勾选即时更新|账号级继承标签|[手机](screens/m91.png) · [桌面](screens/d91.png)|
|[92 用量与额度](index.html#settings/usage)|设置|账号与调用入口|分析、合成共用布局|[手机](screens/m92.png) · [桌面](screens/d92.png)|
|[93 分析用量](index.html#settings/usage/account/ai-1)|用量 → 分析账号|供应商窗口与本站账期独立呈现|多窗口、余额、刷新与接口|[手机](screens/m93.png) · [桌面](screens/d93.png)|
|[94 分析额度接口](index.html#settings/usage/account/ai-1/config)|分析用量 → 配置|固定示例连接|网关、JSON 读数与示例只读授权|[手机](screens/m94.png) · [桌面](screens/d94.png)|
|[95 合成用量](index.html#settings/usage/account/tts-1)|用量 → 合成账号|按账期查看|额度、预留与实际调用|[手机](screens/m95.png) · [桌面](screens/d95.png)|
|[96 合成额度接口](index.html#settings/usage/account/tts-1/config)|合成用量 → 配置|固定示例资源|Azure Monitor、字符上限及读取授权|[手机](screens/m96.png) · [桌面](screens/d96.png)|
|[97 调用明细](index.html#settings/usage/calls)|用量 → 调用明细|过滤后逐条下钻|账期、账号、书籍、来源、状态|[手机](screens/m97.png) · [桌面](screens/d97.png)|
|[98 账号调用明细](index.html#settings/usage/calls/tts-1)|合成用量 → 调用明细|预选账号|复用调用筛选|[手机](screens/m98.png) · [桌面](screens/d98.png)|
|[99 分析调用详情](index.html#settings/usage/call/a101)|调用明细 → 分析请求|键值明细|模型、输入输出 Token|[手机](screens/m99.png) · [桌面](screens/d99.png)|
|[100 合成调用详情](index.html#settings/usage/call/t103)|调用明细 → 未知结果请求|状态与计费提示|实际音色、音色组、字符与来源|[手机](screens/m100.png) · [桌面](screens/d100.png)|
|[101 本章角色](index.html#0/0/150/3)|选择章节 → 角色|每人只出现一次，原位试听、换声或点开人物|共用全书配音设置，本章重录只作用于打开的章节|[手机](screens/m101.png) · [桌面](screens/d101.png)|
