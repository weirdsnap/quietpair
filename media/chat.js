(function () {
  const vscode = acquireVsCodeApi();
  const messages = document.getElementById('messages');
  const input = document.getElementById('input');
  const sendBtn = document.getElementById('send');

  let currentAssistant = null;
  let hasMessages = false;

  // ---- 富文本渲染：纯逻辑在 media/mdrender.js（可单测），这里只做 DOM 组装 ----

  const escapeHtml = MdRender.escapeHtml;
  const renderInline = MdRender.renderInline;
  const splitRow = MdRender.splitRow;

  function appendTable(el, lines) {
    const header = splitRow(lines[0]);
    const wrap = document.createElement('div');
    wrap.className = 'md-table-wrap'; // 横向溢出时表格自己滚，不撑破面板
    const table = document.createElement('table');
    table.className = 'md-table';
    const thead = document.createElement('thead');
    const htr = document.createElement('tr');
    header.forEach(function (c) {
      const th = document.createElement('th');
      th.innerHTML = renderInline(escapeHtml(c));
      htr.appendChild(th);
    });
    thead.appendChild(htr);
    table.appendChild(thead);
    const tbody = document.createElement('tbody');
    lines.slice(2).forEach(function (line) {
      const cells = splitRow(line);
      const tr = document.createElement('tr');
      header.forEach(function (_, i) {
        const td = document.createElement('td');
        td.innerHTML = renderInline(escapeHtml(cells[i] || ''));
        tr.appendChild(td);
      });
      tbody.appendChild(tr);
    });
    table.appendChild(tbody);
    wrap.appendChild(table);
    el.appendChild(wrap);
  }

  // 非代码段：splitBlocks 分块（纯逻辑），这里只做 DOM 组装
  function appendRichText(el, text) {
    MdRender.splitBlocks(text).forEach(function (b) {
      if (b.type === 'table') {
        appendTable(el, b.lines);
        return;
      }
      if (b.type === 'heading') {
        const h = document.createElement('div');
        h.className = 'md-h md-h' + b.level;
        h.innerHTML = renderInline(escapeHtml(b.text));
        el.appendChild(h);
        return;
      }
      if (b.type === 'list') {
        const list = document.createElement(b.ordered ? 'ol' : 'ul');
        list.className = 'md-list';
        b.items.forEach(function (item) {
          const li = document.createElement('li');
          li.innerHTML = renderInline(escapeHtml(item));
          list.appendChild(li);
        });
        el.appendChild(list);
        return;
      }
      if (b.type === 'quote') {
        const q = document.createElement('div');
        q.className = 'md-quote';
        q.innerHTML = renderInline(escapeHtml(b.text));
        el.appendChild(q);
        return;
      }
      const div = document.createElement('div');
      div.className = 'rich-text';
      div.innerHTML = renderInline(escapeHtml(b.text));
      el.appendChild(div);
    });
  }

  function renderRich(el, text) {
    el.innerHTML = '';
    MdRender.splitFences(text).forEach(function (seg) {
      if (seg.type === 'code') {
        const wrap = document.createElement('div');
        wrap.className = 'code-wrap';
        const copyBtn = document.createElement('button');
        copyBtn.className = 'code-copy';
        copyBtn.textContent = 'Copy';
        copyBtn.title = 'Copy code';
        const pre = document.createElement('pre');
        pre.className = 'code-block';
        pre.textContent = seg.content;
        copyBtn.addEventListener('click', function () {
          copyText(pre.textContent || '');
          copyBtn.textContent = '✓ Copied';
          setTimeout(function () {
            copyBtn.textContent = 'Copy';
          }, 1200);
        });
        wrap.appendChild(copyBtn);
        wrap.appendChild(pre);
        el.appendChild(wrap);
      } else {
        appendRichText(el, seg.content);
      }
    });
  }

  function copyText(t) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(t).then(undefined, function () {
        fallbackCopy(t);
      });
    } else {
      fallbackCopy(t);
    }
  }

  function fallbackCopy(t) {
    const ta = document.createElement('textarea');
    ta.value = t;
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand('copy');
    } catch (e) {
      // 剪贴板不可用时静默：按钮已给不了反馈，不追加打扰
    }
    ta.remove();
  }

  // ---- 状态行（悬在输入框上方，不受滚动影响）----
  // agent 在等什么必须一眼可见：等选择/等审批是「该用户动了」，用呼吸灯强调；
  // 思考/回复/调工具是「agent 在干活」，小灰字即可。waiting=true 解锁呼吸样式。
  const agentStatus = document.getElementById('agent-status');
  function setStatus(text, waiting) {
    if (!agentStatus) return;
    if (!text) {
      agentStatus.textContent = '';
      agentStatus.classList.add('hidden');
      agentStatus.classList.remove('waiting');
      return;
    }
    agentStatus.textContent = text;
    agentStatus.classList.remove('hidden');
    agentStatus.classList.toggle('waiting', !!waiting);
  }

  // ---- 消息流 ----

  function removeEmptyHint() {
    if (!hasMessages) {
      const hint = messages.querySelector('.empty-hint');
      if (hint) {
        hint.remove();
      }
      hasMessages = true;
    }
  }

  function showEmptyHint() {
    messages.innerHTML = '';
    const hint = document.createElement('div');
    hint.className = 'empty-hint';
    hint.innerHTML =
      '<div class="empty-icon">🐾</div>' +
      '<div class="empty-title">Your pair partner is ready</div>' +
      '<div class="empty-tips">I analyze your code as you write and offer suggestions<br>First time? Click "Init" above so I can get familiar with the project<br>You can interrupt me anytime while I work</div>';
    messages.appendChild(hint);
    hasMessages = false;
    currentAssistant = null;
  }

  // 用户上翻读历史时暂停吸底（流式输出不再把人拽回去）；回到底部附近自动恢复
  let userPinnedUp = false;
  messages.addEventListener('scroll', function () {
    userPinnedUp = messages.scrollHeight - messages.scrollTop - messages.clientHeight > 60;
  });

  function scrollToBottom(force) {
    if (force || !userPinnedUp) {
      messages.scrollTop = messages.scrollHeight;
      userPinnedUp = false;
    }
  }

  // 流式渲染合帧：token 来得密，50ms 一帧重渲染就够，避免每条 delta 全量重解析的 O(n²) 卡顿。
  // 关键是收尾路径必须 flush——气泡引用随后就被置空，pending 的一帧不能丢
  let renderTimer = null;

  function flushAssistantRender() {
    if (renderTimer) {
      clearTimeout(renderTimer);
      renderTimer = null;
    }
    if (currentAssistant) {
      renderRich(currentAssistant, currentAssistant.dataset.raw || '');
    }
  }

  function scheduleAssistantRender() {
    if (renderTimer) {
      return;
    }
    renderTimer = setTimeout(function () {
      renderTimer = null;
      if (currentAssistant) {
        renderRich(currentAssistant, currentAssistant.dataset.raw || '');
        scrollToBottom();
      }
    }, 50);
  }

  // 所有「这轮助手输出结束」的出口统一走这里：先把最后一帧画出来再置空。
  // 有实际文本的回答挂上反馈行（Good/Bad/Feedback）——此时 renderRich 已画完最后一帧，
  // 之后不会再有流式重绘把反馈行冲掉
  function endAssistant() {
    flushAssistantRender();
    if (currentAssistant && (currentAssistant.dataset.raw || '').trim()) {
      currentAssistant.appendChild(
        buildFeedbackRow({ kind: 'chat', excerpt: currentAssistant.dataset.raw.slice(0, 120) })
      );
    }
    currentAssistant = null;
  }

  function addBubble(cls, text) {
    removeEmptyHint();
    const div = document.createElement('div');
    div.className = 'msg ' + cls;
    div.textContent = text;
    div.title = new Date().toLocaleString(); // 悬停看时刻，不占版面
    messages.appendChild(div);
    scrollToBottom();
    return div;
  }

  // ---- 工具调用分组：连续的工具活动合并成一张可折叠卡，不再一次调用两条细线。
  // 标题实时显示「最新工具名 · 调用数」；展开看每次调用一行，每行还能再展开看参数+结果。
  // 组合在助手开口说话 / 弹审批 / 一轮结束时封闭，下一轮工具另起一组
  let currentToolGroup = null; // {label, body, count, pending:[{name, pre, icon}]}

  // 未应答的审批/选项卡。打断后旧卡必须失效——否则用户点了死卡，
  // 界面乐观显示「→ 已选」，扩展端却早已丢弃该 id、静默无响应（2026-12-21 实测）
  let pendingCards = []; // [{div, actions, custom?}]

  function registerPendingCard(card) {
    pendingCards.push(card);
  }

  function unregisterPendingCard(card) {
    const i = pendingCards.indexOf(card);
    if (i >= 0) {
      pendingCards.splice(i, 1);
    }
  }

  function expirePendingCards() {
    pendingCards.forEach(function (card) {
      if (card.actions) {
        card.actions.remove();
      }
      if (card.custom) {
        card.custom.remove();
      }
      const tag = document.createElement('div');
      tag.className = 'choice-expired';
      tag.textContent = '⊘ Expired — interrupted; see the latest card below';
      card.div.appendChild(tag);
      card.div.classList.add('expired');
    });
    pendingCards = [];
  }

  function finishToolGroup() {
    currentToolGroup = null;
  }

  function toolGroup() {
    if (currentToolGroup) {
      return currentToolGroup;
    }
    removeEmptyHint();
    const d = document.createElement('details');
    d.className = 'msg tool tool-group';
    const sum = document.createElement('summary');
    const label = document.createElement('span');
    label.className = 'tool-name';
    sum.appendChild(label);
    const body = document.createElement('div');
    body.className = 'tool-group-body';
    d.appendChild(sum);
    d.appendChild(body);
    messages.appendChild(d);
    currentToolGroup = { label: label, body: body, count: 0, pending: [] };
    return currentToolGroup;
  }

  function appendToolEntry(g, name, text, done) {
    const d = document.createElement('details');
    d.className = 'tool-entry';
    const sum = document.createElement('summary');
    const icon = document.createElement('span');
    icon.className = 'tool-icon ' + (done ? 'done' : 'running');
    icon.textContent = done ? '✔' : '⚙';
    icon.title = done ? 'done' : 'running';
    const label = document.createElement('span');
    label.className = 'tool-name';
    label.textContent = name;
    sum.appendChild(icon);
    sum.appendChild(label);
    const pre = document.createElement('pre');
    pre.textContent = text;
    d.appendChild(sum);
    d.appendChild(pre);
    g.body.appendChild(d);
    return { name: name, pre: pre, icon: icon };
  }

  function addToolEvent(name, text, isResult) {
    const g = toolGroup();
    if (isResult) {
      // 结果并入同名的待发条目（参数+结果收进同一条）；对不上就单立一条
      let entry = null;
      for (let i = g.pending.length - 1; i >= 0; i--) {
        if (g.pending[i].name === name) {
          entry = g.pending[i];
          g.pending.splice(i, 1);
          break;
        }
      }
      if (entry) {
        entry.pre.textContent += '\n→ ' + text;
        entry.icon.textContent = '✔';
        entry.icon.className = 'tool-icon done';
        entry.icon.title = 'done';
      } else {
        appendToolEntry(g, name, '→ ' + text, true);
      }
    } else {
      g.pending.push(appendToolEntry(g, name, text, false));
    }
    g.count = g.body.children.length;
    g.label.textContent = name + ' · ' + g.count + ' tool call' + (g.count > 1 ? 's' : '');
    scrollToBottom();
  }

  // ---- 思考流（推理模型的 reasoning_content）：流式时展开，说完自动折叠 ----

  let currentReasoning = null; // {details, pre, label}

  function addReasoningBlock() {
    removeEmptyHint();
    const d = document.createElement('details');
    d.className = 'msg reasoning';
    d.open = true;
    const sum = document.createElement('summary');
    const icon = document.createElement('span');
    icon.className = 'tool-icon';
    icon.textContent = '💭';
    const label = document.createElement('span');
    label.className = 'tool-name';
    label.textContent = 'Thinking…';
    sum.appendChild(icon);
    sum.appendChild(label);
    const pre = document.createElement('pre');
    d.appendChild(sum);
    d.appendChild(pre);
    messages.appendChild(d);
    scrollToBottom();
    return { details: d, pre: pre, label: label };
  }

  // 思考段结束（开始说话/调工具/收尾）：折叠收起，标题从进行时变过去式
  function finishReasoning() {
    if (currentReasoning) {
      currentReasoning.details.open = false;
      currentReasoning.label.textContent = 'Thought process';
      currentReasoning = null;
    }
  }

  function addConfirmBubble(id, action, detail) {
    removeEmptyHint();
    const div = document.createElement('div');
    div.className = 'msg confirm';

    const title = document.createElement('div');
    title.className = 'confirm-title';
    title.textContent = '⚠️ Approval needed · ' + action;
    div.appendChild(title);

    const detailEl = document.createElement('pre');
    detailEl.className = 'detail';
    detailEl.textContent = detail;
    div.appendChild(detailEl);

    const actions = document.createElement('div');
    actions.className = 'actions';

    const approve = document.createElement('button');
    approve.className = 'btn-approve';
    approve.textContent = '✓ Approve';

    const reject = document.createElement('button');
    reject.className = 'btn-reject';
    reject.textContent = '✕ Reject';

    const card = { div: div, actions: actions };
    registerPendingCard(card);

    function respond(approved) {
      unregisterPendingCard(card);
      vscode.postMessage({ type: 'approve', id: id, approved: approved });
      setStatus('');
      actions.remove();
      title.textContent = (approved ? '✓ Approved · ' : '✕ Rejected · ') + action;
      div.classList.add(approved ? 'approved' : 'rejected');
    }

    approve.addEventListener('click', function () { respond(true); });
    reject.addEventListener('click', function () { respond(false); });

    actions.appendChild(approve);
    actions.appendChild(reject);
    div.appendChild(actions);
    messages.appendChild(div);
    scrollToBottom();
  }

  function addChoiceBubble(id, question, options) {
    removeEmptyHint();
    const div = document.createElement('div');
    div.className = 'msg confirm choice';

    const title = document.createElement('div');
    title.className = 'confirm-title';
    title.textContent = '💬 ' + question;
    div.appendChild(title);

    const actions = document.createElement('div');
    actions.className = 'actions choice-actions';

    const custom = document.createElement('input');
    custom.className = 'choice-custom';
    custom.placeholder = 'Or type your answer and press Enter…';

    const card = { div: div, actions: actions, custom: custom };
    registerPendingCard(card);

    function respond(answer) {
      unregisterPendingCard(card);
      vscode.postMessage({ type: 'choiceAnswer', id: id, answer: answer });
      setStatus('');
      actions.remove();
      custom.remove();
      const picked = document.createElement('div');
      picked.className = 'choice-picked';
      picked.textContent = '→ ' + answer;
      div.appendChild(picked);
      div.classList.add('approved');
    }

    const letters = 'ABCDEFGH';
    options.forEach(function (opt, i) {
      const btn = document.createElement('button');
      btn.className = 'btn-choice';

      const badge = document.createElement('span');
      badge.className = 'choice-letter';
      badge.textContent = letters[i];
      btn.appendChild(badge);

      const text = document.createElement('span');
      text.className = 'choice-text';
      const label = document.createElement('span');
      label.className = 'choice-label';
      label.textContent = opt.label;
      text.appendChild(label);
      if (opt.description) {
        const desc = document.createElement('span');
        desc.className = 'choice-desc';
        desc.textContent = opt.description;
        text.appendChild(desc);
      }
      btn.appendChild(text);

      btn.addEventListener('click', function () {
        respond(letters[i] + '. ' + opt.label + (opt.description ? '（' + opt.description + '）' : ''));
      });
      actions.appendChild(btn);
    });

    custom.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' && custom.value.trim()) {
        respond(custom.value.trim());
      }
    });

    div.appendChild(actions);
    div.appendChild(custom);
    messages.appendChild(div);
    scrollToBottom();
    // 选项卡是异步弹出的，出现时用户可能已切回编辑器写代码——只有人还在面板里才聚焦，
    // 否则打到一半的代码会被拽进这个输入框（2026-12-17 用户实测踩到）
    focusIfPanelActive(custom);
  }

  function setBusy(busy) {
    sendBtn.disabled = false;
    sendBtn.textContent = busy ? '■' : '➤';
    sendBtn.title = busy ? 'Stop' : 'Send';
    sendBtn.classList.toggle('stopping', busy);
    // 运行中点 Init 会意外打断当前任务，直接禁用；打断插话走输入框
    document.getElementById('init-btn').disabled = busy;
    input.disabled = false;
    if (!busy) {
      focusIfPanelActive(input);
    }
  }

  // 异步完成事件（回答完毕、卡片弹出）不许抢焦点：用户可能已切回编辑器，
  // 程序化的 focus() 会把 webview 整个抢过来，人家写一半的内容全进聊天框。
  // 只有焦点本来就在面板里（刚发完消息等连续操作）才顺手聚焦
  function focusIfPanelActive(el) {
    if (document.hasFocus()) {
      el.focus();
    }
  }

  // ---- 引用建议：点卡片上的 💬 把这条挂到输入框，发送时一起带给模型 ----

  const quoteChip = document.getElementById('quote-chip');
  let pendingQuote = null; // {title, body}

  function setQuote(title, body) {
    pendingQuote = { title: title, body: (body || '').slice(0, 500) };
    quoteChip.innerHTML = '';
    const label = document.createElement('span');
    label.className = 'quote-label';
    label.textContent = '💬 ' + title;
    const close = document.createElement('button');
    close.className = 'quote-close';
    close.textContent = '✕';
    close.title = 'Remove quote';
    close.addEventListener('click', clearQuote);
    quoteChip.appendChild(label);
    quoteChip.appendChild(close);
    quoteChip.classList.remove('hidden');
    input.focus();
  }

  function clearQuote() {
    pendingQuote = null;
    quoteChip.classList.add('hidden');
    quoteChip.innerHTML = '';
  }

  function send() {
    // 运行中：空输入点 ■ = 叫停；有文字 = 打断当前任务并插话
    if (sendBtn.classList.contains('stopping') && !input.value.trim()) {
      vscode.postMessage({ type: 'stop' });
      return;
    }
    const text = input.value.trim();
    if (!text) {
      return;
    }
    let outgoing = text;
    let display = text;
    if (pendingQuote) {
      // 引用随消息一起发给模型，指代从「猜」变成显式；气泡里显示引用摘要
      outgoing =
        text +
        '\n\n（我在问面板里的这条：「' +
        pendingQuote.title +
        '」' +
        (pendingQuote.body ? '\n' + pendingQuote.body : '') +
        '）';
      display = '💬 ' + pendingQuote.title + '\n' + text;
      clearQuote();
    }
    addBubble('user', display);
    scrollToBottom(true); // 用户自己发言：强制回到底部
    vscode.postMessage({ type: 'send', text: outgoing });
    input.value = '';
    endAssistant();
  }

  sendBtn.addEventListener('click', send);
  input.addEventListener('keydown', function (e) {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      send();
    }
  });

  // ---- More 菜单：低频/破坏性动作收进二级（手动压缩、清空会话），顶栏保持干净 ----

  const moreBtn = document.getElementById('more-btn');
  const moreMenu = document.getElementById('more-menu');

  moreBtn.addEventListener('click', function (e) {
    e.stopPropagation();
    moreMenu.classList.toggle('hidden');
  });
  document.addEventListener('click', function (e) {
    if (!moreMenu.classList.contains('hidden') && !moreMenu.contains(e.target)) {
      moreMenu.classList.add('hidden');
    }
  });

  document.getElementById('compact-btn').addEventListener('click', function () {
    moreMenu.classList.add('hidden');
    vscode.postMessage({ type: 'compactNow' });
  });
  document.getElementById('clear-btn').addEventListener('click', function () {
    moreMenu.classList.add('hidden');
    vscode.postMessage({ type: 'clear' });
  });
  document.getElementById('settings-btn').addEventListener('click', function () {
    toggleSettings();
  });
  document.getElementById('logs-btn').addEventListener('click', function () {
    toggleActivity();
  });
  document.getElementById('init-btn').addEventListener('click', function () {
    addBubble('user', 'Get familiar with this project and build the initial memory.');
    vscode.postMessage({ type: 'initProject' });
    endAssistant();
  });
  document.getElementById('analyze-btn').addEventListener('click', function () {
    vscode.postMessage({ type: 'analyzeNow' });
  });

  // ---- 底部快选：模型 / 权限（改动直接写配置，设置页保存后也会回推同步） ----

  const modelSelect = document.getElementById('model-select');
  const permissionSelect = document.getElementById('permission-select');

  function syncQuickControls(s) {
    const models = [];
    for (const key in PROVIDERS) {
      if (models.indexOf(PROVIDERS[key].model) < 0) {
        models.push(PROVIDERS[key].model);
      }
    }
    if (s.model && models.indexOf(s.model) < 0) {
      models.push(s.model);
    }
    modelSelect.innerHTML = '';
    models.forEach(function (m) {
      const opt = document.createElement('option');
      opt.value = m;
      opt.textContent = m;
      modelSelect.appendChild(opt);
    });
    modelSelect.value = s.model || '';
    permissionSelect.value = s.permissionMode || 'ask';
    learnBtn.textContent = 'Learn·' + (s.learningMode ? 'On' : 'Off');
    learnBtn.classList.toggle('off', !s.learningMode);
  }

  modelSelect.addEventListener('change', function () {
    vscode.postMessage({ type: 'setModel', text: modelSelect.value });
  });
  permissionSelect.addEventListener('change', function () {
    vscode.postMessage({ type: 'setPermissionMode', text: permissionSelect.value });
  });

  const companionBtn = document.getElementById('companion-btn');
  companionBtn.addEventListener('click', function () {
    vscode.postMessage({ type: 'toggleCompanion' });
  });

  const learnBtn = document.getElementById('learn-btn');
  learnBtn.addEventListener('click', function () {
    vscode.postMessage({ type: 'toggleLearning' });
  });

  const suggestions = new AnalysisCards.AnalysisCardRegistry(); // 同文件只留最新一轮分析卡（防堆叠）

  // ---- 主动反馈：Good / Bad 一键打分（再点取消，可改判），Feedback 就地展开小输入框 ----
  // 打分与文字反馈都是纯数据收集：落 transcript 的 metric 事件，不进聊天、不发给模型
  function buildFeedbackRow(target) {
    const row = document.createElement('div');
    row.className = 'feedback-row';
    let current = null;
    function send(rating, note) {
      vscode.postMessage({ type: 'feedback', rating: rating, target: target, note: note });
    }
    function rateBtn(rating, text, title) {
      const b = document.createElement('button');
      b.className = 'feedback-btn';
      b.textContent = text;
      b.title = title;
      b.addEventListener('click', function () {
        const next = current === rating ? null : rating;
        current = next;
        const btns = row.querySelectorAll('.feedback-btn');
        for (const x of btns) {
          x.classList.remove('active');
        }
        if (next) {
          b.classList.add('active');
        }
        send(next || 'cancel');
      });
      return b;
    }
    row.appendChild(rateBtn('up', 'Good', 'This was useful'));
    row.appendChild(rateBtn('down', 'Bad', 'This was wrong or not useful'));
    const note = document.createElement('button');
    note.className = 'feedback-btn';
    note.textContent = 'Feedback';
    note.title = 'Write a short note (stored in local logs, not sent to the AI)';
    note.addEventListener('click', function () {
      if (row.querySelector('.feedback-input')) {
        return; // 已展开，别叠第二个
      }
      const input = document.createElement('input');
      input.className = 'feedback-input';
      input.placeholder = 'What was wrong or missing? (not sent to the AI)';
      input.maxLength = 500;
      row.appendChild(input);
      input.focus();
      input.addEventListener('keydown', function (ev) {
        if (ev.key === 'Enter' && input.value.trim()) {
          send('note', input.value.trim());
          input.remove();
          note.textContent = 'Thanks';
          note.disabled = true;
        } else if (ev.key === 'Escape') {
          input.remove();
        }
      });
    });
    row.appendChild(note);
    return row;
  }

  function buildSuggestionCard(headerText) {
    removeEmptyHint();
    const div = document.createElement('div');
    div.className = 'msg suggestion';
    const header = document.createElement('div');
    header.className = 'suggestion-header';
    const headerLabel = document.createElement('span');
    headerLabel.className = 'header-label';
    headerLabel.textContent = headerText;
    const quoteBtn = document.createElement('button');
    quoteBtn.className = 'quote-btn';
    quoteBtn.textContent = 'Discuss';
    quoteBtn.title = 'Ask the AI about this (quotes it into the input box)';
    header.appendChild(headerLabel);
    header.appendChild(quoteBtn);
    div.appendChild(header);
    const body = document.createElement('div');
    body.className = 'suggestion-body';
    div.appendChild(body);
    quoteBtn.addEventListener('click', function () {
      setQuote(headerLabel.textContent, body.textContent);
    });
    messages.appendChild(div);
    scrollToBottom();
    return { div: div, header: header, headerLabel: headerLabel, body: body };
  }

  function onSuggestionStart(id, file, label) {
    const entry = buildSuggestionCard(label || '💡 Analyzing ' + file + '…');
    entry.div.classList.add('thinking');
    suggestions.start(id, file, entry);
    // 非活动文件的卡：上屏即隐藏，别让消息流跳
    entry.div.classList.toggle('file-hidden', !suggestions.isVisible(file));
  }

  function onSuggestionEnd(id, file, content) {
    const r = suggestions.end(id, !!content);
    if (!r.entry) {
      return;
    }
    r.entry.div.classList.remove('thinking');
    if (r.drop) {
      r.entry.div.remove();
      return;
    }
    // 同文件的上一轮分析卡移除，只留最新——分析是「当前状态」的陈述，旧轮次是噪音
    if (r.replaced) {
      r.replaced.div.remove();
    }
    r.entry.div.classList.toggle('file-hidden', !r.visible);
    r.entry.headerLabel.textContent = '💡 Suggestions for ' + file;
    renderRich(r.entry.body, content);
    r.entry.body.appendChild(buildFeedbackRow({ kind: 'suggestion', file: file, excerpt: (content || '').slice(0, 120) }));
    if (r.visible) {
      scrollToBottom();
    }
  }

  // 切文件 → 切分析卡可见性（activeFile 为 undefined 时登记表不动现状，返回空清单）
  function onActiveFile(file) {
    const changes = suggestions.setActiveFile(file);
    for (const c of changes) {
      c.entry.div.classList.toggle('file-hidden', !c.visible);
    }
  }

  // 建议详情卡（帮助阶梯的展示层）：detail 直接给，reflect 随行；
  // fix 在 masked（学习模式且非 L3）时藏起，点「直接给方案」本地拉开；
  // 展开说说 / 给个例子是按需深化，发给扩展端现场生成
  function renderSuggestionCard(m) {
    const entry = buildSuggestionCard(m.title);
    renderRich(entry.body, m.detail || '');
    if (m.reflect) {
      const r = document.createElement('div');
      r.className = 'reflect-line';
      r.textContent = '🪞 ' + m.reflect;
      entry.body.appendChild(r);
    }
    const row = document.createElement('div');
    row.className = 'ladder-row';
    function deepenBtn(kind, label) {
      const btn = document.createElement('button');
      btn.className = 'quote-btn';
      btn.textContent = label;
      btn.title = 'Generate on demand (one LLM call)';
      btn.addEventListener('click', function () {
        vscode.postMessage({ type: 'deepenSuggestion', uriStr: m.uriStr, index: m.index, kind: kind });
        btn.disabled = true;
        btn.textContent = label + '…';
      });
      row.appendChild(btn);
    }
    deepenBtn('explain', 'Explain more');
    deepenBtn('example', 'Give an example');
    if (m.fix) {
      if (m.masked) {
        const fixDiv = document.createElement('div');
        fixDiv.className = 'hidden';
        renderRich(fixDiv, 'Suggested fix:\n```\n' + m.fix + '\n```');
        entry.body.appendChild(fixDiv);
        const reveal = document.createElement('button');
        reveal.className = 'quote-btn';
        reveal.textContent = 'Show me the fix';
        reveal.title = 'Reveal the suggested fix (local, no LLM call)';
        reveal.addEventListener('click', function () {
          // 本地动作不产生 LLM 调用，埋点必须主动回传，否则 transcript 里看不到这次「投降」
          vscode.postMessage({ type: 'uiEvent', name: 'fix_revealed', uriStr: m.uriStr, index: m.index });
          fixDiv.classList.remove('hidden');
          reveal.remove();
          scrollToBottom();
        });
        row.appendChild(reveal);
      } else {
        const fixDiv = document.createElement('div');
        renderRich(fixDiv, 'Suggested fix:\n```\n' + m.fix + '\n```');
        entry.body.appendChild(fixDiv);
      }
    }
    entry.body.appendChild(row);
    // 详情卡是「单条建议」的精确反馈目标（title 含 file:line），比摘要卡更能定位到哪条建议不行
    entry.body.appendChild(buildFeedbackRow({ kind: 'suggestion', excerpt: (m.title || '').slice(0, 120) }));
    scrollToBottom();
  }

  // ---- 设置视图（对齐 Cline：Webview 内配置，key 直写 SecretStorage） ----

  const PROVIDERS = {
    openai: { baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
    deepseek: { baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-v4-flash' },
    kimi: { baseUrl: 'https://api.moonshot.cn/v1', model: 'kimi-latest' },
  };

  const settingsView = document.getElementById('settings-view');
  const setProvider = document.getElementById('set-provider');
  const setBaseUrl = document.getElementById('set-baseurl');
  const setModel = document.getElementById('set-model');
  const setApiKey = document.getElementById('set-apikey');
  const setCompanion = document.getElementById('set-companion');
  const setDebounce = document.getElementById('set-debounce');
  const setQuick = document.getElementById('set-quick');
  const setCooldown = document.getElementById('set-cooldown');
  const setPermission = document.getElementById('set-permission');
  const setLanguage = document.getElementById('set-language');
  const setLearning = document.getElementById('set-learning');
  const settingsStatus = document.getElementById('settings-status');

  let settingsOpen = false;

  function toggleSettings(open) {
    settingsOpen = open === undefined ? !settingsOpen : open;
    settingsView.classList.toggle('hidden', !settingsOpen);
    if (settingsOpen) {
      toggleActivity(false); // 与 Activity overlay 互斥，不叠着开
      settingsStatus.textContent = '';
      vscode.postMessage({ type: 'getSettings' });
    }
  }

  setProvider.addEventListener('change', function () {
    const preset = PROVIDERS[setProvider.value];
    if (preset) {
      setBaseUrl.value = preset.baseUrl;
      setModel.value = preset.model;
    }
  });

  function detectProvider(baseUrl) {
    for (const key in PROVIDERS) {
      if (PROVIDERS[key].baseUrl === baseUrl) {
        return key;
      }
    }
    return 'custom';
  }

  function fillSettings(s) {
    setBaseUrl.value = s.baseUrl || '';
    setModel.value = s.model || '';
    setApiKey.value = s.apiKey || '';
    setCompanion.checked = !!s.companionEnabled;
    setDebounce.value = s.debounceSeconds || 10;
    setQuick.value = s.quickTriggerSeconds || 3;
    setCooldown.value = s.cooldownSeconds || 300;
    setPermission.value = s.permissionMode || 'ask';
    setLanguage.value = s.responseLanguage || 'zh';
    setLearning.checked = !!s.learningMode;
    setProvider.value = detectProvider(s.baseUrl);
  }

  document.getElementById('settings-save').addEventListener('click', function () {
    vscode.postMessage({
      type: 'saveSettings',
      settings: {
        baseUrl: setBaseUrl.value,
        model: setModel.value,
        apiKey: setApiKey.value,
        companionEnabled: setCompanion.checked,
        debounceSeconds: Number(setDebounce.value),
        quickTriggerSeconds: Number(setQuick.value),
        cooldownSeconds: Number(setCooldown.value),
        permissionMode: setPermission.value,
        responseLanguage: setLanguage.value,
        learningMode: setLearning.checked,
      },
    });
  });

  document.getElementById('settings-cancel').addEventListener('click', function () {
    toggleSettings(false);
  });

  // ---- Activity 视图：统一事件流（logger ring buffer），按轨道过滤、按 turnId 分组 ----

  const activityView = document.getElementById('activity-view');
  const activityList = document.getElementById('activity-list');
  let activityOpen = false;
  let activityFilter = 'all';
  let activityEntries = [];
  const ACTIVITY_CAP = 1000;

  function toggleActivity(open) {
    activityOpen = open === undefined ? !activityOpen : open;
    activityView.classList.toggle('hidden', !activityOpen);
    if (activityOpen) {
      toggleSettings(false); // 与 Settings overlay 互斥
      vscode.postMessage({ type: 'getActivityLog' });
    }
  }

  function activityMatches(entry) {
    return activityFilter === 'all' || entry.track === activityFilter;
  }

  function entrySummary(entry) {
    if (typeof entry.summary === 'string') {
      return entry.summary;
    }
    try {
      return JSON.stringify(entry).slice(0, 160);
    } catch (e) {
      return '';
    }
  }

  function buildActivityRow(entry) {
    const d = document.createElement('details');
    d.className = 'act-row track-' + (entry.track || 'system');
    const sum = document.createElement('summary');
    const time = document.createElement('span');
    time.className = 'act-time';
    time.textContent = typeof entry.ts === 'string' ? entry.ts.slice(11, 19) : '';
    const kind = document.createElement('span');
    kind.className = 'act-kind';
    kind.textContent = entry.kind + (entry.phase ? '·' + entry.phase : '');
    const text = document.createElement('span');
    text.className = 'act-summary';
    text.textContent = entrySummary(entry);
    sum.appendChild(time);
    sum.appendChild(kind);
    sum.appendChild(text);
    const pre = document.createElement('pre');
    try {
      pre.textContent = JSON.stringify(entry, null, 2);
    } catch (e) {
      pre.textContent = String(entry);
    }
    d.appendChild(sum);
    d.appendChild(pre);
    return d;
  }

  // turnId 变化时插一个组头：把「一次闭环」的事件在视觉上圈出来；学习模式徽章随行
  function buildGroupHeader(entry) {
    const h = document.createElement('div');
    h.className = 'act-group';
    h.textContent = entry.turnId;
    if (entry.learningMode === true) {
      const badge = document.createElement('span');
      badge.className = 'act-badge';
      badge.textContent = 'Learn';
      h.appendChild(badge);
    }
    return h;
  }

  function appendActivityEntry(entry) {
    const prev = activityEntries[activityEntries.length - 2]; // push 之前的最后一条
    if (entry.turnId && (!prev || prev.turnId !== entry.turnId)) {
      activityList.appendChild(buildGroupHeader(entry));
    }
    activityList.appendChild(buildActivityRow(entry));
    activityList.scrollTop = activityList.scrollHeight;
  }

  function renderActivity() {
    activityList.innerHTML = '';
    let lastTurnId = null;
    activityEntries.forEach(function (entry) {
      if (!activityMatches(entry)) {
        return;
      }
      if (entry.turnId && entry.turnId !== lastTurnId) {
        activityList.appendChild(buildGroupHeader(entry));
      }
      lastTurnId = entry.turnId || lastTurnId;
      activityList.appendChild(buildActivityRow(entry));
    });
    activityList.scrollTop = activityList.scrollHeight;
  }

  document.getElementById('activity-close').addEventListener('click', function () {
    toggleActivity(false);
  });
  document.getElementById('activity-open-logs').addEventListener('click', function () {
    vscode.postMessage({ type: 'openLogs' });
  });
  Array.prototype.forEach.call(document.querySelectorAll('#activity-filters .chip'), function (chip) {
    chip.addEventListener('click', function () {
      activityFilter = chip.dataset.track;
      Array.prototype.forEach.call(document.querySelectorAll('#activity-filters .chip'), function (c) {
        c.classList.toggle('active', c === chip);
      });
      renderActivity();
    });
  });

  // ---- 扩展端消息 ----

  window.addEventListener('message', function (e) {
    const msg = e.data;
    switch (msg.type) {
      case 'token':
        finishToolGroup(); // 助手开口说话 = 上一段工具活动结束
        setStatus('Composing reply…');
        if (!currentAssistant) {
          currentAssistant = addBubble('assistant', '');
          currentAssistant.dataset.raw = '';
        }
        currentAssistant.dataset.raw += msg.text;
        scheduleAssistantRender();
        break;
      case 'reasoning':
        setStatus('Thinking…');
        if (!currentReasoning) {
          currentReasoning = addReasoningBlock();
        }
        currentReasoning.pre.textContent += msg.text;
        scrollToBottom();
        break;
      case 'toolStart':
        finishReasoning();
        setStatus('Calling ' + msg.name + '…');
        addToolEvent(msg.name, msg.args, false);
        endAssistant();
        break;
      case 'toolResult':
        addToolEvent(msg.name, msg.result, true);
        endAssistant();
        break;
      case 'confirm':
        finishReasoning();
        finishToolGroup();
        setStatus('⏸ Waiting for your approval (card above)…', true);
        addConfirmBubble(msg.id, msg.action, msg.detail);
        endAssistant();
        break;
      case 'choice':
        finishReasoning();
        finishToolGroup();
        setStatus('⏸ Waiting for your choice (card above)…', true);
        addChoiceBubble(msg.id, msg.question, msg.options || []);
        endAssistant();
        break;
      case 'done':
        finishReasoning();
        finishToolGroup();
        setStatus('');
        endAssistant();
        break;
      case 'interrupted': {
        finishReasoning();
        finishToolGroup();
        expirePendingCards(); // 扩展端已了结全部 pending 选择/审批，旧卡一并失效
        setStatus('');
        if (msg.steer) {
          // 转向：用户插话打断，新一轮马上开始。标记属于被打断的那一轮，
          // 必须插到最后一个用户气泡之前——渲染在气泡后面会被读成「你的消息把它停了」
          const note = document.createElement('div');
          note.className = 'msg steer-note';
          note.textContent = '⤼ Interrupted (was ' + (msg.activity || 'composing reply') + ') — continuing with your message below';
          const userBubbles = messages.querySelectorAll('.msg.user');
          const lastUser = userBubbles[userBubbles.length - 1];
          if (lastUser) {
            messages.insertBefore(note, lastUser);
          } else {
            messages.appendChild(note);
          }
        } else {
          const entry = buildSuggestionCard('⏹ Stopped');
          entry.body.textContent = '(was ' + (msg.activity || 'composing reply') + ') — nothing is running anymore.';
        }
        scrollToBottom();
        endAssistant();
        break;
      }
      case 'error':
        finishReasoning();
        finishToolGroup();
        setStatus('');
        addBubble('error', msg.message);
        endAssistant();
        break;
      case 'busy':
        // busy 只包 runAgent（chatView.ts:845/914），companion 走 companionState 不经过这里。
        // 发送→首个 token 的间隙只有 busy 可见，先用 Working… 填上，随后被 Thinking/工具状态覆盖
        setStatus(msg.busy ? 'Working…' : '');
        setBusy(msg.busy);
        break;
      case 'suggestionStart':
        finishToolGroup();
        onSuggestionStart(msg.id, msg.file, msg.label);
        endAssistant();
        break;
      case 'suggestionEnd':
        onSuggestionEnd(msg.id, msg.file, msg.content);
        endAssistant();
        break;
      case 'activeFile':
        onActiveFile(msg.file);
        break;
      case 'note': {
        finishToolGroup();
        const entry = buildSuggestionCard(msg.title);
        renderRich(entry.body, msg.text);
        scrollToBottom();
        endAssistant();
        break;
      }
      case 'suggestionCard':
        finishToolGroup();
        renderSuggestionCard(msg);
        endAssistant();
        break;
      // 主动记忆指令的轻卡：可忽略；点 Remember it 才落盘（后端去重，重复会回 Already in memory）
      case 'memoryCandidate': {
        finishToolGroup();
        const entry = buildSuggestionCard('📝 Sounds like something to remember');
        renderRich(entry.body, '"' + (msg.text || '') + '"\n\n→ ' + (msg.section || '偏好与约定'));
        const row = document.createElement('div');
        row.className = 'ladder-row';
        const btn = document.createElement('button');
        btn.className = 'quote-btn';
        btn.textContent = 'Remember it';
        btn.title = 'Save this to project memory (.vs-agent/memory.md)';
        btn.addEventListener('click', function () {
          vscode.postMessage({ type: 'rememberThis', text: msg.text, kind: msg.section });
          btn.disabled = true;
          btn.textContent = '✓ Remembered';
        });
        row.appendChild(btn);
        entry.body.appendChild(row);
        scrollToBottom();
        endAssistant();
        break;
      }
      case 'companionState':
        companionBtn.textContent = 'Watch·' + (msg.enabled ? 'On' : 'Off');
        companionBtn.classList.toggle('off', !msg.enabled);
        break;
      case 'usage': {
        const stats = document.getElementById('usage-stats');
        const s = msg.session;
        if (!s || s.calls === 0) {
          break;
        }
        const fmt = function (n) {
          return n >= 1000 ? (n / 1000).toFixed(1) + 'k' : String(n);
        };
        stats.textContent = '⇅ ' + fmt(s.total);
        stats.title =
          'This session: in ' + fmt(s.prompt) + ' / out ' + fmt(s.completion) + ' (' + s.calls + ' calls)\n' +
          'Breakdown: chat ' + fmt(msg.bySource.chat.prompt + msg.bySource.chat.completion) +
          ' · watch ' + fmt(msg.bySource.companion.prompt + msg.bySource.companion.completion) +
          ' · compact ' + fmt(msg.bySource.compact.prompt + msg.bySource.compact.completion) + '\n' +
          'All time: ' + fmt(msg.allTime.prompt + msg.allTime.completion) + ' tokens (' + msg.allTime.calls + ' calls)\n' +
          'Note: some gateways do not report usage; those calls are not counted';
        break;
      }
      case 'settings':
        fillSettings(msg.settings);
        syncQuickControls(msg.settings);
        break;
      case 'settingsSaved':
        settingsStatus.textContent = '✓ Saved';
        setTimeout(function () {
          toggleSettings(false);
        }, 800);
        break;
      case 'setQuote':
        setQuote(msg.title, msg.body || '');
        break;
      case 'activityLog':
        activityEntries = msg.entries || [];
        if (activityOpen) {
          renderActivity();
        }
        break;
      case 'activityEvent': {
        if (!msg.entry) {
          break;
        }
        activityEntries.push(msg.entry);
        if (activityEntries.length > ACTIVITY_CAP) {
          activityEntries.splice(0, activityEntries.length - ACTIVITY_CAP);
        }
        if (activityOpen && activityMatches(msg.entry)) {
          appendActivityEntry(msg.entry);
        }
        break;
      }
      // 会话回放（重启/重载后）：模型一直记得，界面不该空白。
      // 只回放用户与助手文本——工具调用/审批等过程性内容留在 Activity 视图与 transcript
      case 'history': {
        (msg.entries || []).forEach(function (entry) {
          if (entry.kind === 'user') {
            addBubble('user', entry.text);
          } else if (entry.kind === 'assistant') {
            const b = addBubble('assistant', '');
            renderRich(b, entry.text);
          } else if (entry.kind === 'note') {
            const card = buildSuggestionCard(entry.title || 'Note');
            renderRich(card.body, entry.text);
          }
        });
        scrollToBottom(true);
        break;
      }
      case 'cleared':
        finishToolGroup();
        pendingCards = []; // 界面整体清空，死卡引用一并丢掉
        setStatus('');
        showEmptyHint();
        setBusy(false);
        break;
    }
  });

  showEmptyHint();
  vscode.postMessage({ type: 'ready' });
})();
