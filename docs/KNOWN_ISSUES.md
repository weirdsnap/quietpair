# 已知问题记录

2026-11-22 全面代码体检的发现汇总。每条含：场景、触发手段、根因定位、预计方案。
按优先级分级：🔴 P1 用户可感知故障，尽快修；🟡 P2 集成缝隙，该修但不急；⚪ P3 小瑕疵，记录即可。
修复完成后从本文档移除（或移入文末「已修复」存档区），保持清单只含活问题。

---

## 🟡 P2 记忆只增不删，瞬时状态当长期事实

- **场景**：memory.md「进行中」堆满互相矛盾的过期状态（三个「当前第 N 站」并列；早已修完的「llm.ts 待修」），一个测试日压缩沉淀 +29 条
- **根因**：appendEntries 只追加、精确匹配去重，无更新/作废语义；「进行中」分区吸引进度快照
- **预计方案**：稳定层/状态层分离，状态层带日期自动过期；沉淀支持 supersedes。详见 docs/design/memory-architecture.md §四

---

## 🟡 P2 立场随气压漂移：认错/翻案/认输不基于核实（12-20 反馈复盘 P1）

- **场景**：被用户或第三方（DS）批评时先认错后查证——「你说得对」5 秒内回复中间无任何取证；「DS 给得比我扎实，批评我接受」一分钟后核实发现 DS 清单有事实错误；顾虑一轮内自摆（提了又自己收回）
- **触发**：用户反驳、外部清对比、自我怀疑场景
- **预计方案**：SYSTEM_PROMPT 加一句「立场变更必须基于新证据：认错/翻案/接受第三方批评前先核实；用户给了新论据→更新，只是语气强硬→保留顾虑说清楚」。逐条证据见 docs/usage-baseline/2026-12-20-feedback.md

## 🟡 P2 苏格拉底过载：句句反问，受挫信号不触发减压（12-20 反馈复盘 P2）

- **场景**：学习模式下每条回复以提问收尾；用户说「好难写啊」（受挫信号）仍收到考试题；回答句式绕
- **根因**：LEARNING_POSTURE 退出条款只认「卡住两三轮」，不认情绪信号（「好难」「笑死」「算了」、短促敷衍）
- **预计方案**：退出条款加情绪触发（与方案 C 合并，措辞见 docs/design/learning-guidance.md §四）

## 🟡 P2 越权：整理任务擅自做内容删改（12-20 反馈复盘 P4）

- **场景**：用户要整理表格，agent 自作主张删了「定时锁」整行、改了示例写法，然后才说「有两处需要你决定，我先按处理后的结果写出」——先斩后奏；是/否问题（「你看得到吗」）回 500 字分析报告
- **预计方案**：SYSTEM_PROMPT 加一句「整理/格式化类请求只动形式：内容层面的删改逐条列出等用户挑，不得先按自己的判断改完再汇报；回答粒度匹配问题粒度」

## 🟡 P2 工作区外文件「读过 = 忘了」：读取通道不一致（12-21 用户反馈「这一轮读不到，但是刚刚不是读过吗？」）

- **场景**：工作区是 cpp_learning，博客 03.md 在工作区外。03.md 在编辑器前台时 agent 能读（get_active_editor）；用户切到测试文件后，agent 说「这一轮读不到 03.md（工作区外，只能靠编辑器读）」，且早先读过的内容已被 elide/压缩，只能靠记忆结构作答——用户心智模型「读过=知道」破裂
- **根因**：① read_file 限定工作区内，工作区外文件只有「编辑器前台」一条通道，能力随用户焦点漂移；② 旧工具输出会被 elide，「读过」不等于「还记得」
- **预计方案**（候选，未定）：a) read_file 放开工作区外绝对路径但走审批/白名单（如用户主动提过的文件加入会话级可读清单）；b) 读取过的工作区外文件落会话缓存（路径+内容摘要），elide 后仍能按摘要作答并说清「细节需要重新拿」；c) 最少做：agent 说「读不到」时主动说明原因和解决办法（「把它切到前台我就能再看」），别让用户猜

---

## 🟡 P2 ask_user 连环问：答完选项卡不开干，又弹新问题（12-21 14:30 事故第三层）

