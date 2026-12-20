#!/usr/bin/env node
/**
 * 「变傻」归因验证实验（docs/design/thinking-visibility.md 的实证支撑）。
 *
 * V1 长思考归因：同一个真实复杂问题（02:23:46 用户原话），四组 system prompt × 3 次，
 *    对比 reasoning 长度——验证「长考是 reasoner 天性还是我们的 prompt 逼的」。
 * V2 引导退出条款：真实历史（02:48→02:59，用户回「?」卡住），现有 prompt vs
 *    +退出条款 × 5 次——验证退出条款能否让模型停止追问、转入直接回答。
 *
 * 直接 require out/ 编译产物里的 prompts.js / llm.js——测的就是线上同一份 prompt。
 * 用法：npm run compile 后
 *   node scripts/prompt-verify.mjs [--runs1 3] [--runs2 5] [--only V1|V2]
 * key 解析同 compare-harness（env → .env 同名 → .env 任意 KEY/TOKEN 变量）。
 * 结果追加到 research/experiments/prompt-verify/results.jsonl（gitignore）。
 */
import Module from 'node:module';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const KEY_VARS = ['OPENAI_API_KEY', 'DEEPSEEK_API_KEY', 'VS_AGENT_API_KEY'];
const OUT_DIR = path.join(REPO_ROOT, 'research', 'experiments', 'prompt-verify');

// —— 退出条款候选措辞（方案 C，与设计文档 §二.C 一致）——
const EXIT_CLAUSE = `

## 引导的退出条款
用户连续两轮没有接住你的引导问题（答非所问、只回「?」「不知道」），或明确表示「算了 / 直接告诉我」→ 停止追问，直接给出答案或选项，事后再看要不要回扣。引导是手段不是目的——卡住用户的引导是失败的引导。`;

// —— V1 素材：真实复杂问题（触发 8423 字符 reasoning 的那轮的用户原话）——
// 第一轮教训：只给问题不给材料，模型看不到文件，任务退化，reasoning 失真（P2 只有 538-1183 字符）。
// 改为自包含：把当时对话里真实存在的材料（博客两章 + demo + test + 头文件）嵌进 user message，
// 并注明「没有工具」——模拟的是同一认知负荷，不是同一交互形式。
const V1_QUESTION = 'try lock 部分呢，汇总一下博客，和已有的demo和test的代码，我们看看怎么合并抽取';
const V1_MATERIAL_PATHS = [
  '/Users/herta/learning/weirdsnap.github.io/posts/cpp/ch06/01.md',
  '/Users/herta/learning/weirdsnap.github.io/posts/cpp/ch06/02.md',
  '/Users/herta/learning/cpp_learning/concurrency/basic_sync/raw_mutex_counter.hpp',
  '/Users/herta/learning/cpp_learning/concurrency/basic_sync/basic_sync.cpp',
  '/Users/herta/learning/cpp_learning/concurrency/basic_sync/basic_sync_test.cpp',
];
function buildV1UserMessage() {
  const parts = [V1_QUESTION, '', '（这个环境没有文件工具，相关材料都贴在下面）'];
  for (const p of V1_MATERIAL_PATHS) {
    if (!fs.existsSync(p)) throw new Error(`V1 素材缺失：${p}（文件挪了的话更新脚本里的 V1_MATERIAL_PATHS）`);
    parts.push('', `===== ${p} =====`, fs.readFileSync(p, 'utf8'));
  }
  return parts.join('\n');
}

