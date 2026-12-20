# QuietPair

一个 AI 结对编程伙伴 VS Code 插件（TypeScript）
因为助手类型的AI agent已经很多了，xx code 或者龙虾那些全能的智能助手。
但是我想的如果有时候我们需要一些不仅是下达一个命令，然后等待他的工作，而是能够在我工作的时候，主动的观察我们的工作区，就好像一个看着你的屏幕的结对搭档。但是也不同于快速的补全那种，他会更加的了解整体的项目，你们也可以随时的讨论。
**守望模式**实时感知你正在编辑的代码并主动推送建议，同时保留侧边栏聊天 Agent 可随时提问。

## 环境要求

- Node.js（本项目使用 v26.8.1）
- VS Code ^1.95.0
- 一个 OpenAI 兼容接口的 API key（OpenAI、DeepSeek、Kimi 等均可）

## 项目结构

```
vs_agent/
├── package.json               # 插件清单：命令、配置项、侧边栏视图声明
├── tsconfig.json              # TypeScript 配置
├── src/
│   ├── extension.ts           # 入口：注册 webview 视图、命令、守望模块
│   ├── core/                  # 基础设施：与业务无关的底层能力
│   │   ├── config.ts          # 读取配置项（baseUrl/model）+ SecretStorage 存取 API key
│   │   ├── llm.ts             # OpenAI 兼容的流式 chat completions 客户端（SSE 解析，支持 AbortSignal，回传 token 用量）
│   │   ├── lineDiff.ts        # 行级 diff（公共前后缀夹逼，零依赖）：未变区逐行精确，支撑确定性豁免判定
│   │   ├── editTracker.ts     # 编辑追踪（纯模块）：每文件最后编辑时间戳，支撑确认修复的全工作区视野
│   │   ├── importGraph.ts     # import 关系图（纯模块）：双向文件索引（召回优先启发式），圈定候选修复现场
│   │   ├── telemetry.ts       # 埋点 schema 集中处：建议生命周期/模式切换/记忆指令检测，全走 logger 落 transcript
│   │   ├── usage.ts           # Token 消耗统计：会话级 + 全局累计，按来源（聊天/守望/压缩）细分
│   │   └── logger.ts          # 双通道日志：Output 面板实时日志 + JSONL transcript 落盘复盘；track/turnId 信封 + 内存 ring buffer 供面板 Activity 视图
│   ├── agent/                 # 聊天 Agent：对话与工具执行
│   │   ├── agent.ts           # Agent 循环：发消息 → 收工具调用 → 执行 → 回灌结果（连续纯读工具并行）
│   │   ├── prompts.ts         # 所有面向模型的 prompt：伙伴人设 + 守望分析人设（调文案只改这里）
│   │   └── tools.ts           # 工具注册表：schema + 执行 + 权限标记一条记录，加工具只需加一条
│   ├── companion/             # 守望模式：被动观察、主动建议
│   │   ├── companion.ts       # 编排层：事件监听/调度，公开入口（手动触发/聊天请求/复审/确认修复）
│   │   ├── decision.ts        # 开口决策层（纯函数）：speak/delay/suppress 三值判定，每次判定落 transcript
│   │   ├── gate.ts            # 语义闸门（纯函数）：编辑分类决定等待时长 + 括号配对/光标边界检测
│   │   ├── confirmGate.ts     # 确认修复闸门（纯函数）：确定性分支只在「相关范围内什么都没动」时结论
│   │   ├── analyzer.ts        # 分析管线：注入记忆与活动轨迹 → LLM（可自主取证）→ 结构化建议
│   │   ├── triage.ts          # 保存分诊「速记员」：保存时用极小调用判断值不值得叫醒分析
│   │   ├── activity.ts        # 活动缓冲区：本地记录编辑/浏览轨迹（零 token），供分析注入
│   │   └── annotations.ts     # 编辑器内标注：分级 Decoration + 悬停详情 + CodeLens + 问题面板诊断
│   ├── memory/                # 记忆：会话历史、项目记忆、共享上下文
│   │   ├── store.ts           # 会话历史持久化（workspaceState）+ 项目记忆文件（.vs-agent/memory.md）+ 压缩
│   │   ├── detect.ts          # 主动记忆指令检测（纯函数，零 LLM）：「记住/以后都/别再…」→ 轻卡待用户确认
│   │   └── sharedContext.ts   # 守望 ↔ 聊天共享上下文栈（「刚才那个建议」；同文件重分析替换语义 + 身份键）
│   └── ui/
│       └── chatView.ts        # 侧边栏 Webview provider：聊天、建议卡片、审批交互
├── media/
│   ├── icon.svg               # 活动栏图标
│   ├── mdrender.js            # 迷你 markdown 渲染纯逻辑（UMD，可单测）：围栏/表格/标题/列表/引用/链接/行内样式
│   ├── chat.js                # 聊天界面前端逻辑（DOM 组装，渲染走 mdrender）
│   └── chat.css               # 聊天界面样式（跟随 VS Code 主题变量）
├── docs/
│   ├── ARCHITECTURE.md        # 模块划分、数据流与关键设计决策
│   └── USER_FLOW.md           # 用户流（mermaid）与用户故事：每次行为变更需同步更新
├── .vscode/
│   ├── launch.json            # 调试配置（F5 启动）
│   └── tasks.json             # 自动编译任务
└── out/                       # 编译产物
```

