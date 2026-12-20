/**
 * 保存分诊：分层观测的第二层「速记员」。
 *
 * 用户主动保存是「这段写完了」的高质量信号。用一次极小调用（输入几百 token、输出 1 个词）
 * 判断值不值得叫醒深度分析（默认冷却 5 分钟，单次成本远高于分诊）：
 * - 自上次分析以来没有实质变化 → 直接跳过（hash 判断，零成本）
 * - 分诊本身限频 30s，防连续保存/保存格式化连环触发
 * - 分诊可以用更便宜的模型（vsAgent.triageModel），不配置就复用主模型
 * - 回答 YES → 绕过冷却直接叫醒深度分析
 */

import * as vscode from 'vscode';
import { TokenUsage, chatCompletion } from '../core/llm';
import { getConfig } from '../core/config';
import { Analyzer } from './analyzer';
import { ActivityTracker } from './activity';

const TRIAGE_THROTTLE_MS = 30000;
// 叫醒硬地板：距上次深度分析不足 2 分钟的保存，分诊都不必问（12-19 实测：
// wake 率 71%，最快一次分析后 1.3 分钟又被叫醒，产出全是重复建议）
const WAKE_MIN_INTERVAL_MS = 120000;

export interface SaveTriageDeps {
  getApiKey(): Promise<string | undefined>;
  isBusy(): boolean;
  isEnabled(): boolean;
  onDebug?(event: string, data: Record<string, unknown>): void;
  onUsage?(usage: TokenUsage): void;
  /** 一次性成本提示等轻量通知（面板 muted 提示，不弹窗） */
  onNotice?(message: string): void;
  /** 分诊叫醒深度分析时领取 watch-N（由编排层统一发号，和常规触发同一序列） */
  nextTurnId?(): string;
}

export class SaveTriage implements vscode.Disposable {
  private lastTriageAt = 0;
  private costHinted = false;
  private readonly listener: vscode.Disposable;

  constructor(
    private readonly deps: SaveTriageDeps,
    private readonly analyzer: Analyzer,
    private readonly activity?: ActivityTracker,
  ) {
    this.listener = vscode.workspace.onDidSaveTextDocument((doc) => {
      // 工作区外的文件（全局日志、临时打开的外部文件）不进守望管道
      if (doc.uri.scheme === 'file' && vscode.workspace.getWorkspaceFolder(doc.uri)) {
        void this.triageOnSave(doc);
      }
    });
  }

