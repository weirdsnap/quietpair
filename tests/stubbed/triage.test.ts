/**
 * 保存分诊的工作区守卫（P3-3 回归）：
 * 工作区外的文件（全局日志、临时打开的外部文件）保存时不得进入守望管道——
 * 守卫发生在取 apiKey / 分诊 LLM 调用之前，零成本拦截。
 * 工作区内的文件则必须放行（守卫不能误伤正常路径）。
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import * as os from 'os';
import * as path from 'path';
import * as fs from 'fs';
import { setWorkspaceRoot, setConfig, fireDidSave } from '../vscode-stub';

vi.mock('../../src/core/llm', () => ({
  chatCompletion: vi.fn(async () => ({ content: 'NO', reasoning: '', toolCalls: [], usage: undefined })),
}));

import { SaveTriage } from '../../src/companion/triage';
import type { Analyzer } from '../../src/companion/analyzer';

let tmpRoot: string;

beforeAll(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vsagent-triage-test-'));
  setWorkspaceRoot(tmpRoot);
});

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function makeTriage(analyzerOverrides: Record<string, unknown> = {}) {
  const getApiKey = vi.fn(async () => 'test-key');
  const analyze = vi.fn(async () => null);
  const onNotice = vi.fn();
  const analyzer = {
    hasUnanalyzedChanges: () => true,
    analyze,
    secondsSinceLastAnalysis: () => Number.POSITIVE_INFINITY,
    openSuggestionCount: () => 0,
    ...analyzerOverrides,
  } as unknown as Analyzer;
  const triage = new SaveTriage(
    { getApiKey, isBusy: () => false, isEnabled: () => true, onNotice },
    analyzer,
  );
  return { triage, getApiKey, analyze, onNotice };
}

function doc(fsPath: string) {
  return { uri: { scheme: 'file', fsPath }, getText: () => 'x', languageId: 'typescript' };
}

describe('保存分诊的工作区守卫（P3-3）', () => {
  it('工作区外文件保存：不进管道（不取 key、不分诊、不分析）', async () => {
    const { triage, getApiKey, analyze } = makeTriage();
    fireDidSave(doc('/tmp/outside-the-workspace.log'));
    await new Promise((r) => setTimeout(r, 20)); // 等异步 triageOnSave 跑完（若被放行）
    expect(getApiKey).not.toHaveBeenCalled();
    expect(analyze).not.toHaveBeenCalled();
    triage.dispose();
  });

  it('工作区内文件保存：守卫放行（会取 key 进入分诊）', async () => {
    const { triage, getApiKey } = makeTriage();
    fireDidSave(doc(path.join(tmpRoot, 'src/a.ts')));
    await vi.waitFor(() => expect(getApiKey).toHaveBeenCalled());
    triage.dispose();
  });

  it('叫醒硬地板：距上次深度分析不足 2 分钟的保存，连分诊都不问（12-19 wake 率 71% 实证）', async () => {
    const { triage, getApiKey, analyze } = makeTriage({ secondsSinceLastAnalysis: () => 30 });
    fireDidSave(doc(path.join(tmpRoot, 'src/a.ts')));
    await new Promise((r) => setTimeout(r, 20));
    expect(getApiKey).not.toHaveBeenCalled();
    expect(analyze).not.toHaveBeenCalled();
    triage.dispose();
  });

  it('硬地板之外（距上次分析 5 分钟）：正常进入分诊', async () => {
    const { triage, getApiKey } = makeTriage({ secondsSinceLastAnalysis: () => 300 });
    fireDidSave(doc(path.join(tmpRoot, 'src/a.ts')));
    await vi.waitFor(() => expect(getApiKey).toHaveBeenCalled());
    triage.dispose();
  });

  it('推理模型跑分诊且未配 triageModel：一次性成本提示；配了非推理模型则不提示', async () => {
    // 推理模型 + 未配 triageModel → 提示一次
    setConfig({ model: 'deepseek-reasoner' });
    const a = makeTriage();
    fireDidSave(doc(path.join(tmpRoot, 'src/a.ts')));
    await vi.waitFor(() => expect(a.onNotice).toHaveBeenCalledTimes(1));
    expect(String(a.onNotice.mock.calls[0][0])).toContain('triageModel');
    a.triage.dispose();

    // 配了便宜的 triageModel → 不提示
    setConfig({ model: 'deepseek-reasoner', triageModel: 'deepseek-chat' });
    const b = makeTriage();
    fireDidSave(doc(path.join(tmpRoot, 'src/a.ts')));
    await vi.waitFor(() => expect(b.getApiKey).toHaveBeenCalled());
    expect(b.onNotice).not.toHaveBeenCalled();
    b.triage.dispose();
    setConfig({});
  });
});