- **场景**：用户 14:30:06 点了选项 A，agent 下一步不是干活而是又调 ask_user 想再问一张卡；用户 16 秒后「卡了？」把新卡掐死在半路。用户视角：「我选项早就提交了，怎么还问/还没动」——答完题的预期是「该动了」，连环问直接破坏这个预期
- **触发**：ask_user 答完后模型判断信息仍不足，继续追问
- **根因**：SYSTEM_PROMPT 对 ask_user 的使用节奏没有约束（什么算阻断性分歧、答完是否必须开干、连续提问上限）
- **证据**：session-2026-12-21T03-59 日志 06:30:06 choice answered → 06:30:22 interrupted while Calling ask_user
- **预计方案**：prompt 加节奏条款（答完选项默认直接开干，只有阻断性分歧才再问；连续提问不超过一次）。按 P7 教训：先用真实翻车案例做测试集实验，再上线。同「自我状态报告」一句一起进下批 prompt 改动

---

## 体检中确认健康的部分（2026-11-22）

- 前后端消息协议双向完全对齐（chat.js 发出 21 种 / 接收 24 种，contract test 强制）
- ImportGraph 双向索引增删维护正确；EditTracker 有界（1000 文件上限）
- SendQueue 与自动压缩的交互安全（interrupt 能停掉压缩；压缩期入队消息会等待而非丢失）
- `clear()` 对 running 任务的等待逻辑正确（幽灵气泡问题只在手动压缩这条漏网路径，即 P2-1）

---

## 已修复存档

### 2026-12-23　锚只接了 confirmFix 一个点：行号写死 + 击键全灰（用户「问题锚点也有问题」三洞汇总）
- **原问题**：锚体系（D1-D5）建成后只服务于「✓ 改好了」判定，读出侧与新鲜度侧仍是行号崇拜——① 卡片/讨论/fix-for-me 里的「第 N 行」是分析时刻快照，用户插删行后指错地方（12-21 16:49「24行什么都没有啊」）；② 任何击键把全文件建议无差别标 stale，锚白建（日志里每次分析后几秒全灰，体感「AI 一直在反悔」）；③ normalized 命中（空白已变）也触发标注迁移——已随 confirmGate exact 收窄（2c973d0）先行闭合。
- **修复**：`anchor.ts` 新增 `exactSurvivors`（存活判定唯一权威：强锚 + exact 逐字节，弱锚无裁决权）与 `currentLine`（展示用当前行，多义/锚死回退 undefined）；`revalidateItems` 替换无差别 `markItemsPending`——证据原样还在就保持鲜活并顺手跟行，锚死了才降级；`onInvalidate` 带上编辑后全文；showSuggestion/applySuggestion/discussSuggestion/confirmFixed 四处命令行号全部现算，fix-for-me 在锚死时明说「行号可能已失效，以原文为准」。
- **门禁**：anchor.test.ts 新增 7 例（exact/normalized/多处/弱锚/无锚/移动跟随）；annotations.test.ts 重写为锚感知复检判定表 9 例（别处编辑不灰/挪行跟行/证据死才灰/仅 normalized 灰/多处不钉/弱锚保守/跳变口径/混合态）；426 全绿。读出侧行号与编辑时保鲜行为需 F5 人工验证。

### 2026-12-21　缩进类修复被证据锚失明：「改好了」被判「没修到点上」（12-21 17:10 用户「你确定？」）
- **原问题**：建议「这两个大括号缩进错位了」带强锚；用户修复缩进（只改行首空白）后点「✓ 改好了」，闸门却确定性地判 untouched——「🎯 Your edit did not touch the evidence, the issue almost certainly still stands」。根因链：锚匹配有 exact/normalized 双档，normalized 档逐行 trim（设计初衷是容忍模型引用时重排缩进）；缩进类问题的修复恰恰只改空白——exact 落空、normalized 命中 → 锚「存活」→ 闸门放行确定性 untouched。**对只改空白的修复，normalized 档系统性失明**。
- **修复**：闸门收窄——untouched 只认 exact 档逐字节命中；仅 normalized 命中（文本变了，哪怕只是空白）一律落 LLM 复审，且复审 prompt 补一句「空白已变，若问题本身是格式/缩进类，这可能就是修复」。confirmGate/companion 改动，confirmVerdict 路径不动。
- **门禁**：`tests/unit/confirmGate.test.ts` 判定表加 C6 档位条件——R3 两行补 `tier: 'exact'`，新增 R4「仅 normalized 命中 → review」「档位缺失 → review」（不改闸门时这两行必红）；设计文档 suggestion-identity.md D4 判定树同步收窄。