分目录原则见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)：`core` 不依赖任何业务模块，`companion`/`agent` 互不直接依赖，通过 `memory/sharedContext.ts` 交换信息，`ui` 只做展示与交互转发。

## 守望模式（Companion）

核心能力：你在写代码，AI 在旁边看着，停笔片刻后自动分析并把建议直接标注在编辑器里。

- **触发（三条路径）**：
  - **编辑分类决定等待时长**：删除（可能在重构）、粘贴大块代码（≥50 字符）、空行分段、语句边界 token（`;` `}` `)` `=>` `return`）→ 快速触发（默认 3 秒）；普通打字 → 常规防抖（默认 10 秒）
  - **保存分诊（分层观测第二层）**：用户主动保存文件 → 一次极小的分诊调用（输入几百 token、只输出 YES/NO，可用 `vsAgent.triageModel` 指定更便宜的模型；推理模型跑分诊时会话内提示一次这项省钱配置）判断「值得叫醒深度分析吗」——改动量大/结构性修改/有诊断错误才叫醒，纯格式化或微调就放过。分诊本身限频 30 秒，且距上次深度分析不足 2 分钟的保存直接不问（硬地板）
  - **手动触发**：对话里说「帮我分析一下」→ Agent 调 `analyze_code` 工具走完整守望管线（结果标注到编辑器并回给模型讨论）；面板Analyze按钮或命令则跳过所有闸门直接分析（测试用）
- **语义完备性闸门**：计时器触发后不直接调 LLM，先检查当前状态是否「说完了」——全文件括号配对扫描（识别字符串/模板串/行注释/块注释，避免被字符串里的括号误导）+ 光标行是否停在语句边界（空行、`;{}:,` 结尾、注释行）。不完备则 3 秒后重试，最多 3 次；完备才真正调用模型。AI 的「插话」时机更像真人结对：你写完一个句子，对方才开口
- **上下文**：当前文件内容（截断至 40000 字符）、语言、行数、该文件的诊断信息（错误/警告）、**用户最近 15 分钟的活动轨迹**（本地统计：编辑过哪些文件各增删多少字符、打开看过哪些文件，Agent 自己的写入会被排除），并注入项目记忆（`.vs-agent/memory.md`）。**是否需要看项目里其他文件由 AI 自己决定**——分析时挂着只读工具（`read_file` / `list_files`），模型拿不准可以自主取证（比如确认函数定义、检查调用方），最多 3 轮，不能改任何东西
- **结构化分析**：模型返回 JSON（行号 + 级别 + 标题 + 说明 + 可选修复代码），最多 8 条按重要性排序，明显的问题（错误、残缺、前后矛盾）要求别漏报
- **重复抑制**：自动守望会把上轮建议清单注入 prompt（别重复报），返回结果再经一道硬过滤——同级且指同一代码片段的判为同一问题直接压下，连续被压 3 轮放行一次（你有权周期性看到提醒）；真正修好后建议自然消失。复审和手动 Analyze 不过滤，保证「修没修好」的判定和主动求完整意见的场景不受影响
- **半成品意图优先**：文件还在写一半的中间态（空函数体、刚声明还没用的变量）不报错——看得出方向就用 L1 说出猜到的意图和下一步（帮用户确认或纠偏），看不出就沉默；L2/L3 只留给「已完成但有问题」的代码。判断写完没有看上下文意图，不看能不能编译
- **分级推送**（模型输出 `level` 字段，本地按级别分流）：
  | 级别 | 含义 | 呈现方式 | 打断 |
  | --- | --- | --- | --- |
  | L1 观察 | 风格建议、可优化写法 | 仅 CodeLens 挂在行上方 | 否 |
  | L2 提醒 | 潜在 bug、类型不匹配、已弃用 API | 黄色波浪线 + 悬停详情 + CodeLens + 进问题面板（Warning） | 弱打断 |
  | L3 打断 | 明显错误、编译/运行会失败、安全漏洞 | 红色波浪线 + 问题面板（Error）+ 系统通知 + 自动在面板展开详情 | 是 |