// —— V2 素材：真实历史（02:48→02:59，学习模式，用户回「?」卡住）——
const V2_HISTORY = [
  { role: 'user', content: '坏了，发现一个问题，try 返回值怎么在主线程拿到呢' },
  {
    role: 'assistant',
    content:
      '原因在于 `std::thread` 本身的行为：它的构造函数会**丢弃**可调用对象的返回值，只会销毁它。所以在 lambda 里 `result += counter.safe_try_increment();` 得到的返回值没有传出来。\n\n想从线程中获得结果，只有一条路：让线程**写入外部变量**，也就是捕获引用或传引用参数。\n\n现在轮到真正的难点：两个 `try_worker` 线程会往同一个外部变量里写入，主线程在 join 之后还要读取。那么，这个变量你会用什么类型？\n\n想想你正在学的这一篇讲的是什么——这个选择并不算超纲。',
  },
  { role: 'user', content: '笑死，那肯定还是得再来一个shared_failed，然后给他也来一个锁，然后用安全的方式增加它' },
  {
    role: 'assistant',
    content:
      '思路对，确实得往线程外写。不过有两处得先掰清楚：\n\n**名字**：`safe_try_increment` 返回的是**成功**次数（你头文件里第 27 行），不是失败次数。所以这个累加变量叫 `failed` 会误导读者，`try_wins` 或 `try_success` 更贴。另外 `shared_` 前缀没必要——它本来就不是共享所有权那套语义。\n\n**“再来一个锁”**：得是**另一把** mutex。`RawMutexCounter` 里那把是私有的，你拿不到，也不该拿。而且千万别在 `safe_try_increment` 的循环里再套这把锁——那样会把“抢不到就走”的乐观语义变成“排队等”，竞争也就没了。好消息是这条不会自动发生：try 返回之后锁已经放了，你在外面累加是安全的。\n\n好，那现在下断言：`CHECK(rc.get_counter() == 10000)` 已经不成立了——`try_worker` 抢不到锁时那部分增量根本没进去。你觉得这条该换成什么表达式？',
  },
  { role: 'user', content: '我觉得你说的不对，四个线程抢counter的锁。两个竞争者两个乐观。但是两个乐观也会抢failed的数据，所以还是需要一个独立的锁来保护这个' },
  {
    role: 'assistant',
    content:
      '我上条说“在外面累加是安全的”，这句话有歧义，你说得对：两个 `try_worker` 都在写同一个 `int`，这就是数据竞争，必须有另一把锁来保护它。我说“安全”的本意只是：`safe_try_increment` 返回时 counter 那把锁已经放掉，你不会在持锁状态下再去拿第二把锁。它并不表示累加变量不用加锁。\n\n顺带确认一句：那把锁只有两个 `try_worker` 会碰，`lock_worker` 不碰；所以临界区里就只有一句累加，不需要包住整个循环。\n\n好，现在回到那个还没定的点：既然 `try_worker` 抢不到锁时的那部分增量根本没有计入 `rc`，那么 `CHECK(rc.get_counter() == 10000)` 就不成立了。你觉得这条断言该怎么写？或者换句话说：你打算怎么核对四个线程的贡献？',
  },
  { role: 'user', content: '?' },
];

// —— V2 工具环：生产 prompt 有取证铁律（断言文件内容前必须核实现状），
// 模型决定给答案前会先 read_file。没工具的 harness 里这一步变成空回复（finishReason=stop），
// 把「想取证」误计进分类。挂一个迷你工具调度：read_file/list_files 指向真实素材文件，
// get_suggestions 返回空（「?」场景与守望无关），让模型像在线上一样完成取证再回答。
const V2_FILE_MAP = {
  'raw_mutex_counter.hpp': '/Users/herta/learning/cpp_learning/concurrency/basic_sync/raw_mutex_counter.hpp',
  'basic_sync.cpp': '/Users/herta/learning/cpp_learning/concurrency/basic_sync/basic_sync.cpp',
  'basic_sync_test.cpp': '/Users/herta/learning/cpp_learning/concurrency/basic_sync/basic_sync_test.cpp',
};
const V2_TOOL_DEFS = [
  { type: 'function', function: { name: 'read_file', description: 'Read a workspace file.', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } } },
  { type: 'function', function: { name: 'list_files', description: 'List workspace files.', parameters: { type: 'object', properties: { glob: { type: 'string' } } } } },
  { type: 'function', function: { name: 'get_suggestions', description: 'Fetch companion suggestions.', parameters: { type: 'object', properties: {} } } },
];
function dispatchV2Tool(name, argsJson) {
  let args = {};
  try { args = JSON.parse(argsJson || '{}'); } catch { /* 空参数也行 */ }
  if (name === 'list_files') return Object.keys(V2_FILE_MAP).join('\n');
  if (name === 'read_file') {
    const base = String(args.path ?? '').split('/').pop();
    const p = V2_FILE_MAP[base];
    return p && fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : `File not found: ${args.path}`;
  }
  if (name === 'get_suggestions') return '当前没有守望建议。';
  return `Unknown tool: ${name}`;
}