### 2026-12-21　面板隐藏后选项卡/审批卡永久丢失：扩展端干等（12-21 定位，原 🔴 P1）
- **原问题**：选项卡/审批卡挂起等待时，用户收起面板或切到其他侧栏视图 → webview 被销毁（未设 retainContextWhenHidden）→ 重新打开时 history 回放只恢复 user/assistant/note 文本，卡片不回放 → 扩展端 pendingChoices 仍挂着一个永远点不到的卡，agent 无限期干等；用户视角「ask_user 我都没看到选项」。
- **修复**：`src/extension.ts` 注册 webview 加 `retainContextWhenHidden: true`（方案 a；补发卡片方案 b 不需要了——webview 常驻后不存在重建丢卡路径）。
- **门禁**：`tests/contract/webview-contract.test.ts` 新增静态断言「extension.ts 注册必须带 retainContextWhenHidden: true」（旧代码验证会红）；行为本身需 F5 人工验证——卡片挂起时切走侧栏再回来，卡片应仍可点。

### 2026-12-21　「卡了好久不知道发生什么事」：agent 等待状态零可见（12-21 14:30 用户反馈）
- **原问题**：三层叠加——① ask_user 选项卡发出后 8 分 52 秒无下文，界面上没有任何「我在等你」的指示，用户体验为「agent 卡死」；② 点完选项后进入 reasoner 思考，首 token 前还有一截空窗；③ 用户问「卡了？」，agent 答「没卡，刚才在核对行号」——否认用户体验且状态借口错误（实际在等选项卡点击，不是核对行号）。
- **①的完整定位（12-21 晚，两个假设被日志逐一证伪后的版本）**：用户补充「没看到选项/早就提交了」后，先假设「点了被打断的死卡 1 被静默丢弃」——证伪：choiceAnswer 处理器无条件记日志（chatView.ts:657），06:21–06:30 间零次点选，唯一一次是 06:30:06 点卡 2 且成功解析。再假设「webview 重载丢了卡」——证伪：卡 2 在 06:30:06 可点，证明 webview 全程存活。日志实证时间线：06:20:35 用户自己说「等我看完 04 cv 文章再说」→ 06:21:14 卡 2 发出 → 用户离开看文章，卡片干等 8m52s 且无任何等待指示 → 06:30:06 回来点 A → 16s 思考空窗 → 「卡了？」。「没看到选项」的真实对应物就是「零等待指示」；「面板隐藏丢卡」是另一个真实存在但非本事故原因的 bug，见 🔴 P1 条目。
- **修复（①② UI 侧）**：输入框上方新增常驻状态行 `#agent-status`——busy（发送→首 token 空窗）显示 Working…，reasoning 流 Thinking…，正文流 Composing reply…，toolStart 显示工具名；choice/confirm 卡片显示「⏸ Waiting for your choice/approval…」带呼吸灯强调（「该用户动了」和「agent 在干活」两档视觉）；用户点选/审批/done/interrupted/error/cleared 各自清状态。history 回放只含 user/assistant/note，不会误设等待态。
- **门禁**：协议未变，webview-contract 不受影响；状态行为需 F5 人工验证（DOM 逻辑暂无测试层）。
- **遗留（③ 模型侧）**：agent 报告自身状态时不知道自己在等什么（把「等选项卡」说成「核对行号」）——prompt 加「用户问卡了/在干嘛时如实报告当前状态（等选择/在想/在读文件），别否认用户体验」一句，随下批 prompt 改动拍板；自我状态感知（把「上次动作+等待对象」结构化注入）是更大的设计，先挂账。
- **顺带澄清（「没卡」×2 悬案，非 bug）**：那条回复开头的「没卡，刚才在核对行号。马上给出方案。没卡，我在看原文。」不是打断后两段流拼进一个气泡——是两个气泡（第一个带独立反馈行，用户 👎 的就是它）：agent 说完第一句就去读文件，回来后**又重复了一遍否认**才给方案。日志 assistant 事件按轮拼接所有气泡，所以看着像一句。模型在一轮内重复否认，加强而非改变③的判断。