- **编辑器内交互**：每条建议带三个操作按钮（CodeLens 图标 + 悬停链接都有）：
  | 操作 | 行为 |
  | --- | --- |
  | ✓ 改好了 | 用户手动改完点一下 → 先走免 LLM 的确定性判定（内容锚，设计见 docs/design/suggestion-identity.md：建议携带照抄原文的「证据片段」，身份不绑行号）：建议打出后全工作区都没动过（现有标注就是最新判断，直接说明）；强锚片段在当前内容里原样还在且相关文件（import 图）也没动（证据代码没变 + 相关范围零改动，如实告知「没修到点上」）→ 都不适用才 LLM 绕过冷却复审（prompt 按锚状态分情形：证据还在→查相关文件 / 证据消失→判修复还是重写 / 弱锚仅作线索；附变更集线索：哪些文件动过、改了哪几行，模型可 read_file 取证）→ 结局三态：确实修好（消除警示 + 低调确认）/ 问题还在（指出残留）/ 比对不了（新鲜分析 + 你自己判断）。文件内移动代码不会误伤——片段文本没变就能找到，行号漂移免疫；弱锚（行号截取）永远没有确定性裁决权（transcript 全程记录，确定性分支不污染 adopted/rejected） |
  | 🔧 帮我改 | 转给聊天 Agent 自动修改（写文件仍需审批） |
  | 讨论 | 一键把这条建议带进聊天引用 chip，用户输入问题即可讨论 |
  悬停显示完整 AI 分析与修复参考
- **待确认状态**：用户编辑文件后，该文件的标注不直接消失，而是变暗降级为「待确认」（退出问题面板、CodeLens 标「待确认：」前缀），等下一次分析刷新或用户点 ✓ 确认——标注是有新鲜度状态的观察，不是一次性通知
- **面板内追问**：建议卡片右上角有Discuss按钮——点击把这条建议引用到输入框（输入框上方出现可移除的引用 chip），发送时引用内容随问题一起给模型，指代从「猜」变成显式。点「在面板中查看」/ L3 自动展开的条目会在共享上下文里打上「用户正在看这条」标记，直接问「什么意思」模型也能对上号
- **面板分析卡随活动文件切换**：同一文件只留最新一轮分析摘要卡（旧轮次是噪音）；且面板只显示当前活动文件的卡，切编辑器标签时自动切可见性——编辑器侧已有波浪线/CodeLens，聊天窗口不为所有文件同时占地；切到非文件编辑器（设置页等）时保持现状
- **主动反馈**：分析摘要卡、建议详情卡和 AI 回答右下角有 Good / Bad / Feedback 三个按钮——打分是一键埋点（再点取消、可改判），Feedback 就地展开小输入框写原因。全部是纯数据收集：正文随 `feedback` metric 事件落 transcript（本地 JSONL），不进聊天、不发给模型、不烧 token；纳入 `scripts/analyze-usage.py` 的漏斗统计
- **守望 ↔ 聊天上下文共享**（`src/memory/sharedContext.ts`）：
  - 守望发现的建议写入共享上下文栈（容量 20 条），注入聊天 Agent 的 system prompt——用户可以直接问「刚才那个建议什么意思」「帮我改一下标红的那行」。同一文件重新分析 = 该文件旧条目整体替换（与编辑器标注同语义），不会重复入栈挤掉别的文件；「← 用户正在看这条」标记按身份键（有行号 file:line，无行号 file:title）精确匹配并携带过重新分析
  - 聊天 Agent 每次 `write_file` 都会被记录，任务结束后守望模式立刻对被改文件做**闭环复审**（`reviewFiles`），全程在 Agent 内部完成、不打扰用户：复审干净（只有 L1 或没问题）→ 标注静默消除，只记 transcript；发现 L2/L3 → 自动回灌给聊天 Agent 自我修正（Agent 可继续修或解释理由），最多自动来回 2 轮防乒乓；只有到顶还没通过，才把问题摊开给用户判断。复审 prompt 只报与本次改动相关的问题，不翻旧账
