/**
 * ActivityTracker 的 opens 数组上限（P3-2 回归）：
 * 窗口语义只有 15 分钟，但数组本身无界——长时间会话反复切换文件会一直涨。
 * 修复后超过 200 条必须从头部截断。
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as os from 'os';
import * as path from 'path';
import * as fs from 'fs';
import { setWorkspaceRoot, setActiveEditor } from '../vscode-stub';
import { ActivityTracker } from '../../src/companion/activity';

let tmpRoot: string;

beforeAll(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vsagent-activity-test-'));
  setWorkspaceRoot(tmpRoot);
});

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function openFile(name: string): void {
  setActiveEditor({ document: { uri: { scheme: 'file', fsPath: path.join(tmpRoot, name) } } });
}

describe('ActivityTracker.opens 上限（P3-2）', () => {
  it('切换超过 200 次后数组被截断到上限，且保留最新记录', () => {
    const tracker = new ActivityTracker();
    for (let i = 0; i < 250; i++) {
      openFile(`f${i}.ts`);
    }
    const opens = (tracker as unknown as { opens: { file: string; time: number }[] }).opens;
    expect(opens.length).toBe(200);
    expect(opens[opens.length - 1].file).toBe('f249.ts');
    expect(opens[0].file).toBe('f50.ts'); // 最旧的 50 条被挤掉
    tracker.dispose();
  });

  it('非 file 协议（如输出面板）不记录', () => {
    const tracker = new ActivityTracker();
    setActiveEditor({ document: { uri: { scheme: 'output', fsPath: 'output://x' } } });
    const opens = (tracker as unknown as { opens: unknown[] }).opens;
    expect(opens.length).toBe(0);
    tracker.dispose();
  });
});
