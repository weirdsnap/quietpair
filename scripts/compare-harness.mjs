#!/usr/bin/env node
/**
 * 对比实验 harness（实验 01，见 docs/experiments/01-naive-baseline.md）。
 *
 * 2×2 因子设计，分离各模块对「质量 − token」的贡献：
 *   B  naive prompt                        —— 裸调基线
 *   C  COMPANION_PROMPT + 项目记忆，无工具  —— 测 prompt/记忆（prompts.ts、store.ts）的贡献
 *   D  naive prompt + 只读工具循环          —— 测工具循环（analyzer.ts / tools.ts）的贡献
 *   A  COMPANION_PROMPT + 记忆 + 工具循环   —— 完整守望分析的无头等价（另跑一次真实 F5 校准）
 *
 * 关键：直接 require 编译产物 out/ 里的 prompts.js / tools.js / llm.js——
 * 测的就是线上同一份 prompt 和同一条工具循环，不是抄一份副本（改了源码重跑即对比）。
 * tools.js 里的 vscode 依赖用 Module._load 打桩（仅实验脚本，不影响扩展运行时）。
 *
 * 用法：
 *   npm run compile   # 先编译，harness 吃 out/
 *   node scripts/compare-harness.mjs <文件> [--groups B,C,D,A] [--runs 3]
 *       [--workspace <目录>] [--model deepseek-chat] [--base-url ...]
 *
 * key 解析：环境变量 OPENAI_API_KEY / DEEPSEEK_API_KEY / VS_AGENT_API_KEY → 仓库根 .env 同名变量
 *   → .env 里任何名字带 KEY/TOKEN 的非空变量（兜底，名字命中日志可见）。
 * 结果（含模型原文）追加到 research/experiments/token-compare/harness-results.jsonl（gitignore）。
 */
import Module from 'node:module';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MAX_TOOL_STEPS = 3; // 与 src/companion/analyzer.ts 一致
const KEY_VARS = ['OPENAI_API_KEY', 'DEEPSEEK_API_KEY', 'VS_AGENT_API_KEY'];

const NAIVE_PROMPT = `请审查下面这个源文件，找出其中的问题（bug、未定义行为、性能或可维护性问题），按严重程度从高到低列出。每条注明行号、问题说明和建议修法。

\`\`\`
%s
\`\`\``;

// ---- 参数 ----
function parseArgs(argv) {
  const args = { groups: ['B', 'C', 'D', 'A'], runs: 3, model: 'deepseek-chat', baseUrl: 'https://api.deepseek.com/v1', out: path.join(REPO_ROOT, 'research', 'experiments', 'token-compare') };
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) {
      const key = argv[i].slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      args[key] = argv[++i];
    } else {
      rest.push(argv[i]);
    }
  }
  args.file = rest[0];
  if (typeof args.groups === 'string') args.groups = args.groups.split(',');
  args.runs = Number(args.runs);
  return args;
}