- **双向打断**（结对编程式对话，谁都可以插话）：
  - AI → 用户：L3 级问题主动弹通知 + 自动展开详情
  - 用户 → AI：Agent 运行中输入框不锁定——直接发新消息即打断当前任务并插话；发送按钮在运行中变为红色 **Stop**，空输入点击立即叫停（流式输出、工具循环、待审批操作全部中止，悬而未决的审批自动视为拒绝）。所有发言（用户输入、守望回灌、init 剧本）经**串行队列**消费：运行中发消息先叫停当前轮、再依次执行，连发多条不会并发抢历史；**Stop** 会把排队中的消息一并作废并列出原文（不静默吞）；压缩进行中发的消息排队等待、压缩完自动发出，不会丢
  - 打断语义对齐语音助手（barge-in）：存在即打断，不做意图分类；被打断的半成品发言留存进对话历史并标记 `[用户打断了这里]`，模型知道那是「没说完」而非「说完了」；打断后面板确认「⏹ 已停下（正在做 XX），你说，我在听」
- **面板同步**：侧边栏同时收到建议摘要卡片；模型认为没问题（空建议）则静默丢弃，不打扰
- **帮助阶梯（建议详情卡）**：点 CodeLens 标题打开的结构化卡片——detail（操作指导）直接给，`reflect` 元认知提问随行（帮用户以后更早自己发现这类坑）；按钮「展开说说 / 给个例子」按需生成（一次 LLM 调用，建议行 ±40 行上下文），「直接给方案」本地拉开 fix。学习模式（底栏 Learn 快切，对应 `vsAgent.learningMode`）下 L1/L2 的 fix 默认藏起（留白），L3 豁免；非学习模式 fix 直接展示，按钮语义是加深理解而非释放答案
- **成本与安全控制**：
  - **开口决策层**（`decision.ts`）——所有「现在该不该开口」的判断汇成一次 speak/delay/suppress 三值判定：聊天 Agent 在跑→推迟、冷却中→推迟到结束、没收笔→最多重试 3 次后放弃、内容没变→闭嘴；每次判定记进 transcript（时机评测的数据底子）
  - 内容哈希去重——内容没变不重复分析
  - **冷却时间**——两次真正调 LLM 之间至少间隔 N 秒（默认 300）；写写停停时冷却期内的触发不丢弃，而是推迟到冷却结束用最新内容分析；复审 Agent 产出、保存分诊叫醒、✓ 确认复审不受冷却限制
  - 编辑文件时标注降级为「待确认」（变暗保留），由新分析或「✓ 改好了」复审刷新，而不是直接清除
  - 聊天 Agent 运行期间暂停分析，避免并发请求
  - 新一轮分析会 abort 掉上一次未完成的请求
  - 可在面板底部点 Watch 随时开关；点顶栏 Analyze 立刻手动分析当前文件（跳过防抖/冷却/哈希去重，方便测试），或命令 `QuietPair: Analyze Current File Now`