### 2026-12-21　打断后的死选项卡/审批卡仍可点：点了乐观显示「已选」、实际被丢弃
- **原问题**：打断（插话或停止）时扩展端会把所有 pending 选择/审批以「未做选择」了结（chatView.ts stopRun 与 abort 监听），但 webview 端旧卡片按钮原样保留。用户事后点了死卡：chat.js 的 `respond()` 乐观更新界面显示「→ 已选」，扩展端因 id 已不在 pendingChoices 只留一条日志、界面上无任何反馈——用户以为已提交，实际无效。
- **归因说明**：这是代码走查确认的真实潜在 bug，但**不是** 14:30 那起 9 分钟等待事故的原因——日志证明该事故中用户从未点过死卡（见上条「①的完整定位」）。最初曾把它当成事故主因，已被日志证伪，特此更正。
- **修复**：webview 加 pendingCards 登记表——addChoiceBubble/addConfirmBubble 建卡时登记、respond 时注销；收到 interrupted 时 expirePendingCards() 移除全部未应答卡的按钮和自定义输入框，追加小灰字「⊘ Expired — interrupted; see the latest card below」并把卡片压暗；cleared 时清空登记表。扩展端不动（静默丢弃兜底保留，但正常路径已不会走到）。
- **门禁**：协议未变，webview-contract 不受影响；chat.js 无 DOM 测试层，需 F5 人工验证（打断一张选项卡 → 旧卡应变灰不可点）。

### 2026-12-21　代码围栏渲染：4/5 层围栏与嵌套围栏全乱（12-21 用户实测「还是没有」+ 历史「符号错乱卡片」同族）
- **原问题**：`splitFences` 用 `split('```')` 奇偶切换——模型输出 5 层围栏（`````markdown，CommonMark 合法）被劈碎；嵌套围栏（```` 外套 ```）奇偶彻底错乱；行内 ``` 也误开代码块。模型第一次嵌套围栏写法不规范（等长内外层）被打断后，改用规范的 5 层重发，渲染依然坏——两个 bug 叠加，用户连看两次乱码。同族第二处：`renderInline` 只认单反引号行内代码，模型引用围栏写法（```` ```cpp ````，4 反引号行内跨度，CommonMark 合法）碎成字面反引号（12-21「内容可以，但是markdown」）。
- **修复**：① splitFences 改行级解析（CommonMark 口径）——围栏=行首（≤3 空格缩进）3+ 反引号，闭围栏长度须 ≥ 开围栏且不带 info；行内 ``` 不再算围栏；未闭合开围栏维持「后续算代码」的流式行为；分段边界沿用旧约定。② renderInline 行内代码支持 N 反引号（正则带前后看保证最长串、回引用保证等长闭合），内容首尾各一空格且非全空格时剥一层（CommonMark）。
- **门禁**：`tests/unit/mdrender.test.ts` 新增嵌套/5 层/行内/短闭围栏/多反引号行内/未配对多反引号 7 例（其中「```` 退化为 `<code></code>`」一版错误正则就是被「未配对多反引号」用例抓住的）；`tests/unit/property.test.ts` P8 重写为「行内 ``` 永不开块」+「代码块数 ≤ 行首围栏行数」（旧 P8 的奇偶守恒正是 bug 本身）。
- **遗留（模型侧）**：模型嵌套展示 markdown 时应自觉用 4+ 层外套——prompt 加一句话即可，随下批 prompt 改动一起拍板。

### 2026-12-21　意图信号盲视：无指令粘贴时看不见内容里的占位符（反馈复盘 P7 / 实验 E2）
- **原问题**：用户贴表格、第一行场景格只写 `？`，不带任何指令。DS API 认出 `？` 就是问题（先给填空）；QuietPair 退回默认评审姿态答「三函数挤一格不合适」，全程没提那个 `？`。根因：意图优先只在守望 COMPANION_PROMPT，聊天 SYSTEM_PROMPT 缺对应条款。
- **验证**（scripts/intent-signal-verify.mjs，deepseek-chat 各 8 次，裁判+人工抽检）：线上 prompt 识别 1/8（稳定复现）；抽象条款版 3/8（**失败**——模型注意到了「没说想干嘛」却不把格子里的「？」归类为占位符，抽象列举不迁移）；具体化+示例版 8/8。
- **修复**：SYSTEM_PROMPT 加「先扫『做到一半』的痕迹→当作用户请求→开头先直接回应这个位置」+ 同构示例。教训：行为类规则要带例子，抽象枚举无效。
- **副作用挂账**：验证中 run5 为填满分开场编造了错误「纠正」（P6 幻觉家族），上线后留意。
- **门禁**：`tests/unit/prompts.test.ts` 锁定「做到一半」「先直接回应这个位置」「开头就给这一格的填法」。

### 2026-12-20　打断转向的「Stopped」卡渲染位置错误（用户实测误读为终止）