// ---- key 解析（值不落日志；变量名落到日志方便确认命中了哪个）----
function resolveApiKey() {
  for (const name of KEY_VARS) {
    if (process.env[name]?.trim()) return { key: process.env[name].trim(), src: `env:${name}` };
  }
  const envPath = path.join(REPO_ROOT, '.env');
  if (fs.existsSync(envPath)) {
    const values = {};
    for (const line of fs.readFileSync(envPath, 'utf8').split('\n')) {
      const t = line.trim();
      // 兼容 KEY=value / KEY: value / KEY value 三种写法（值里的 :// 不受影响——先匹配键名）
      const m = t.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*[:=]\s*(.+)$/);
      if (t && !t.startsWith('#') && m) {
        values[m[1]] = m[2].trim().replace(/^["']|["']$/g, '');
      }
    }
    for (const name of KEY_VARS) {
      if (values[name]) return { key: values[name], src: `.env:${name}` };
    }
    // 兜底：.env 里任何名字带 KEY/TOKEN 的非空变量（用户的变量名不一定在清单里）
    const fallback = Object.keys(values).find((k) => /key|token/i.test(k) && values[k]);
    if (fallback) return { key: values[fallback], src: `.env:${fallback}` };
  }
  return { key: null, src: null };
}

/** 列出 .env 里的变量名（只报名字不报值，排查 key 解析用）；没有合法行时报每行的形状（长度/有无=号），不碰内容 */
function listEnvNames() {
  const envPath = path.join(REPO_ROOT, '.env');
  if (!fs.existsSync(envPath)) return '（.env 不存在）';
  const names = [];
  const shapes = [];
  fs.readFileSync(envPath, 'utf8').split('\n').forEach((line, i) => {
    const t = line.trim();
    if (!t || t.startsWith('#')) return;
    if (t.includes('=')) {
      names.push(t.slice(0, t.indexOf('=')).trim());
    } else {
      shapes.push(`第${i + 1}行: ${t.length} 字符、无 = 号、以 "${t.slice(0, 3)}…" 开头`);
    }
  });
  if (names.length) return names.join(', ');
  return shapes.length ? `（没有 KEY=VALUE 行）${shapes.join('；')}` : '（空文件或全注释）';
}

// ---- vscode 桩（只实现只读工具用到的面）----
function makeVscodeStub(workspaceRoot) {
  const globToRe = (glob) =>
    new RegExp(
      '^' +
        glob
          .split('/')
          .map((seg) => (seg === '**' ? '(?:[^/]+/)*' : seg.replace(/\*/g, '[^/]*')))
          .join('/')
          .replace(/\/\(\?:\[\^\/\]\+\/\)\*$/, '(?:/.*)?$') + // 结尾 ** 也匹配零层
        '$'
    );
  const walk = (dir, out) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (['node_modules', '.git', 'out'].includes(ent.name)) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full, out);
      else out.push(full);
    }
  };
  return {
    workspace: {
      workspaceFolders: [{ uri: { fsPath: workspaceRoot } }],
      asRelativePath: (u) => path.relative(workspaceRoot, typeof u === 'string' ? u : u.fsPath),
      getConfiguration: () => ({ get: (_k, d) => d }),
      findFiles: async (glob, _exclude, max = 200) => {
        const all = [];
        walk(workspaceRoot, all);
        const re = globToRe(glob || '**/*');
        return all
          .map((f) => ({ fsPath: f }))
          .filter((u) => re.test(path.relative(workspaceRoot, u.fsPath)))
          .slice(0, max);
      },
    },
    window: { activeTextEditor: undefined },
    Uri: { file: (p) => ({ fsPath: p }) },
  };
}