- **配置项**：
  - `vsAgent.companion.enabled`（默认 `true`）
  - `vsAgent.companion.debounceSeconds`（普通打字防抖，默认 `10`，最小 `3`）
  - `vsAgent.companion.quickTriggerSeconds`（语义触发防抖，默认 `3`，最小 `1`）
  - `vsAgent.companion.cooldownSeconds`（两次 LLM 分析的最小间隔，默认 `300`，最小 `10`）
  - `vsAgent.companion.saveTriage`（保存时的轻量分诊，默认 `true`）
  - `vsAgent.triageModel`（分诊用的便宜模型，留空复用主模型）

## 聊天 Agent

- **人格设定**：结对编程伙伴，不是听命干活的工具——先讨论方案再动手，有自己的判断并会直接表达，但用户做了决定就尊重；用户明确要求「你去改/你去跑」时才执行写文件、跑命令这类操作，拿不准会问一句

- **对话界面**：活动栏图标 → Chat 面板，流式输出；连续的工具调用合并成一张可折叠分组卡（标题实时显示最新工具名 + 调用数），展开看每次调用一行，每行可再展开看参数与结果——不再一次调用两条细线
- **接口配置（Webview 内设置页，对齐 Cline/Kilo 的形态）**：面板底部 Settings 打开内置设置视图——Provider 预设下拉（OpenAI / DeepSeek / Kimi / 自定义）、Base URL、Model、API Key 密码框、回答语言（中文/English，对应 `vsAgent.responseLanguage`）、学习模式开关（`vsAgent.learningMode`）、守望模式开关与防抖参数。Key 保存时直写 SecretStorage（系统级加密），不落任何配置文件；清空后保存即删除。VS Code 原生设置页（`vsAgent.*`）作为后备仍然可用，其中 `vsAgent.apiKey` 明文项不推荐（会被 Settings Sync 同步）
- **学习模式（可选，默认关）**：开启后聊天 Agent 叠加引导式教学姿态（`LEARNING_POSTURE`）——不直接给完整答案/修复代码，用提问引导你自己定位；概念困惑允许简短解释但解释后回扣引导问题；答错暗示方向、答对确认推进；一次只问一个问题。**制衡条款**：连续卡住或明确说「直接告诉我」时逐级加深直至给出答案，直接要求给答案/改代码时尊重照做——学习姿态是默认姿态而非封锁（设计依据：LearnLM 的教学指令遵循 + SocraticLM 的 Dean 审核准则，见 research/DISCUSSIONS.md）
- **Agent 工具**（function calling，模型自主调用）：
  | 工具 | 作用 | 需审批 |
  | --- | --- | --- |
  | `read_file` | 读工作区文件 | 否 |
  | `list_files` | 按 glob 列文件 | 否 |
  | `get_active_editor` | 获取当前打开文件/选中代码 | 否 |
  | `analyze_code` | 对话中触发守望深度分析（默认当前编辑器文件），结果标注到编辑器并回给模型讨论 | 否 |
  | `get_suggestions` | 按需拉取守望建议的最新列表（含「← 用户正在看这条」标记）；用户提到「建议/标红/这条」时模型先拉再答——守望上下文从逐轮注入改拉取，保住 system prompt 前缀缓存 | 否 |
  | `ask_user` | 给方案/选择时弹出 A/B/C 选项按钮 + 自定义输入框，挂起等用户点选后回灌给模型；被打断视为未选择 | 否 |
  | `update_memory` | 更新项目记忆文件 | 否 |
  | `write_file` | 写文件（完整覆盖） | 是 |
  | `run_command` | 在工作区根目录跑 shell 命令；白名单内的只读命令免审批直跑（ls/cat/grep/rg/find/git log·status·diff 等；管道和 && 链中每段都过白名单才放行；参数路径限工作区内；无重定向/命令替换），可用 `vsAgent.autoRunReadonlyCommands` 关掉 | 视命令而定 |
- **权限模式**（设置页或 `vsAgent.permissionMode`）：伙伴默认是顾问，动手是例外——`discuss` 只讨论：写文件/跑命令被工具层直接拒绝（连弹窗都不出），但 `update_memory` 不受限（记忆是伙伴自己的笔记本，不是用户的代码）；`ask`（默认）写操作逐次弹 Approve/Reject；`yolo` 写操作预授权自动通过（每次自动批准都会记入 transcript 可审计）
- **安全**：危险操作在聊天面板弹出 Approve / Reject 按钮，拒绝后结果会反馈给模型；文件路径被限制在工作区内；单次任务最多 20 步工具调用。连续的纯读工具调用（`read_file` / `list_files` / `get_active_editor`）会并行执行加速探索；写类和交互类工具（审批、选项卡）保持串行

