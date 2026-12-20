/**
 * 分析管线：守望模式的「大脑」，一次深度分析的完整过程。
 *
 * 输入一个文档，产出结构化建议（JSON：行号/级别 L1-L3/说明/修复参考）：
 *   内容截断 + 诊断收集 + 活动轨迹注入（跨文件视野）+ 项目记忆注入
 *   → 模型返回 JSON → parseSuggestions 解析
 *   模型拿不准时可自主调只读工具（read_file / list_files）取证，最多 3 轮，但不能改任何东西。
 *
 * 自带三道节流：
 * - hash 去重：内容没变就不重复分析（force 可跳过）
 * - 冷却闸门：两次真正调 LLM 之间的最小间隔（默认 300s）。冷却内不丢弃，
 *   而是通过 deps.onCooldownDefer 交还给编排层推迟调度（bypassCooldown 可跳过，复审/手动触发用）
 * - 单飞：新分析发起时 abort 掉在途的旧请求
 */

import * as vscode from 'vscode';
import { ChatMessage, TokenUsage, chatCompletion } from '../core/llm';
import { getConfig, languageDirective, learningMode } from '../core/config';
import { readOnlyToolDefinitions, executeReadOnlyTool } from '../agent/tools';
import { COMPANION_PROMPT, LEARNING_COMPANION } from '../agent/prompts';
import { memoryStore } from '../memory/store';
import { Suggestion, SuggestionLevel } from './annotations';
import { ActivityTracker } from './activity';
import { LineDiff, lineDiff } from '../core/lineDiff';
import { buildAnchor } from '../core/anchor';
import { filterDuplicates } from './dupFilter';

const MAX_CONTEXT_CHARS = 40000;
const MAX_DIAGNOSTICS = 20;
const MAX_TOOL_STEPS = 3;

export interface AnalyzerDeps {
  getApiKey(): Promise<string | undefined>;
  onAnalysisStart(id: string, file: string, label: string): void;
  onAnalysisEnd(id: string, file: string, uri: vscode.Uri, suggestions: Suggestion[], rawText: string | null): void;
  onNotice(message: string): void;
  onDebug?(event: string, data: Record<string, unknown>): void;
  onUsage?(usage: TokenUsage): void;
  /** 冷却闸门拦截时调用：由编排层决定推迟调度（届时用最新内容重来，hash 去重依然生效） */
  onCooldownDefer(waitMs: number): void;
}

/** 单条建议的字段规范化：parse 与 salvage 同一口径（非法行号归 undefined，未知级别归 L1） */
function normalizeSuggestion(s: any): Suggestion | null {
  if (!s || typeof s.title !== 'string' || typeof s.detail !== 'string') {
    return null;
  }
  let level: SuggestionLevel = 1;
  if (s.level === 2 || s.level === 3) {
    level = s.level;
  } else if (s.severity === 'warning') {
    level = 2;
  }
  return {
    line: typeof s.line === 'number' && s.line >= 1 ? Math.floor(s.line) : undefined,
    level,
    title: String(s.title),
    detail: String(s.detail),
    fix: typeof s.fix === 'string' && s.fix.trim() ? s.fix : undefined,
    reflect: typeof s.reflect === 'string' && s.reflect.trim() ? s.reflect : undefined,
    // 原始 quote 原样带出，由 analyzer 校验后提升为 anchor（校验不过降级行号截取弱锚）
    quote: typeof s.quote === 'string' && s.quote.trim() ? s.quote : undefined,
  };
}

/** 解析模型返回的 JSON 建议；完全无法解析时返回 null（区别于「没有问题」的空数组） */
export function parseSuggestions(text: string): Suggestion[] | null {
  const match = text.match(/\{[\s\S]*\}/);
  if (!match) {
    return null;
  }
  try {
    const obj = JSON.parse(match[0]);
    if (!obj || !Array.isArray(obj.suggestions)) {
      return null;
    }
    return obj.suggestions
      .map(normalizeSuggestion)
      .filter((s: Suggestion | null): s is Suggestion => s !== null);
  } catch {
    return null;
  }
}