### 2026-12-20　打断转向的「Stopped」卡渲染位置错误（用户实测误读为终止）
- **原问题**：运行中发消息插话，「⏹ Stopped」卡渲染在用户新消息气泡之后（发送时气泡立即上屏，interrupted 异步到达追加其后），用户以为 agent 被终止；转向与停止共用同一终态卡片。
- **修复**：interrupted 消息带 `steer` 标志（发送队列非空=转向）；前端分流——转向渲染为被打断轮次尾部的小灰字（插到最后一个用户气泡之前，文案「continuing with your message below」），真停止才保留「⏹ Stopped」终态卡。
- **门禁**：`tests/stubbed/chatView.test.ts` 驱动真实「运行中插话 / 按 ■ 停止」两场景，断言 steer 标志正确。

### 2026-12-20　压缩「止血」三件套：阈值幻影重量 + 摘要 0.5% 预算 + 守望注入打穿缓存
- **原问题**：① estimateHistoryChars 数原始历史（含请求时被 elide 省略的旧工具输出），60k 阈值被幻影重量触发且水位仅 128K 上下文的 ~20%——一天压 6 次；② 摘要限 300 字（0.5% 保留率）且输入先斩头（slice 2000/40000），用户体感「忘得快、压缩质量差」；③ 守望建议全量摘要逐轮注入 system prompt，每次守望分析都变 → 前缀缓存全穿，整段对话历史全价重算。
- **修复**：① 阈值改测 elide 后的请求副本，默认 256k 字符（≈60-70% 水位），`vsAgent.compactThresholdChars` 可调；② 摘要改结构化模板（用户目标/已做决定/文件状态/待办/关键细节，1500-2500 字），输入放宽到 slice 4000/100000，压缩的输入大小+摘要原文+沉淀条目全部落 transcript 可复盘；③ 守望上下文改拉取——system prompt 只放静态指针，新增 `get_suggestions` 工具（只读、全模式可用）按需拉最新列表。
- **门禁**：`tests/stubbed/tools.test.ts`（9 工具注册 + get_suggestions 三路：未注入/空列表/有内容）；`tests/stubbed/chatView.test.ts`（system prompt 是静态指针、两次构建完全一致、discuss 模式 getSuggestions 可用）。
- 设计全文：docs/design/memory-architecture.md（第一期；第二期记忆分层、第三期 transcript 检索未做）。

### 2026-12-20　chat prompt 被旧工具输出持续垫高（12-19 用量分析）
- **原问题**：会话首调 prompt 即 21k（持久化历史恢复），一次读文件 30 秒内 prompt 从 8.2k 涨到 14.2k——旧轮次的工具输出（单次 read_file 封顶 20k 字符）永久沉淀在 history 里逐轮回灌，等 6 万字符的压缩阈值还很远时已经烧了很多；旧输出还是「凭过期内容断言文件现状」（12-18 down ×2 的根因）的物证来源。
- **修复**：`agent/elide.ts` 请求级省略——每轮请求前变换历史副本：最后一条 user 消息之前、超过 400 字符的 tool 消息内容换成省略占位（含原长度，提示用工具重读）；当前轮次的取证原样保留；history 本体不动（持久化/回放/压缩摘要仍用全文）。
- **门禁**：`tests/unit/elide.test.ts` 新建 4 条（旧大输出替换 + 小输出不动 / 本轮保留 / 无 user 边界 / 不改原 history）。

### 2026-12-20　同一未修问题跨轮重复上报（12-19 日志实证 + 用户此前反馈）
- **原问题**：守望每轮全量重跑，同一未修问题换措辞重复上报——实测 basic_sync.cpp 6 轮分析里「IDE 没读 C++17」出现 5 次（5 种说法）、「atomic_head 野指针」4 次；token 白烧且卡片反复顶更新让用户以为有新内容。
- **修复双防线**：① prompt 注入上轮建议标题清单（模型语义判重，应对措辞漂移——字符串匹配抓不到）；② 返回结果硬过滤（dupFilter.ts：同级 + 同代码片段锚判同问题，无锚退化行号 ±10；连续被压 3 轮放行一次防永久沉默；问题消失计数清零）。只挂自动守望/分诊叫醒路径，复审（修没修好的判定）与手动 Analyze 不过滤。
- **门禁**：`tests/unit/dupFilter.test.ts` 新建 9 条（锚判重 / 级别不同放行 / 行号窗口 / 逃逸计数 / 修复清零 / 混合过滤）。

