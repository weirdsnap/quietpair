/**
 * vscode 模块的测试桩：vitest 通过 vitest.config.ts 的 alias 把 'vscode' 指向这里。
 * 只实现被测代码用到的最小 API 面，状态可通过下面的 setters 注入。
 */
import * as path from 'path';

const state = {
  workspaceRoot: '',
  config: {} as Record<string, unknown>,
  activeEditor: undefined as unknown,
  warningResponse: undefined as string | undefined,
};

/** 注入 showWarningMessage 的应答（如 'Clear'）；undefined 表示用户取消 */
export function setWarningResponse(response: string | undefined): void {
  state.warningResponse = response;
}

/** 设置当前工作区根目录（workspaceFolders[0]） */
export function setWorkspaceRoot(dir: string): void {
  state.workspaceRoot = dir;
}

/** 注入 vsAgent.* 设置值（key 不带前缀，如 'autoRunReadonlyCommands'） */
export function setConfig(values: Record<string, unknown>): void {
  state.config = { ...values };
}

/** 注入当前活动编辑器（gate.ts 测试用）；已注册的切换监听会被同步触发，贴近真机 */
export function setActiveEditor(editor: unknown): void {
  state.activeEditor = editor;
  for (const l of activeEditorListeners) {
    l(editor);
  }
}

export const workspace = {
  get workspaceFolders() {
    return state.workspaceRoot ? [{ uri: { fsPath: state.workspaceRoot } }] : undefined;
  },
  asRelativePath(u: { fsPath: string } | string): string {
    return path.relative(state.workspaceRoot, typeof u === 'string' ? u : u.fsPath);
  },
  async findFiles(): Promise<never[]> {
    return [];
  },
  getConfiguration(section: string) {
    void section;
    return {
      get<T>(key: string, defaultValue: T): T {
        return key in state.config ? (state.config[key] as T) : defaultValue;
      },
    };
  },
};

const activeEditorListeners: Array<(e: unknown) => void> = [];

export const window = {
  get activeTextEditor() {
    return state.activeEditor;
  },
  onDidChangeActiveTextEditor(listener: (e: unknown) => void) {
    activeEditorListeners.push(listener);
    return { dispose() {} };
  },
  // Logger 用：Output 通道的最小桩（静默丢弃）
  createOutputChannel() {
    return {
      info() {},
      error() {},
      show() {},
      dispose() {},
    };
  },
  showWarningMessage(...args: unknown[]) {
    void args;
    return Promise.resolve(state.warningResponse);
  },
};

export const Uri = {
  file: (p: string) => ({ fsPath: p }),
};
