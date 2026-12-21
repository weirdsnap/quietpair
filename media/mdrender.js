/**
 * 迷你 markdown 渲染的纯逻辑（零依赖，CSP 安全）：
 * 围栏代码、GFM 表格、链接（markdown 链接 + 裸 URL，只放行 http/https）、行内代码、加粗。
 * UMD：浏览器挂 window.MdRender（chat.js 只做 DOM 组装），Node/vitest 走 module.exports。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }
  root.MdRender = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  function escapeHtml(s) {
    return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  function renderInline(escaped) {
    // 先按行内代码切段：代码段内不做链接/加粗替换。行内代码支持 N 个反引号
    // （内容可含 <N 个反引号，CommonMark 口径）——模型引用围栏写法（```` ```cpp ````）是常态。
    // split 产线：文本、反引号、内容 三段一循环。链接一次扫描两种形态——
    // markdown 链接优先匹配（它的 URL 随之被整体消费），裸 URL 不会匹配进已生成的标签里
    return escaped
      .split(/(?<!`)(`+)(?!`)((?:(?!\1)[^\n])*)(?<!`)\1(?!`)/g)
      .map(function (seg, i) {
        if (i % 3 === 1) {
          return ''; // 反引号定界符不输出，与内容段合并成 <code>
        }
        if (i % 3 === 2) {
          // CommonMark：内容首尾各一个空格且非全空格时剥掉一层
          if (seg.length > 1 && seg.charAt(0) === ' ' && seg.charAt(seg.length - 1) === ' ' && seg.trim() !== '') {
            seg = seg.slice(1, -1);
          }
          return '<code>' + seg + '</code>';
        }
        return seg
          .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)|(https?:\/\/[^\s<()"'`]+)/g, function (m, text, mdUrl, bareUrl) {
            if (mdUrl) {
              return '<a href="' + mdUrl + '" target="_blank" rel="noreferrer">' + text + '</a>';
            }
            // 裸 URL 末尾的句读标点（句子结尾的 . , 等）不属于 URL
            let trail = '';
            let u = bareUrl;
            while (u && /[.,;:!?]/.test(u.charAt(u.length - 1))) {
              trail = u.charAt(u.length - 1) + trail;
              u = u.slice(0, -1);
            }
            return '<a href="' + u + '" target="_blank" rel="noreferrer">' + u + '</a>' + trail;
          })
          .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
      })
      .join('');
  }

  // markdown 表格分隔行：| --- | :-: | ---: | 这类
  function isTableSeparator(line) {
    return /^\s*\|?[\s:|-]+\|[\s:|-]*$/.test(line) && line.indexOf('-') !== -1;
  }

  function splitRow(line) {
    let l = line.trim();
    if (l.charAt(0) === '|') {
      l = l.slice(1);
    }
    if (l.charAt(l.length - 1) === '|') {
      l = l.slice(0, -1);
    }
    return l.split('|').map(function (c) {
      return c.trim();
    });
  }

  // 代码围栏分段（行级解析，CommonMark 口径）：围栏是「行首（可缩进 ≤3 空格）的 3+ 反引号」，
  // 闭围栏长度须 ≥ 开围栏且不带 info——4/5 层围栏、嵌套围栏（外层更长）才能正确切分；
  // 行内的 ``` 不是围栏。未闭合的开围栏把后续全部行当代码（流式中途的常态）。
  // 分段边界沿用旧约定：开围栏前的换行属前文本段，闭围栏后的换行属后文本段。
  function splitFences(text) {
    const RE_FENCE = /^( {0,3})(`{3,})([^`]*)$/;
    const lines = text.split('\n');
    const out = [];
    let textLines = [];
    let textLeadNl = false; // 紧跟闭围栏的文本段以换行开头
    let code = null; // { fenceLen, lines }
    function flushText(trailingNl) {
      if (textLines.length === 0) {
        textLeadNl = false;
        return;
      }
      out.push({ type: 'text', content: (textLeadNl ? '\n' : '') + textLines.join('\n') + (trailingNl ? '\n' : '') });
      textLines = [];
      textLeadNl = false;
    }
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const m = line.match(RE_FENCE);
      if (code) {
        if (m && m[2].length >= code.fenceLen && m[3].trim() === '') {
          out.push({ type: 'code', content: code.lines.join('\n') });
          code = null;
          textLeadNl = true;
        } else {
          code.lines.push(line);
        }
      } else if (m) {
        flushText(true);
        code = { fenceLen: m[2].length, lines: [] }; // info（语言标记）属语法，不进内容
      } else {
        textLines.push(line);
      }
    }
    if (code) {
      out.push({ type: 'code', content: code.lines.join('\n') });
    } else {
      flushText(false);
    }
    return out;
  }

  // 块级语法识别（保守子集，服务 LLM 输出的常见形态）
  const RE_HEADING = /^(#{1,6})\s+(.+)$/;
  const RE_ULIST = /^\s*[-*•]\s+(.+)$/;
  const RE_OLIST = /^\s*\d+[.)]\s+(.+)$/;
  const RE_QUOTE = /^\s*>\s?(.*)$/;

  // 文本段分块：表格/标题/列表/引用各自成块，其余累积为 text 块（全空白的块不产出）。
  // 表格判定在最前——表格行含 |，必须先于其他行级规则尝试
  function splitBlocks(text) {
    const lines = text.split('\n');
    const out = [];
    let buf = [];
    function flush() {
      const plain = buf.join('\n');
      buf = [];
      if (plain.trim()) {
        out.push({ type: 'text', text: plain });
      }
    }
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      if (line.indexOf('|') !== -1 && line.trim() && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
        flush();
        const tbl = [line, lines[i + 1]];
        i += 2;
        while (i < lines.length && lines[i].trim() && lines[i].indexOf('|') !== -1) {
          tbl.push(lines[i]);
          i++;
        }
        out.push({ type: 'table', lines: tbl });
        continue;
      }
      const heading = line.match(RE_HEADING);
      if (heading) {
        flush();
        out.push({ type: 'heading', level: heading[1].length, text: heading[2].trim() });
        i++;
        continue;
      }
      if (RE_ULIST.test(line) || RE_OLIST.test(line)) {
        flush();
        const ordered = RE_OLIST.test(line);
        const items = [];
        while (i < lines.length) {
          const m = lines[i].match(ordered ? RE_OLIST : RE_ULIST);
          if (!m) {
            break;
          }
          items.push(m[1].trim());
          i++;
        }
        out.push({ type: 'list', ordered: ordered, items: items });
        continue;
      }
      if (RE_QUOTE.test(line)) {
        flush();
        const qlines = [];
        while (i < lines.length && RE_QUOTE.test(lines[i])) {
          qlines.push(lines[i].match(RE_QUOTE)[1]);
          i++;
        }
        out.push({ type: 'quote', text: qlines.join('\n') });
        continue;
      }
      buf.push(line);
      i++;
    }
    flush();
    return out;
  }

  return {
    escapeHtml: escapeHtml,
    renderInline: renderInline,
    isTableSeparator: isTableSeparator,
    splitRow: splitRow,
    splitFences: splitFences,
    splitBlocks: splitBlocks,
  };
});
