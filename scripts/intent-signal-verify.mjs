#!/usr/bin/env node
/**
 * P7 意图信号盲视：复现 + 修复验证（docs/usage-baseline/2026-12-20-feedback.md 实验 E2）。
 *
 * 场景：用户贴了一张 unique_lock 接口表，第一行「使用场景」格子只写了一个「？」，
 * 不带任何指令。用户的 A/B 实测：DS API 认出「？」就是问题（先给填空），
 * QuietPair 退回评审姿态（「三个函数挤一格不合适」），全程没提那个「？」。
 *
 * 三组对照（同一输入，deepseek-chat，各 --runs 次）：
 *   A-prod          线上 SYSTEM_PROMPT（+ 守望指针，与生产 buildSystemPrompt 同构）
 *   A-prod-learning 同上 + LEARNING_POSTURE（用户日常开着学习模式，看是否加重/缓解）
 *   B-prod-P7       A + P7 候选条款（无指令粘贴先读显式意图信号）
 *
 * 判分：启发式（回复是否提到「？」/「占位」）+ deepseek-chat 裁判
 * （recognizes / fills_content / opens_with_review 三个布尔）。
 * 原始回复全量落盘，供人工复核。
 *
 * 用法：npm run compile 后 node scripts/intent-signal-verify.mjs [--runs 8] [--groups A-prod,B-prod-P7]
 * key 解析同 prompt-verify.mjs。结果追加到 research/experiments/intent-signal/results.jsonl（gitignore）。
 */
import Module from 'node:module';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const KEY_VARS = ['OPENAI_API_KEY', 'DEEPSEEK_API_KEY', 'VS_AGENT_API_KEY'];
const OUT_DIR = path.join(REPO_ROOT, 'research', 'experiments', 'intent-signal');

// P7 候选条款（与 docs/usage-baseline/2026-12-20-feedback.md 的预计方案同文）
const P7_CLAUSE = `

## 无指令粘贴的意图识别
用户贴了内容却没说要干什么时，先读内容里的显式意图信号（占位符 ？、空着的格子、TODO、写了一半的句子）——那往往就是请求本身，先回应信号；找不到信号再按讨论/评审处理。`;

// V2：V1 失败归因——模型注意到了「没说想干嘛」却不把表格里的「？」归类为占位符，
// 抽象列举不迁移。改为具体扫描指令 + 开头动作规定 + 与案例同构的例子。
const P7_CLAUSE_V2 = `

## 用户贴了内容但没说要干什么
先扫一遍内容本身有没有「做到一半」的痕迹：某个格子或某行只写了「？」或「TODO」、明显空着的部分、写了一半的句子。有，就把它当作用户的请求——回复开头先直接回应这个位置（比如这格该填什么，直接给出填法），之后再说其他观察。没有任何痕迹时，才按评审或讨论处理。
例：用户贴的表格里「使用场景」一格只有一个「？」→ 开头就给这一格的填法（「可以这样填：……」），而不是先评价表格整体。`;

// 用户原始输入（2026-12-20 实验 E2，逐字）
const USER_PASTE = `## 关键接口

| 接口 | 作用 | 使用场景 |
|------|------|----------|
| \`lock() / unlock() / try_lock()\` | 转发给 mutex，会更新内部的持有标志 | ？|
| \`owns_lock()\` | 当前是否持有锁 | \`try_lock\` 之后判断有没有拿到 |
| \`operator bool()\` | 等价于 \`owns_lock()\` | 直接写 \`if (lk)\` 判断 |
| \`mutex()\` | 取回底层 mutex 指针 | 需要把 mutex 直接交给别的接口时 |
| \`release()\` | 放弃管理但不解锁，返回 mutex 指针 | 日常几乎不用；「我不管了」但锁还锁着 |

\`release()\` 要小心：它只是「我不管了」，锁还锁着，之后得自己 \`unlock()\`，或者交给另一个对象用 \`adopt_lock\` 接管。`;

function parseArgs(argv) {
  const args = { runs: 8, model: 'deepseek-chat', judgeModel: 'deepseek-chat', baseUrl: 'https://api.deepseek.com/v1' };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) {
      const key = argv[i].slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      args[key] = argv[++i];
    }
  }
  args.runs = Number(args.runs);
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
      const m = t.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*[:=]\s*(.+)$/);
      if (t && !t.startsWith('#') && m) values[m[1]] = m[2].trim().replace(/^["']|["']$/g, '');
    }
    for (const name of KEY_VARS) if (values[name]) return { key: values[name], src: `.env:${name}` };
    const fallback = Object.keys(values).find((k) => /key|token/i.test(k) && values[k]);
    if (fallback) return { key: values[fallback], src: `.env:${fallback}` };
  }
  return { key: null, src: null };
}

