/**
 * ChatViewProvider 的竞态测试（P2-1 回归）：
 * 手动压缩进行中用户 Clear 会话——压缩必须被打断，绝不允许把旧对话的摘要
 * 塞回已清空的 history（「清空后旧对话复活」）。
 * chatCompletion 经 vi.mock 替换；vscode 由 vitest alias 指向 tests/vscode-stub.ts。
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import * as os from 'os';
import * as path from 'path';
import * as fs from 'fs';
import { setWorkspaceRoot, setWarningResponse, setConfig } from '../vscode-stub';
import type { ChatMessage } from '../../src/core/llm';

vi.mock('../../src/core/llm', () => ({
  chatCompletion: vi.fn(),
}));

import { chatCompletion } from '../../src/core/llm';
import { ChatViewProvider } from '../../src/ui/chatView';
import { SharedContext } from '../../src/memory/sharedContext';
import { Logger } from '../../src/core/logger';
import { UsageTracker } from '../../src/core/usage';
import { SUMMARY_PREFIX } from '../../src/ui/replay';

const mockCompletion = vi.mocked(chatCompletion);

let tmpRoot: string;
let logger: Logger;
const loggers: Logger[] = [];

function newLogger(): void {
  logger = new Logger({ globalStorageUri: { fsPath: tmpRoot } } as never);
  loggers.push(logger);
}

function memento(): { get: (k: string) => unknown; update: (k: string, v: unknown) => Promise<void> } {
  const m = new Map<string, unknown>();
  return {
    get: (k) => m.get(k),
    update: async (k, v) => {
      if (v === undefined) {
        m.delete(k);
      } else {
        m.set(k, v);
      }
    },
  };
}

function makeProvider(): ChatViewProvider {
  const context = {
    workspaceState: memento(),
    globalState: memento(),
    secrets: { get: async () => 'test-key', store: async () => {}, delete: async () => {} },
    globalStorageUri: { fsPath: tmpRoot },
    extensionUri: { fsPath: tmpRoot },
    subscriptions: [] as { dispose(): void }[],
  };
  return new ChatViewProvider(context as never, new SharedContext(), logger, new UsageTracker(context as never));
}

/** 塞入超过压缩保留线的历史（COMPACT_KEEP_RECENT = 12，需 > 14 条） */
function seedLongHistory(provider: ChatViewProvider): void {
  const history: ChatMessage[] = [{ role: 'system', content: 'sys' }];
  for (let i = 0; i < 10; i++) {
    history.push({ role: 'user', content: `第 ${i} 个问题` }, { role: 'assistant', content: `第 ${i} 个回答` });
  }
  (provider as unknown as { history: ChatMessage[] }).history = history;
}

function getHistory(provider: ChatViewProvider): ChatMessage[] {
  return (provider as unknown as { history: ChatMessage[] }).history;
}

beforeAll(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vsagent-chatview-test-'));
  setWorkspaceRoot(tmpRoot);
});

