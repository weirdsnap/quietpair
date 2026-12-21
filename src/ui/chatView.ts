/**
 * 侧边栏聊天面板（Webview）的后端。
 * - 持有单会话对话历史（workspaceState 持久化：一个项目一条持续线程）
 * - 组装 system prompt：伙伴人设 + 项目记忆 + 守望上下文
 * - 驱动 Agent 工具循环，处理审批、打断/插话、历史压缩（发言一律经 SendQueue 串行化）
 * - 与 media/chat.js 前端通信（消息流、设置页、建议卡片）
 */
import * as vscode from 'vscode';
import { ChatMessage, chatCompletion } from '../core/llm';
import { runAgent, SYSTEM_PROMPT } from '../agent/agent';
import { elideOldToolResults } from '../agent/elide';
import { GUIDE_PROMPT, INIT_PROMPT, LEARNING_POSTURE } from '../agent/prompts';
import type { ToolContext } from '../agent/tools';
import { getConfig, getApiKey, promptForApiKey, API_KEY_SECRET, languageDirective, learningMode } from '../core/config';
import { SharedContext } from '../memory/sharedContext';
import { Logger } from '../core/logger';
import { SendQueue } from '../core/sendQueue';
import { UsageTracker } from '../core/usage';
import { memoryStore, MEMORY_TEMPLATE } from '../memory/store';
import { detectMemoryCommand } from '../memory/detect';
import { historyToReplayEntries, SUMMARY_PREFIX } from './replay';
import type { Suggestion } from '../companion/annotations';
import type { Telemetry } from '../core/telemetry';

const HISTORY_KEY = 'vsAgent.history';
const HISTORY_PERSIST_LIMIT = 150;
// 默认 256k 字符 ≈ 70-90k tokens（deepseek-reasoner 上下文 128K 的 60-70% 水位）；
// 旧值 60k 只有 ~20% 水位，且测的是含旧工具输出的幻影重量——一天压 6 次的根因
const DEFAULT_COMPACT_THRESHOLD_CHARS = 256000;
const COMPACT_KEEP_RECENT = 12;

export class ChatViewProvider implements vscode.WebviewViewProvider {
  public static readonly viewId = 'vs-agent.chatView';

  private view?: vscode.WebviewView;
  private history: ChatMessage[] = [{ role: 'system', content: SYSTEM_PROMPT }];
  private pendingApprovals = new Map<string, (approved: boolean) => void>();
  private pendingChoices = new Map<string, (answer: string) => void>();
  private running = false;
  private writtenFiles: string[] = [];
  private currentAbort: AbortController | null = null;
  private abortWaiters: Array<() => void> = [];
  private lastActivity = '';
  private runBuffer = '';
  private reasoningBuffer = '';
  // 一次 handleSend/runAgent 运行 = 一个 chat-N，把这轮的 思考/工具/审批/回答 圈成一个闭环
  private turnCounter = 0;
  private currentTurnId = '';
  // init 流程重入守卫（选项卡等待回答期间也算 in-flight）
  private initInFlight = false;
  // 手动压缩进行中（与 handleSend 互斥：压缩会整体替换 history）
  private compacting = false;
  private compactWaiters: Array<() => void> = [];
  // 发言的唯一入口：串行消费，杜绝并发 handleSend（竞态会丢消息/毁 history）
  private readonly sendQueue: SendQueue;

  // Agent 跑完且期间写过文件时触发（交给守望模式复审）
  onFilesWritten?: (absolutePaths: string[]) => void;

  // Agent 每次写文件的实时回调（用于活动缓冲区排除 Agent 自己的写入）
  onFileWrittenLive?: (absolutePath: string) => void;

  // Agent 的 analyze_code 工具（对话中触发守望分析），由装配层接到 Companion
  onRequestAnalysis?: (path?: string) => Promise<string>;

  // 建议卡片的按需深化（展开说说 / 给个例子），由装配层接到一次性的 deepen LLM 调用
  onDeepenSuggestion?: (uriStr: string, index: number, kind: 'explain' | 'example') => void;

