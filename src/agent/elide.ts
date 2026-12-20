/**
 * 请求级旧工具输出省略（microcompact，2026-12-20 用量分析驱动）：
 * chat  prompt 的膨胀主力是历史里沉淀的工具输出——read_file 单次封顶 20k 字符，
 * 每个旧轮次的取证结果都永久留在 history 里逐轮回灌。实测首调即 21k prompt，
 * 一次读文件的 30 秒内 prompt 从 8.2k 涨到 14.2k。
 *
 * 旧工具输出还是「凭过期内容断言文件现状」的物证来源（SYSTEM_PROMPT 取证铁律
 * 管的是模型行为，这里直接抽掉它手里的旧证据）——跨轮次的文件内容随时过期，
 * 需要就该用工具重新读。
 *
 * 只变换发给模型的请求副本，history 本体不动（持久化、回放 UI、压缩摘要都仍用全文）。
 * 当前用户轮次（最后一条 user 消息之后）的工具输出原样保留——那是正在进行的取证。
 */

import { ChatMessage } from '../core/llm';

/** 短输出不值得替换（替换文本本身也占 token） */
const MIN_ELIDE_CHARS = 400;

export function elideOldToolResults(history: ChatMessage[]): ChatMessage[] {
  let lastUser = -1;
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i].role === 'user') {
      lastUser = i;
      break;
    }
  }
  return history.map((m, i) => {
    if (m.role !== 'tool' || i > lastUser || typeof m.content !== 'string' || m.content.length <= MIN_ELIDE_CHARS) {
      return m;
    }
    return {
      ...m,
      content: `[早前工具输出已省略（原 ${m.content.length} 字符）——文件内容随时会变，需要请用工具重新读取]`,
    };
  });
}