### 2026-12-20　分诊叫醒率 71% 形同虚设（12-19 日志实证）
- **原问题**：7 次分诊 5 次 YES，最快一次深度分析后 1.3 分钟又被保存分诊叫醒，产出全是重复建议；分诊省的钱又被叫醒烧回去。
- **修复**：① 叫醒硬地板——距上次深度分析 <120s 的保存连分诊都不问；② 分诊 prompt 注入「该文件未处理建议数」+ 收紧判定倾向（拿不准答 NO，写作中途是常态）；③ 推理模型跑分诊（reasoning 照烧 completion，实测中位 3.6k/次）且未配 `vsAgent.triageModel` 时，会话内一次性提示配便宜模型。
- **门禁**：`tests/stubbed/triage.test.ts` 新增 3 条（硬地板拦截 / 硬地板之外放行 / 成本提示一次性且配了 triageModel 不提示）。

### 2026-12-19　stale 埋点跳变淹没数据（12-18 基线发现：一天 1062 条噪音事件）
- **原问题**：同一文件的同一条建议，用户在编辑器里每敲一个字就触发一次 invalidate → `markPending` 幂等降级但调用方照样落 `stale` 事件——同一建议被记几十上百次，漏斗数据无法看。
- **修复**：`annotations.markPending` 返回值改为「本次新降级的条数」（抽出纯函数 `markItemsPending`），为 0（早已全 pending）时跳过装饰刷新和事件发射；`suggestionStale(file, count)` 只在 count>0 落事件。
- **门禁**：`tests/unit/annotations.test.ts` 新建 4 条（全新降级 / 连续击键第二次为 0 / 混合态只算新增 / 空数组）。

### 2026-12-19　P3-1 init 选项卡挂着时打断无效
- **原问题**：init 选项卡弹出时 run 未开始、currentAbort 为 null，requestChoice 的 abort 监听挂不上，按 ■ 无反应，Promise 永远悬着。
- **修复**：`stopRun()` 兜底了结——除 abort 外遍历 pendingChoices 全部 resolve（视为「未做选择」）、pendingApprovals 全部 resolve(false)；已删 id 的迟到点选被安全忽略。
- **门禁**：`tests/stubbed/chatView.test.ts` 新增 2 条（选项卡兜底 resolve + 迟到点选安全 / 审批兜底拒绝）。

### 2026-12-19　P3-2 ActivityTracker.opens 无界增长
- **原问题**：每次切换编辑器标签都 push，从不修剪；窗口语义只有 15 分钟，数组本身无界。
- **修复**：push 后超 200 条从头部截断（OPENS_CAP）。
- **门禁**：`tests/unit/activity.test.ts` 新建 2 条（250 次切换截断到 200 且保留最新 / 非 file 协议不记录）；vscode 桩补 `onDidChangeTextDocument`。

### 2026-12-19　P3-3 守望分析工作区外文件
- **原问题**：编辑器切到工作区外文件（日志实证：在 vs_agent 里打开博客仓库文件），守望照样分析，烧 token 且绝对路径搅乱按 relPath 键控的逻辑。
- **修复**：两个自动入口加 `getWorkspaceFolder` 守卫——`analyzeActive`（防抖/安定路径）与 `SaveTriage` 的 onDidSave 监听；手动 analyzeNow / 聊天请求不受限。
- **门禁**：`tests/stubbed/triage.test.ts` 新建 2 条（外部文件不取 key 不进管道 / 内部文件守卫放行）；vscode 桩补 `getWorkspaceFolder`、可触发的 `onDidSaveTextDocument`、`languages.getDiagnostics`。

### 2026-11-22　P1-1 打断多组工具调用毁 history
- **原问题**：组间 abort 时 assistant 消息带着全部 tool_calls 先入 history，未执行的调用永远缺 tool 响应 → 下一轮请求被 API 整个拒绝，只能 Clear 恢复。
- **修复**：`agent.ts` 组间 abort 返回前为未答复的 tool_calls 补占位 tool 消息（`[interrupted by user — tool not executed]`）。
- **门禁**：`tests/stubbed/agent.test.ts` —— 不变量断言「history 里每个 tool_call 必有 tool 响应」。

### 2026-11-22　P1-2 git branch/tag 白名单方向反了
- **原问题**：branch/tag 用黑名单式检查，但它们是默认写的命令（`git branch foo` / `git tag v1.0` 不带 flag 就是创建），创建操作免审批直放。
- **修复**：`tools.ts` 改白名单式（`isGitListOnly`）——只放行裸列举与纯列举 flag 组合，两个命令的 flag 集合分开定义（`-a` 在 branch 是列举、在 tag 是创建）。
- **门禁**：`tests/stubbed/tools.test.ts` 新增 9 拒 10 放用例矩阵。

