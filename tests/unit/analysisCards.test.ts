/**
 * analysisCards.js 的测试：面板卡片登记表的回归门禁——
 * 1. 同文件只留最新一轮分析卡（旧轮次是噪音）
 * 2. 面板只显示当前活动文件的卡，切文件时切可见性（B 方案：
 *    编辑器侧已有波浪线/CodeLens，聊天窗口不为所有文件同时占地）
 * 纯逻辑（entry 用普通对象冒充 DOM），DOM 接线在 chat.js。
 */
import { describe, it, expect } from 'vitest';
// @ts-ignore: 纯 JS 模块（UMD 导出）
import { AnalysisCardRegistry } from '../../media/analysisCards.js';

const card = (tag: string) => ({ tag });

describe('AnalysisCardRegistry：同文件只留最新一轮', () => {
  it('同文件第二轮分析完成 → 返回第一轮卡片供移除', () => {
    const r = new AnalysisCardRegistry();
    r.start('w1', 'a.ts', card('A1'));
    const e1 = r.end('w1', true);
    expect(e1.drop).toBe(false);
    expect(e1.replaced).toBeUndefined();

    r.start('w2', 'a.ts', card('A2'));
    const e2 = r.end('w2', true);
    expect(e2.replaced?.tag).toBe('A1'); // 旧卡被顶掉
  });

  it('不同文件互不干扰', () => {
    const r = new AnalysisCardRegistry();
    r.start('w1', 'a.ts', card('A'));
    r.end('w1', true);
    r.start('w2', 'b.ts', card('B'));
    const e = r.end('w2', true);
    expect(e.replaced).toBeUndefined(); // b.ts 没有旧卡
  });

  it('本轮无产出 → drop，且不顶掉上一张好卡', () => {
    const r = new AnalysisCardRegistry();
    r.start('w1', 'a.ts', card('good'));
    r.end('w1', true);
    r.start('w2', 'a.ts', card('empty'));
    const e = r.end('w2', false);
    expect(e.drop).toBe(true);
    // 再一轮有产出时，顶掉的仍是第一张（好卡没被失败轮误删）
    r.start('w3', 'a.ts', card('new'));
    expect(r.end('w3', true).replaced?.tag).toBe('good');
  });

  it('未知 id 的 end（重启后迟到）安全忽略', () => {
    const r = new AnalysisCardRegistry();
    expect(r.end('ghost', true).entry).toBeUndefined();
  });
});

describe('AnalysisCardRegistry：活动文件可见性', () => {
  it('activeFile 未设置时一切可见（面板尚未上报活动文件）', () => {
    const r = new AnalysisCardRegistry();
    r.start('w1', 'a.ts', card('A'));
    expect(r.end('w1', true).visible).toBe(true);
  });

  it('非活动文件的卡完成时 visible=false（别上屏再闪掉）', () => {
    const r = new AnalysisCardRegistry();
    r.setActiveFile('a.ts');
    r.start('w1', 'b.ts', card('B'));
    expect(r.end('w1', true).visible).toBe(false);
    r.start('w2', 'a.ts', card('A'));
    expect(r.end('w2', true).visible).toBe(true);
  });

  it('setActiveFile 返回全量卡的可见性清单，进行中的卡也参与切换', () => {
    const r = new AnalysisCardRegistry();
    r.start('w1', 'a.ts', card('A'));
    r.end('w1', true);
    r.start('w2', 'b.ts', card('B-pending'));
    const changes = r.setActiveFile('b.ts');
    expect(changes).toHaveLength(2);
    const byTag = new Map(changes.map((c: { entry: { tag: string }; visible: boolean }) => [c.entry.tag, c.visible]));
    expect(byTag.get('A')).toBe(false);
    expect(byTag.get('B-pending')).toBe(true);
  });

  it('切到非文件编辑器（undefined）→ 不动现状，之前的 activeFile 仍生效', () => {
    const r = new AnalysisCardRegistry();
    r.setActiveFile('a.ts');
    expect(r.setActiveFile(undefined)).toEqual([]);
    r.start('w1', 'a.ts', card('A'));
    expect(r.end('w1', true).visible).toBe(true);
    r.start('w2', 'b.ts', card('B'));
    expect(r.end('w2', true).visible).toBe(false);
  });
});
