/**
 * llm.ts 的 SSE 解析测试：手写解析器是接口边界，reasoning/tool_calls/usage 的
 * 增量累积规则必须钉死，网关返回格式变了在这里先炸。
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { chatCompletion } from '../../src/core/llm';

function sseResponse(chunks: object[]): Response {
  const text = chunks.map((c) => `data: ${JSON.stringify(c)}\n`).join('') + 'data: [DONE]\n';
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  });
  return new Response(stream, { status: 200 });
}

const baseOpts = { baseUrl: 'https://example.com/v1', apiKey: 'k', model: 'm', messages: [] };

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('chatCompletion：SSE 解析', () => {
  it('reasoning_content 增量累积 + onReasoning 回调，与 content 分开', async () => {
    vi.stubGlobal('fetch', vi.fn(async () =>
      sseResponse([
        { choices: [{ delta: { reasoning_content: '先想' } }] },
        { choices: [{ delta: { reasoning_content: '清楚' } }] },
        { choices: [{ delta: { content: '答' } }] },
        { choices: [{ delta: { content: '案' } }] },
        { choices: [], usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 } },
      ])
    ));
    const reasoningDeltas: string[] = [];
    const result = await chatCompletion({ ...baseOpts, onReasoning: (t) => reasoningDeltas.push(t) });
    expect(result.reasoning).toBe('先想清楚');
    expect(reasoningDeltas).toEqual(['先想', '清楚']);
    expect(result.content).toBe('答案');
    expect(result.usage?.totalTokens).toBe(3);
  });

  it('普通模型没有 reasoning 字段：result.reasoning 为 undefined，回调不触发', async () => {
    vi.stubGlobal('fetch', vi.fn(async () =>
      sseResponse([{ choices: [{ delta: { content: 'hi' } }] }])
    ));
    const onReasoning = vi.fn();
    const result = await chatCompletion({ ...baseOpts, onReasoning });
    expect(result.reasoning).toBeUndefined();
    expect(onReasoning).not.toHaveBeenCalled();
  });

  it('tool_calls 增量按 index 累积 id/name/arguments', async () => {
    vi.stubGlobal('fetch', vi.fn(async () =>
      sseResponse([
        { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'read_', arguments: '{"pa' } }] } }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, function: { name: 'file', arguments: 'th":"a"}' } }] } }] },
      ])
    ));
    const result = await chatCompletion(baseOpts);
    expect(result.toolCalls).toEqual([{ id: 'call_1', name: 'read_file', arguments: '{"path":"a"}' }]);
  });
});

// ---- 重构提纯的纯函数（parseSseLine / applyChunk）与两个边界回归 ----

import { parseSseLine, applyChunk, SseAccumulator } from '../../src/core/llm';

function freshAcc(): SseAccumulator {
  return { content: '', reasoning: '', toolCalls: new Map() };
}

describe('parseSseLine：行 → 载荷', () => {
  it('data 行返回 JSON 载荷', () => {
    expect(parseSseLine('data: {"a":1}')).toBe('{"a":1}');
    expect(parseSseLine('data:   {"a":1}  ')).toBe('{"a":1}');
  });

  it('[DONE] 与非 data 行返回 null', () => {
    expect(parseSseLine('data: [DONE]')).toBeNull();
    expect(parseSseLine('')).toBeNull();
    expect(parseSseLine('event: message')).toBeNull();
    expect(parseSseLine(': comment')).toBeNull();
  });
});

describe('applyChunk：增量累积', () => {
  it('首个 tool_calls delta 缺 index → 进 0 号槽（-1 bug 回归）', () => {
    const acc = freshAcc();
    applyChunk({ choices: [{ delta: { tool_calls: [{ id: 'call_1', function: { name: 'read_file', arguments: '{}' } }] } }] }, acc, {});
    expect([...acc.toolCalls.values()]).toEqual([{ id: 'call_1', name: 'read_file', arguments: '{}' }]);
  });

  it('缺 index 的后续 delta 归并到当前最后一个槽位', () => {
    const acc = freshAcc();
    applyChunk({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'a', arguments: '{"x' } }] } }] }, acc, {});
    applyChunk({ choices: [{ delta: { tool_calls: [{ function: { arguments: '":1}' } }] } }] }, acc, {});
    expect([...acc.toolCalls.values()]).toEqual([{ id: 'c1', name: 'a', arguments: '{"x":1}' }]);
  });

  it('usage chunk 不带 delta 时只记 usage 不崩', () => {
    const acc = freshAcc();
    applyChunk({ choices: [], usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 } }, acc, {});
    expect(acc.usage?.totalTokens).toBe(3);
    expect(acc.content).toBe('');
  });

  it('DeepSeek 缓存字段透传（prompt_cache_hit/miss_tokens），不带时为 undefined', () => {
    const acc = freshAcc();
    applyChunk({
      choices: [],
      usage: { prompt_tokens: 100, completion_tokens: 5, total_tokens: 105, prompt_cache_hit_tokens: 80, prompt_cache_miss_tokens: 20 },
    }, acc, {});
    expect(acc.usage?.cacheHitTokens).toBe(80);
    expect(acc.usage?.cacheMissTokens).toBe(20);

    const acc2 = freshAcc();
    applyChunk({ choices: [], usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 } }, acc2, {});
    expect(acc2.usage?.cacheHitTokens).toBeUndefined();
    expect(acc2.usage?.cacheMissTokens).toBeUndefined();
  });
});

describe('chatCompletion：流收尾边界', () => {
  it('末尾无换行的 data 行不丢（decoder/buffer 双重冲尾）', async () => {
    const text = 'data: {"choices":[{"delta":{"content":"尾"}}]}\n\n' +
      'data: {"choices":[],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}}'; // 无结尾换行
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new ReadableStream({
      start(c) { c.enqueue(new TextEncoder().encode(text)); c.close(); },
    }), { status: 200 })));
    const result = await chatCompletion(baseOpts);
    expect(result.content).toBe('尾');
    expect(result.usage?.totalTokens).toBe(2);
  });

  it('缺 index 的 tool_calls 端到端不丢调用（-1 bug 回归）', async () => {
    vi.stubGlobal('fetch', vi.fn(async () =>
      sseResponse([
        { choices: [{ delta: { tool_calls: [{ id: 'call_9', function: { name: 'list_files', arguments: '{}' } }] } }] },
      ])
    ));
    const result = await chatCompletion(baseOpts);
    expect(result.toolCalls).toEqual([{ id: 'call_9', name: 'list_files', arguments: '{}' }]);
  });
});

// ---- DSML 兼容适配（DeepSeek 偶尔把原生工具调用写进 content，实测 rawFallback 3/3 都是它）----

import { parseDsmlToolCalls } from '../../src/core/llm';

// 2026-12-17 日志里的真实样本（全角竖线是 DSML 标记的一部分，不是排版错误）
const DSML_SAMPLE = `<｜｜DSML｜｜ calls>
<｜｜DSML｜｜ invoke name="list_files">
<｜｜DSML｜｜ parameter name="path" string="true">posts/cpp</｜｜DSML｜｜ parameter>
</｜｜DSML｜｜ invoke>
</｜｜DSML｜｜ calls>`;

describe('parseDsmlToolCalls：DSML → 标准 tool_calls', () => {
  it('真实样本：单 invoke 单参数转换，DSML 从 content 剥除', () => {
    const r = parseDsmlToolCalls(DSML_SAMPLE);
    expect(r).not.toBeNull();
    expect(r!.toolCalls).toEqual([{ id: 'dsml-0', name: 'list_files', arguments: '{"path":"posts/cpp"}' }]);
    expect(r!.content).toBe('');
  });

  it('一个 calls 块里多个 invoke → 多个 toolCall，id 递增', () => {
    const text = `<｜｜DSML｜｜ calls>
<｜｜DSML｜｜ invoke name="read_file">
<｜｜DSML｜｜ parameter name="path" string="true">a.ts</｜｜DSML｜｜ parameter>
</｜｜DSML｜｜ invoke>
<｜｜DSML｜｜ invoke name="list_files">
</｜｜DSML｜｜ invoke>
</｜｜DSML｜｜ calls>`;
    const r = parseDsmlToolCalls(text);
    expect(r!.toolCalls.map((t) => [t.id, t.name, t.arguments])).toEqual([
      ['dsml-0', 'read_file', '{"path":"a.ts"}'],
      ['dsml-1', 'list_files', '{}'],
    ]);
  });

  it('无 string="true" 的参数按 JSON 解析（数字/布尔/对象）', () => {
    const text = `<｜｜DSML｜｜ calls>
<｜｜DSML｜｜ invoke name="read_file">
<｜｜DSML｜｜ parameter name="limit">20</｜｜DSML｜｜ parameter>
<｜｜DSML｜｜ parameter name="path" string="true">a.ts</｜｜DSML｜｜ parameter>
</｜｜DSML｜｜ invoke>
</｜｜DSML｜｜ calls>`;
    const r = parseDsmlToolCalls(text);
    expect(JSON.parse(r!.toolCalls[0].arguments)).toEqual({ limit: 20, path: 'a.ts' });
  });

  it('DSML 前后的正文保留，只剥 calls 块', () => {
    const r = parseDsmlToolCalls(`先看看。\n${DSML_SAMPLE}\n等结果。`);
    expect(r!.content).toBe('先看看。\n\n等结果。');
  });

  it('半截 DSML（无闭合 calls）→ null（交给上层 rawFallback 落盘）', () => {
    expect(parseDsmlToolCalls('<｜｜DSML｜｜ calls>\n<｜｜DSML｜｜ invoke name="x">')).toBeNull();
  });

  it('无 DSML → null', () => {
    expect(parseDsmlToolCalls('{"suggestions": []}')).toBeNull();
    expect(parseDsmlToolCalls('')).toBeNull();
  });
});

describe('chatCompletion：DSML 端到端', () => {
  it('tool_calls 为空且 content 是 DSML → 结果里转成 toolCalls', async () => {
    vi.stubGlobal('fetch', vi.fn(async () =>
      sseResponse([{ choices: [{ delta: { content: DSML_SAMPLE } }] }])
    ));
    const result = await chatCompletion(baseOpts);
    expect(result.toolCalls).toEqual([{ id: 'dsml-0', name: 'list_files', arguments: '{"path":"posts/cpp"}' }]);
    expect(result.content).toBe('');
  });

  it('已有正常 tool_calls 时不动 content（DSML 残留留给上层记录，不抢主通道）', async () => {
    vi.stubGlobal('fetch', vi.fn(async () =>
      sseResponse([
        { choices: [{ delta: { tool_calls: [{ id: 'call_1', function: { name: 'read_file', arguments: '{}' } }] } }] },
        { choices: [{ delta: { content: DSML_SAMPLE } }] },
      ])
    ));
    const result = await chatCompletion(baseOpts);
    expect(result.toolCalls).toEqual([{ id: 'call_1', name: 'read_file', arguments: '{}' }]);
    expect(result.content).toBe(DSML_SAMPLE);
  });
});

describe('chatCompletion：finish_reason 与 max_tokens', () => {
  it('finish_reason 透传（截断诊断的第一证据：length=预算切，stop=模型自己停）', async () => {
    vi.stubGlobal('fetch', vi.fn(async () =>
      sseResponse([
        { choices: [{ delta: { content: '{"suggestions":[{"line":1' } }] },
        { choices: [{ delta: {}, finish_reason: 'length' }] },
      ])
    ));
    const result = await chatCompletion(baseOpts);
    expect(result.finishReason).toBe('length');
  });

  it('maxTokens 选项写进请求体；不传则不出现（网关默认兜底）', async () => {
    let body = '';
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      body = String(init.body);
      return sseResponse([{ choices: [{ delta: { content: 'ok' } }] }]);
    }));
    await chatCompletion({ ...baseOpts, maxTokens: 16384 });
    expect(JSON.parse(body).max_tokens).toBe(16384);
    await chatCompletion(baseOpts);
    expect(JSON.parse(body)).not.toHaveProperty('max_tokens');
  });
});
