/**
 * annotations.ts 纯函数的门禁：编辑降级的「跳变计数」。
 * 背景：stale 埋点曾在每次击键都落一条（12-18 一天 1062 条噪音淹没漏斗），
 * 修复口径——只记「非 pending → pending」的跳变，连续编辑不重复计。
 */
import { describe, it, expect } from 'vitest';
import { markItemsPending } from '../../src/companion/annotations';

describe('markItemsPending：编辑降级跳变计数', () => {
  it('全部新鲜 → 全部降级，返回条数', () => {
    const items = [{}, {}, {}];
    expect(markItemsPending(items)).toBe(3);
    expect(items.every((s) => s.pending)).toBe(true);
  });

  it('再次调用（连续击键）→ 0，不重复降级', () => {
    const items = [{}];
    markItemsPending(items);
    expect(markItemsPending(items)).toBe(0);
  });

  it('混合态只数新鲜的那部分（新分析刷新后又有部分被编辑）', () => {
    const items = [{ pending: true }, {}, { pending: true }];
    expect(markItemsPending(items)).toBe(1);
    expect(items.every((s) => s.pending)).toBe(true);
  });

  it('空数组 → 0', () => {
    expect(markItemsPending([])).toBe(0);
  });
});
