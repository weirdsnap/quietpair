/**
 * 重复建议抑制（2026-12-19 日志实证驱动）：
 * 用户写代码期间，守望每轮重跑全量分析，同一未修问题跨轮重复上报——
 * 实测同一文件 6 轮分析，「IDE 没读 C++17」换了 5 种措辞出现 5 次，token 白烧、
 * 卡片反复顶更新让用户以为有新内容。
 *
 * 身份判定：锚的代码片段（quote 归一化）是同问题最稳定的信号——模型措辞漂移大，
 * 但指认的代码基本不变；无锚建议退化行号 ±10 窗口。级别不同算新问题（恶化/缓解要让用户知道）。
 *
 * 逃逸机制：连续被压 N 轮后放行一次——被压不代表不存在，用户有权周期性看到提醒；
 * 真修复后建议自然从新结果里消失，计数随之清零。
 *
 * 只挂自动守望路径（analyzeActive）；复审（修没修好的判定）和手动 Analyze 不过滤。
 */

import { Suggestion } from './annotations';

/** 连续抑制多少轮后放行一次 */
export const DUP_ESCAPE_ROUNDS = 3;
/** 无锚建议的行号容差：同一问题随编辑漂移在窗口内算重复 */
export const DUP_LINE_WINDOW = 10;

function normQuote(t: string): string {
  return t.replace(/\s+/g, ' ').trim();
}

/** next 与 prev 是否同一问题（同级 + 同代码片段 / 同级 + 行号窗口内） */
export function isDuplicateOf(next: Suggestion, prev: Suggestion): boolean {
  if (next.level !== prev.level) {
    return false;
  }
  const nq = next.anchor?.quote ? normQuote(next.anchor.quote) : undefined;
  const pq = prev.anchor?.quote ? normQuote(prev.anchor.quote) : undefined;
  if (nq && pq) {
    return nq === pq;
  }
  if (next.line !== undefined && prev.line !== undefined) {
    return Math.abs(next.line - prev.line) <= DUP_LINE_WINDOW;
  }
  return false;
}

/** 逃逸计数用的稳定键：有锚按锚，无锚按级别+行号（漂移断键=放行，恰好符合逃逸语义） */
export function dupKey(s: Suggestion): string {
  if (s.anchor?.quote) {
    return `a:${s.level}:${normQuote(s.anchor.quote)}`;
  }
  return `l:${s.level}@${s.line ?? '?'}`;
}

export interface DupFilterResult {
  kept: Suggestion[];
  suppressed: Suggestion[];
  /** 因连续被压达到逃逸轮数而放行的 */
  escaped: Suggestion[];
}

/**
 * 用上轮建议过滤本轮重复。streak 是调用方持有的逃逸计数表（dupKey → 连续被压轮数），
 * 原地更新；prev 为 undefined（首轮）时全量放行。
 */
export function filterDuplicates(
  prev: Suggestion[] | undefined,
  next: Suggestion[],
  streak: Map<string, number>,
): DupFilterResult {
  const kept: Suggestion[] = [];
  const suppressed: Suggestion[] = [];
  const escaped: Suggestion[] = [];
  const seenKeys = new Set<string>();

  for (const s of next) {
    const key = dupKey(s);
    seenKeys.add(key);
    const dup = prev?.some((p) => isDuplicateOf(s, p)) ?? false;
    if (!dup) {
      streak.delete(key);
      kept.push(s);
      continue;
    }
    const n = (streak.get(key) ?? 0) + 1;
    if (n >= DUP_ESCAPE_ROUNDS) {
      streak.delete(key);
      escaped.push(s);
      kept.push(s);
    } else {
      streak.set(key, n);
      suppressed.push(s);
    }
  }
  // 已修复/已消失的问题：计数清零，下次再出现按新问题对待
  for (const key of [...streak.keys()]) {
    if (!seenKeys.has(key)) {
      streak.delete(key);
    }
  }
  return { kept, suppressed, escaped };
}