### 2026-11-22　P2-1 手动压缩 × Clear 竞态
- **原问题**：`compactNow()` 不传 signal 不设 currentAbort，clear 无法打断；压缩完成后把旧摘要塞回已清空的 history。
- **修复**：`compactNow()` 纳入同一套打断语义（currentAbort + signal）；`clear()` 发现压缩进行中时打断并经 compactWaiters 等其收尾；`compactIfNeeded` 覆写 history 前加最后一道 abort 闸。
- **门禁**：`tests/stubbed/chatView.test.ts` —— 压缩挂起 → clear → 放行压缩，断言 history 只剩 system。

### 2026-11-22　P2-2 memory.md 手动编辑缓存不刷新
- **原问题**：`MemoryStore.invalidate()` 无调用方，外部编辑后 system prompt 一直注入旧记忆。
- **修复**：`extension.ts` 挂 FileSystemWatcher（`**/.vs-agent/memory.md` 的 change/create/delete → invalidate）。
- **门禁**：`tests/stubbed/store.test.ts` —— 缓存命中 / invalidate 后读到新内容 / write 刷新缓存。

### 2026-11-23　P2-3 确认修复后标注钉旧行号
- **原问题**：纯移动编辑（代码块原样挪位置）后点 Fixed，untouched 分支判定正确但不重跑分析，波浪线/CodeLens 钉在旧行号。
- **修复**：锚搜索的唯一命中位置随身带出（ConfirmResult.untouched 带 anchorSpanStarts）；纯判定函数 `unambiguousAnchorLine`（唯一命中且行号变了才迁移，多义/无行号不动）；extension untouched 分支调 `annotations.relocate` 回写行号并刷新。reviewed 分支无需处理（新分析整体刷新标注）。
- **门禁**：`tests/unit/anchor.test.ts` 5 条迁移判定用例。
- **已知余项**：SharedContext 里建议条目的行号同样会旧，影响 markViewed 匹配——随二期「身份键换锚」一并根治（见 design/suggestion-identity.md）。

### 2026-12-17　面板分析卡堆叠（用户实测反馈 + 日志实证）
- **原问题**：每轮守望分析生成一张新摘要卡且永不移除，单文件 16 轮分析 = 面板 16 张卡（session-2026-12-15 日志）。
- **修复**：新增 `media/analysisCards.js` 纯逻辑登记表——同文件只留最新一轮分析卡，新一轮完成时顶掉旧卡；失败/无产出轮次只移除自己、不误删上一张好卡。
- **门禁**：`tests/unit/analysisCards.test.ts` 4 条（同文件顶卡 / 跨文件互不干扰 / 失败轮不误删 / 幽灵 id 安全忽略）。

### 2026-12-17　面板只显示当前活动文件的分析卡（切文件切可见性，B 方案）
- **背景**：日志实证——65 条建议仅 1 次被查看（viewed），多文件的卡全堆在聊天窗口没人看；编辑器侧已有波浪线/CodeLens，聊天窗口不必为所有文件同时占地。
- **实现**：登记表新增 activeFile 跟踪——非活动文件的卡上屏即隐藏（`.file-hidden`），切文件时按登记表返回的全量清单切可见性（进行中的卡同样参与）；切到非文件编辑器（undefined）保持现状；webview 重载后由 'ready' 补发当前活动文件。chatView 注册 `onDidChangeActiveTextEditor`，路径格式与 Companion 一致（`asRelativePath`），否则前端比对不上。
- **门禁**：analysisCards.test.ts 增至 8 条（新增可见性 4 条：未设置全可见 / 非活动文件不上屏 / 切换覆盖进行中卡 / undefined 不动现状）；vscode 桩补 `onDidChangeActiveTextEditor`（`setActiveEditor` 同步触发监听，贴近真机）。

### 2026-12-17　解析失败的生 JSON 糊到卡片（用户实测「符号错乱」+ 日志 5 次 rawFallback）
- **原问题**：模型输出无法解析成建议 JSON 时，原始输出整张渲染成建议卡（半截 JSON/乱码）。且 transcript 只记 `rawFallback: true` 不记内容，无法复盘失败原因。
- **修复**：extension.ts rawFallback 分支——原文（截 3000 字符）落 transcript（新增 phase: 'raw' 事件），卡片换成诚实的 muted 提示（「输出无法解析，原文在 transcript」）。
- **门禁**：registry 侧同 4 条；rawText 落盘由 Activity 视图可见验证（DOM 层无测试框架，属已知覆盖空白）。

