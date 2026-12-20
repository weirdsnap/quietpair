/**
 * microcompact 旧工具输出省略（2026-12-20 用量分析：旧轮次工具输出永久沉淀在
 * history 逐轮回灌，还是「凭过期内容断言文件现状」的物证来源）。
 * 口径：最后一条 user 消息之后（当前轮次）的工具输出原样保留；之前的超长输出
 * 换成省略占位；history 本体不被修改。
 */
import { describe, it, expect } from 'vitest';
import { elideOldToolResults } from '../../src/agent/elide';
import { ChatMessage } from '../../src/core/llm';

const BIG = 'x'.repeat(5000);
const SMALL = 'ok';

function toolMsg(content: string, id = 'c1'): ChatMessage {
  return { role: 'tool', tool_call_id: id, content };
}

describe('elideOldToolResults', () => {
  it('旧轮次的大工具输出被替换为占位（含原长度），小输出不动', () => {
    const history: ChatMessage[] = [
      { role: 'user', content: '第一问' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{}' } }] },
      toolMsg(BIG, 'c1'),
      toolMsg(SMALL, 'c2'),
      { role: 'assistant', content: '回答一' },
      { role: 'user', content: '第二问' },
    ];
    const out = elideOldToolResults(history);
    expect(String(out[2].content)).toContain('已省略');
    expect(String(out[2].content)).toContain('5000');
    expect(out[3].content).toBe(SMALL); // 小输出替换文本本身也占 token，不动
    expect(out[2].tool_call_id).toBe('c1'); // 配对形状保留
  });

  it('当前轮次（最后一条 user 之后）的工具输出原样保留——正在进行的取证', () => {
    const history: ChatMessage[] = [
      { role: 'user', content: '第一问' },
      toolMsg(BIG, 'old'),
      { role: 'user', content: '第二问' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'new', type: 'function', function: { name: 'read_file', arguments: '{}' } }] },
      toolMsg(BIG, 'new'),
    ];
    const out = elideOldToolResults(history);
    expect(String(out[1].content)).toContain('已省略'); // 旧轮次
    expect(out[4].content).toBe(BIG); // 本轮刚读的原样保留
  });

  it('没有 user 消息时全量保留（初始化边界，安全优先）', () => {
    const history: ChatMessage[] = [{ role: 'system', content: 's' }, toolMsg(BIG)];
    const out = elideOldToolResults(history);
    expect(out[1].content).toBe(BIG);
  });

  it('不修改原 history（持久化/回放/压缩仍用全文）', () => {
    const history: ChatMessage[] = [{ role: 'user', content: 'q' }, toolMsg(BIG), { role: 'user', content: 'q2' }];
    elideOldToolResults(history);
    expect(history[1].content).toBe(BIG);
  });
});
