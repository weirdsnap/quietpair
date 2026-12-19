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
import { setWorkspaceRoot, fireDidSave } from '../vscode-stub';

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

function makeTriage() {
  const getApiKey = vi.fn(async () => 'test-key');
  const analyze = vi.fn(async () => null);
  const analyzer = { hasUnanalyzedChanges: () => true, analyze } as unknown as Analyzer;
  const triage = new SaveTriage(
    { getApiKey, isBusy: () => false, isEnabled: () => true },
    analyzer,
  );
  return { triage, getApiKey, analyze };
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
});