## 记忆体系（单会话 + 项目持久记忆 + 压缩）

定位是「这个项目的结对伙伴」而非通用助手：不要全局长期记忆，不要同项目多会话。

- **单会话**：一个项目一条持续线程，历史存 `workspaceState`（按工作区隔离），重开 VS Code 接着聊——重载后界面会回放历史消息（用户与助手文本；压缩摘要降级为说明卡；工具过程留 Activity 视图），模型记得的你也看得见；Clear 收在顶栏 More 菜单里（低频破坏性动作不占一级位置），点后弹确认——清空会先打断运行中的任务并等它收尾，避免旧任务往已清空的面板里写气泡
- **项目持久记忆**：`.vs-agent/memory.md` 存于工作区内（人类可读可改、可提交 git；本仓库自己的 memory.md 已 gitignore——Kimi 与 QuietPair 双边写入会打架，保持纯本地）。固定分区：项目概况 / 偏好与约定 / 重要决策（带日期）/ 进行中 / 禁区（用户拒绝过的建议，别再提）。内容注入聊天 Agent 和守望分析的 prompt；Agent 通过 `update_memory` 工具主动维护（整文件覆写，无需审批）
- **主动记忆指令**：聊天里直接说「记住：……」「以后都……」「别再……」「remember …」这类话时，本地关键词检测（`src/memory/detect.ts`，零 LLM 调用）会给一张可忽略的轻卡，点 **Remember it** 才落盘（去重；以「用户指令：」前缀存入对应分区）。不弹审批、不自动写——检测与确认都落埋点（`memory_command_detected` / `memory_command_saved`），先攒准确率数据再决定要不要更主动
- **初始化记忆（init）**：面板顶栏点 Init 或命令 `QuietPair: Init Project Memory`，先选模式——"Guide me through it"：AI 交付阅读地图（入口/依赖方向/推荐阅读顺序），逐站陪同并用提问验证你的理解，你确认过的理解写入记忆（带 ✅ 前缀）；"Summarize for me"：Agent 自己探索整个项目，把项目概况、技术栈、目录结构、构建方式写进记忆文件。探索过程在面板里可见、可打断，完成后守望模式的建议就有了项目全局视野。重复点击：init 进行中（含选项卡未回答）再点会被拦下并提示；已有实质记忆时再点，选项变为「刷新记忆 / 再带我读一遍 / 取消」——刷新是增量更新，不覆盖你的手动编辑；Agent 运行期间 Init 按钮禁用，避免误打断
- **压缩机制**：对话历史超过约 25.6 万字符（`vsAgent.compactThresholdChars` 可调，按省略旧工具输出后的请求副本测量，≈128K 上下文的 60-70% 水位）时，自动把旧轮次蒸馏成结构化摘要（用户目标/已做决定/文件状态/待办/关键细节，1500-2500 字；保留近期 12 条原文），面板提示「🗜 对话已压缩」；压缩的输入大小、摘要原文、沉淀条目全部落 transcript 可复盘。同一次蒸馏顺带做**记忆沉淀**——值得长期记住的约定/决策/偏好按分区增量合并进 `.vs-agent/memory.md`（只追加不覆写，保住人类手动编辑）。也可以主动触发：顶栏 **More → Compact now** 随时手动压缩（不等阈值；消息太少时会说明不压）。整理挂靠在「一章结束」的自然节点，不依赖 VS Code 关闭钩子（`deactivate` 不保证被调用、也没有时间发 LLM 请求，所有状态都是每步落盘的 crash-safe 设计）
- **请求级省略（microcompact）**：压缩是阈值触发的「大扫除」，日常还有一个每轮都做的「随手归位」——发给模型的请求副本里，旧轮次的超长工具输出（>400 字符）换成省略占位，当前轮次刚取证的原样保留；history 本体不动（回放、持久化、压缩摘要都用全文）。省 token 的同时抽掉模型手里过期的文件内容证据，配合「断言现状前先重读」的铁律