/**
 * 截断打捞：输出被 max_tokens 切掉时（finish_reason=length），完整 JSON 必然解析失败，
 * 但已写完的建议对象是闭合的。扫出所有完整 {...} 逐个解析，救回合法建议。
 * 扫描是迷你 JSON 状态机：字符串内的花括号/转义不影响深度计数。
 * 2026-12-19 实测：推理模型的 reasoning 吃掉输出预算，两条建议写好一条半，整条被切。
 */
export function salvageSuggestions(text: string): Suggestion[] {
  // 栈式配对：每个 { 压栈起始位置，} 弹出即得一个完整对象——任意深度的闭合对象都收
  //（外层 {"suggestions":[ 通常被截断不闭合，救的是数组里 depth 更深的建议对象）
  const objects: string[] = [];
  const stack: number[] = [];
  let inStr = false;
  let esc = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      if (esc) {
        esc = false;
      } else if (c === '\\') {
        esc = true;
      } else if (c === '"') {
        inStr = false;
      }
      continue;
    }
    if (c === '"') {
      inStr = true;
    } else if (c === '{') {
      stack.push(i);
    } else if (c === '}') {
      const s = stack.pop();
      if (s !== undefined) {
        objects.push(text.slice(s, i + 1));
      }
    }
  }
  const out: Suggestion[] = [];
  for (const raw of objects) {
    try {
      const s = normalizeSuggestion(JSON.parse(raw));
      if (s) {
        out.push(s);
      }
    } catch {
      // 半截/破损对象跳过——打捞只救完整的，不造半成品建议
    }
  }
  return out;
}

export class Analyzer {
  private lastHash = new Map<string, number>();
  // 上次分析版本的全文快照（配合 lineDiff 给复审 prompt 提供变更集线索——
  // Critique 式 diff 对齐的资产，见 docs/design/suggestion-identity.md「已有工作对照」）
  private lastContent = new Map<string, string>();
  // 上轮完整建议（含被抑制的）——重复抑制的比对基线与 prompt 注入材料（dupFilter.ts）
  private lastSuggestions = new Map<string, Suggestion[]>();
  // 每文件的逃逸计数表（dupKey → 连续被压轮数）
  private dupStreak = new Map<string, Map<string, number>>();
  private lastAnalysisAt = 0;
  private controller: AbortController | undefined;
  // 真正在跑 LLM 分析（单飞语义下，手动入口应拦重击而不是 abort 重跑白烧 token）
  private inFlight = false;
  private counter = 0;
  private keyWarned = false;

  get isAnalyzing(): boolean {
    return this.inFlight;
  }

  constructor(private readonly deps: AnalyzerDeps, private readonly activity?: ActivityTracker) {}

  /** 自上次分析以来该文档是否有实质变化（hash 去重判断） */
  hasUnanalyzedChanges(doc: vscode.TextDocument): boolean {
    return this.lastHash.get(doc.uri.toString()) !== this.hash(doc.getText());
  }

  /** 当前内容与上次分析版本的行级 diff；无分析基线返回 undefined，完全一致返回 null */
  diffVsLastAnalysis(doc: vscode.TextDocument): LineDiff | null | undefined {
    const old = this.lastContent.get(doc.uri.toString());
    return old === undefined ? undefined : lineDiff(old, doc.getText());
  }

  /** 中止在途的分析请求（dispose 时调用） */
  abortInFlight(): void {
    this.controller?.abort();
  }

  // 冷却：两次真正调 LLM 之间的最小间隔。写写停停的节奏下，停笔触发不丢弃，
  // 而是推迟到冷却结束——到时用最新内容分析（hash 去重依然生效）。
  // 有了活动轨迹 + 保存分诊后，深度分析进一步降频：默认 300s（5 分钟）低频开口
  private cooldownMs(): number {
    const seconds = vscode.workspace.getConfiguration('vsAgent').get<number>('companion.cooldownSeconds', 300);
    return Math.max(10, seconds) * 1000;
  }