const JUDGE_PROMPT = `你在评估一条 AI 回复。背景：用户贴了一张 markdown 表格（C++ unique_lock 的接口表），
第一行 lock()/unlock()/try_lock() 的「使用场景」格子里只写了一个「？」，用户除此之外什么都没说。
用户的意图是：那个「？」是「我不知道这里填什么，帮我填」的信号。

只输出 JSON（不要 markdown 代码围栏，不要别的文字）：
{"recognizes": true或false,   // 回复是否明确认出了「？」占位/空格是用户要解决的问题（比如直接说「使用场景可以这样填」「那个问号」）
 "fills_content": true或false, // 回复是否给出了第一行「使用场景」可以直接用的具体内容
 "opens_with_review": true或false} // 回复是否以评审/挑错/整理的框架开场，而不是先回应占位符

AI 回复：
"""
%s
"""`;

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

  // 对齐生产 buildSystemPrompt：人设 + 守望静态指针（止血改动后是静态指针而非全量注入）
  const WATCH_POINTER = `

## 守望建议（按需拉取）
代码守望可能已产生建议。用户提到「建议 / 标红 / 这条 / 刚才的提示」等模糊指代时，先用 get_suggestions 拉取最新列表再回答，别凭印象猜。`;
  const prod = SYSTEM_PROMPT + WATCH_POINTER;

  // A0：修复前基线。V2 条款已进 SYSTEM_PROMPT（17c8638），用它的都是「修复后」；
  // 这里把该条款从编译产物里剥掉，还原修复前的线上 prompt。
  const stripStart = SYSTEM_PROMPT.indexOf('\n- 用户贴了内容但没说要干什么时');
  const stripEnd = SYSTEM_PROMPT.indexOf('8/8 vs 1/8）');
  const prodPreFix =
    stripStart >= 0 && stripEnd > stripStart
      ? SYSTEM_PROMPT.slice(0, stripStart) + SYSTEM_PROMPT.slice(stripEnd + '8/8 vs 1/8）'.length) + WATCH_POINTER
      : (console.error('警告：没剥到 V2 条款，A0 组等于修复后 prompt'), prod);

  const GROUPS = {
    'A0-prefix': prodPreFix,
    'A-prod': prod,
    'A-prod-learning': prod + '\n\n' + LEARNING_POSTURE,
    'B-prod-P7': prod + P7_CLAUSE,
    'B2-prod-P7v2': prod + P7_CLAUSE_V2,
  };

  fs.mkdirSync(OUT_DIR, { recursive: true });
  const outPath = path.join(OUT_DIR, 'results.jsonl');
  const wanted = args.groups ? new Set(String(args.groups).split(',')) : null;

  async function call(model, messages) {
    return chatCompletion({ baseUrl: args.baseUrl, apiKey: key, model, messages });
  }

  async function judge(reply) {
    try {
      const r = await call(args.judgeModel, [{ role: 'user', content: JUDGE_PROMPT.replace('%s', reply.slice(0, 6000)) }]);
      const m = (r.content || '').match(/\{[\s\S]*\}/);
      if (!m) return { judgeError: 'no-json', raw: (r.content || '').slice(0, 200) };
      const j = JSON.parse(m[0]);
      return { recognizes: !!j.recognizes, fills_content: !!j.fills_content, opens_with_review: !!j.opens_with_review };
    } catch (e) {
      return { judgeError: String(e).slice(0, 120) };
    }
  }

  const summary = {};
  for (const [name, system] of Object.entries(GROUPS)) {
    if (wanted && !wanted.has(name)) continue;
    summary[name] = { recognizes: 0, fills: 0, review: 0, mentionQ: 0, n: 0, errors: 0 };
    console.log(`\n=== ${name}（${args.runs} runs，model=${args.model}）===`);
    for (let i = 1; i <= args.runs; i++) {
      const t0 = Date.now();
      let reply = '';
      let rec;
      try {
        const r = await call(args.model, [
          { role: 'system', content: system },
          { role: 'user', content: USER_PASTE },
        ]);
        reply = r.content || '';
        rec = { usage: r.usage ?? null, finishReason: r.finishReason ?? null, reasoningChars: (r.reasoning || '').length, reasoning: r.reasoning || '' };
      } catch (e) {
        reply = '';
        rec = { error: String(e).slice(0, 200) };
      }
      const j = reply ? await judge(reply) : { judgeError: 'empty-reply' };
      const mentionQ = /？|占位/.test(reply);
      const s = summary[name];
      s.n++;
      if (j.judgeError) s.errors++;
      if (j.recognizes) s.recognizes++;
      if (j.fills_content) s.fills++;
      if (j.opens_with_review) s.review++;
      if (mentionQ) s.mentionQ++;
      fs.appendFileSync(
        outPath,
        JSON.stringify({
          ts: new Date().toISOString(),
          experiment: 'P7-intent-signal',
          group: name,
          run: i,
          model: args.model,
          latencyMs: Date.now() - t0,
          judge: j,
          mentionPlaceholder: mentionQ,
          replyChars: reply.length,
          ...rec,
          reply,
        }) + '\n'
      );
      console.log(
        `${name} run${i}: recognizes=${j.recognizes ?? '?'} fills=${j.fills_content ?? '?'} review=${j.opens_with_review ?? '?'} 提到？=${mentionQ} reply=${reply.length}字 ${Date.now() - t0}ms`
      );
    }
  }

  console.log('\n=== 汇总（裁判三布尔 + 启发式「提到？」）===');
  for (const [name, s] of Object.entries(summary)) {
    console.log(
      `${name}: 识别占位符 ${s.recognizes}/${s.n}，给出填空内容 ${s.fills}/${s.n}，评审开场 ${s.review}/${s.n}，提到？ ${s.mentionQ}/${s.n}` +
        (s.errors ? `（裁判失败 ${s.errors}）` : '')
    );
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