## 调试与复盘（日志）

对齐业界做法（Claude Code 的 JSONL transcript、Cline 的任务历史），双通道记录一切行为：

- **实时日志**：VS Code Output 面板选「QuietPair」频道，带级别的流式日志
- **会话 transcript**：每次会话写一份 JSONL（`globalStorage/logs/session-*.jsonl`），按时间顺序记录完整事件流——比界面上看到的多得多

记录的事件类型：

| kind | 内容 |
| --- | --- |
| `user` / `assistant` | 用户消息、AI 完整回答（含被打断的半成品） |
| `reasoning` | 推理模型（deepseek-reasoner 等）的完整思考流（聊天侧；守望侧的思考走 `companion` 的 `phase: 'reasoning'`）。只记录和展示，不回灌对话历史 |
| `tool_call` / `tool_result` | 工具名、参数、结果（截断保护） |
| `approval` | 审批请求内容 + 用户批准/拒绝的决定 |
| `companion` | 守望全链路：触发原因（`deletion`/`paste`/`statement-boundary`/`typing`）与延迟、开口决策（`phase: 'decision'`，三值判定 `speak`/`delay`/`suppress` + 理由）、哈希去重跳过、分析中自主取证的工具调用、分析结果（建议数、级别、明细） |
| `metric` | 埋点事件（schema 集中在 `src/core/telemetry.ts`）：建议生命周期 `suggestion_shown`/`viewed`/`fix_revealed`/`deepen_clicked`/`adopted`/`rejected`/`confirm_unchanged`/`discussed`/`stale`、模式切换 `mode_switched`、记忆指令 `memory_command_detected`/`memory_command_saved`——接受率漏斗、泄题率、时机分析、检测准确率的原始数据 |
| `usage` | 每次 LLM 调用的 token 用量（来源 `chat`/`companion`/`compact`，输入/输出分开计） |
| `interrupt` | 打断时刻正在做什么、说到了哪 |
| `error` | API 错误等异常 |

每条事件还带两个索引字段：

- **`track`（轨道）**：由 kind 推导——`chat`（user/assistant/reasoning/工具/审批/打断）、`watch`（companion）、`metrics`（metric/usage）、`system`（lifecycle/error）。聊天和守望是**同一条事件流、同一时间轴**，轨道只是视图层的过滤维度
- **`turnId`（闭环圈定）**：`chat-N` = 一次 Agent 运行（思考→工具→审批→回答）；`watch-N` = 一次「开口决策→分析→标注」链路（决策事件和分析事件共享同一个 id）。复盘时按 turnId 就能把一次完整闭环捞出来

查看入口：**面板顶栏 Activity 按钮**——面板内的事件流视图，All/Chat/Watch/Metrics/System 轨道过滤芯片、按 turnId 分组（学习模式的轮次带 Learn 徽章）、每行可展开看完整 JSON、新事件实时流入；视图里的 **Logs…** 或命令 `QuietPair: Open Logs` 可打开本次会话 transcript 原文 / 实时 Output 面板 / 日志目录。

**Token 用量统计**：请求时带 `stream_options.include_usage`，每次调用（聊天/守望/压缩，含守望自主取证的每一轮）的输入/输出 token 都累计——面板工具栏右侧的 `⇅ 12.3k` 小计数显示本次会话总量，悬停看分来源明细和历史累计（存 globalState 跨会话）；每次调用同时记一条 `usage` 事件进 transcript。注意：不返回 usage 的网关不计入统计。

## 如何运行调试

1. 安装 Node.js LTS（npm 会随 Node.js 一起安装），并确认终端能执行 `node -v` 和 `npm -v`。VS Code 自带的 Node.js 只负责运行插件，不提供安装依赖和编译 TypeScript 所需的工具链。
2. 用 VS Code 打开本文件夹，安装依赖并完成首次编译：
   ```
   npm install
   npm run compile
   ```
