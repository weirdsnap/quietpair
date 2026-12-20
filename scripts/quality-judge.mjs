#!/usr/bin/env node
/**
 * V1 回复质量评审（LLM-as-judge）：「压思考到 1/3 会不会降智」的定量回答。
 * 输入：research/experiments/prompt-verify/results.jsonl 里最后一批 V1 四组回复；
 * 裁判：deepseek-chat（便宜、非 reasoning，避免裁判自己长考）；
 * 维度：材料覆盖度 / 合并方案可行性 / 具体度（代码级）/ 正确性，各 1-5 分。
 * 用法：node scripts/quality-judge.mjs [--limit N]
 */
import Module from 'node:module';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = path.join(REPO_ROOT, 'research', 'experiments', 'prompt-verify');

const MATERIAL_PATHS = [
  '/Users/herta/learning/weirdsnap.github.io/posts/cpp/ch06/01.md',
  '/Users/herta/learning/weirdsnap.github.io/posts/cpp/ch06/02.md',
  '/Users/herta/learning/cpp_learning/concurrency/basic_sync/raw_mutex_counter.hpp',
  '/Users/herta/learning/cpp_learning/concurrency/basic_sync/basic_sync.cpp',
  '/Users/herta/learning/cpp_learning/concurrency/basic_sync/basic_sync_test.cpp',
];
const QUESTION = 'try lock 部分呢，汇总一下博客，和已有的demo和test的代码，我们看看怎么合并抽取';

const JUDGE_PROMPT = `你是严格的评审。用户向 AI 助手提出任务：「${QUESTION}」。相关材料附在最后。
请给这个助手的回复打分（只输出 JSON，不要 markdown 围栏）：
{"coverage": <1-5 三份材料（博客/demo/test）是否都汇总到位>, "feasibility": <1-5 合并抽取方案是否可执行、有结构>, "specificity": <1-5 是否落到代码级细节（类名/函数/行级建议）而非泛泛而谈>, "correctness": <1-5 技术表述有无错误>, "verdict": "<一句话总评>"}

被评回复：
===
%s
===

相关材料：
===
%s
===`;

function resolveApiKey() {
  const envPath = path.join(REPO_ROOT, '.env');
  const values = {};
  for (const line of fs.readFileSync(envPath, 'utf8').split('\n')) {
    const m = line.trim().match(/^([A-Za-z_][A-Za-z0-9_]*)\s*[:=]\s*(.+)$/);
    if (m && !line.trim().startsWith('#')) values[m[1]] = m[2].trim().replace(/^["']|["']$/g, '');
  }
  return values.OPENAI_API_KEY || values.DEEPSEEK_API_KEY || values.VS_AGENT_API_KEY || values.API_KEY;
}

async function main() {
  const require = Module.createRequire(import.meta.url);
  const { chatCompletion } = require(path.join(REPO_ROOT, 'out', 'core', 'llm.js'));
  const key = process.env.DEEPSEEK_API_KEY || resolveApiKey();
  const materials = MATERIAL_PATHS.map((p) => `--- ${path.basename(p)} ---\n${fs.readFileSync(p, 'utf8')}`).join('\n\n');

  const recs = fs.readFileSync(path.join(OUT_DIR, 'results.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const v1 = recs.filter((r) => r.experiment === 'V1' && r.replyChars > 0);
  // 每组取最后 8 条（回归批；P1 只有 7 条在被掐断那批）
  const byGroup = {};
  for (const r of v1) (byGroup[r.group] ??= []).push(r);
  const targets = Object.values(byGroup).flatMap((rs) => rs.slice(-8));
  const limit = Number(process.argv[3] || 99);

  const scores = {};
  let n = 0;
  for (const r of targets) {
    if (n++ >= limit) break;
    const res = await chatCompletion({
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: key,
      model: 'deepseek-chat',
      messages: [{ role: 'user', content: JUDGE_PROMPT.replace('%s', r.reply).replace('%s', materials) }],
    });
    const m = (res.content || '').match(/\{[\s\S]*\}/);
    let s = null;
    try { s = m ? JSON.parse(m[0]) : null; } catch { /* 裁判输出异常则跳过 */ }
    if (!s) { console.log(`${r.group} 裁判输出无法解析，跳过`); continue; }
    (scores[r.group] ??= []).push(s);
    console.log(`${r.group}: 覆盖${s.coverage} 可行${s.feasibility} 具体${s.specificity} 正确${s.correctness} | ${s.verdict}`);
  }
  console.log('\n=== 组均分 ===');
  for (const [g, ss] of Object.entries(scores)) {
    const avg = (k) => (ss.reduce((a, s) => a + (s[k] || 0), 0) / ss.length).toFixed(1);
    console.log(`${g} (n=${ss.length}): 覆盖${avg('coverage')} 可行${avg('feasibility')} 具体${avg('specificity')} 正确${avg('correctness')}`);
  }
  fs.appendFileSync(path.join(OUT_DIR, 'quality-scores.json'), JSON.stringify({ ts: new Date().toISOString(), scores }) + '\n');
}
main().catch((e) => { console.error(e.message); process.exit(1); });
