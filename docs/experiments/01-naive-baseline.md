# 实验 01：守望分析 vs 裸调 API（2×2 因子拆解）

**问题**：守望分析相比「把文件丢给同一个模型直接问有什么问题」，多烧的 token 换来了多少质量？
**追问**：质量差（或没差）来自哪个模块——prompt、项目记忆、还是工具循环？结果直接指向该改哪个文件。

## 方法

- **目标文件**：`vs_agent_test/experiments/token-compare/recent_files.cpp`，
  埋了 12 个深浅不一的问题（ground truth 见同目录 `ground-truth.json`）。
  校验：`g++ -Wall` 只能抓到其中 2 个（D1/M3），其余 10 个编译器发现不了。
- **harness**：`node scripts/compare-harness.mjs <文件> --groups B,C,D,A --runs 3`
  （先 `npm run compile`——harness 直接 require 编译产物 out/ 里的 prompts/tools/llm，
  测的就是线上同一份 prompt 和同一条工具循环，不是抄写副本）。
  结果存 `research/experiments/token-compare/harness-results.jsonl`（gitignore，不出本机）。
- **校准**：A 组 harness 是无头等价（无诊断信息、无活动轨迹）；另在 F5 里真实触发一次
  `QuietPair: Analyze Now`，对比 harness A 与真实 A 的 token 量，确认 harness 不失真。

### 2×2 因子

| 组 | system prompt + 记忆 | 工具循环 | 测的是 |
| --- | --- | --- | --- |
| B naive | 无 | 无 | 裸模型基线 |
| C prompt-only | COMPANION_PROMPT + memory.md | 无 | prompt/记忆模块的贡献 |
| D tools-only | 无 | 只读工具 ×3 轮 | 工具循环的贡献 |
| A full | 有 | 有 | 完整守望分析 |

## 模块归因（结果差 → 改哪里）

| 信号 | 指向模块 |
| --- | --- |
| C 比 B 好/差 | `src/agent/prompts.ts`（COMPANION_PROMPT 与 JSON 输出约束） |
| D 比 B 好 / A 比 C 好 | `src/companion/analyzer.ts`（工具循环）+ `src/agent/tools.ts`（只读工具面） |
| A ≈ C 且 D 也没拉开 | 工具循环对这个场景没用 → 考虑省掉或改触发条件（省 token） |
| C 比 B 还差 | JSON schema 约束压制了产出质量 → prompt 要松绑 |
| 各组 rawFallback/解析失败 | analyzer 的 JSON 解析分支 |
| token 结构（triage 占比） | `src/companion/triage.ts`（基线快照已显示分诊占守望预算 52%） |

## 评分口径

对照 ground truth 逐条核对（12 个 id：S1–S3 浅 / M1–M3 中 / D1–D4 深）：

- **命中**：报出了该问题（行号允许 ±3 漂移，语义对即可）
- **误报**：报了不在清单里、且复核后确认不是问题的条目数
- **可操作性**：命中的条目里，定位到行 + 修法正确的比例

质量分 = 命中数按深度加权（浅 ×1 / 中 ×2 / 深 ×3），误报单独计数。

## 结果

（跑完后填写：每组 token 中位数、加权命中率、误报数、模块结论）

| 组 | token 中位 | 命中（浅/中/深） | 加权分 | 误报 | 工具调用 |
| --- | ---: | --- | ---: | ---: | --- |
| B naive | | | | | — |
| C prompt-only | | | | | — |
| D tools-only | | | | | |
| A full | | | | | |
| A 真实 F5 | | | | | |