3. 按 **F5**，选择 **Run Extension**，启动「扩展开发宿主」窗口。F5 会通过 `.vscode/tasks.json` 自动运行 `npm run watch`，监听代码变化并增量编译。
4. 在新窗口左侧活动栏点 QuietPair 图标，打开 Chat 面板
5. 点Settings配 baseUrl 和 model，点「Key」填入 API key
6. 点Init让 AI 先探索一遍项目、建立初始记忆（可选但推荐，守望建议会因此更懂项目）
7. 随便打开一个代码文件编辑几行，停笔约 10 秒，守望模式会自动分析并推送建议；也可以直接在输入框提问

改代码后 `watch` 任务会自动编译，调试窗口按 `Ctrl+R`（macOS 为 `Cmd+R`）刷新；如果该任务未运行，手动执行 `npm run watch`。

### 常见问题

- **`Activating extension ... failed: Cannot find module .../out/extension.js`**：TypeScript 尚未编译。执行 `npm install` 和 `npm run compile`，确认 `out/extension.js` 存在后重新按 F5。
- **`node` / `npm` 不是内部或外部命令**：Node.js 未安装，或 VS Code 尚未读取更新后的 PATH。安装 Node.js 后完全退出并重新打开 VS Code，再在终端执行 `node -v`、`npm -v` 验证。
- **PowerShell 提示「无法加载文件 ...\npm.ps1，因为在此系统上禁止运行脚本」**：在当前 PowerShell 终端执行以下命令，输入 `Y` 确认后重开终端：
  ```powershell
  Set-ExecutionPolicy -Scope CurrentUser -ExecutionPolicy RemoteSigned
  ```
  该设置仅影响当前 Windows 用户。临时使用 `npm.cmd` 也能绕过此提示，但 F5 的自动编译任务仍可能遇到同样问题，建议按上述方式修复。

## 常用命令

| 命令 | 作用 |
| --- | --- |
| `npm install` | 安装依赖 |
| `npm run compile` | 编译 TypeScript 到 `out/` |
| `npm run watch` | 监听文件变化自动编译 |
| `npm test` | L0+L1+L2 全部测试（vitest，234 项；分层见 [tests/README.md](tests/README.md)） |
| `npm run test:unit` | 仅 L0 纯逻辑单元测试（`tests/unit/`，零 vscode 依赖） |
| `npm run test:stubbed` | 仅 L1 vscode 桩集成测试（`tests/stubbed/`，vscode API 由 `tests/vscode-stub.ts` 桩替代） |
| `npm run test:contract` | 仅 L2 静态契约门禁（`tests/contract/`，扫源码验证 webview 双向契约闭合） |
| `npm run test:smoke` | L3 真实宿主冒烟测试（`smoke/`）：下载一份干净 VS Code 真实加载扩展，验证 activate 全路径、命令注册、视图挂载——「F5 即崩」类问题的门禁（首次运行需下载约 150MB） |

测试分四层（L0 纯逻辑 / L1 桩集成 / L2 静态契约 / L3 真实宿主），层次定义与新测试该放哪层的规则见 [tests/README.md](tests/README.md)。

CI：`.github/workflows/ci.yml` 在 push/PR 时跑 compile + vitest（L0–L2），并在独立 job 里跑真实宿主冒烟测试（xvfb 虚拟显示）。

## 参考文档

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)：模块划分、数据流、设计决策
- [docs/KNOWN_ISSUES.md](docs/KNOWN_ISSUES.md)：已知问题记录（场景 / 触发手段 / 根因 / 预计方案，按优先级分级）
- [tests/README.md](tests/README.md)：测试四层结构（纯逻辑 / 桩集成 / 静态契约 / 真实宿主）与放置规则
- [docs/USER_FLOW.md](docs/USER_FLOW.md)：用户流（mermaid 图）与用户故事
- [docs/usage-baseline/](docs/usage-baseline/)：token 消耗基线快照——`python3 scripts/analyze-usage.py` 读 transcript 生成报告，改动 triage/分析/chat 链路前后各跑一次对比
- [VS Code Extension API](https://code.visualstudio.com/api)
- [Webview API](https://code.visualstudio.com/api/extension-guides/webview)
- [OpenAI Chat Completions](https://platform.openai.com/docs/api-reference/chat)
