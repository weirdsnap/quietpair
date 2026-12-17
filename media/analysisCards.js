/**
 * 分析卡片登记表（纯逻辑，零 DOM 依赖，可单测）。
 * 两个不变量：
 * 1. 同一个文件只保留最新一轮分析卡——每轮守望分析是「文件当前状态」的陈述，旧轮次是噪音
 * 2. 面板只显示「当前活动文件」的卡——切文件时切换可见性（编辑器侧已有波浪线/CodeLens，
 *    聊天窗口不必为所有文件同时占地）
 * entry 是不透明对象（DOM 节点由 chat.js 持有），这里只管归属与可见性判定。
 */
(function (global) {
  'use strict';

  class AnalysisCardRegistry {
    constructor() {
      this.byId = new Map(); // turnId → { file, entry }（进行中）
      this.byFile = new Map(); // file → entry（已完成的最新一轮）
      this.activeFile = undefined; // 当前活动文件（undefined = 非文件编辑器，保持现状不动）
    }

    start(id, file, entry) {
      this.byId.set(id, { file: file, entry: entry });
    }

    /** 这张卡现在该不该显示（进行中或已完成的统一判定） */
    isVisible(file) {
      return this.activeFile === undefined || file === this.activeFile;
    }

    /**
     * 一轮分析结束。返回 { entry, file, replaced, drop, visible }：
     * - entry 未知（重复 end / 重启后迟到）→ entry 为 undefined，调用方忽略
     * - 本轮无产出（干净/失败）→ drop = true，调用方移除这张卡
     * - 有产出 → replaced 是同文件上一轮卡片（可能 undefined），调用方移除它；
     *   visible 告知这张卡此刻该不该显示（非活动文件的卡完成时直接隐藏，别让消息流跳）
     */
    end(id, hasContent) {
      const rec = this.byId.get(id);
      this.byId.delete(id);
      if (!rec) {
        return { entry: undefined, file: undefined, replaced: undefined, drop: false, visible: false };
      }
      if (!hasContent) {
        return { entry: rec.entry, file: rec.file, replaced: undefined, drop: true, visible: false };
      }
      const replaced = this.byFile.get(rec.file);
      this.byFile.set(rec.file, rec.entry);
      return { entry: rec.entry, file: rec.file, replaced: replaced, drop: false, visible: this.isVisible(rec.file) };
    }

    /**
     * 活动文件切换（undefined 表示切到了非文件编辑器：保持现状，返回空）。
     * 返回 [{ entry, visible }]，覆盖所有进行中 + 已完成的卡，调用方按此切可见性。
     */
    setActiveFile(file) {
      if (file === undefined) {
        return [];
      }
      this.activeFile = file;
      const out = [];
      for (const rec of this.byId.values()) {
        out.push({ entry: rec.entry, visible: this.isVisible(rec.file) });
      }
      for (const [f, entry] of this.byFile) {
        out.push({ entry: entry, visible: this.isVisible(f) });
      }
      return out;
    }
  }

  const api = { AnalysisCardRegistry: AnalysisCardRegistry };
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else {
    global.AnalysisCards = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