  private async triageOnSave(doc: vscode.TextDocument): Promise<void> {
    if (!this.deps.isEnabled() || this.deps.isBusy()) {
      return;
    }
    if (!vscode.workspace.getConfiguration('vsAgent').get<boolean>('companion.saveTriage', true)) {
      return;
    }
    // 自上次分析以来没有实质变化 → 没有可分诊的
    if (!this.analyzer.hasUnanalyzedChanges(doc)) {
      this.deps.onDebug?.('triage', { result: 'unchanged-skip', file: vscode.workspace.asRelativePath(doc.uri) });
      return;
    }
    // 分诊本身限频 30s，防连续保存/保存格式化连环触发
    const wait = TRIAGE_THROTTLE_MS - (Date.now() - this.lastTriageAt);
    if (wait > 0) {
      this.deps.onDebug?.('triage', { result: 'throttled', waitMs: wait });
      return;
    }
    // 叫醒硬地板：刚分析完不久，一次保存大概率只是中途状态，不值得再烧一轮深度分析
    const agoSec = this.analyzer.secondsSinceLastAnalysis();
    if (agoSec * 1000 < WAKE_MIN_INTERVAL_MS) {
      this.deps.onDebug?.('triage', { result: 'recent-skip', agoSec: Math.round(agoSec), summary: `triage: 距上次分析 ${Math.round(agoSec)}s，硬地板拦截` });
      return;
    }
    const apiKey = await this.deps.getApiKey();
    if (!apiKey) {
      return;
    }
    this.lastTriageAt = Date.now();

    const rel = vscode.workspace.asRelativePath(doc.uri);
    const openCount = this.analyzer.openSuggestionCount(doc);
    const stats = this.activity?.fileStats(rel);
    const diagnostics = vscode.languages
      .getDiagnostics(doc.uri)
      .filter((d) => d.severity <= vscode.DiagnosticSeverity.Warning && d.source !== 'QuietPair')
      .slice(0, 5)
      .map((d) => `- line ${d.range.start.line + 1} [${vscode.DiagnosticSeverity[d.severity]}]: ${d.message}`)
      .join('\n');
    const { baseUrl, model } = getConfig();
    // 分诊可以用更便宜的模型（vsAgent.triageModel），不配置就复用主模型
    const triageModel = vscode.workspace.getConfiguration('vsAgent').get<string>('triageModel', '').trim() || model;
    // 推理模型判 YES/NO：reasoning 照烧 completion 预算（实测分诊中位 3.6k tokens/次），
    // 一次性提示用户可配便宜模型。会话内只提一次，不打扰
    if (!this.costHinted && !vscode.workspace.getConfiguration('vsAgent').get<string>('triageModel', '').trim() && /reasoner|(?:^|[-/])r1|(?:^|[-/])o[13]/i.test(model)) {
      this.costHinted = true;
      this.deps.onNotice?.(`Tip: 保存分诊正在用推理模型 ${model} 判 YES/NO（每次约 3-4k tokens）。在设置里配 vsAgent.triageModel 为便宜的非推理模型可省下这笔开销。`);
    }
    try {
      const { content, usage } = await chatCompletion({
        baseUrl,
        apiKey,
        model: triageModel,
        messages: [
          {
            role: 'user',
            content: `你是代码审查的分诊员。用户刚保存了文件，判断现在是否值得叫一次深度代码审查（成本较高）。

刚保存：${rel}${stats ? `（近期编辑 +${stats.added}/-${stats.removed} 字符）` : ''}
诊断信息：
${diagnostics || '(无)'}
用户最近活动：
${this.activity?.summarize() || '(无)'}
背景：该文件当前还有 ${openCount} 条未处理的审查建议；用户正在持续编辑中。

值得（YES）的情况：改动量大、结构性修改（重构/新功能）、有新的诊断错误、可能涉及跨文件联动。
不值得（NO）的情况：纯格式化、注释或文案微调、改动量极小、
  用户还在写作中途（未完成代码是常态，不是错误）、
  未处理建议已经覆盖了当前改动区域（重复审查没有新信息）。
拿不准就答 NO——漏一次的代价是晚几分钟，错答 YES 的代价是一轮昂贵的全量分析和重复打扰。
只回答 YES 或 NO。`,
          },
        ],
      });
      if (usage) {
        this.deps.onUsage?.(usage);
      }
      const wake = /^\s*yes/i.test(content);
      const turnId = wake ? this.deps.nextTurnId?.() : undefined;
      this.deps.onDebug?.('triage', {
        file: rel,
        decision: wake ? 'wake' : 'skip',
        answer: content.trim().slice(0, 20),
        turnId,
        summary: `triage: ${rel} → ${wake ? '叫醒守望' : '不值得'}`,
      });
      if (wake) {
        // 分诊说值得：绕过冷却直接分析（哈希去重仍生效，上面已确认有变化）；
        // 自动路径同样启用重复抑制，避免保存连环触发时同一问题反复上报
        await this.analyzer.analyze(doc, `Reviewing saved ${rel}…`, undefined, { bypassCooldown: true, turnId, suppressDuplicates: true });
      }
    } catch (err) {
      this.deps.onDebug?.('triage', { file: rel, decision: 'error', error: err instanceof Error ? err.message : String(err) });
    }
  }

  dispose(): void {
    this.listener.dispose();
  }
}