  // 前端本地动作的埋点回传（如 fix_revealed：本地拉开藏起的 fix，不产生 LLM 调用，必须主动上报）
  onUiEvent?: (name: string, data: Record<string, unknown>) => void;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly sharedContext: SharedContext,
    private readonly logger: Logger,
    private readonly usage: UsageTracker,
    private readonly telemetry?: Telemetry
  ) {
    // 单会话：一个项目一条持续线程，重开 VS Code 接着聊
    const saved = context.workspaceState.get<ChatMessage[]>(HISTORY_KEY);
    if (Array.isArray(saved) && saved.length > 0 && saved[0]?.role === 'system') {
      this.history = saved;
    }
    this.usage.onChange = () => this.postUsage();
    // Activity 视图的实时推送：logger 是唯一事件源，面板只是订阅者
    this.logger.onEvent((entry) => this.post({ type: 'activityEvent', entry }));
    this.sendQueue = new SendQueue({
      consume: (text) => this.handleSend(text),
      isRunning: () => this.running,
      interrupt: () => this.stopRun(),
      waitWhileCompacting: () =>
        this.compacting ? new Promise<void>((resolve) => this.compactWaiters.push(resolve)) : Promise.resolve(),
      onError: (err) => this.logger.error(`send queue consume failed: ${err instanceof Error ? err.message : String(err)}`),
    });
    // 面板只显示当前活动文件的分析卡（编辑器侧已有波浪线/CodeLens，聊天窗口不为所有文件占地）。
    // 路径格式必须与 Companion 一致（asRelativePath），否则前端比对不上、卡永远不显示
    context.subscriptions.push(
      vscode.window.onDidChangeActiveTextEditor((editor) => this.postActiveFile(editor))
    );
  }

  private postActiveFile(editor: vscode.TextEditor | undefined): void {
    // 切到非文件编辑器（设置页/输出面板等）→ undefined，前端保持现状不动
    const file =
      editor && editor.document.uri.scheme === 'file' ? vscode.workspace.asRelativePath(editor.document.uri) : undefined;
    this.post({ type: 'activeFile', file });
  }

  // 工具栏小计数：本次会话 + 累计（按来源细分放 tooltip）
  private postUsage(): void {
    this.post({
      type: 'usage',
      session: this.usage.sessionTotals(),
      bySource: this.usage.bySourceTotals(),
      allTime: this.usage.allTime(),
    });
  }

  // 会话回放（webview 重载/VS Code 重启后）：history 一直在喂模型，界面不该空白——
  // 「AI 记得、用户看不到」是数据与视图不一致。映射逻辑抽在 replay.ts（纯函数）：
  // 只回放用户与助手文本；压缩摘要降级为 note 卡；过程性内容留在 Activity 视图
  private replayHistory(): void {
    const entries = historyToReplayEntries(this.history);
    if (entries.length > 0) {
      this.post({ type: 'history', entries });
    }
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    view.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, 'media')],
    };
    view.webview.html = this.getHtml(view.webview);
    view.webview.onDidReceiveMessage((msg) => this.handleMessage(msg));
  }

  // 清空会话：破坏性操作，先确认；运行中的任务一并打断——否则 Agent 拿着旧 history
  // 引用继续跑，跑完往已清空的面板里写气泡（幽灵运行）
  async clear(): Promise<void> {
    const pick = await vscode.window.showWarningMessage('Clear the conversation history?', { modal: true }, 'Clear');
    if (pick !== 'Clear') {
      return;
    }
    this.stopRun();
    // 手动压缩进行中：打断并等它收尾——否则压缩完成会把旧摘要塞回刚清空的 history（P2-1）
    if (this.compacting) {
      this.stopRun();
      await new Promise<void>((resolve) => this.compactWaiters.push(resolve));
    }
    // 排队中的发言属于这场对话，随清空一起作废（用户已确认过破坏性操作）
    const discarded = this.sendQueue.discardAll();
    if (discarded.length > 0) {
      this.logger.event('lifecycle', { summary: `clear discarded ${discarded.length} queued message(s)` });
    }
    // 等被打断的任务收尾（它会发 interrupted/done 消息），再清面板，顺序错了会有幽灵气泡
    if (this.running) {
      await new Promise<void>((resolve) => this.abortWaiters.push(resolve));
    }
    this.history = [{ role: 'system', content: SYSTEM_PROMPT }];
    void this.context.workspaceState.update(HISTORY_KEY, undefined);
    this.post({ type: 'cleared' });
  }

  get isBusy(): boolean {
    return this.running;
  }

  // 建议详情卡（结构化）：帮助阶梯的展示层——detail 直接给，reflect 元认知提问随行，
  // fix 在学习模式且非 L3 时先藏起（masked），用户点「直接给方案」才拉开
  showSuggestionCard(s: Suggestion, title: string, uriStr: string, index: number): void {
    this.view?.show(true);
    this.post({
      type: 'suggestionCard',
      title,
      detail: s.detail,
      reflect: s.reflect,
      fix: s.fix,
      masked: learningMode() && s.level !== 3 && !!s.fix,
      uriStr,
      index,
    });
  }

  // 低调提示：只进面板，不抢焦点（修复确认结果等场景用）
  note(title: string, text: string): void {
    this.post({ type: 'note', title, text });
  }

  // 守望复审未通过时的自动回灌：以「守望反馈」的身份给 Agent 发后续消息，
  // 让它自我修正。不抢面板焦点（区别于 askAgent），过程在面板可见、可打断
  async observerFollowUp(text: string): Promise<void> {
    this.logger.event('lifecycle', { summary: `observer follow-up: ${text.slice(0, 200)}` });
    this.sendQueue.enqueue(text);
  }

  // 从编辑器一键发起讨论：面板弹出 + 建议进入引用 chip，用户输入问题即可
  discussSuggestion(title: string, body: string): void {
    this.view?.show(true);
    this.post({ type: 'setQuote', title, body });
  }

  async askAgent(text: string): Promise<void> {
    this.view?.show(true);
    this.sendQueue.enqueue(text);
  }

  // init：先让用户选模式（代码层确定性分支，不依赖模型自觉）——
  // 带我读一遍（引导式，用户自己读懂项目）/ 帮我总结（agent 代读）/ 我已熟悉（跳过）。
  // 复用正常对话流程，用户能看到探索过程、可以打断，完成后这轮对话也留在历史里
  async initProject(): Promise<void> {
    // 连点守卫：选项卡挂着或 init 正在跑时再点，多张选项卡/多条流程就乱套了
    if (this.initInFlight) {
      this.note('Init already in progress', 'Answer the open choice card, or interrupt the current run first.');
      return;
    }
    this.view?.show(true);
    this.logger.event('lifecycle', { summary: 'init project memory requested' });
    this.initInFlight = true;
    try {
      // 已有实质记忆 = 不是第一次：选项语义从「怎么开始」变成「要不要刷新」，避免一声不吭重来一遍
      const hasMemory = await this.hasProjectMemory();
      const answer = await this.requestChoice(
        hasMemory ? 'Project memory already exists (.vs-agent/memory.md). What would you like to do?' : 'How would you like to start?',
        hasMemory
          ? [
              { label: 'Refresh project memory', description: 'I re-scan the project and update memory.md; your manual edits stay' },
              { label: 'Guide me through it again', description: 'Reading map and accompanied stops, same as the first run' },
              { label: 'Cancel', description: 'Leave the memory as it is' },
            ]
          : [
              { label: 'Guide me through it', description: 'I give you a reading map and accompany you stop by stop — you build the mental model yourself (recommended)' },
              { label: 'Summarize for me', description: 'I explore the project and write the overview into project memory' },
              { label: 'I know it already', description: 'Skip initialization and start right away' },
            ]
      );
      this.logger.event('lifecycle', { summary: `init mode chosen: ${answer.slice(0, 100)}` });

      if (answer.startsWith('C.') || answer.includes('未做选择')) {
        this.note('Initialization skipped', 'Click "Init" anytime to start over, or just start chatting.');
        return;
      }
      // 自定义输入视为对所选剧本的补充说明，拼在剧本前面（默认走引导式）
      const isPreset = answer.startsWith('A.') || answer.startsWith('B.');
      const supplement = isPreset ? '' : `补充说明（用户）：${answer}\n\n`;
      const script = hasMemory
        ? answer.startsWith('A.')
          ? INIT_PROMPT
          : GUIDE_PROMPT
        : answer.startsWith('B.')
          ? INIT_PROMPT
          : GUIDE_PROMPT;
      this.sendQueue.enqueue(supplement + script);
    } finally {
      this.initInFlight = false;
    }
  }

  // 已初始化 = memory.md 有超出空模板的实质内容（模板本身在首次对话时自动创建，不算）
  private async hasProjectMemory(): Promise<boolean> {
    const content = (await memoryStore.read()).trim();
    return content.length > 0 && content !== MEMORY_TEMPLATE.trim();
  }

  suggestionStart(id: string, file: string, label?: string): void {
    this.post({ type: 'suggestionStart', id, file, label });
  }

  suggestionEnd(id: string, file: string, content: string | null): void {
    this.post({ type: 'suggestionEnd', id, file, content });
  }

  notice(message: string): void {
    this.post({ type: 'error', message });
  }

  // system prompt = 伙伴人设 + 项目记忆 + 守望上下文
  private async buildSystemPrompt(): Promise<string> {
    let prompt = SYSTEM_PROMPT;

    const memory = await memoryStore.read();
    prompt += `\n\n## 项目记忆（.vs-agent/memory.md）\n${memory.trim() ? memory : '（还没有记忆，对话中学到值得长期记住的事就用 update_memory 建立）'}`;

    // 守望上下文改拉取（2026-12-20）：全量摘要曾逐轮注入这里，但它每次守望分析都变，
    // 放在 system prompt 中间会打穿 DeepSeek 前缀缓存（缓存按前缀块命中，中间一变、
    // 以下整段对话历史全价重算）。换成静态指针——这句话不变，前缀才稳；
    // 模型需要时用 get_suggestions 工具拉最新列表（含「← 用户正在看这条」标记）
    prompt += `

## 守望建议（按需拉取）
代码守望可能已产生建议。用户提到「建议 / 标红 / 这条 / 刚才的提示」等模糊指代时，先用 get_suggestions 拉取最新列表再回答，别凭印象猜。`;

    // 权限模式写进 prompt：让模型别去调用注定被拒的工具，也给用户正确的预期
    const mode = this.permissionMode();
    if (mode === 'discuss') {
      prompt += `\n\n## 当前权限：只读讨论\n你没有 write_file / run_command 的权限（调了也会被直接拒绝）。这一轮只做讨论、分析和给方案，把动手留给用户。update_memory 不受此限——那是你自己的笔记本，值得长期记住的东西随时写。`;
    } else if (mode === 'yolo') {
      prompt += `\n\n## 当前权限：写操作已预授权\n写文件、跑命令不再逐次弹窗，但原则不变：用户明确要求时才动手。`;
    }
    prompt += languageDirective();
    if (learningMode()) {
      prompt += `\n\n${LEARNING_POSTURE}`;
    }
    return prompt;
  }

  // discuss = 只给建议；ask = 写操作弹审批（默认）；yolo = 写操作预授权
  private permissionMode(): 'discuss' | 'ask' | 'yolo' {
    const m = vscode.workspace.getConfiguration('vsAgent').get<string>('permissionMode', 'ask');
    return m === 'discuss' || m === 'yolo' ? m : 'ask';
  }

  // 权限模式 → 工具上下文：缺哪个能力，对应工具在 tools.ts 里默认拒绝（discuss 连弹窗都不会出）
  private buildToolContext(): ToolContext {
    const mode = this.permissionMode();
    const ctx: ToolContext = {
      onFileWritten: (abs) => {
        this.writtenFiles.push(abs);
        this.onFileWrittenLive?.(abs);
      },
      requestAnalysis: (p) => this.onRequestAnalysis?.(p) ?? Promise.resolve('Analysis capability is not connected.'),
      // 选项卡在 discuss 模式下也可用——它就是讨论的一部分
      requestChoice: (q, o) => this.requestChoice(q, o),
      // 守望建议拉取：只读，所有模式可用
      getSuggestions: () => this.sharedContext.summarize(),
    };
    // memory 是 agent 自己的笔记本，不是用户的代码——所有模式都注入。
    // 压缩沉淀（compactNow）和「记住：」指令本来就无视权限模式直写 memory，
    // 独独挡住 update_memory 是拦错了对象（2026-12-20 用户实测：agent 说「记忆我没写权限，你自己改」）
    ctx.memory = memoryStore;
    if (mode === 'discuss') {
      return ctx; // 不注入 requestApproval：写文件、跑命令被工具层拒绝（连弹窗都不会出）
    }
    ctx.requestApproval =
      mode === 'yolo'
        ? (action, detail) => {
            // yolo 自动放行，但每次操作都记 transcript，可审计
            this.logger.event('approval', { turnId: this.currentTurnId, action, detail: detail.slice(0, 500), decision: 'auto (yolo)', summary: `approval auto-granted (yolo): ${action}` });
            return Promise.resolve(true);
          }
        : (action, detail) => {
            this.logger.event('approval', { turnId: this.currentTurnId, action, detail: detail.slice(0, 500), summary: `approval requested: ${action}` });
            return this.requestApproval(action, detail);
          };
    return ctx;
  }

  // 估算压缩阈值该看的「请求实际大小」：elide 后的副本——旧工具输出请求时根本
  // 不发给模型，数它们是幻影重量（2026-12-20：60k 阈值被幻影触发，一天压 6 次）
  private estimateHistoryChars(): number {
    return elideOldToolResults(this.history).reduce(
      (n, m) => n + (typeof m.content === 'string' ? m.content.length : 0) + (m.tool_calls ? JSON.stringify(m.tool_calls).length : 0),
      0
    );
  }

  private compactThresholdChars(): number {
    return vscode.workspace.getConfiguration('vsAgent').get<number>('compactThresholdChars', DEFAULT_COMPACT_THRESHOLD_CHARS);
  }

  // 压缩：历史太长时把旧轮次蒸馏成摘要，近期保持原文（对标 Claude Code 的 compaction）。
  // 同一次蒸馏顺带做记忆沉淀：值得长期记住的条目按分区合并进 memory.md（增量合并，不覆写人类编辑）
  // force = 用户手动触发（跳过长度阈值，但消息数太少仍不压）。返回是否真的压缩了
  private async compactIfNeeded(baseUrl: string, apiKey: string, model: string, force = false, signal?: AbortSignal): Promise<boolean> {
    if (this.history.length <= COMPACT_KEEP_RECENT + 2) {
      return false; // 消息太少，压了也没意义
    }
    if (!force && this.estimateHistoryChars() < this.compactThresholdChars()) {
      return false;
    }
    const old = this.history.slice(1, this.history.length - COMPACT_KEEP_RECENT);
    const recent = this.history.slice(this.history.length - COMPACT_KEEP_RECENT);
    // 开头不能是孤儿 tool 消息（没有对应的 assistant tool_calls 会被 API 拒绝）
    while (recent.length > 0 && recent[0].role === 'tool') {
      recent.shift();
    }
    if (old.length === 0) {
      return false;
    }
    const serialized = old
      .map((m) => `${m.role}: ${(typeof m.content === 'string' ? m.content : '').slice(0, 4000)}`)
      .join('\n\n')
      .slice(0, 100000);
    const memory = await memoryStore.read();
    try {
      const result = await chatCompletion({
        baseUrl,
        apiKey,
        model,
        signal, // 自动压缩在发言流程内：插话打断要能停掉它，否则新消息得干等一整轮
        messages: [
          {
            role: 'user',
            content: `你是对话压缩器。处理以下 AI 结对编程对话，只输出一个 JSON（不要 markdown 围栏、不要解释）：
{"summary": "<按下面的结构写，总篇幅 1500-2500 字>",
"memory": [{"section": "<项目概况|偏好与约定|重要决策|进行中|禁区>", "entry": "<一句话条目>"}]}
summary 的结构（每节都要，没有就写「无」）：
## 用户目标：用户到底在做什么、想要什么（含言外之意）
## 已做决定：定了什么、否决了什么及原因——这是最容易丢又最重要的部分
## 代码与文件状态：哪些文件被看过/改过、当前状态、关键结论（带文件名和位置）
## 待办与悬而未决：接下来要做什么、哪些问题还没答案
## 关键细节：具体方案名、参数、报错、用户原话里的关键约束
memory 只收值得长期记住的内容（项目约定、用户偏好、重要决策带日期、用户拒绝过的建议），琐碎的一次性信息不要收；不要和已有记忆重复；没有就给空数组。

已有项目记忆：
${memory || '(空)'}

对话内容：
${serialized}`,
          },
        ],
      });
      const { content } = result;
      // 落地前最后一道闸：LLM 调用返回后、覆写 history 前用户可能刚打断/clear 过
      if (signal?.aborted) {
        this.logger.event('lifecycle', { summary: 'compaction aborted before applying (interrupted)' });
        return false;
      }
      this.usage.add('compact', result.usage);
      this.logger.event('usage', {
        source: 'compact',
        prompt: result.usage?.promptTokens,
        completion: result.usage?.completionTokens,
        cacheHit: result.usage?.cacheHitTokens,
        cacheMiss: result.usage?.cacheMissTokens,
        summary: `usage compact: ${result.usage?.totalTokens ?? '?'} tokens`,
      });
      const match = content.match(/\{[\s\S]*\}/);
      let parsed: any = null;
      try {
        parsed = match ? JSON.parse(match[0]) : null;
      } catch {
        parsed = null; // 模型没按格式输出时退化为纯摘要，记忆沉淀这轮跳过
      }
      const summary = typeof parsed?.summary === 'string' && parsed.summary.trim() ? parsed.summary.trim() : content;
      const additions = Array.isArray(parsed?.memory)
        ? parsed.memory.filter((m: any) => m && typeof m.section === 'string' && typeof m.entry === 'string')
        : [];
      this.history = [
        this.history[0],
        { role: 'user', content: `${SUMMARY_PREFIX}\n${summary}` },
        ...recent,
      ];
      const added = await memoryStore.appendEntries(additions);
      this.logger.event('lifecycle', {
        summary: `history compacted: ${old.length} messages → summary, ${added} memory entries`,
        memoryAdded: added,
        // 压缩全程落 transcript：摘要质量差以前无法复盘（输入斩头+0.5% 预算就是复盘时才发现的）
        inputChars: serialized.length,
        compactSummary: summary,
        memoryEntries: additions,
      });
      this.post({
        type: 'note',
        title: '🗜 Conversation compacted',
        text: `${old.length} earlier messages were distilled into a summary; recent turns are kept verbatim. The full record remains in the transcript logs.${added > 0 ? `\n\n${added} durable note(s) were also merged into project memory (.vs-agent/memory.md).` : ''}`,
      });
      return true;
    } catch (err) {
      // 打断中止不算失败（history 原样未动），和真正的压缩错误分开记
      this.logger.error(
        signal?.aborted ? 'compaction aborted (interrupted)' : `compaction failed: ${err instanceof Error ? err.message : String(err)}`
      );
      return false;
    }
  }

  // 手动压缩（More 菜单 → Compact now）：不等阈值，用户觉得话题要拐弯/上下文要烂了随时压
  async compactNow(): Promise<void> {
    if (this.running || this.compacting) {
      this.note('Busy', 'Wait for the current run to finish, then compact.');
      return;
    }
    let apiKey = await getApiKey(this.context);
    if (!apiKey) {
      apiKey = await promptForApiKey(this.context);
      if (!apiKey) {
        this.post({ type: 'error', message: 'No API key set. Use the key button above or the "QuietPair: Set API Key" command.' });
        return;
      }
    }
    const config = getConfig();
    this.compacting = true;
    // 与 handleSend 的自动压缩同一套打断语义：挂 currentAbort + 传 signal，
    // clear / 插话能停掉它（否则 clear 后压缩完成会把旧摘要塞回已清空的 history，P2-1）
    const abort = new AbortController();
    this.currentAbort = abort;
    this.logger.event('lifecycle', { summary: 'manual compaction requested' });
    this.note('🗜 Compacting…', 'Distilling earlier turns into a summary; durable notes go into project memory.');
    try {
      const compacted = await this.compactIfNeeded(config.baseUrl, apiKey, config.model, true, abort.signal);
      if (!compacted && !abort.signal.aborted) {
        this.note('Nothing to compact', 'The conversation is still short — automatic compaction kicks in when it grows long.');
      }
    } finally {
      this.compacting = false;
      this.currentAbort = null;
      // 放行压缩期间排进队列的发言（SendQueue 在等这个信号）
      const waiters = this.compactWaiters;
      this.compactWaiters = [];
      for (const resolve of waiters) {
        resolve();
      }
    }
  }

  private companionEnabled(): boolean {
    return vscode.workspace.getConfiguration('vsAgent').get<boolean>('companion.enabled', true);
  }

  private async sendSettings(): Promise<void> {
    const cfg = vscode.workspace.getConfiguration('vsAgent');
    const apiKey = await getApiKey(this.context);
    this.post({
      type: 'settings',
      settings: {
        baseUrl: cfg.get<string>('baseUrl', 'https://api.deepseek.com/v1'),
        model: cfg.get<string>('model', 'deepseek-chat'),
        apiKey: apiKey ?? '',
        permissionMode: cfg.get<string>('permissionMode', 'ask'),
        companionEnabled: cfg.get<boolean>('companion.enabled', true),
        debounceSeconds: cfg.get<number>('companion.debounceSeconds', 10),
        quickTriggerSeconds: cfg.get<number>('companion.quickTriggerSeconds', 3),
        cooldownSeconds: cfg.get<number>('companion.cooldownSeconds', 300),
        responseLanguage: cfg.get<string>('responseLanguage', 'zh'),
        learningMode: cfg.get<boolean>('learningMode', false),
      },
    });
  }

  private async saveSettings(s: Record<string, unknown>): Promise<void> {
    const cfg = vscode.workspace.getConfiguration('vsAgent');
    const baseUrl = String(s.baseUrl ?? '').trim();
    const model = String(s.model ?? '').trim();
    await cfg.update('baseUrl', baseUrl || 'https://api.deepseek.com/v1', vscode.ConfigurationTarget.Global);
    await cfg.update('model', model || 'deepseek-chat', vscode.ConfigurationTarget.Global);
    const mode = ['discuss', 'ask', 'yolo'].includes(String(s.permissionMode)) ? String(s.permissionMode) : 'ask';
    await cfg.update('permissionMode', mode, vscode.ConfigurationTarget.Global);
    await cfg.update('companion.enabled', !!s.companionEnabled, vscode.ConfigurationTarget.Global);
    await cfg.update('companion.debounceSeconds', Math.max(3, Number(s.debounceSeconds) || 10), vscode.ConfigurationTarget.Global);
    await cfg.update('companion.quickTriggerSeconds', Math.max(1, Number(s.quickTriggerSeconds) || 3), vscode.ConfigurationTarget.Global);
    await cfg.update('companion.cooldownSeconds', Math.max(10, Number(s.cooldownSeconds) || 300), vscode.ConfigurationTarget.Global);
    const lang = String(s.responseLanguage) === 'en' ? 'en' : 'zh';
    await cfg.update('responseLanguage', lang, vscode.ConfigurationTarget.Global);
    const prevLearning = learningMode();
    await cfg.update('learningMode', !!s.learningMode, vscode.ConfigurationTarget.Global);
    if (!!s.learningMode !== prevLearning) {
      this.telemetry?.modeSwitched(!!s.learningMode, 'settings');
    }
    const key = String(s.apiKey ?? '').trim();
    if (key) {
      await this.context.secrets.store(API_KEY_SECRET, key);
    } else {
      await this.context.secrets.delete(API_KEY_SECRET);
    }
    this.post({ type: 'settingsSaved' });
    this.postCompanionState();
    await this.sendSettings();
  }

  private postCompanionState(): void {
    this.post({ type: 'companionState', enabled: this.companionEnabled() });
  }

  private post(msg: unknown): void {
    this.view?.webview.postMessage(msg);
  }

  private requestApproval(action: string, detail: string): Promise<boolean> {
    return new Promise((resolve) => {
      const id = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
      this.pendingApprovals.set(id, resolve);
      this.post({ type: 'confirm', id, action, detail });
      // 任务被打断时，悬而未决的审批自动视为拒绝
      this.currentAbort?.signal.addEventListener(
        'abort',
        () => {
          if (this.pendingApprovals.delete(id)) {
            resolve(false);
          }
        },
        { once: true }
      );
    });
  }

  stopRun(): void {
    this.currentAbort?.abort();
    // run 开始前（如 init 的选项卡）currentAbort 还是 null，abort 监听挂不上，
    // 挂起的提问/审批会永远悬着——这里兜底了结；已删除 id 的迟到点选会被安全忽略
    for (const [id, resolve] of this.pendingChoices) {
      this.pendingChoices.delete(id);
      resolve('（用户打断了这次提问，未做选择）');
    }
    for (const [id, resolve] of this.pendingApprovals) {
      this.pendingApprovals.delete(id);
      resolve(false);
    }
  }

  // ask_user 工具的后端：发选项卡到面板，挂起等用户点选/自填；打断时视为跳过
  private requestChoice(question: string, options: { label: string; description?: string }[]): Promise<string> {
    return new Promise((resolve) => {
      const id = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
      this.pendingChoices.set(id, resolve);
      this.post({ type: 'choice', id, question, options });
      this.currentAbort?.signal.addEventListener(
        'abort',
        () => {
          if (this.pendingChoices.delete(id)) {
            resolve('（用户打断了这次提问，未做选择）');
          }
        },
        { once: true }
      );
    });
  }

  private async handleMessage(msg: {
    type: string;
    text?: string;
    id?: string;
    approved?: boolean;
    answer?: string;
    settings?: Record<string, unknown>;
    uriStr?: string;
    index?: number;
    kind?: string;
    name?: string;
    rating?: string;
    target?: { kind?: string; file?: string; excerpt?: string };
    note?: string;
  }): Promise<void> {
    switch (msg.type) {
      case 'send':
        if (msg.text) {
          // 入队即返回：串行消费交给 SendQueue，这里 await 会造成 handleMessage 重入
          this.sendQueue.enqueue(msg.text);
        }
        break;
      case 'approve': {
        if (msg.id) {
          const resolve = this.pendingApprovals.get(msg.id);
          this.pendingApprovals.delete(msg.id);
          resolve?.(!!msg.approved);
          this.logger.event('approval', { turnId: this.currentTurnId, approved: !!msg.approved });
        }
        break;
      }
      case 'choiceAnswer': {
        if (msg.id) {
          const resolve = this.pendingChoices.get(msg.id);
          this.pendingChoices.delete(msg.id);
          const answer = String(msg.answer ?? '');
          resolve?.(answer);
          this.logger.event('user', { summary: `choice answered: ${answer.slice(0, 100)}` });
        }
        break;
      }
      case 'clear':
        await this.clear();
        break;
      case 'compactNow':
        await this.compactNow();
        break;
      // 轻卡上的「Remember it」：用户确认后才落盘（kind 传目标分区，非法值兜底到偏好与约定）
      case 'rememberThis': {
        const text = String(msg.text ?? '').trim();
        if (text) {
          const section = ['禁区', '重要决策', '偏好与约定'].includes(String(msg.kind)) ? String(msg.kind) : '偏好与约定';
          const added = await memoryStore.appendEntries([{ section, entry: `用户指令：${text}` }]);
          this.telemetry?.memoryCommandSaved(section, added > 0);
          this.logger.event('lifecycle', { summary: `memory command saved [${section}]: ${text.slice(0, 100)}` });
          this.note(
            added > 0 ? '✓ Remembered' : 'Already in memory',
            added > 0 ? `Saved to project memory → ${section}. It will steer future runs.` : 'An identical entry is already in project memory.'
          );
        }
        break;
      }
      case 'stop': {
        this.stopRun();
        this.logger.event('interrupt', { summary: 'user pressed stop' });
        // ■ = 全停：排队里的消息一并作废，但必须把原文亮出来，不能静默吞掉
        const discarded = this.sendQueue.discardAll();
        if (discarded.length > 0) {
          this.logger.event('lifecycle', { summary: `stop discarded ${discarded.length} queued message(s)` });
          this.note('🛑 Stopped — queued message(s) discarded', discarded.map((t) => `• ${t.slice(0, 120)}`).join('\n'));
        }
        break;
      }
      case 'setApiKey':
        await vscode.commands.executeCommand('vs-agent.setApiKey');
        break;
      case 'openSettings':
        await vscode.commands.executeCommand('vs-agent.openSettings');
        break;
      case 'getSettings':
        await this.sendSettings();
        break;
      case 'saveSettings':
        if (msg.settings) {
          await this.saveSettings(msg.settings);
        }
        break;
      case 'toggleCompanion': {
        const next = !this.companionEnabled();
        await vscode.workspace
          .getConfiguration('vsAgent')
          .update('companion.enabled', next, vscode.ConfigurationTarget.Global);
        this.postCompanionState();
        break;
      }
      case 'toggleLearning': {
        const next = !learningMode();
        await vscode.workspace
          .getConfiguration('vsAgent')
          .update('learningMode', next, vscode.ConfigurationTarget.Global);
        this.telemetry?.modeSwitched(next, 'quick-toggle');
        // 快切走全局设置，按钮状态经 sendSettings 回推同步（设置页保存也走同一条路）
        await this.sendSettings();
        break;
      }
      case 'uiEvent':
        if (typeof msg.name === 'string') {
          this.onUiEvent?.(msg.name, msg);
        }
        break;
      // 主动反馈三按钮（Good/Bad/Feedback）：只收白名单 rating；note 是文字反馈正文，
      // 纯数据收集落 transcript，不进聊天、不发给模型
      case 'feedback': {
        const rating = msg.rating ?? '';
        const t = msg.target ?? {};
        if (rating === 'up' || rating === 'down' || rating === 'cancel' || rating === 'note') {
          this.telemetry?.feedback(
            rating,
            {
              kind: t.kind === 'suggestion' ? 'suggestion' : 'chat',
              file: typeof t.file === 'string' ? t.file : undefined,
              excerpt: typeof t.excerpt === 'string' ? t.excerpt.slice(0, 120) : undefined,
            },
            typeof msg.note === 'string' ? msg.note.slice(0, 500) : undefined,
          );
        }
        break;
      }
      case 'deepenSuggestion': {
        const kind = msg.kind === 'example' ? 'example' : 'explain';
        if (typeof msg.uriStr === 'string' && typeof msg.index === 'number') {
          this.onDeepenSuggestion?.(msg.uriStr, msg.index, kind);
        }
        break;
      }
      case 'ready':
        this.postCompanionState();
        this.postUsage();
        await this.sendSettings();
        this.replayHistory();
        // webview 重载后前端登记表是空的 activeFile，补发一次，否则重载后新卡可能错显/错隐
        this.postActiveFile(vscode.window.activeTextEditor);
        break;
      case 'openLogs':
        await vscode.commands.executeCommand('vs-agent.openLogs');
        break;
      // Activity 视图打开时拉全量（之后的增量走 activityEvent 实时推送）
      case 'getActivityLog':
        this.post({ type: 'activityLog', entries: this.logger.recent() });
        break;
      case 'initProject':
        await this.initProject();
        break;
      case 'analyzeNow':
        await vscode.commands.executeCommand('vs-agent.analyzeNow');
        break;
      case 'setModel': {
        const m = String(msg.text ?? '').trim();
        if (m) {
          await vscode.workspace.getConfiguration('vsAgent').update('model', m, vscode.ConfigurationTarget.Global);
          await this.sendSettings();
        }
        break;
      }
      case 'setPermissionMode': {
        const mode = String(msg.text ?? '');
        if (mode === 'discuss' || mode === 'ask' || mode === 'yolo') {
          await vscode.workspace.getConfiguration('vsAgent').update('permissionMode', mode, vscode.ConfigurationTarget.Global);
          await this.sendSettings();
        }
        break;
      }
    }
  }

  // 只允许经 SendQueue 调用：串行消费保证了「不在压缩中、不并发」，
  // 这里的 running 分支只是防御——正常路径下入队时已触发打断，pump 等收尾后才轮到下一条
  private async handleSend(text: string): Promise<void> {
    // 结对编程式插话：AI 正在干活时发消息 = 先打断当前任务，再说新的
    if (this.running) {
      this.stopRun();
      await new Promise<void>((resolve) => this.abortWaiters.push(resolve));
    }

    let apiKey = await getApiKey(this.context);
    if (!apiKey) {
      apiKey = await promptForApiKey(this.context);
      if (!apiKey) {
        this.post({ type: 'error', message: 'No API key set. Use the key button above or the "QuietPair: Set API Key" command.' });
        return;
      }
    }

    const config = getConfig();
    this.running = true;
    this.writtenFiles = [];
    this.lastActivity = '';
    this.runBuffer = '';
    this.reasoningBuffer = '';
    const turnId = `chat-${++this.turnCounter}`;
    this.currentTurnId = turnId;
    this.logger.event('user', {
      text,
      turnId,
      learningMode: learningMode(),
      permissionMode: this.permissionMode(),
      summary: `user: ${text.slice(0, 200)}`,
    });
    // 主动记忆指令检测：只给一张可忽略的轻卡（带 Remember it 按钮），
    // 不弹审批、不自动落盘——检测/保存都落埋点，先攒准确率数据再决定要不要更主动
    const memCmd = detectMemoryCommand(text);
    if (memCmd) {
      this.telemetry?.memoryCommandDetected(memCmd.section, memCmd.matched);
      this.post({ type: 'memoryCandidate', text: text.slice(0, 300), section: memCmd.section });
    }
    // 首次运行时建立记忆文件模板，用户能看到「伙伴记了什么」
    if (!(await memoryStore.read()).trim()) {
      await memoryStore.write(MEMORY_TEMPLATE).catch(() => undefined);
    }
    // AbortController 先于自动压缩建立：压缩期间的插话能立刻停掉压缩，
    // 否则用户以为打断了，实际要等压缩+原消息整轮跑完（看起来像排队消息丢了）
    const abort = new AbortController();
    this.currentAbort = abort;
    await this.compactIfNeeded(config.baseUrl, apiKey, config.model, false, abort.signal);
    this.history[0] = { role: 'system', content: await this.buildSystemPrompt() };
    this.post({ type: 'busy', busy: true });
    try {
      await runAgent(text, this.history, { ...config, apiKey, signal: abort.signal }, {
        onToken: (t) => {
          this.runBuffer += t;
          this.post({ type: 'token', text: t });
        },
        onReasoning: (t) => {
          this.reasoningBuffer += t;
          this.post({ type: 'reasoning', text: t });
        },
        onToolStart: (name, args) => {
          this.lastActivity = `Calling ${name}`;
          this.logger.event('tool_call', { turnId, name, args: args.slice(0, 1000), summary: `tool → ${name}` });
          this.post({ type: 'toolStart', name, args });
        },
        onToolResult: (name, result) => {
          this.logger.event('tool_result', { turnId, name, result: result.slice(0, 2000), summary: `tool ✔ ${name}` });
          this.post({ type: 'toolResult', name, result });
        },
        onDone: () => {
          if (this.reasoningBuffer.trim()) {
            this.logger.event('reasoning', { turnId, text: this.reasoningBuffer, summary: `reasoning: ${this.reasoningBuffer.slice(0, 200)}` });
          }
          this.logger.event('assistant', { turnId, text: this.runBuffer, summary: `assistant: ${this.runBuffer.slice(0, 200)}` });
          this.post({ type: 'done' });
        },
        onAborted: () => {
          if (this.reasoningBuffer.trim()) {
            this.logger.event('reasoning', { turnId, text: this.reasoningBuffer, aborted: true, summary: `reasoning (aborted): ${this.reasoningBuffer.slice(0, 200)}` });
          }
          this.logger.event('interrupt', {
            turnId,
            activity: this.lastActivity,
            partial: this.runBuffer.slice(0, 500),
            summary: `interrupted while: ${this.lastActivity || 'thinking'}`,
          });
          this.post({
            type: 'interrupted',
            activity: this.lastActivity || 'Composing reply',
            // 转向还是停止：队列里还有排队的消息 = 用户插话转向，标记要落在被打断的
            // 轮次尾部（用户气泡之前），不能渲染成终态「Stopped」卡（2026-12-20 实测误读）
            steer: this.sendQueue.pendingCount > 0,
          });
        },
        onError: (message) => {
          this.logger.error(message);
          this.post({ type: 'error', message });
        },
        onUsage: (u) => {
          this.usage.add('chat', u);
          this.logger.event('usage', {
            turnId,
            source: 'chat',
            prompt: u.promptTokens,
            completion: u.completionTokens,
            cacheHit: u.cacheHitTokens,
            cacheMiss: u.cacheMissTokens,
            summary: `usage chat: ${u.totalTokens} tokens (in ${u.promptTokens} / out ${u.completionTokens})`,
          });
        },
      }, this.buildToolContext());
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.error(message);
      this.post({ type: 'error', message });
    } finally {
      this.running = false;
      this.currentAbort = null;
      this.post({ type: 'busy', busy: false });
      void this.context.workspaceState.update(HISTORY_KEY, this.history.slice(-HISTORY_PERSIST_LIMIT));
      const waiters = this.abortWaiters;
      this.abortWaiters = [];
      for (const resolve of waiters) {
        resolve();
      }
      if (this.writtenFiles.length > 0) {
        this.onFilesWritten?.([...new Set(this.writtenFiles)]);
        this.writtenFiles = [];
      }
    }
  }

  private getHtml(webview: vscode.Webview): string {
    const nonce = String(Date.now()) + Math.random().toString(36).slice(2);
    const mdrenderUri = webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', 'mdrender.js'));
    const analysisCardsUri = webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', 'analysisCards.js'));
    const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', 'chat.js'));
    const styleUri = webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', 'chat.css'));

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <link href="${styleUri}" rel="stylesheet">
  <title>QuietPair</title>
</head>
<body>
  <div id="topbar">
    <span id="brand">🐾 QuietPair</span>
    <span id="usage-stats" title="Token usage"></span>
    <button id="init-btn" title="Initialize project memory: let the AI explore the project and write it into .vs-agent/memory.md">Init</button>
    <button id="analyze-btn" title="Analyze the current file now (skips debounce/cooldown/dedup, for testing)">Analyze</button>
    <button id="logs-btn" title="Activity view: the unified event stream (chat turns, watch decisions, metrics) with track filters">Activity</button>
    <div id="more-menu-wrap">
      <button id="more-btn" title="More actions: compact the conversation, clear it">More</button>
      <div id="more-menu" class="hidden">
        <button id="compact-btn" title="Distill earlier turns into a summary now (normally automatic when the history grows long)">Compact now</button>
        <button id="clear-btn" class="danger" title="Clear conversation (asks for confirmation; project memory is kept)">Clear conversation</button>
      </div>
    </div>
  </div>
  <div id="settings-view" class="hidden">
    <h3>Settings</h3>
    <label class="field">
      <span>Provider</span>
      <select id="set-provider">
        <option value="openai">OpenAI</option>
        <option value="deepseek">DeepSeek</option>
        <option value="kimi">Kimi (Moonshot)</option>
        <option value="custom">Custom (OpenAI-compatible)</option>
      </select>
    </label>
    <label class="field">
      <span>Base URL</span>
      <input id="set-baseurl" type="text" spellcheck="false">
    </label>
    <label class="field">
      <span>Model</span>
      <input id="set-model" type="text" spellcheck="false">
    </label>
    <label class="field">
      <span>API Key</span>
      <input id="set-apikey" type="password" spellcheck="false" placeholder="sk-...">
    </label>
    <div class="hint">The key is stored in the OS-encrypted SecretStorage, never in any config file; clearing it and saving deletes it.</div>
    <label class="field row">
      <input id="set-companion" type="checkbox">
      <span>Companion watch mode (automatically analyzes the code you are editing)</span>
    </label>
    <label class="field">
      <span>Write permissions (Agent editing files / running commands / writing memory)</span>
      <select id="set-permission">
        <option value="discuss">Discuss only: all write operations disabled, advice only</option>
        <option value="ask">Ask me: confirm each write operation (default)</option>
        <option value="yolo">Pre-authorized: writes go through automatically (each is logged)</option>
      </select>
    </label>
    <label class="field">
      <span>Response language (chat replies and suggestions)</span>
      <select id="set-language">
        <option value="zh">中文</option>
        <option value="en">English</option>
      </select>
    </label>
    <label class="field row">
      <input id="set-learning" type="checkbox">
      <span>Learning mode (chat guides you with questions instead of giving answers; you can always override by asking directly)</span>
    </label>
    <label class="field">
      <span>Typing debounce (seconds)</span>
      <input id="set-debounce" type="number" min="3" step="1">
    </label>
    <label class="field">
      <span>Semantic-trigger debounce (seconds)</span>
      <input id="set-quick" type="number" min="1" step="1">
    </label>
    <label class="field">
      <span>Analysis cooldown (seconds, minimum interval between two LLM analyses)</span>
      <input id="set-cooldown" type="number" min="10" step="1">
    </label>
    <div class="settings-actions">
      <button id="settings-save" class="primary">Save</button>
      <button id="settings-cancel">Cancel</button>
      <span id="settings-status"></span>
    </div>
  </div>
  <div id="activity-view" class="hidden">
    <div id="activity-header">
      <h3>Activity</h3>
      <button id="activity-open-logs" title="Open the full JSONL transcript / Output panel / log folder">Logs…</button>
      <button id="activity-close" title="Back to chat">Close</button>
    </div>
    <div id="activity-filters">
      <button class="chip active" data-track="all">All</button>
      <button class="chip" data-track="chat">Chat</button>
      <button class="chip" data-track="watch">Watch</button>
      <button class="chip" data-track="metrics">Metrics</button>
      <button class="chip" data-track="system">System</button>
    </div>
    <div id="activity-list"></div>
  </div>
  <div id="messages"></div>
  <div id="agent-status" class="hidden"></div>
  <div id="quote-chip" class="hidden"></div>
  <div id="composer">
    <textarea id="input" rows="3" placeholder="Ask the agent… (Enter to send, Shift+Enter for newline)"></textarea>
    <div id="composer-row">
      <button id="companion-btn" title="Companion watch mode: automatically analyze the code you are editing">Watch</button>
      <button id="learn-btn" title="Learning mode: guidance comes as questions and hints; answers stay behind a click">Learn</button>
      <select id="model-select" title="Model (quick switch)"></select>
      <select id="permission-select" title="Write permissions">
        <option value="discuss">discuss</option>
        <option value="ask">ask</option>
        <option value="yolo">yolo</option>
      </select>
      <button id="settings-btn" title="Settings">Settings</button>
      <button id="send" title="Send (Enter)">↑</button>
    </div>
  </div>
  <script nonce="${nonce}" src="${mdrenderUri}"></script>
  <script nonce="${nonce}" src="${analysisCardsUri}"></script>
  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
  }
}
