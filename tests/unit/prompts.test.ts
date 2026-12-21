/**
 * prompts.ts 的守护测试：prompt 是高频改动的产品资产，
 * 这些断言锁住核心定位，防止改文案时意外丢失关键约束。
 */
import { describe, it, expect } from 'vitest';
import { SYSTEM_PROMPT, COMPANION_PROMPT, GUIDE_PROMPT, INIT_PROMPT, LEARNING_POSTURE, LEARNING_COMPANION, deepenPrompt } from '../../src/agent/prompts';

describe('SYSTEM_PROMPT：伙伴人设的核心约束', () => {
  it('定位是结对伙伴而非执行工具', () => {
    expect(SYSTEM_PROMPT).toContain('结对编程伙伴');
  });

  it('顾问姿态：动手是例外，必须由用户发话', () => {
    expect(SYSTEM_PROMPT).toContain('动手永远是例外且必须由用户发话');
  });

  it('先讨论后动手', () => {
    expect(SYSTEM_PROMPT).toContain('先讨论方案');
    expect(SYSTEM_PROMPT).toContain('别自作主张');
  });

  it('ask_user 用于方案选择', () => {
    expect(SYSTEM_PROMPT).toContain('ask_user');
  });

  it('维护项目记忆', () => {
    expect(SYSTEM_PROMPT).toContain('update_memory');
  });

  it('无指令粘贴先扫「做到一半」的痕迹并开头回应（P7 意图信号盲视，实验实证 8/8 vs 1/8）', () => {
    expect(SYSTEM_PROMPT).toContain('做到一半');
    expect(SYSTEM_PROMPT).toContain('先直接回应这个位置');
    expect(SYSTEM_PROMPT).toContain('开头就给这一格的填法');
  });
});

describe('COMPANION_PROMPT：守望分析的核心约束', () => {
  it('同事口吻而非审查报告', () => {
    expect(COMPANION_PROMPT).toContain('同事');
  });

  it('结构化输出格式（suggestions JSON）', () => {
    expect(COMPANION_PROMPT).toContain('"suggestions"');
    expect(COMPANION_PROMPT).toContain('"level"');
  });

  it('分级体系 L1/L2/L3', () => {
    expect(COMPANION_PROMPT).toContain('1 观察');
    expect(COMPANION_PROMPT).toContain('2 提醒');
    expect(COMPANION_PROMPT).toContain('3 打断');
  });

  it('半成品不指摘', () => {
    expect(COMPANION_PROMPT).toContain('半成品');
  });

  it('召回导向：明显的问题别漏报（用户实测：直连 API 报 9 条，守望只报 3 条）', () => {
    expect(COMPANION_PROMPT).toContain('At most 8 suggestions');
    expect(COMPANION_PROMPT).toContain('report every clear problem');
  });

  it('半成品姿态是猜意图而非报错：L2/L3 只给已完成代码', () => {
    expect(COMPANION_PROMPT).toContain('意图');
    expect(COMPANION_PROMPT).toContain('已完成但有问题');
  });

  it('元认知提问字段（reflect）', () => {
    expect(COMPANION_PROMPT).toContain('reflect');
    expect(COMPANION_PROMPT).toContain('元认知');
  });

  it('内容锚字段（quote）：照抄原文、最小证据片段（suggestion-identity D2）', () => {
    expect(COMPANION_PROMPT).toContain('"quote"');
    expect(COMPANION_PROMPT).toContain('逐字照抄');
    expect(COMPANION_PROMPT).toContain('证据');
  });
});

describe('LEARNING_COMPANION：学习模式守望指令的核心约束', () => {
  it('L1/L2 留白，fix 照写由前端藏起', () => {
    expect(LEARNING_COMPANION).toContain('留白');
    expect(LEARNING_COMPANION).toContain('界面会先藏起');
  });

  it('L3 豁免留白', () => {
    expect(LEARNING_COMPANION).toContain('豁免');
    expect(LEARNING_COMPANION).toContain('L3');
  });
});

describe('deepenPrompt：按需深化（帮助阶梯更深两级）', () => {
  it('explain 讲原理、example 给平行示例', () => {
    expect(deepenPrompt('explain')).toContain('原理');
    expect(deepenPrompt('example')).toContain('平行示例');
  });

  it('example 不直接贴用户代码的正确答案', () => {
    expect(deepenPrompt('example')).toContain('不要把用户的代码直接改成正确答案');
  });
});

describe('GUIDE_PROMPT：引导式 init 的核心约束', () => {
  it('交付阅读地图，用户自己读', () => {
    expect(GUIDE_PROMPT).toContain('阅读地图');
    expect(GUIDE_PROMPT).toContain('你自己读');
  });

  it('逐站陪同并验证理解', () => {
    expect(GUIDE_PROMPT).toContain('理解检查问题');
    expect(GUIDE_PROMPT).toContain('ask_user');
  });

  it('用户确认的知识带前缀，与 agent 推断区分', () => {
    expect(GUIDE_PROMPT).toContain('✅ 用户确认');
  });

  it('不替用户代读', () => {
    expect(GUIDE_PROMPT).toContain('不是代读');
  });

  it('收尾建议最小改动任务，只建议不动手', () => {
    expect(GUIDE_PROMPT).toContain('最小改动任务');
    expect(GUIDE_PROMPT).toContain('只建议，不动手');
  });
});

describe('INIT_PROMPT：代读式 init 的核心约束', () => {
  it('探索项目并写入记忆', () => {
    expect(INIT_PROMPT).toContain('list_files');
    expect(INIT_PROMPT).toContain('update_memory');
    expect(INIT_PROMPT).toContain('项目概况');
  });
});

describe('LEARNING_POSTURE：学习姿态的核心约束', () => {
  it('不直接给答案，用提问引导', () => {
    expect(LEARNING_POSTURE).toContain('不直接给完整修复代码或最终答案');
    expect(LEARNING_POSTURE).toContain('用提问引导');
  });

  it('制衡条款：不无谓扣住信息（卡住或明确要求时让步）', () => {
    expect(LEARNING_POSTURE).toContain('不无谓扣住信息');
    expect(LEARNING_POSTURE).toContain('尊重并照做');
  });

  it('答错暗示、答对确认', () => {
    expect(LEARNING_POSTURE).toContain('暗示错误的位置');
    expect(LEARNING_POSTURE).toContain('明确确认');
  });

  it('一次一个引导问题', () => {
    expect(LEARNING_POSTURE).toContain('一次只推进一个引导问题');
  });
});