afterAll(async () => {
  for (const l of loggers) {
    l.dispose();
  }
  // WriteStream 的 open 是异步的：等它拿到 fd 再删临时目录，否则 ENOENT
  await new Promise((r) => setTimeout(r, 100));
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('compactNow × clear 竞态（P2-1）', () => {
  it('压缩进行中 Clear：压缩被打断，旧摘要不得复活进已清空的 history', async () => {
    newLogger();
    // 压缩的 LLM 调用挂起：遵守 signal（真实客户端如此），也可手动放行
    let release: ((v: { content: string; toolCalls: never[] }) => void) | undefined;
    mockCompletion.mockImplementation(({ signal }) => {
      return new Promise((resolve, reject) => {
        signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
        release = resolve;
      });
    });
    setWarningResponse('Clear');

    const provider = makeProvider();
    seedLongHistory(provider);
    const compacting = provider.compactNow();
    // 等压缩真正开始（LLM 调用已发出）
    await vi.waitFor(() => expect(mockCompletion).toHaveBeenCalled());

    await provider.clear(); // 修复后：clear 会打断压缩并等它收尾
    release?.({ content: '{"summary":"旧对话摘要","memory":[]}', toolCalls: [] });
    await compacting;

    const history = getHistory(provider);
    expect(history).toHaveLength(1); // 只剩 system
    expect(history.some((m) => typeof m.content === 'string' && m.content.startsWith(SUMMARY_PREFIX))).toBe(false);
  });
});

describe('stopRun 兜底了结挂起交互（P3-1）', () => {
  it('run 尚未开始时选项卡挂起：stopRun 必须 resolve，迟到的点选被忽略', async () => {
    newLogger();
    const provider = makeProvider();
    // currentAbort 为 null（init 提问发生在 run 开始前），requestChoice 的 abort 监听挂不上
    const p = (
      provider as unknown as { requestChoice(q: string, o: { label: string }[]): Promise<string> }
    ).requestChoice('从哪开始？', [{ label: 'A' }]);

    provider.stopRun();

    await expect(p).resolves.toBe('（用户打断了这次提问，未做选择）');
    // 修复前这里会永远悬着；迟到点选（id 已删）不得抛错
    await (
      provider as unknown as { handleMessage(m: unknown): Promise<void> }
    ).handleMessage({ type: 'choiceAnswer', id: '不存在的-id', answer: 'A' });
  });

  it('stopRun 同时了结挂起的审批（视为拒绝）', async () => {
    newLogger();
    const provider = makeProvider();
    const p = (
      provider as unknown as { requestApproval(a: string, d: string): Promise<boolean> }
    ).requestApproval('run_command', 'rm -rf /tmp/x');

    provider.stopRun();

    await expect(p).resolves.toBe(false);
  });
});

describe('discuss 模式的工具上下文（2026-12-20 记忆权限修复）', () => {
  // 修复前：discuss 模式不注入 memory，agent 写自己的笔记本被拒，
  // 只能回用户「记忆文件我没有写权限，这一条需要你自己改」
  it('discuss 模式：memory 注入（笔记本可写），requestApproval 不注入（写文件/跑命令仍拒）', async () => {
    newLogger();
    setConfig({ permissionMode: 'discuss' });
    try {
      const provider = makeProvider();
      const ctx = (
        provider as unknown as { buildToolContext(): import('../../src/agent/tools').ToolContext }
      ).buildToolContext();
      expect(ctx.memory).toBeDefined();
      expect(ctx.requestApproval).toBeUndefined();
      // 端到端：discuss 模式下 update_memory 真的写得进去
      const { executeTool } = await import('../../src/agent/tools');
      const r = await executeTool('update_memory', JSON.stringify({ content: '# 测试记忆' }), ctx);
      expect(r).toContain('已更新');
      // 对照：write_file 仍然被拒
      const w = await executeTool('write_file', JSON.stringify({ path: 'x.txt', content: 'y' }), ctx);
      expect(w).toContain('not allowed');
    } finally {
      setConfig({});
    }
  });

  it('ask 模式（默认）：memory 和 requestApproval 都注入', () => {
    newLogger();
    setConfig({});
    const provider = makeProvider();
    const ctx = (
      provider as unknown as { buildToolContext(): import('../../src/agent/tools').ToolContext }
    ).buildToolContext();
    expect(ctx.memory).toBeDefined();
    expect(ctx.requestApproval).toBeDefined();
  });
});

describe('守望上下文改拉取（2026-12-20 前缀缓存修复）', () => {
  // 修复前：守望建议全量摘要逐轮注入 system prompt，它每次守望分析都变，
  // 放在 prompt 中间打穿 DeepSeek 前缀缓存——以下整段对话历史全价重算
  it('system prompt 是静态指针而非动态摘要；getSuggestions 全模式注入', async () => {
    newLogger();
    setConfig({ permissionMode: 'discuss' });
    try {
      const provider = makeProvider();
      const prompt = await (
        provider as unknown as { buildSystemPrompt(): Promise<string> }
      ).buildSystemPrompt();
      expect(prompt).toContain('get_suggestions');
      expect(prompt).not.toContain('The companion (code watcher) recently raised');
      // 内容是静态的：连续两次构建完全一致（前缀缓存友好的关键属性）
      const prompt2 = await (
        provider as unknown as { buildSystemPrompt(): Promise<string> }
      ).buildSystemPrompt();
      expect(prompt2).toBe(prompt);
      // 拉取能力所有模式可用（discuss 也不例外——它是只读的）
      const ctx = (
        provider as unknown as { buildToolContext(): import('../../src/agent/tools').ToolContext }
      ).buildToolContext();
      expect(ctx.getSuggestions).toBeDefined();
      expect(typeof ctx.getSuggestions!()).toBe('string');
    } finally {
      setConfig({});
    }
  });
});

describe('压缩止血（2026-12-20：阈值幻影重量 + 摘要 0.5% 预算）', () => {
  type CompactHost = {
    compactIfNeeded(u: string, k: string, m: string): Promise<boolean>;
    history: ChatMessage[];
  };
  const seedWithBigOldToolOutput = (provider: ChatViewProvider): void => {
    // raw 远超 256k，但大头是「最后一个 user 之前」的旧工具输出——elide 后只剩占位符
    const history: ChatMessage[] = [{ role: 'system', content: 'sys' }];
    history.push({ role: 'user', content: '读一下那个大文件' });
    history.push({ role: 'assistant', content: '好的', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{}' } }] as never });
    history.push({ role: 'tool', content: 'x'.repeat(300_000), tool_call_id: 'c1' } as never);
    for (let i = 0; i < 12; i++) {
      history.push({ role: i % 2 ? 'assistant' : 'user', content: `短消息 ${i}` });
    }
    (provider as unknown as CompactHost).history = history;
  };

  it('阈值按 elide 后测量：300k 旧工具输出不触发压缩（修复前按原始大小会误触发）', async () => {
    newLogger();
    setConfig({});
    mockCompletion.mockReset();
    const provider = makeProvider();
    seedWithBigOldToolOutput(provider);
    const compacted = await (provider as unknown as CompactHost).compactIfNeeded('u', 'k', 'm');
    expect(compacted).toBe(false);
    expect(mockCompletion).not.toHaveBeenCalled(); // 没修的话这里会发起一次真实压缩调用
  });

  it('配置项生效 + 结构化摘要模板 + 压缩全程落 transcript', async () => {
    newLogger();
    setConfig({ compactThresholdChars: 50 }); // 极小阈值：短历史也触发
    mockCompletion.mockReset();
    mockCompletion.mockResolvedValue({
      content: '{"summary":"## 用户目标\\n测试摘要","memory":[{"section":"禁区","entry":"别动 x"}]}',
      toolCalls: [],
      usage: undefined,
    } as never);
    const events: Record<string, unknown>[] = [];
    const origEvent = logger.event.bind(logger);
    logger.event = ((kind: string, data: Record<string, unknown>) => {
      events.push(data);
      return origEvent(kind as never, data);
    }) as never;

    const provider = makeProvider();
    seedLongHistory(provider);
    const compacted = await (provider as unknown as CompactHost).compactIfNeeded('u', 'k', 'm');
    expect(compacted).toBe(true);
    // 摘要进了 history
    const history = (provider as unknown as CompactHost).history;
    expect(String(history[1].content)).toContain(SUMMARY_PREFIX);
    expect(String(history[1].content)).toContain('测试摘要');
    // 摘要器收到的是结构化模板（修复前是「300 字以内」）
    const sentMessages = mockCompletion.mock.calls[0][0].messages as { content: string }[];
    expect(sentMessages[0].content).toContain('已做决定');
    expect(sentMessages[0].content).toContain('1500-2500 字');
    expect(sentMessages[0].content).not.toContain('300 字以内');
    // 压缩全程落 transcript：摘要原文 + 沉淀条目可查（修复前只记条数，质量无法复盘）
    const compactEvent = events.find((e) => String(e.summary ?? '').includes('compacted'));
    expect(compactEvent?.compactSummary).toContain('测试摘要');
    expect(JSON.stringify(compactEvent?.memoryEntries)).toContain('别动 x');
    expect(compactEvent?.inputChars).toBeGreaterThan(0);
    setConfig({});
  });
});

describe('打断 UI：转向 vs 停止（2026-12-20 位置问题修复）', () => {
  // 修复前：转向和停止共用同一张「⏹ Stopped」卡，且渲染在用户新消息之后，
  // 用户以为 agent 被终止了。修复后 interrupted 消息带 steer 标志（队列非空=转向），
  // 前端按标志分流：转向=被打断轮次尾部的小灰字（用户气泡之前），停止=终态卡。
  function attachView(provider: ChatViewProvider): { type: string; steer?: boolean }[] {
    const posted: { type: string; steer?: boolean }[] = [];
    (provider as unknown as { view: unknown }).view = {
      webview: { postMessage: (m: { type: string; steer?: boolean }) => posted.push(m) },
    };
    return posted;
  }
  const send = (provider: ChatViewProvider, text: string) =>
    (provider as unknown as { handleMessage(m: unknown): Promise<void> }).handleMessage({ type: 'send', text });

  it('运行中插话 → interrupted 带 steer=true；按 ■ 停止 → steer=false', async () => {
    newLogger();
    setConfig({});
    // 第一次调用挂起直到被打断；第二次（插话内容）直接答完
    let calls = 0;
    mockCompletion.mockReset();
    mockCompletion.mockImplementation(({ signal }) => {
      calls++;
      if (calls === 1) {
        return new Promise((_, reject) => {
          signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
        });
      }
      return Promise.resolve({ content: '按新指令继续', toolCalls: [], usage: undefined } as never);
    });

    const provider = makeProvider();
    const posted = attachView(provider);
    await send(provider, '帮我看看这个断言');
    await vi.waitFor(() => expect(mockCompletion).toHaveBeenCalledTimes(1));
    await send(provider, '简单点'); // 插话：入队 → interrupt 当前轮

    await vi.waitFor(() => expect(posted.some((m) => m.type === 'interrupted')).toBe(true));
    const steerMsg = posted.find((m) => m.type === 'interrupted');
    expect(steerMsg?.steer).toBe(true); // 队列里还有「简单点」——是转向不是停止
    await vi.waitFor(() => expect(posted.some((m) => m.type === 'done')).toBe(true));

    // 场景二：真·停止（空输入按 ■）——队列空，steer=false
    calls = 0;
    mockCompletion.mockClear();
    mockCompletion.mockImplementation(({ signal }) => {
      calls++;
      return new Promise((_, reject) => {
        signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
      });
    });
    await send(provider, '再来一轮');
    await vi.waitFor(() => expect(mockCompletion).toHaveBeenCalledTimes(1));
    posted.length = 0;
    await (provider as unknown as { handleMessage(m: unknown): Promise<void> }).handleMessage({ type: 'stop' });
    await vi.waitFor(() => expect(posted.some((m) => m.type === 'interrupted')).toBe(true));
    expect(posted.find((m) => m.type === 'interrupted')?.steer).toBe(false);
  });
});