### 2026-12-17　回答完成抢 focus，用户在编辑器写一半的内容进聊天框（用户实测）
- **原问题**：`setBusy(false)` 和选项卡弹出时无条件 `input.focus()`——webview 内的 focus() 会把 VS Code 整体焦点抢到面板。用户提完问切回编辑器写代码，回答一完成，后续击键全打进聊天输入框。
- **修复**：新增 `focusIfPanelActive`——只有 `document.hasFocus()`（人本来就在面板里）才聚焦；异步完成事件（回答完毕、选项卡弹出）一律不抢。保留两条主动意图路径：点 Discuss（意图就是打字）和点 Feedback 展开输入框。`view.show(true)`（preserveFocus）本来就不抢，不动。
- **门禁**：DOM 行为无测试框架（已知覆盖空白），靠 F5 人工验证：提问→切回编辑器打字→回答完成后焦点应留在编辑器。

### 2026-12-18　DeepSeek DSML 泄漏吃掉工具调用（rawFallback 真凶，日志实证）
- **原问题**：DeepSeek 偶尔把原生 DSML 工具调用语法（`<｜｜DSML｜｜ calls>…invoke…`）写进 content 而不走 `tool_calls` 通道。解析器认不出 → 当成最终回答 → JSON 解析失败 → rawFallback。实测 12-17 的 3 条 raw 事件 3/3 全是 DSML；12-15 也有 25 处。守望零产出轮次（19%）的大部分来源于此。
- **修复**：`llm.ts` 新增纯函数 `parseDsmlToolCalls`——`tool_calls` 主通道为空且 content 含完整闭合的 DSML calls 块时解析转换（多 invoke / string 与 JSON 参数分流）；半截泄漏不转换，仍走 rawFallback 落盘。钩在 `accToResult`：主通道有正常 tool_calls 时不动 content，不抢主通道。
- **门禁**：`tests/unit/llm.test.ts` 新增 8 条（真实样本 / 多 invoke / JSON 参数 / 正文保留 / 半截 null / 端到端转换 / 不抢主通道）。

### 2026-12-18　chat 引用过期文件内容当论据（用户 2 次 down 反馈实证）
- **原问题**：AI 在对话里说「01 篇用的就是这个写法」，但 lock_guard 早已被用户从 01 删除——凭对话里的旧片段断言文件当前内容，被用户当场抓包（feedback down ×2）。
- **修复**：SYSTEM_PROMPT 新增铁律——断言文件内容前（「某文件有/没有某段代码」「X 用的就是这个写法」）必须先 read_file 核实现状；对话里的旧片段和模型记忆随时过期。
- **门禁**：prompt 层修复无单测（prompts.test.ts 只管结构）；效果经 feedback 事件后续观察——同类 down 应消失。

### 2026-12-19　推理模型输出被截断，整轮建议作废（rawFallback 第二真凶，日志实证）
- **原问题**：DSML 修掉后又现 rawFallback——这次的原文是**写到一半的合法 JSON**（两条建议，第二条截断在字符串中间）。根因：建议 JSON 结构大（5 条 × quote/fix/reflect），推理模型的 reasoning 还共享输出预算，网关默认 max_tokens 偏小 → finish_reason=length 截断 → 整轮 13k tokens 白烧、产出为零，用户 down。
- **修复三件套**：① `salvageSuggestions` 截断打捞——栈式配对扫出所有闭合对象逐个解析，救回已写完的建议（外层对象通常不闭合，救的是数组里的内层对象；不造半成品）；② 分析调用显式 `maxTokens: 16384` 给足预算；③ `finish_reason` 全链路透传（llm.ts accumulator → ChatCompletionResult → analyzer 落盘）——length=预算切 / stop=模型自己停，下次再失败直接判因不用猜。
- **门禁**：`tests/unit/suggestions.test.ts` 新建 6 条（真实截断样本缩编 / 字符串内花括号不干扰 / 无可救回空 / 规范化同口径）；llm.test.ts +2（finish_reason 透传 / max_tokens 请求体）。教训记档：打捞扫描器第一版只收 depth-0 对象，被截断的外层永远不闭合——测试先行当场抓出。
