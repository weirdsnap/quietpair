/**
 * 分析卡片登记表（纯逻辑，零 DOM 依赖，可单测）。
 * 不变量：同一个文件在面板里只保留最新一轮分析卡——每轮守望分析是
 * 「文件当前状态」的陈述，旧轮次留在面板里只会越叠越多。
 * entry 是不透明对象（DOM 节点由 chat.js 持有），这里只管归属关系。
 */
(function (global) {
  'use strict';

  class AnalysisCardRegistry {
    constructor() {
      this.byId = new Map(); // turnId → 进行中的卡片
      this.byFile = new Map(); // file → 已完成的最新卡片
    }

    start(id, entry) {
      this.byId.set(id, entry);
    }

    /**
     * 一轮分析结束。返回 { entry, replaced, drop }：
     * - entry 未知（重复 end / 重启后迟到）→ entry 为 undefined，调用方忽略
     * - 本轮无产出（干净/失败）→ drop = true，调用方移除这张卡
     * - 有产出 → replaced 是同文件上一轮卡片（可能 undefined），调用方移除它
     */
    end(id, file, hasContent) {
      const entry = this.byId.get(id);
      this.byId.delete(id);
      if (!entry) {
        return { entry: undefined, replaced: undefined, drop: false };
      }
      if (!hasContent) {
        return { entry: entry, replaced: undefined, drop: true };
      }
      const replaced = this.byFile.get(file);
      this.byFile.set(file, entry);
      return { entry: entry, replaced: replaced, drop: false };
    }
  }

  const api = { AnalysisCardRegistry: AnalysisCardRegistry };
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else {
    global.AnalysisCards = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