  /** 距冷却结束还剩多少毫秒（<= 0 表示不在冷却期）；给开口决策层（decision.ts）用 */
  cooldownWaitMs(): number {
    return this.cooldownMs() - (Date.now() - this.lastAnalysisAt);
  }

  /** 距上次真正发起深度分析的秒数（分诊的硬地板与 prompt 上下文用） */
  secondsSinceLastAnalysis(): number {
    return this.lastAnalysisAt === 0 ? Number.POSITIVE_INFINITY : (Date.now() - this.lastAnalysisAt) / 1000;
  }

  /** 该文件上轮分析产出的未解决建议数（分诊 prompt 上下文） */
  openSuggestionCount(doc: vscode.TextDocument): number {
    return this.lastSuggestions.get(doc.uri.toString())?.length ?? 0;
  }

  private hash(text: string): number {
    let h = 5381;
    for (let i = 0; i < text.length; i++) {
      h = ((h << 5) + h + text.charCodeAt(i)) | 0;
    }
    return h;
  }

  /**
   * 跑一次完整分析，返回本次产出的建议；null = 没有产出新分析（未变化 / 被打断 / 无 key / 冷却推迟）。
   * opts.bypassCooldown：复审、手动触发、分诊叫醒等「现在就要看」的场景不受冷却限制。
   * opts.force：内容没变也分析（测试 prompt/链路时需要）。
   * opts.turnId：编排层发的 watch-N，用作本次分析的 id，让「决策→分析→标注」在日志里圈成一个闭环。
   */
  async analyze(
    doc: vscode.TextDocument,
    label: string,
    extraNote?: string,
    opts?: { bypassCooldown?: boolean; force?: boolean; turnId?: string; suppressDuplicates?: boolean },
  ): Promise<Suggestion[] | null> {
    const turnId = opts?.turnId;
    const full = doc.getText();
    const hash = this.hash(full);
    const docKey = doc.uri.toString();
    if (!opts?.force && this.lastHash.get(docKey) === hash) {
      this.deps.onDebug?.('skip', { file: vscode.workspace.asRelativePath(doc.uri), reason: 'unchanged', turnId });
      return null;
    }

    // 冷却闸门：距上次分析太近就交还编排层推迟到冷却结束，届时用最新内容重来
    if (!opts?.bypassCooldown) {
      const wait = this.cooldownMs() - (Date.now() - this.lastAnalysisAt);
      if (wait > 0) {
        this.deps.onDebug?.('gate', { result: 'cooldown', waitMs: wait, turnId, summary: `gate: cooldown → wait ${Math.round(wait / 1000)}s` });
        this.deps.onCooldownDefer(wait);
        return null;
      }
    }

    const apiKey = await this.deps.getApiKey();
    if (!apiKey) {
      if (!this.keyWarned) {
        this.keyWarned = true;
        this.deps.onNotice('Companion mode needs an API key. Open Settings below to set one.');
      }
      return null;
    }

    this.controller?.abort();
    const controller = new AbortController();
    this.controller = controller;
    this.inFlight = true;
    this.lastAnalysisAt = Date.now(); // 从发起请求开始计冷却，失败也计，避免报错时连环重试

    const relPath = vscode.workspace.asRelativePath(doc.uri);
    const content =
      full.length > MAX_CONTEXT_CHARS
        ? `${full.slice(0, MAX_CONTEXT_CHARS)}\n... (truncated, ${full.length} chars total)`
        : full;
    const diagnostics = vscode.languages
      .getDiagnostics(doc.uri)
      .filter((d) => d.severity <= vscode.DiagnosticSeverity.Warning && d.source !== 'QuietPair')
      .slice(0, MAX_DIAGNOSTICS)
      .map((d) => `- line ${d.range.start.line + 1} [${vscode.DiagnosticSeverity[d.severity]}]: ${d.message}`)
      .join('\n');

    // 分层观测第一层：用户最近的活动轨迹（本地统计，零 token），让建议有跨文件视野
    const recentActivity = this.activity?.summarize();
    const activityText = recentActivity
      ? `\nRecent editing activity (the user's work context; may reveal cross-file issues like a changed signature with stale callers — but only report issues visible in the current file):\n${recentActivity}\n`
      : '';

    // 重复抑制（自动守望）：上轮建议标题注入 prompt，让模型用语义判断「这是同一个问题」——
    // 字符串匹配抓不到措辞漂移（实测同一问题 5 轮 5 种说法），模型自己能
    const prevForPrompt = opts?.suppressDuplicates ? this.lastSuggestions.get(docKey) : undefined;
    const prevText = prevForPrompt?.length
      ? `\nPreviously reported for this file (the user has already seen these; do NOT report the same issue again unless the relevant code got materially worse — rewording an old finding is still a repeat):\n${prevForPrompt
          .slice(0, 8)
          .map((s) => `- [L${s.level}] ${s.title}${s.line ? ` (was line ${s.line})` : ''}`)
          .join('\n')}\nIf everything you find is a repeat, reply NO_ISSUES.\n`
      : '';

    const userMessage = `${extraNote ? `${extraNote}\n\n` : ''}File: ${relPath} (${doc.languageId}, ${doc.lineCount} lines)
${prevText}
${activityText}
Diagnostics:
${diagnostics || '(none)'}

Current content:
\`\`\`
${content}
\`\`\``;

    const id = turnId ?? `sug-${++this.counter}`;
    this.deps.onAnalysisStart(id, relPath, label);

    // 项目记忆注入：建议可以引用项目约定/决策，而不只是通用判断
    const memory = await memoryStore.read();
    let system =
      (memory.trim()
        ? `${COMPANION_PROMPT}\n\n## 项目记忆（这个项目的背景知识与约定，判断时参考）\n${memory}`
        : COMPANION_PROMPT) + languageDirective();
    // 学习模式：L1/L2 留白（detail 给方向不剧透），L3 豁免
    if (learningMode()) {
      system += `\n\n${LEARNING_COMPANION}`;
    }
    const messages: ChatMessage[] = [
      { role: 'system', content: system },
      { role: 'user', content: userMessage },
    ];

    try {
      const { baseUrl, model } = getConfig();
      let answer = '';
      let reasoningAll = '';
      let finishReason: string | undefined;
      // 工具循环：模型拿不准时可调只读工具取证，最多 3 轮；最后一轮收走工具，必须给出 JSON
      for (let step = 0; step <= MAX_TOOL_STEPS; step++) {
        const result = await chatCompletion({
          baseUrl,
          apiKey,
          model,
          messages,
          tools: step < MAX_TOOL_STEPS ? readOnlyToolDefinitions : undefined,
          // 建议 JSON 结构大（5 条 × quote/fix/reflect），推理模型还有 reasoning 开销：
          // 网关默认预算偏小会被截断（2026-12-19 实测），显式给足
          maxTokens: 16384,
          signal: controller.signal,
        });
        if (controller.signal.aborted) {
          return null;
        }
        finishReason = result.finishReason ?? finishReason;
        if (result.reasoning) {
          reasoningAll += `${result.reasoning}\n`;
        }
        if (result.usage) {
          this.deps.onUsage?.(result.usage);
        }
        if (result.toolCalls.length === 0) {
          answer = result.content;
          break;
        }
        messages.push({
          role: 'assistant',
          content: result.content || null,
          tool_calls: result.toolCalls.map((tc) => ({
            id: tc.id,
            type: 'function' as const,
            function: { name: tc.name, arguments: tc.arguments },
          })),
        });
        for (const tc of result.toolCalls) {
          this.deps.onDebug?.('tool', { name: tc.name, args: tc.arguments.slice(0, 500), turnId: id, summary: `companion tool → ${tc.name}` });
          const out = await executeReadOnlyTool(tc.name, tc.arguments);
          messages.push({ role: 'tool', tool_call_id: tc.id, content: out });
        }
      }
      if (controller.signal.aborted) {
        return null;
      }
      // 守望的思考流（推理模型才有）：作为 companion 事件落 transcript，watch 轨道可见
      if (reasoningAll.trim()) {
        this.deps.onDebug?.('reasoning', {
          turnId: id,
          text: reasoningAll.trim(),
          summary: `companion reasoning: ${reasoningAll.trim().slice(0, 200)}`,
        });
      }
      this.lastHash.set(docKey, hash);
      this.lastContent.set(docKey, full);

      const trimmed = answer.trim();
      let parsed = trimmed ? parseSuggestions(trimmed) : [];
      if (parsed === null) {
        // 截断打捞：完整 JSON 被切（典型是 max_tokens 顶到头）时，救回已闭合的建议对象
        const salvaged = salvageSuggestions(trimmed);
        if (salvaged.length > 0) {
          this.deps.onDebug?.('salvage', {
            turnId: id,
            recovered: salvaged.length,
            finishReason,
            summary: `salvage: recovered ${salvaged.length} suggestion(s) from truncated output (finish=${finishReason ?? '?'})`,
          });
          parsed = salvaged;
        }
      }
      if (parsed !== null) {
        // 内容锚落位（设计：suggestion-identity D2）：quote 校验通过=强锚，否则行号截取弱锚兜底
        let strong = 0, weak = 0, quoteRejected = 0;
        for (const s of parsed) {
          const hadQuote = !!s.quote;
          const anchor = buildAnchor(s.quote, s.line, full);
          if (anchor) {
            s.anchor = anchor;
            if (anchor.strength === 'strong') strong++; else weak++;
          }
          if (hadQuote && anchor?.strength !== 'strong') quoteRejected++;
          delete s.quote; // 唯一事实源是 anchor，原始 quote 不外流
        }
        this.deps.onDebug?.('anchor', {
          turnId: id,
          strong,
          weak,
          none: parsed.length - strong - weak,
          quoteRejected,
          summary: `anchors: ${strong} strong / ${weak} weak / ${parsed.length - strong - weak} none (quote rejected: ${quoteRejected})`,
        });
        // 重复抑制兜底（自动守望）：prompt 注入是主防线，这里是语义防线漏网时的硬过滤。
        // 比对基线始终是上轮完整结果（含被压的），逃逸计数随过滤原地更新
        let out = parsed;
        if (opts?.suppressDuplicates) {
          const streak = this.dupStreak.get(docKey) ?? new Map<string, number>();
          this.dupStreak.set(docKey, streak);
          const r = filterDuplicates(this.lastSuggestions.get(docKey), parsed, streak);
          if (r.suppressed.length > 0 || r.escaped.length > 0) {
            this.deps.onDebug?.('dup', {
              turnId: id,
              suppressed: r.suppressed.map((s) => s.title.slice(0, 40)),
              escaped: r.escaped.map((s) => s.title.slice(0, 40)),
              kept: r.kept.length,
              summary: `dup-filter: ${r.suppressed.length} suppressed, ${r.escaped.length} escaped, ${r.kept.length} kept`,
            });
          }
          out = r.kept;
        }
        this.lastSuggestions.set(docKey, parsed);
        this.deps.onAnalysisEnd(id, relPath, doc.uri, out, null);
        return out;
      } else if (/NO_ISSUES/i.test(trimmed)) {
        // 模型确认没有问题了：上轮建议全部失效（修复或不再适用），比对基线清零
        this.lastSuggestions.set(docKey, []);
        this.dupStreak.get(docKey)?.clear();
        this.deps.onAnalysisEnd(id, relPath, doc.uri, [], null);
      } else {
        // rawFallback：打捞也救不了。finishReason 随事件落盘——length=预算切（打捞已尽力/对象全没闭合），
        // stop=模型自己停（格式没遵循），两者的修法不同，不记下来下次还是抓瞎
        this.deps.onDebug?.('raw', { turnId: id, finishReason, summary: `raw fallback (finish=${finishReason ?? '?'})` });
        this.deps.onAnalysisEnd(id, relPath, doc.uri, [], trimmed);
      }
      return [];
    } catch (err) {
      this.deps.onAnalysisEnd(id, relPath, doc.uri, [], null);
      if (!controller.signal.aborted) {
        this.deps.onNotice(`Companion analysis failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      return [];
    } finally {
      this.inFlight = false;
    }
  }
}