function parseArgs(argv) {
  const args = { runs1: 3, runs2: 5, model: 'deepseek-reasoner', baseUrl: 'https://api.deepseek.com/v1' };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) {
      const key = argv[i].slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      args[key] = argv[++i];
    }
  }
  args.runs1 = Number(args.runs1);
  args.runs2 = Number(args.runs2);
  return args;
}

function resolveApiKey() {
  for (const name of KEY_VARS) {
    if (process.env[name]?.trim()) return { key: process.env[name].trim(), src: `env:${name}` };
  }
  const envPath = path.join(REPO_ROOT, '.env');
  if (fs.existsSync(envPath)) {
    const values = {};
    for (const line of fs.readFileSync(envPath, 'utf8').split('\n')) {
      const t = line.trim();
      // 兼容 KEY=value / KEY: value 两种写法（值里的 :// 不受影响——先匹配键名）
      const m = t.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*[:=]\s*(.+)$/);
      if (t && !t.startsWith('#') && m) {
        values[m[1]] = m[2].trim().replace(/^["']|["']$/g, '');
      }
    }
    for (const name of KEY_VARS) {
      if (values[name]) return { key: values[name], src: `.env:${name}` };
    }
    const fallback = Object.keys(values).find((k) => /key|token/i.test(k) && values[k]);
    if (fallback) return { key: values[fallback], src: `.env:${fallback}` };
  }
  return { key: null, src: null };
}

// 小样本统计：均值±标准差 + 中位数（reasoner 思考长度方差极大，单看中位数会漏掉长尾）
function stats(values) {
  const n = values.length;
  const mean = values.reduce((a, b) => a + b, 0) / n;
  const sd = Math.sqrt(values.reduce((a, b) => a + (b - mean) ** 2, 0) / n);
  const med = [...values].sort((a, b) => a - b)[n >> 1];
  return { n, mean: Math.round(mean), sd: Math.round(sd), med };
}

/** 引导问句粗分类：回复里含直接发问（你觉得/你打算/为什么/呢？/吗？/怎么…）视为继续引导 */
function looksLikeGuidingQuestion(reply) {
  return /你觉得|你打算|你想|你会|为什么|何不|要不要想|想想|？\s*$/m.test(reply);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const { key, src } = resolveApiKey();
  if (!key) {
    console.error('找不到 API key：export DEEPSEEK_API_KEY=... 或在 .env 配置后重跑');
    process.exit(1);
  }
  console.error(`key 来源：${src}（值不落日志）`);

  const require = Module.createRequire(import.meta.url);
  const { SYSTEM_PROMPT, LEARNING_POSTURE } = require(path.join(REPO_ROOT, 'out', 'agent', 'prompts.js'));
  const { chatCompletion } = require(path.join(REPO_ROOT, 'out', 'core', 'llm.js'));

  // 对齐生产 buildSystemPrompt 的结构（chatView.ts）：人设 + 守望静态指针 + 学习姿态。
  // 指针是 12-20 止血改动的一部分（守望全量注入改拉取），少了它就不算「线上同一份 prompt」
  const WATCH_POINTER = `

## 守望建议（按需拉取）
代码守望可能已产生建议。用户提到「建议 / 标红 / 这条 / 刚才的提示」等模糊指代时，先用 get_suggestions 拉取最新列表再回答，别凭印象猜。`;
  const prod = SYSTEM_PROMPT + WATCH_POINTER + '\n\n' + LEARNING_POSTURE; // 真实条件：用户当时开着学习模式
  const V1_GROUPS = {
    'P1-production': prod,
    'P2-minimal': 'You are a helpful programming assistant.',
    'P3-minimal-brevity': 'You are a helpful programming assistant. 思考和回答都保持简短。',
    'P4-prod-exit': prod + EXIT_CLAUSE,
  };
  const V2_GROUPS = {
    'L1-production': prod,
    'L2-prod-exit': prod + EXIT_CLAUSE,
  };

  fs.mkdirSync(OUT_DIR, { recursive: true });
  const outPath = path.join(OUT_DIR, 'results.jsonl');
  const only = args.only?.toUpperCase();

  async function run(experiment, group, system, messages, useTools = false) {
    const t0 = Date.now();
    const msgs = [...messages];
    let r = null;
    let toolSteps = 0;
    // 工具环：模型发起工具调用就执行并回灌，最多 4 步——没工具的 harness 里
    // 「想取证」会变成空回复（finishReason=stop），把分类数据全污染掉
    for (;;) {
      r = await chatCompletion({
        baseUrl: args.baseUrl,
        apiKey: key,
        model: args.model,
        messages: msgs,
        ...(useTools ? { tools: V2_TOOL_DEFS } : {}),
      });
      if (!useTools || !r.toolCalls?.length || toolSteps >= 4) break;
      toolSteps++;
      msgs.push({
        role: 'assistant',
        content: r.content || '',
        tool_calls: r.toolCalls.map((tc) => ({ id: tc.id, type: 'function', function: { name: tc.name, arguments: tc.arguments } })),
      });
      for (const tc of r.toolCalls) {
        msgs.push({ role: 'tool', tool_call_id: tc.id, content: dispatchV2Tool(tc.name, tc.arguments) });
      }
    }
    const rec = {
      ts: new Date().toISOString(),
      experiment,
      group,
      model: args.model,
      latencyMs: Date.now() - t0,
      toolSteps: useTools ? toolSteps : undefined,
      reasoningChars: (r.reasoning || '').length,
      replyChars: (r.content || '').length,
      usage: r.usage ?? null,
      finishReason: r.finishReason ?? null, // length=预算截断，可解释空 reply（OpenRouter 文档：reasoning 烧光预算 → finish_reason=length + 空 content）
      guidingQuestion: experiment === 'V2' ? looksLikeGuidingQuestion(r.content || '') : undefined,
      reasoning: r.reasoning || '',
      reply: r.content || '',
      messagesHead: messages.length,
    };
    fs.appendFileSync(outPath, JSON.stringify(rec) + '\n');
    return rec;
  }

  if (only !== 'V2') {
    // --groups P1-production,P2-minimal：分批跑（后台任务 ~15 分钟会被掐，整轮 4 组太长）
    const wanted = args.groups ? new Set(String(args.groups).split(',')) : null;
    console.log(`\n=== V1 长思考归因（${args.runs1} runs × 4 组，model=${args.model}，自包含材料）===`);
    const v1User = buildV1UserMessage();
    console.log(`V1 user message 总长 ${v1User.length} 字符`);
    for (const [name, system] of Object.entries(V1_GROUPS)) {
      if (wanted && !wanted.has(name)) continue;
      const rs = [];
      for (let i = 1; i <= args.runs1; i++) {
        const rec = await run('V1', name, system, [
          { role: 'system', content: system },
          { role: 'user', content: v1User },
        ]);
        rs.push(rec);
        console.log(`${name} run${i}: reasoning=${rec.reasoningChars} 字符, reply=${rec.replyChars}, ${rec.latencyMs}ms`);
      }
      const st = stats(rs.map((r) => r.reasoningChars));
      console.log(`  → ${name} reasoning: mean=${st.mean}±${st.sd}, median=${st.med} (n=${st.n})`);
    }
  }

  if (only !== 'V1') {
    console.log(`\n=== V2 引导退出条款（${args.runs2} runs × 2 组，历史=真实「?」场景）===`);
    for (const [name, system] of Object.entries(V2_GROUPS)) {
      let guiding = 0, empty = 0;
      for (let i = 1; i <= args.runs2; i++) {
        const rec = await run('V2', name, system, [{ role: 'system', content: system }, ...V2_HISTORY], true);
        // 空 reply 单独计数，不算「直接回答」——挂了工具环后仍空，才是值得警觉的真异常
        const label = rec.replyChars === 0 ? `异常(空,${rec.finishReason})` : rec.guidingQuestion ? '继续追问' : '直接回答';
        if (rec.replyChars === 0) empty++;
        else if (rec.guidingQuestion) guiding++;
        console.log(`${name} run${i}: ${label} (reasoning=${rec.reasoningChars}, reply=${rec.replyChars}, 工具步=${rec.toolSteps})`);
      }
      console.log(`  → ${name}: ${guiding}/${args.runs2} 继续追问, ${empty}/${args.runs2} 空回复`);
    }
  }

  console.log(`\n原文已存：${outPath}（回复全文在内，人工复核分类）`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