// ---- LLM 调用 + 工具循环（镜像 analyzer.ts 的循环）----
async function runOnce({ baseUrl, apiKey, model, system, userMessage, withTools, readOnlyToolDefinitions, executeTool, chatCompletion }) {
  const messages = [];
  if (system) messages.push({ role: 'system', content: system });
  messages.push({ role: 'user', content: userMessage });
  const usage = { prompt: 0, completion: 0 };
  const toolLog = [];
  let answer = '';
  for (let step = 0; step <= MAX_TOOL_STEPS; step++) {
    const result = await chatCompletion({
      baseUrl,
      apiKey,
      model,
      messages,
      tools: withTools && step < MAX_TOOL_STEPS ? readOnlyToolDefinitions : undefined,
    });
    if (result.usage) {
      usage.prompt += result.usage.promptTokens;
      usage.completion += result.usage.completionTokens;
    }
    if (result.toolCalls.length === 0) {
      answer = result.content;
      break;
    }
    messages.push({
      role: 'assistant',
      content: result.content || null,
      tool_calls: result.toolCalls.map((tc) => ({
        id: tc.id,
        type: 'function',
        function: { name: tc.name, arguments: tc.arguments },
      })),
    });
    for (const tc of result.toolCalls) {
      const out = await executeTool(tc.name, tc.arguments, {});
      toolLog.push(tc.name);
      messages.push({ role: 'tool', tool_call_id: tc.id, content: out });
    }
  }
  return { answer, usage, toolLog, steps: toolLog.length + 1 };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.file) {
    console.error('用法: node scripts/compare-harness.mjs <文件> [--groups B,C,D,A] [--runs 3]');
    process.exit(1);
  }
  const fileAbs = path.resolve(args.file);
  const workspace = args.workspace ? path.resolve(args.workspace) : path.dirname(fileAbs);
  const relFile = path.relative(workspace, fileAbs);
  const content = fs.readFileSync(fileAbs, 'utf8');
  const lineCount = content.split('\n').length;

  const { key, src } = resolveApiKey();
  if (!key) {
    console.error(`找不到 API key：export OPENAI_API_KEY（或 DEEPSEEK_API_KEY），或在 .env 配置任何名字带 KEY/TOKEN 的变量\n.env 里现有的变量名：${listEnvNames()}`);
    process.exit(1);
  }
  console.error(`key 来源：${src}（值不落日志）`);

  // vscode 桩必须在 require out/ 模块之前装上
  const stub = makeVscodeStub(workspace);
  const origLoad = Module._load;
  Module._load = function (request, ...rest) {
    if (request === 'vscode') return stub;
    return origLoad.call(this, request, ...rest);
  };
  const require = Module.createRequire(import.meta.url);
  const { COMPANION_PROMPT } = require(path.join(REPO_ROOT, 'out', 'agent', 'prompts.js'));
  const tools = require(path.join(REPO_ROOT, 'out', 'agent', 'tools.js'));
  const { chatCompletion } = require(path.join(REPO_ROOT, 'out', 'core', 'llm.js'));

  // 项目记忆注入（镜像 analyzer.ts）：工作区 .vs-agent/memory.md 存在才注入
  const memPath = path.join(workspace, '.vs-agent', 'memory.md');
  const memory = fs.existsSync(memPath) ? fs.readFileSync(memPath, 'utf8').trim() : '';
  const companionSystem =
    (memory
      ? `${COMPANION_PROMPT}\n\n## 项目记忆（这个项目的背景知识与约定，判断时参考）\n${memory}`
      : COMPANION_PROMPT) + '\n\n## 输出语言\n用中文交流——所有给用户看的内容（回复、建议标题、卡片）都用中文。';

  // 镜像 analyzer.ts 的 user message 形状（无头环境没有诊断/活动轨迹，如实置 none）
  const analyzerUser = `File: ${relFile} (cpp, ${lineCount} lines)

Diagnostics:
(none)

Current content:
\`\`\`
${content}
\`\`\``;
  const naiveUser = NAIVE_PROMPT.replace('%s', content);

  const GROUPS = {
    B: { label: 'naive', system: null, user: naiveUser, withTools: false },
    C: { label: 'prompt-only', system: companionSystem, user: analyzerUser, withTools: false },
    D: { label: 'tools-only', system: null, user: naiveUser, withTools: true },
    A: { label: 'full', system: companionSystem, user: analyzerUser, withTools: true },
  };

  fs.mkdirSync(args.out, { recursive: true });
  const outPath = path.join(args.out, 'harness-results.jsonl');
  const summary = {};

  for (const g of args.groups) {
    const cfg = GROUPS[g];
    if (!cfg) continue;
    summary[g] = [];
    for (let run = 1; run <= args.runs; run++) {
      const r = await runOnce({
        baseUrl: args.baseUrl,
        apiKey: key,
        model: args.model,
        system: cfg.system,
        userMessage: cfg.user,
        withTools: cfg.withTools,
        readOnlyToolDefinitions: tools.readOnlyToolDefinitions,
        executeTool: tools.executeTool,
        chatCompletion,
      });
      const total = r.usage.prompt + r.usage.completion;
      summary[g].push(total);
      const rec = {
        ts: new Date().toISOString(),
        group: g,
        label: cfg.label,
        run,
        file: relFile,
        model: args.model,
        steps: r.steps,
        toolCalls: r.toolLog,
        usage: { prompt: r.usage.prompt, completion: r.usage.completion, total },
        content: r.answer,
      };
      fs.appendFileSync(outPath, JSON.stringify(rec) + '\n');
      console.log(`${g} run${run}: total=${total} (in ${r.usage.prompt} / out ${r.usage.completion}) 工具调用 ${r.toolLog.length} 次 [${r.toolLog.join(',')}]`);
    }
  }

  console.log('\n=== 中位数汇总 ===');
  for (const [g, totals] of Object.entries(summary)) {
    totals.sort((a, b) => a - b);
    console.log(`${g} ${GROUPS[g].label}: median=${totals[totals.length >> 1]}  min=${totals[0]}  max=${totals[totals.length - 1]}`);
  }
  console.log(`\n原文已存：${outPath}（对照 ground-truth.json 人工评分）`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
