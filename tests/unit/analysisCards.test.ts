/**
 * analysisCards.js 的测试：面板卡片堆叠回归门禁——同文件只留最新一轮分析卡。
 * 纯逻辑（entry 用普通对象冒充 DOM），DOM 接线在 chat.js。
 */
import { describe, it, expect } from 'vitest';
// @ts-ignore: 纯 JS 模块（UMD 导出）
import { AnalysisCardRegistry } from '../../media/analysisCards.js';

const card = (tag: string) => ({ tag });

describe('AnalysisCardRegistry：同文件只留最新一轮', () => {
  it('同文件第二轮分析完成 → 返回第一轮卡片供移除', () => {
    const r = new AnalysisCardRegistry();
    r.start('w1', card('A1'));
    const e1 = r.end('w1', 'a.ts', true);
    expect(e1.drop).toBe(false);
    expect(e1.replaced).toBeUndefined();

    r.start('w2', card('A2'));
    const e2 = r.end('w2', 'a.ts', true);
    expect(e2.replaced?.tag).toBe('A1'); // 旧卡被顶掉
  });

  it('不同文件互不干扰', () => {
    const r = new AnalysisCardRegistry();
    r.start('w1', card('A'));
    r.end('w1', 'a.ts', true);
    r.start('w2', card('B'));
    const e = r.end('w2', 'b.ts', true);
    expect(e.replaced).toBeUndefined(); // b.ts 没有旧卡
  });

  it('本轮无产出 → drop，且不顶掉上一张好卡', () => {
    const r = new AnalysisCardRegistry();
    r.start('w1', card('good'));
    r.end('w1', 'a.ts', true);
    r.start('w2', card('empty'));
    const e = r.end('w2', 'a.ts', false);
    expect(e.drop).toBe(true);
    // 再一轮有产出时，顶掉的仍是第一张（好卡没被失败轮误删）
    r.start('w3', card('new'));
    expect(r.end('w3', 'a.ts', true).replaced?.tag).toBe('good');
  });

  it('未知 id 的 end（重启后迟到）安全忽略', () => {
    const r = new AnalysisCardRegistry();
    expect(r.end('ghost', 'a.ts', true).entry).toBeUndefined();
  });
});
