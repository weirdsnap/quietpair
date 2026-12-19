/**
 * analyzer.ts 输出解析的门禁：完整 JSON 解析 + 截断打捞。
 * 背景：2026-12-19 实测——推理模型的 reasoning 吃掉输出预算，建议 JSON 被
 * max_tokens 截断（finish_reason=length），整轮产出作废。打捞规则必须钉死：
 * 救回已闭合的建议对象，救不了就老实走 rawFallback，不造半截建议。
 */
import { describe, it, expect } from 'vitest';
import { parseSuggestions, salvageSuggestions } from '../../src/companion/analyzer';

// 2026-12-19 真实截断样本的缩编版：第一条完整闭合，第二条写到一半被切
const TRUNCATED = `{"suggestions":[{"line":263,"level":2,"title":"删完节点，head 还悬着","detail":"循环里 delete 完之后 atomic_head 没归零。","fix":"atomic_head.store(nullptr);","quote":"    delete cur;","reflect":"写「遍历顺手 delete」的时候留意谁还握着指针。"},{"line":99,"level":1,"title":"这报错像是 IDE 没读到 -std=c++17","detail":"Makefile 里 CXXFLAGS 明确是 -std=c++17，先 make 一次看编`;

describe('parseSuggestions：完整 JSON（回归）', () => {
  it('正常解析并规范化字段', () => {
    const r = parseSuggestions('{"suggestions":[{"line":5,"level":2,"title":"t","detail":"d"}]}');
    expect(r).toHaveLength(1);
    expect(r![0]).toMatchObject({ line: 5, level: 2, title: 't', detail: 'd' });
  });

  it('无法解析时返回 null（不是空数组——null 才触发 rawFallback 落盘）', () => {
    expect(parseSuggestions('全是废话没有 JSON')).toBeNull();
  });
});

describe('salvageSuggestions：截断打捞', () => {
  it('截断样本救回完整的第一条，半截的第二条丢弃', () => {
    const r = salvageSuggestions(TRUNCATED);
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ line: 263, level: 2, title: '删完节点，head 还悬着' });
    expect(r[0].fix).toBe('atomic_head.store(nullptr);');
  });

  it('quote 里的花括号和转义引号不干扰扫描（字符串内的 {} 不计深度）', () => {
    const text = '{"suggestions":[{"line":1,"level":1,"title":"t","detail":"d","quote":"if (x) { \\"nested\\" }"},{"line":2,"level":1,"title":"截';
    const r = salvageSuggestions(text);
    expect(r).toHaveLength(1);
    expect(r[0].quote).toBe('if (x) { "nested" }');
  });

  it('第一个对象就没写完 → 空数组（无可救，交给 rawFallback）', () => {
    expect(salvageSuggestions('{"suggestions":[{"line":5,"lev')).toEqual([]);
  });

  it('level/line 规范化与 parseSuggestions 同口径', () => {
    const text = '{"suggestions":[{"line":0,"level":9,"title":"t","detail":"d"}]}';
    const r = salvageSuggestions(text);
    expect(r[0].line).toBeUndefined(); // 非法行号归一为 undefined
    expect(r[0].level).toBe(1); // 未知级别归一为 L1
  });
});
