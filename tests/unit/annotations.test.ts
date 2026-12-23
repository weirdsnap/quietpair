/**
 * annotations.ts 纯函数的门禁：编辑后复检（revalidateItems）的「锚感知降级」。
 *
 * 口径演变：
 * - 旧：任何击键 → 全文件建议无差别变灰。实测每次分析后几秒全 stale，体感「AI 一直在反悔」，
 *   锚体系白建（12-21「问题锚点也有问题」洞 2）。
 * - 新：强锚 + exact 命中（证据逐字节还在）→ 保持鲜活，唯一命中且挪了行 → 跟到证据当前行；
 *   exact 落空 / 仅 normalized 命中（文本变了，哪怕只是空白）/ 弱锚 / 无锚 / 没内容 → 才降级。
 *   与 confirmGate 的 untouched 同一诚实标准：「原样还在」只认逐字节。
 *
 * 跳变计数口径不变：只记「非 pending → pending」，连续编辑不重复计
 * （曾每次击键落一条 stale 事件，12-18 一天 1062 条噪音淹没漏斗）。
 *
 * 方法学：等价类（锚强度 × 命中档位 × 命中数）+ 状态机（pending 不复活、跳变只记一次）。
 */
import { describe, it, expect } from 'vitest';
import { revalidateItems } from '../../src/companion/annotations';
import { buildAnchor, type SuggestionAnchor } from '../../src/core/anchor';

const CODE = [
  'int counter = 0;', // 1
  '', // 2
  'void bump() {', // 3
  '  counter++;', // 4
  '}', // 5
  '', // 6
  'int main() {', // 7
  '  bump();', // 8
  '  return 0;', // 9
  '}', // 10
].join('\n');

function strongAnchor(quote: string, line: number): SuggestionAnchor {
  const a = buildAnchor(quote, line, CODE);
  if (!a || a.strength !== 'strong') {
    throw new Error('测试夹具失败：quote 应构成强锚');
  }
  return a;
}

describe('revalidateItems：锚感知编辑复检', () => {
  it('编辑在别处，强锚 exact 命中 → 保持鲜活，不计 stale', () => {
    const items = [{ line: 4, anchor: strongAnchor('  counter++;', 4) }];
    const edited = CODE.replace('int counter = 0;', 'int counter = 0; // 无关注释');
    const r = revalidateItems(items, edited);
    expect(r).toEqual({ newlyStale: 0, relocated: 0 });
    expect(items[0].pending).toBeUndefined();
    expect(items[0].line).toBe(4);
  });

  it('证据被整体挪了位置（唯一命中）→ 保持鲜活并跟到新行', () => {
    const items = [{ line: 4, anchor: strongAnchor('  counter++;', 4) }];
    const moved = ['// 顶部插两行', '', ...CODE.split('\n')].join('\n');
    const r = revalidateItems(items, moved);
    expect(r).toEqual({ newlyStale: 0, relocated: 1 });
    expect(items[0].pending).toBeUndefined();
    expect(items[0].line).toBe(6); // 4 + 2
  });

  it('证据本身被改 → 降级 pending（这是「该灰」的唯一正当事由）', () => {
    const items = [{ line: 4, anchor: strongAnchor('  counter++;', 4) }];
    const r = revalidateItems(items, CODE.replace('counter++;', 'counter += 2;'));
    expect(r).toEqual({ newlyStale: 1, relocated: 0 });
    expect(items[0].pending).toBe(true);
  });

  it('仅 normalized 命中（只改了缩进）→ 降级（锚对空白失明，缩进类修复不能算「还在」）', () => {
    const items = [{ line: 4, anchor: strongAnchor('  counter++;', 4) }];
    const r = revalidateItems(items, CODE.replace('  counter++;', '        counter++;'));
    expect(r).toEqual({ newlyStale: 1, relocated: 0 });
  });

  it('多处 exact 命中 → 保持鲜活但不挪行（多义不钉，钉错了比不钉更糟）', () => {
    const dup = CODE + '\n\n' + CODE;
    const items = [{ line: 4, anchor: strongAnchor('  counter++;', 4) }];
    const r = revalidateItems(items, dup);
    expect(r).toEqual({ newlyStale: 0, relocated: 0 });
    expect(items[0].line).toBe(4);
  });

  it('弱锚 / 无锚 → 编辑即降级（弱锚是行号截取，无存活裁决权）', () => {
    const weak = buildAnchor('转述的，不在原文', 4, CODE)!;
    expect(weak.strength).toBe('weak');
    const items = [{ line: 4, anchor: weak }, { line: 7 }];
    const r = revalidateItems(items, CODE);
    expect(r).toEqual({ newlyStale: 2, relocated: 0 });
    expect(items.every((s) => s.pending)).toBe(true);
  });

  it('没传内容 → 维持旧行为：全部降级', () => {
    const items = [{ line: 4, anchor: strongAnchor('  counter++;', 4) }, { line: 7 }];
    const r = revalidateItems(items);
    expect(r).toEqual({ newlyStale: 2, relocated: 0 });
  });

  it('已 pending 的不复活、不重复计（跳变口径）', () => {
    const items = [
      { line: 4, pending: true, anchor: strongAnchor('  counter++;', 4) }, // 锚活着也不复活
      { line: 7, pending: true },
    ];
    const r = revalidateItems(items, CODE.replace('int counter = 0;', 'int counter = 1;'));
    expect(r).toEqual({ newlyStale: 0, relocated: 0 });
    expect(items.every((s) => s.pending)).toBe(true);
  });

  it('混合态：存活的留、证据死的灰、挪了的跟行', () => {
    const items = [
      { line: 4, anchor: strongAnchor('  counter++;', 4) }, // 会被挪
      { line: 9, anchor: strongAnchor('  return 0;', 9) }, // 保持
      { line: 1 }, // 无锚 → 灰
    ];
    const edited = ['// 插一行', ...CODE.split('\n')].join('\n');
    const r = revalidateItems(items, edited);
    expect(r).toEqual({ newlyStale: 1, relocated: 2 }); // 两条强锚都随内容整体下移一行
    expect(items[0].line).toBe(5);
    expect(items[0].pending).toBeUndefined();
    expect(items[1].line).toBe(10);
    expect(items[1].pending).toBeUndefined();
    expect(items[2].pending).toBe(true);
  });
});
