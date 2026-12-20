/**
 * 重复建议抑制（2026-12-19 日志实证：同一未修问题跨 6 轮分析换措辞重复上报）。
 * 身份=同级+同代码片段锚（模型措辞漂移但指的代码不变）；无锚退化行号窗口；
 * 连续被压 3 轮放行一次（用户有权周期性看到提醒）；修复消失后计数清零。
 */
import { describe, it, expect } from 'vitest';
import { filterDuplicates, isDuplicateOf, dupKey, DUP_ESCAPE_ROUNDS } from '../../src/companion/dupFilter';
import { Suggestion } from '../../src/companion/annotations';

function sug(partial: Partial<Suggestion> & { title: string }): Suggestion {
  return { level: 1, detail: 'd', ...partial };
}

function anchored(quote: string, level: 1 | 2 | 3 = 2): Suggestion {
  return sug({ title: 't', level, anchor: { quote, strength: 'strong', lines: [1], tier: 'exact' } });
}

describe('isDuplicateOf 身份判定', () => {
  it('同级 + 同代码片段锚（措辞不同）= 重复', () => {
    const a = anchored('std::scoped_lock lock(m);', 2);
    const b = { ...anchored('std::scoped_lock  lock(m);', 2), title: '完全不同的措辞' };
    expect(isDuplicateOf(a, b)).toBe(true);
  });

  it('同代码片段但级别不同 = 新问题（恶化/缓解要让用户知道）', () => {
    expect(isDuplicateOf(anchored('x();', 1), anchored('x();', 2))).toBe(false);
  });

  it('不同代码片段 = 不重复', () => {
    expect(isDuplicateOf(anchored('a();'), anchored('b();'))).toBe(false);
  });

  it('无锚：同级 + 行号窗口内 = 重复，漂移出窗口 = 不重复', () => {
    const a = sug({ title: 'x', level: 1, line: 100 });
    expect(isDuplicateOf(a, sug({ title: 'y', level: 1, line: 108 }))).toBe(true);
    expect(isDuplicateOf(a, sug({ title: 'y', level: 1, line: 115 }))).toBe(false);
  });

  it('无锚无行号：无法判定 = 不重复（误放优于误杀）', () => {
    expect(isDuplicateOf(sug({ title: 'x' }), sug({ title: 'x' }))).toBe(false);
  });
});

describe('filterDuplicates 过滤与逃逸', () => {
  it('首轮（无上轮基线）全量放行', () => {
    const streak = new Map<string, number>();
    const r = filterDuplicates(undefined, [anchored('a();')], streak);
    expect(r.kept).toHaveLength(1);
    expect(r.suppressed).toHaveLength(0);
  });

  it('重复的被压、新的放行；连续被压 3 轮后逃逸放行一次', () => {
    const streak = new Map<string, number>();
    const old = anchored('std::scoped_lock lock(m);', 2);
    let prev = [old];

    // 第 1、2 轮重复：被压
    for (let i = 0; i < DUP_ESCAPE_ROUNDS - 1; i++) {
      const r = filterDuplicates(prev, [{ ...old, title: `措辞 ${i}` }], streak);
      expect(r.suppressed).toHaveLength(1);
      expect(r.kept).toHaveLength(0);
      prev = [{ ...old, title: `措辞 ${i}` }];
    }
    // 第 3 轮：逃逸放行
    const r3 = filterDuplicates(prev, [{ ...old, title: '措辞 3' }], streak);
    expect(r3.escaped).toHaveLength(1);
    expect(r3.kept).toHaveLength(1);
    // 逃逸后计数清零：下一轮重新被压
    const r4 = filterDuplicates(prev, [{ ...old, title: '措辞 4' }], streak);
    expect(r4.suppressed).toHaveLength(1);
  });

  it('问题修复消失后计数清零，再出现按新问题对待', () => {
    const streak = new Map<string, number>();
    const s = anchored('a();');
    filterDuplicates([s], [s], streak); // 压 1
    expect(streak.get(dupKey(s))).toBe(1);
    // 下一轮结果里没有了（修好了）
    const r = filterDuplicates([s], [], streak);
    expect(r.kept).toHaveLength(0);
    expect(streak.size).toBe(0);
    // 再出现：重新从 0 计
    filterDuplicates([s], [s], streak);
    expect(streak.get(dupKey(s))).toBe(1);
  });

  it('混合：重复的被压 + 新发现的上卡', () => {
    const streak = new Map<string, number>();
    const prev = [anchored('old();', 2)];
    const r = filterDuplicates(prev, [anchored('old();', 2), anchored('new-bug();', 2)], streak);
    expect(r.suppressed).toHaveLength(1);
    expect(r.kept).toHaveLength(1);
    expect(r.kept[0].anchor?.quote).toBe('new-bug();');
  });
});
