(() => {
  const post = (message) => {
    try {
      window.webkit?.messageHandlers?.bridge?.postMessage(message);
    } catch (_) {}
  };

  const el = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };

  const STATUS_LABEL = {
    working: '运行中',
    idle: '空闲',
    done: '已完成',
    blocked: '等待确认',
    error: '出错',
  };

  const statusLabel = (status) => STATUS_LABEL[status] || (status ? status : '未运行');

  const GLYPH = {
    pi: 'π',
    claude: 'C',
    'claude-code': 'C',
    codex: 'X',
  };

  const glyphFor = (app) => {
    const key = (app || '').toLowerCase();
    if (GLYPH[key]) return GLYPH[key];
    const first = (app || 'a').trim().charAt(0).toUpperCase();
    return first || 'A';
  };

  function appendInline(parent, text) {
    const patterns = [
      { type: 'code', re: /`([^`\n]+)`/g },
      { type: 'link', re: /\[([^\]]+)\]\(([^)\s]+)\)/g },
      { type: 'bare', re: /(https?:\/\/[^\s<>()]+)/g },
      { type: 'strong', re: /\*\*([^*]+)\*\*/g },
      { type: 'del', re: /~~([^~]+)~~/g },
      { type: 'em', re: /\*([^*\n]+)\*/g },
    ];
    let index = 0;
    while (index < text.length) {
      let best = null;
      for (const pattern of patterns) {
        pattern.re.lastIndex = index;
        const match = pattern.re.exec(text);
        if (match && (!best || match.index < best.match.index)) best = { type: pattern.type, match };
      }
      if (!best) {
        parent.appendChild(document.createTextNode(text.slice(index)));
        break;
      }
      const match = best.match;
      if (match.index > index) {
        parent.appendChild(document.createTextNode(text.slice(index, match.index)));
      }
      if (best.type === 'code') {
        parent.appendChild(el('code', '', match[1]));
      } else if (best.type === 'link') {
        const link = el('a', 'md-link', match[1]);
        link.dataset.href = match[2];
        parent.appendChild(link);
      } else if (best.type === 'bare') {
        let url = match[1];
        let trailing = '';
        const tail = url.match(/[.,;:!?。，；：！？)\]]+$/);
        if (tail) {
          trailing = tail[0];
          url = url.slice(0, -trailing.length);
        }
        if (url) {
          const link = el('a', 'md-link', url);
          link.dataset.href = url;
          parent.appendChild(link);
        }
        if (trailing) parent.appendChild(document.createTextNode(trailing));
      } else if (best.type === 'strong') {
        const strong = el('strong');
        appendInline(strong, match[1]);
        parent.appendChild(strong);
      } else if (best.type === 'del') {
        const del = el('del');
        appendInline(del, match[1]);
        parent.appendChild(del);
      } else if (best.type === 'em') {
        const em = el('em');
        appendInline(em, match[1]);
        parent.appendChild(em);
      }
      index = match.index + match[0].length;
    }
  }

  function splitTableRow(line) {
    let text = line.trim();
    if (text.startsWith('|')) text = text.slice(1);
    if (text.endsWith('|')) text = text.slice(0, -1);
    return text.split('|').map((cell) => cell.trim());
  }

  function isTableSeparator(line) {
    return /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$/.test(line);
  }

  function appendMarkdown(container, text) {
    const lines = String(text || '').replace(/\r\n?/g, '\n').split('\n');
    let i = 0;

    const appendParagraph = (buffer) => {
      if (!buffer.length) return;
      const paragraph = el('p');
      buffer.forEach((line, index) => {
        if (index > 0) paragraph.appendChild(document.createElement('br'));
        appendInline(paragraph, line);
      });
      container.appendChild(paragraph);
    };

    while (i < lines.length) {
      const line = lines[i];
      const trimmed = line.trim();
      if (!trimmed) { i += 1; continue; }

      const fence = line.match(/^\s*```(.*)$/);
      if (fence) {
        const codeLines = [];
        i += 1;
        while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) {
          codeLines.push(lines[i]);
          i += 1;
        }
        if (i < lines.length) i += 1;
        const pre = el('pre', 'code-block');
        pre.appendChild(el('code', '', codeLines.join('\n')));
        container.appendChild(pre);
        continue;
      }

      const heading = line.match(/^\s{0,3}(#{1,6})\s+(.*)$/);
      if (heading) {
        const level = Math.min(heading[1].length, 6);
        const node = el('h' + level, 'md-h md-h' + level);
        appendInline(node, heading[2].replace(/\s+#+\s*$/, ''));
        container.appendChild(node);
        i += 1;
        continue;
      }

      if (/^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/.test(line)) {
        container.appendChild(el('hr'));
        i += 1;
        continue;
      }

      if (line.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
        const headerCells = splitTableRow(line);
        const aligns = splitTableRow(lines[i + 1]).map((cell) => {
          const left = cell.startsWith(':');
          const right = cell.endsWith(':');
          return left && right ? 'center' : right ? 'right' : left ? 'left' : '';
        });
        const table = el('table', 'md-table');
        const thead = document.createElement('thead');
        const headRow = document.createElement('tr');
        headerCells.forEach((cell, index) => {
          const th = el('th');
          if (aligns[index]) th.style.textAlign = aligns[index];
          appendInline(th, cell);
          headRow.appendChild(th);
        });
        thead.appendChild(headRow);
        table.appendChild(thead);
        i += 2;
        const tbody = document.createElement('tbody');
        while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
          const cells = splitTableRow(lines[i]);
          const row = document.createElement('tr');
          for (let c = 0; c < headerCells.length; c += 1) {
            const td = el('td');
            if (aligns[c]) td.style.textAlign = aligns[c];
            appendInline(td, cells[c] || '');
            row.appendChild(td);
          }
          tbody.appendChild(row);
          i += 1;
        }
        table.appendChild(tbody);
        container.appendChild(table);
        continue;
      }

      if (/^\s{0,3}>/.test(line)) {
        const quoteLines = [];
        while (i < lines.length && /^\s{0,3}>/.test(lines[i])) {
          quoteLines.push(lines[i].replace(/^\s{0,3}>\s?/, ''));
          i += 1;
        }
        const quote = el('blockquote');
        appendMarkdown(quote, quoteLines.join('\n'));
        container.appendChild(quote);
        continue;
      }

      const listMatch = line.match(/^(\s*)([-*+]|\d+[.)])\s+(.*)$/);
      if (listMatch) {
        const baseIndent = listMatch[1].length;
        const ordered = /\d/.test(listMatch[2]);
        const list = el(ordered ? 'ol' : 'ul');
        while (i < lines.length) {
          const itemMatch = lines[i].match(/^(\s*)([-*+]|\d+[.)])\s+(.*)$/);
          if (!itemMatch) break;
          const indent = itemMatch[1].length;
          if (indent < baseIndent) break;
          if (indent > baseIndent) {
            const nested = [];
            while (i < lines.length) {
              const nestedMatch = lines[i].match(/^(\s*)([-*+]|\d+[.)])\s+.*$/);
              if (!nestedMatch || nestedMatch[1].length <= baseIndent) break;
              nested.push(lines[i].slice(Math.min(lines[i].length, baseIndent + 2)));
              i += 1;
            }
            if (list.lastElementChild) appendMarkdown(list.lastElementChild, nested.join('\n'));
            continue;
          }
          const li = document.createElement('li');
          const task = itemMatch[3].match(/^\[([ xX])\]\s+(.*)$/);
          if (task) {
            li.appendChild(el('span', 'md-task', task[1].toLowerCase() === 'x' ? '☑ ' : '☐ '));
            appendInline(li, task[2]);
          } else {
            appendInline(li, itemMatch[3]);
          }
          list.appendChild(li);
          i += 1;
        }
        container.appendChild(list);
        continue;
      }

      const paragraph = [];
      while (i < lines.length) {
        const current = lines[i];
        if (!current.trim()) break;
        if (/^\s*```/.test(current)) break;
        if (/^\s{0,3}#{1,6}\s+/.test(current)) break;
        if (/^\s{0,3}>/.test(current)) break;
        if (/^\s*([-*+]|\d+[.)])\s+/.test(current)) break;
        if (current.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) break;
        paragraph.push(current);
        i += 1;
      }
      appendParagraph(paragraph);
    }
  }

  const pill = document.getElementById('pill');
  const petImg = document.getElementById('pet-img');
  const inputEl = document.getElementById('input');
  const inputWrap = document.getElementById('input-wrap');
  const sendBtn = document.getElementById('send-btn');
  const messagesEl = document.getElementById('messages');
  const composerErrorEl = document.getElementById('composer-error');
  const workspaceBtn = document.getElementById('workspace-btn');
  const workspacePopover = document.getElementById('workspace-popover');
  const wsDot = document.getElementById('ws-dot');
  const wsName = document.getElementById('ws-name');

  let state = null;
  let chat = null;
  let renderedSpacesKey = '';
  let lastChatRenderKey = '';
  let pendingScroll = false;
  let scrollOnChatLoad = false;
  let pendingBySpace = new Map();
  const qDrafts = new Map();
  let answerSeq = 0;
  let pendingAnswer = null;
  let sending = false;
  let pendingSend = null;
  let sendSeq = 0;
  let popoverOpen = false;
  let previousStatuses = new Map();
  let taskSeq = 0;
  const pendingTaskRequests = new Map();
  const PET_FRAMES = ['idle', 'blink', 'react', 'drag', 'point_N', 'point_NE', 'point_E', 'point_SE', 'point_S', 'point_SW', 'point_W', 'point_NW'];
  let petState = '';
  let petWorking = false;
  let petBlocked = false;
  let petDragging = false;
  let petFrameTimer = null;
  let petBlinkTimer = null;
  let petBlinkOffTimer = null;
  let petCelebrateTimer = null;
  for (const frame of PET_FRAMES) {
    const preload = new Image();
    preload.src = `pet/${frame}.png`;
  }

  function setPetImage(name) {
    const src = `pet/${name}.png`;
    if (petImg.getAttribute('src') !== src) petImg.src = src;
  }

  function stopPetTimers() {
    if (petFrameTimer) { clearInterval(petFrameTimer); petFrameTimer = null; }
    clearTimeout(petBlinkTimer); petBlinkTimer = null;
    clearTimeout(petBlinkOffTimer); petBlinkOffTimer = null;
  }

  function scheduleBlink() {
    clearTimeout(petBlinkTimer);
    petBlinkTimer = setTimeout(() => {
      if (petState === 'idle' && !petDragging) {
        setPetImage('blink');
        petBlinkOffTimer = setTimeout(() => {
          if (petState === 'idle' && !petDragging) setPetImage('idle');
        }, 150);
      }
      scheduleBlink();
    }, 2600 + Math.random() * 2600);
  }

  function applyPetState(working, blocked, force = false) {
    petWorking = working;
    petBlocked = blocked;
    if (petDragging && !force) return;
    const next = working ? 'working' : blocked ? 'blocked' : 'idle';
    if (!force && next === petState) return;
    petState = next;
    stopPetTimers();
    clearTimeout(petCelebrateTimer);
    pill.classList.remove('idle', 'blocked', 'working', 'celebrate');
    pill.classList.add(next);
    if (next === 'working') {
      const frames = ['point_N', 'point_NE', 'point_E', 'point_SE', 'point_S', 'point_SW', 'point_W', 'point_NW'];
      let index = 0;
      setPetImage(frames[0]);
      petFrameTimer = setInterval(() => {
        if (petDragging) return;
        index = (index + 1) % frames.length;
        setPetImage(frames[index]);
      }, 600);
    } else if (next === 'blocked') {
      setPetImage('react');
    } else {
      setPetImage('idle');
      scheduleBlink();
    }
  }

  function petCelebrate() {
    if (document.body.classList.contains('expanded') || petDragging) return;
    stopPetTimers();
    petState = 'celebrate';
    pill.classList.remove('idle', 'blocked', 'working');
    pill.classList.add('celebrate');
    setPetImage('react');
    clearTimeout(petCelebrateTimer);
    petCelebrateTimer = setTimeout(() => {
      if (petState === 'celebrate') applyPetState(petWorking, petBlocked, true);
    }, 950);
  }

  function makeDraggable(node, onRelease, ignoreButtons = true) {
    let drag = null;
    node.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      if (ignoreButtons && event.target.closest && event.target.closest('button:not(.space-row)')) return;
      if (event.target.closest && event.target.closest('textarea, input')) return;
      event.preventDefault();
      node.setPointerCapture(event.pointerId);
      drag = {
        startX: event.screenX,
        startY: event.screenY,
        lastX: event.screenX,
        lastY: event.screenY,
        moved: false,
      };
    });
    node.addEventListener('pointermove', (event) => {
      if (!drag) return;
      const dx = event.screenX - drag.lastX;
      const dy = event.screenY - drag.lastY;
      if (!drag.moved && Math.hypot(event.screenX - drag.startX, event.screenY - drag.startY) > 3) {
        drag.moved = true;
      }
      if (drag.moved && (dx !== 0 || dy !== 0)) {
        drag.lastX = event.screenX;
        drag.lastY = event.screenY;
        post({ type: 'drag', dx, dy });
      }
    });
    const finish = (event) => {
      if (!drag) return;
      const current = drag;
      drag = null;
      try {
        node.releasePointerCapture(event.pointerId);
      } catch (_) {}
      if (current.moved) {
        post({ type: 'dragEnd' });
      } else if (event.type === 'pointerup' && onRelease) {
        onRelease();
      }
    };
    node.addEventListener('pointerup', finish);
    node.addEventListener('pointercancel', finish);
  }

  const selectedSpace = () => {
    if (!state) return null;
    return state.spaces.find((space) => space.id === state.selectedSpaceId) || null;
  };

  function openPopover() {
    if (popoverOpen) return;
    popoverOpen = true;
    workspacePopover.hidden = false;
    workspaceBtn.setAttribute('aria-expanded', 'true');
    renderSpaces();
    requestAnimationFrame(() => {
      const selected = workspacePopover.querySelector('.space-row.selected');
      if (selected) selected.scrollIntoView({ block: 'nearest' });
    });
  }

  function closePopover() {
    if (!popoverOpen) return;
    popoverOpen = false;
    workspacePopover.hidden = true;
    workspaceBtn.setAttribute('aria-expanded', 'false');
  }

  function autoGrow() {
    if (!inputEl) return;
    const atBottom = messagesEl && (messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 80);
    inputEl.style.height = '32px';
    const next = Math.min(Math.max(inputEl.scrollHeight, 32), 120);
    inputEl.style.height = next + 'px';
    if (atBottom && messagesEl) messagesEl.scrollTop = messagesEl.scrollHeight;
  }

  function updateComposer() {
    if (!inputEl) return;
    const space = selectedSpace();
    const questionnaires = currentQuestionnaires();
    const blocked = questionnaires.length > 0;
    const waiting = blocked && questionnaires.every((q) => questionnaireDraft(q.toolCallId).status === 'accepted');
    const ready = Boolean(space && space.terminal) && !blocked;
    inputEl.disabled = !ready;
    inputEl.placeholder = blocked
      ? (waiting ? '等待 pi 继续…' : '请先回答上方的问卷')
      : (ready ? '给这个工作区的 AI 发消息…' : '这个工作区没有运行中的 AI');
    sendBtn.disabled = !ready || sending || !inputEl.value.trim();
  }

  function applyState(next) {
    if (!next || typeof next !== 'object') return;
    const previousSelection = state ? state.selectedSpaceId : undefined;
    state = next;

    const hasBlocked = (next.spaces || []).some((space) => space.status === 'blocked');
    applyPetState(Boolean(next.working), hasBlocked);
    pill.setAttribute('aria-label', next.working
      ? `${next.workingCount} 个 AI 运行中，点击打开对话`
      : '星绫，点击打开对话');
    pill.title = next.working ? `${next.workingCount} 个 AI 运行中` : '星绫';

    const nextStatuses = new Map();
    const finishedSpaces = [];
    for (const space of next.spaces || []) {
      const status = space.status || '';
      nextStatuses.set(space.id, status);
      const was = previousStatuses.get(space.id);
      if (was === 'working' && (status === 'done' || status === 'idle' || status === '')) {
        finishedSpaces.push({ id: space.id, name: space.name || '' });
      }
    }
    previousStatuses = nextStatuses;
    if (finishedSpaces.length && !document.body.classList.contains('expanded')) {
      petCelebrate();
      for (const space of finishedSpaces) requestTaskText(space);
    }

    const liveSpaces = new Set((state.spaces || []).map((space) => space.id));
    for (const spaceId of [...pendingBySpace.keys()]) {
      if (!liveSpaces.has(spaceId)) pendingBySpace.delete(spaceId);
    }
    for (const [id, draft] of [...qDrafts]) {
      if (draft.spaceId && !liveSpaces.has(draft.spaceId)) qDrafts.delete(id);
    }
    if (previousSelection !== state.selectedSpaceId) {
      chat = null;
      lastChatRenderKey = '';
      pendingScroll = true;
      scrollOnChatLoad = true;
    }
    document.getElementById('conn-error').textContent = state.error || '';
    renderSpaces();
    renderHeader();
    if (previousSelection !== state.selectedSpaceId) renderChat();
    updateComposer();
  }

  function requestTaskText(space) {
    const id = ++taskSeq;
    pendingTaskRequests.set(id, { spaceId: space.id, name: space.name });
    post({ type: 'taskText', id, spaceId: space.id });
  }

  function trimChars(text, max) {
    const plain = String(text || '')
      .replace(/```[\s\S]*?```/g, ' ')
      .replace(/`([^`]*)`/g, '$1')
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
      .replace(/[*_#>~]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    const chars = Array.from(plain);
    if (chars.length <= max) return chars.join('');
    return chars.slice(0, max - 1).join('') + '…';
  }

  function onTaskText(result) {
    if (!result || typeof result !== 'object') return;
    const request = pendingTaskRequests.get(result.id);
    if (!request) return;
    pendingTaskRequests.delete(result.id);
    if (document.body.classList.contains('expanded')) return;
    const name = trimChars(request.name, 14) || '工作区';
    const task = trimChars(result.text, 10);
    post({ type: 'showDonePopup', text: task ? `${name} · ${task}` : `${name} 完成` });
  }

  function applyChat(next) {
    if (!next || typeof next !== 'object') return;
    if (!state || next.spaceId !== state.selectedSpaceId) return;
    chat = next;
    const openIds = new Set((next.questionnaires || []).map((q) => q.toolCallId));
    for (const [id, draft] of qDrafts) {
      if (draft.spaceId === next.spaceId && !openIds.has(id)) qDrafts.delete(id);
    }
    reconcilePending(next.spaceId, next.messages);
    if (scrollOnChatLoad && next.messages && next.messages.length) {
      pendingScroll = true;
      scrollOnChatLoad = false;
    }
    renderChat();
    updateComposer();
  }

  function renderHeader() {
    const nameEl = document.getElementById('chat-name');
    const badge = document.getElementById('chat-status');
    const subEl = document.getElementById('chat-sub');
    const space = selectedSpace();
    if (!space) {
      nameEl.textContent = state && state.error ? '读不到 Herdr' : '选择工作区';
      badge.hidden = true;
      subEl.textContent = '';
      wsDot.className = 'ws-dot';
      wsName.textContent = '工作区';
      workspaceBtn.title = '切换工作区';
      inputWrap.className = 'input-wrap';
      return;
    }
    nameEl.textContent = space.name || '未命名';
    if (space.status) {
      badge.hidden = false;
      badge.textContent = statusLabel(space.status);
      badge.className = 'status-badge ' + space.status;
    } else {
      badge.hidden = true;
    }
    const machineLabel = space.machine ? space.machine : '本机';
    const parts = [machineLabel];
    if (space.terminal) parts.push(space.terminal);
    if (space.agents && space.agents.length > 1) parts.push(`${space.agents.length} 个 AI`);
    subEl.textContent = space.terminal ? parts.join(' · ') : `${machineLabel} · 没有运行中的 AI`;

    wsDot.className = 'ws-dot' + (space.status ? ' ' + space.status : '');
    wsName.textContent = `工作区 · ${space.name || '未命名'}`;
    workspaceBtn.title = `切换工作区（当前：${space.name || '未命名'}）`;
    inputWrap.className = 'input-wrap' + (space.status ? ' status-' + space.status : '');
  }

  function renderSpaces() {
    if (!state) return;
    const container = document.getElementById('spaces');
    const key = JSON.stringify([state.spaces, state.machines, state.selectedSpaceId]);
    if (key === renderedSpacesKey) return;
    renderedSpacesKey = key;
    const previousScroll = container.scrollTop;
    container.textContent = '';

    const groups = [];
    const byMachine = new Map();
    for (const space of state.spaces) {
      const machine = space.machine || '';
      if (!byMachine.has(machine)) {
        const group = {
          machine,
          label: machine === '' ? '本机' : machine,
          connected: machine === '' || state.machines[machine] === 'connected',
          spaces: [],
        };
        byMachine.set(machine, group);
        groups.push(group);
      }
      byMachine.get(machine).spaces.push(space);
    }

    if (!groups.length) {
      container.appendChild(el('div', 'empty-state', state.error ? '读不到工作区' : '没有工作区'));
      return;
    }

    for (const group of groups) {
      const head = el('div', 'machine-head');
      const dot = el('span', 'machine-dot' + (group.connected ? ' connected' : ''));
      dot.title = group.connected ? '已连接' : (state.machines[group.machine] || '未连接');
      head.append(dot, el('span', '', group.label));
      container.appendChild(head);

      for (const space of group.spaces) {
        const row = el('button', 'space-row' + (space.id === state.selectedSpaceId ? ' selected' : ''));
        row.type = 'button';
        row.title = space.machine ? `${space.name} · ${space.machine}` : `${space.name} · 本机`;
        row.appendChild(el('span', 'space-name', space.name || '未命名'));
        if (space.agents && space.agents.length) {
          const dots = el('span', 'agent-dots');
          for (const agent of space.agents) {
            const wrap = el('span', 'agent ' + (agent.status || 'idle'));
            wrap.title = `${agent.app || 'agent'} · ${statusLabel(agent.status)}`;
            wrap.append(el('span', 'agent-spin'), el('span', 'agent-core', glyphFor(agent.app)));
            dots.appendChild(wrap);
          }
          row.appendChild(dots);
        }
        row.addEventListener('click', () => {
          closePopover();
          if (space.id !== state.selectedSpaceId) post({ type: 'selectSpace', id: space.id });
          if (inputEl && !inputEl.disabled) inputEl.focus();
        });
        container.appendChild(row);
      }
    }
    container.scrollTop = previousScroll;
  }

  function currentQuestionnaires() {
    if (!state || !chat || chat.spaceId !== state.selectedSpaceId) return [];
    return chat.questionnaires || [];
  }

  function questionnaireDraft(toolCallId, spaceId) {
    let draft = qDrafts.get(toolCallId);
    if (!draft) {
      draft = {
        answers: {},
        status: 'idle',
        cancelled: false,
        error: '',
        spaceId: spaceId || (state && state.selectedSpaceId) || '',
      };
      qDrafts.set(toolCallId, draft);
    }
    return draft;
  }

  function answerDraft(draft, index) {
    if (!draft.answers[index]) draft.answers[index] = { options: new Set(), text: '' };
    return draft.answers[index];
  }

  function questionnaireAnswered(draft, questionnaire) {
    return (questionnaire.questions || []).every((question, index) => {
      const answer = draft.answers[index];
      if (!answer) return false;
      return answer.text.trim().length > 0 || answer.options.size > 0;
    });
  }

  function sendAnswer(questionnaire, draft, cancel) {
    if (!state) return;
    const space = selectedSpace();
    if (!space || !space.terminal) return;
    const id = ++answerSeq;
    let answers = [];
    let questions = [];
    if (!cancel) {
      const list = questionnaire.questions || [];
      const meta = [];
      for (let i = 0; i < list.length; i += 1) {
        const question = list[i];
        const answer = answerDraft(draft, i);
        const text = answer.text.trim();
        const entry = { questionIndex: i };
        if (question.multiSelect) {
          entry.optionIndexes = [...answer.options].sort((a, b) => a - b);
          if (text) entry.text = text;
        } else if (text) {
          entry.text = text;
        } else {
          entry.optionIndexes = [...answer.options];
        }
        answers.push(entry);
        meta.push({ multiSelect: Boolean(question.multiSelect), optionCount: (question.options || []).length });
      }
      questions = meta;
    }
    draft.status = 'sending';
    draft.cancelled = cancel;
    draft.error = '';
    pendingAnswer = { id, toolCallId: questionnaire.toolCallId, spaceId: state.selectedSpaceId };
    pendingScroll = true;
    lastChatRenderKey = '';
    renderChat();
    updateComposer();
    post({ type: 'answerQuestion', id, terminal: space.terminal, toolCallId: questionnaire.toolCallId,
           answers, questions, cancel });
  }

  function submitQuestionnaire(toolCallId) {
    const questionnaire = currentQuestionnaires().find((item) => item.toolCallId === toolCallId);
    if (!questionnaire) return;
    const draft = questionnaireDraft(toolCallId);
    if (draft.status === 'sending' || draft.status === 'accepted') return;
    if (!questionnaireAnswered(draft, questionnaire)) return;
    sendAnswer(questionnaire, draft, false);
  }

  function cancelQuestionnaire(toolCallId) {
    const questionnaire = currentQuestionnaires().find((item) => item.toolCallId === toolCallId);
    if (!questionnaire) return;
    const draft = questionnaireDraft(toolCallId);
    if (draft.status === 'sending' || draft.status === 'accepted') return;
    sendAnswer(questionnaire, draft, true);
  }

  function onAnswerResult(result) {
    if (!pendingAnswer || !result || result.id !== pendingAnswer.id) return;
    const pending = pendingAnswer;
    pendingAnswer = null;
    const draft = questionnaireDraft(pending.toolCallId, pending.spaceId);
    if (result.ok) {
      draft.status = 'accepted';
      draft.error = '';
    } else {
      draft.status = 'error';
      draft.cancelled = false;
      draft.error = result.error || '提交失败';
    }
    lastChatRenderKey = '';
    renderChat();
    updateComposer();
  }

  function renderQuestionnaire(questionnaire) {
    const draft = questionnaireDraft(questionnaire.toolCallId);
    const locked = draft.status === 'sending' || draft.status === 'accepted';
    const card = el('div', 'questionnaire');
    const headerText = draft.status === 'accepted'
      ? (draft.cancelled ? '问卷已取消' : '回答已提交，等待 pi 继续…')
      : 'pi 在等你回答';
    card.appendChild(el('div', 'q-header', headerText));

    const questions = questionnaire.questions || [];
    const submitBtn = el('button', 'q-submit', '提交回答');
    submitBtn.type = 'button';
    const cancelBtn = el('button', 'q-cancel', '取消问卷');
    cancelBtn.type = 'button';
    const note = el('span', 'q-note');

    const updateActions = () => {
      submitBtn.disabled = locked || !questionnaireAnswered(draft, questionnaire);
      submitBtn.textContent = draft.status === 'sending'
        ? (draft.cancelled ? '取消中…' : '提交中…')
        : (draft.status === 'accepted' ? (draft.cancelled ? '已取消' : '已提交') : '提交回答');
      cancelBtn.disabled = locked;
      const isError = draft.status === 'error' && Boolean(draft.error);
      note.textContent = isError ? draft.error : '';
      note.className = 'q-note' + (isError ? ' q-error' : '');
    };

    questions.forEach((question, index) => {
      const answer = answerDraft(draft, index);
      const block = el('div', 'q-block');
      const title = el('div', 'q-titleline');
      if (question.header) title.appendChild(el('span', 'q-chip', question.header));
      title.appendChild(document.createTextNode(question.question || ''));
      block.appendChild(title);

      const options = el('div', 'q-options');
      const buttons = [];
      const custom = el('input', 'q-custom');
      custom.type = 'text';
      custom.placeholder = '其他回答…';
      custom.value = answer.text;
      custom.disabled = locked;

      const refreshOptions = () => {
        buttons.forEach((button, optionIndex) => {
          const selected = answer.options.has(optionIndex);
          button.classList.toggle('selected', selected);
          const mark = button.querySelector('.q-mark');
          if (mark) mark.textContent = selected ? '✓' : '';
        });
      };

      (question.options || []).forEach((option, optionIndex) => {
        const button = el('button', 'q-option' + (question.multiSelect ? ' multi' : ''));
        button.type = 'button';
        button.disabled = locked;
        const mark = el('span', 'q-mark');
        const body = el('span', 'q-option-text');
        body.appendChild(el('span', 'q-option-label', option.label || ''));
        if (option.description) body.appendChild(el('span', 'q-option-desc', option.description));
        button.append(mark, body);
        button.addEventListener('click', () => {
          if (locked) return;
          if (question.multiSelect) {
            if (answer.options.has(optionIndex)) answer.options.delete(optionIndex);
            else answer.options.add(optionIndex);
          } else {
            answer.options.clear();
            answer.options.add(optionIndex);
            answer.text = '';
            custom.value = '';
          }
          refreshOptions();
          updateActions();
          if (questions.length === 1 && !question.multiSelect) submitQuestionnaire(questionnaire.toolCallId);
        });
        buttons.push(button);
        options.appendChild(button);
      });
      block.appendChild(options);

      custom.addEventListener('input', () => {
        if (locked) return;
        answer.text = custom.value;
        if (!question.multiSelect) {
          answer.options.clear();
          refreshOptions();
        }
        updateActions();
      });
      custom.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' && !event.isComposing) {
          event.preventDefault();
          if (questions.length === 1) submitQuestionnaire(questionnaire.toolCallId);
        }
      });
      block.appendChild(custom);
      refreshOptions();
      card.appendChild(block);
    });

    submitBtn.addEventListener('click', () => submitQuestionnaire(questionnaire.toolCallId));
    cancelBtn.addEventListener('click', () => cancelQuestionnaire(questionnaire.toolCallId));
    const actions = el('div', 'q-actions');
    actions.append(submitBtn, cancelBtn, note);
    card.appendChild(actions);
    updateActions();
    return card;
  }

  function renderChat() {
    if (!messagesEl || !state) return;
    const space = selectedSpace();
    const currentChat = chat && chat.spaceId === state.selectedSpaceId ? chat : null;
    const pendingList = pendingBySpace.get(state.selectedSpaceId) || [];
    const questionnaires = currentChat ? (currentChat.questionnaires || []) : [];
    const pendingKey = pendingList.map((p) => [p.id, p.state]);
    const key = JSON.stringify([state.selectedSpaceId, space && space.terminal, currentChat, pendingKey]);
    if (key === lastChatRenderKey && !pendingScroll) return;
    lastChatRenderKey = key;

    const previousScrollTop = messagesEl.scrollTop;
    const nearBottom = messagesEl.children.length === 0
      || (messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 80);
    const messages = space && space.terminal && currentChat ? currentChat.messages : [];
    messagesEl.textContent = '';

    if (!space) {
      messagesEl.appendChild(el('div', 'empty-state', (state && state.error) || '点下方「工作区」选择工作区'));
    } else if (!space.terminal) {
      messagesEl.appendChild(el('div', 'empty-state', '这个工作区没有运行中的 AI'));
    } else if (!currentChat) {
      messagesEl.appendChild(el('div', 'empty-state', '正在加载对话…'));
    } else if (currentChat.error && !messages.length) {
      messagesEl.appendChild(el('div', 'empty-state', currentChat.error));
    } else if (!messages.length && !pendingList.length && !questionnaires.length) {
      messagesEl.appendChild(el('div', 'empty-state', '这个工作区还没有 pi 对话'));
    } else {
      for (const message of messages) {
        if (message.role === 'user') {
          const row = el('div', 'msg user');
          const bubble = el('div', 'bubble');
          appendMarkdown(bubble, message.text);
          row.appendChild(bubble);
          messagesEl.appendChild(row);
        } else if (message.role === 'assistant' && message.text) {
          const row = el('div', 'msg assistant');
          const bubble = el('div', 'bubble');
          appendMarkdown(bubble, message.text);
          if (message.tools && message.tools.length) {
            bubble.appendChild(el('div', 'tools', '工具：' + message.tools.join(' · ')));
          }
          row.appendChild(bubble);
          messagesEl.appendChild(row);
        }
      }
      for (const pending of pendingList) {
        const row = el('div', 'msg user pending');
        const bubble = el('div', 'bubble', pending.text);
        bubble.appendChild(el('div', 'pending-tag', pending.state === 'sending' ? '发送中…' : '待发送'));
        row.appendChild(bubble);
        messagesEl.appendChild(row);
      }
      for (const questionnaire of questionnaires) {
        messagesEl.appendChild(renderQuestionnaire(questionnaire));
      }
    }

    if (nearBottom || pendingScroll) {
      messagesEl.scrollTop = messagesEl.scrollHeight;
    } else {
      messagesEl.scrollTop = previousScrollTop;
    }
    pendingScroll = false;
  }

  function userTextCount(messages, text) {
    let count = 0;
    for (const message of messages || []) {
      if (message.role === 'user' && (message.text === text || message.text.includes(text))) count += 1;
    }
    return count;
  }

  function pendingsFor(spaceId) {
    return pendingBySpace.get(spaceId) || [];
  }

  function reconcilePending(spaceId, messages) {
    const list = pendingBySpace.get(spaceId);
    if (!list || !list.length) return;
    const keep = list.filter((pending) => {
      if (pending.state !== 'queued') return true;
      let seen = 0;
      for (const message of messages || []) {
        if (message.role === 'user' && (message.text === pending.text || message.text.includes(pending.text))) {
          seen += 1;
        }
      }
      return seen < pending.targetCount;
    });
    if (keep.length !== list.length) {
      if (keep.length) pendingBySpace.set(spaceId, keep);
      else pendingBySpace.delete(spaceId);
    }
  }

  function sendMessage() {
    const space = selectedSpace();
    if (!space || !space.terminal || sending || !inputEl) return;
    if (currentQuestionnaires().length) return;
    const text = inputEl.value.trim();
    if (!text) return;
    const messages = chat && chat.spaceId === space.id ? chat.messages : [];
    const existing = pendingsFor(space.id).filter((pending) => pending.text === text).length;
    const targetCount = userTextCount(messages, text) + existing + 1;
    const id = ++sendSeq;
    const list = pendingsFor(space.id).slice();
    list.push({ id, text, state: 'sending', targetCount });
    pendingBySpace.set(space.id, list);
    sending = true;
    composerErrorEl.hidden = true;
    pendingSend = { id, terminal: space.terminal, text, spaceId: space.id };
    inputEl.value = '';
    autoGrow();
    pendingScroll = true;
    renderChat();
    updateComposer();
    post({ type: 'send', id, terminal: space.terminal, text });
  }

  function onSendResult(result) {
    if (!pendingSend || !result || result.id !== pendingSend.id) return;
    const pending = pendingSend;
    pendingSend = null;
    sending = false;
    const list = pendingsFor(pending.spaceId);
    const item = list.find((entry) => entry.id === pending.id);
    if (result.ok) {
      if (item) item.state = 'queued';
      const current = chat && chat.spaceId === pending.spaceId ? chat.messages : [];
      reconcilePending(pending.spaceId, current);
      composerErrorEl.hidden = true;
      if (state && state.selectedSpaceId === pending.spaceId) pendingScroll = true;
    } else {
      const remaining = list.filter((entry) => entry.id !== pending.id);
      if (remaining.length) pendingBySpace.set(pending.spaceId, remaining);
      else pendingBySpace.delete(pending.spaceId);
      const space = selectedSpace();
      if (inputEl && space && space.id === pending.spaceId && !inputEl.value) {
        inputEl.value = pending.text;
        autoGrow();
      }
      composerErrorEl.textContent = '发送失败：' + (result.error || '未知错误');
      composerErrorEl.hidden = false;
    }
    renderChat();
    updateComposer();
  }

  function onDialogShown() {
    pendingScroll = true;
    if (messagesEl) messagesEl.scrollTop = messagesEl.scrollHeight;
    setTimeout(() => {
      if (inputEl && !inputEl.disabled) inputEl.focus();
    }, 60);
  }

  function setExpanded(isOpen) {
    if (isOpen) {
      document.body.classList.remove('closing');
      pendingTaskRequests.clear();
      document.body.classList.add('expanded');
      closePopover();
    } else {
      closePopover();
      if (!document.body.classList.contains('expanded')) return;
      document.body.classList.add('closing');
    }
  }

  function finishCollapse() {
    document.body.classList.remove('expanded', 'closing');
  }

  // Pet: drag to move, click to expand/collapse.
  makeDraggable(pill, () => post({ type: 'toggleDialog' }), false);
  pill.addEventListener('click', (event) => event.preventDefault());
  pill.addEventListener('pointerdown', () => {
    petDragging = true;
    stopPetTimers();
    pill.classList.remove('idle', 'blocked', 'working', 'celebrate');
    setPetImage('drag');
  });
  const petRelease = () => {
    if (!petDragging) return;
    petDragging = false;
    applyPetState(petWorking, petBlocked, true);
  };
  pill.addEventListener('pointerup', petRelease);
  pill.addEventListener('pointercancel', petRelease);

  // Card header: drag to move.
  document.querySelectorAll('.drag-handle').forEach((handle) => makeDraggable(handle));

  // 四角拖动缩放对话框。
  document.querySelectorAll('.resize-handle').forEach((handle) => {
    const corner = handle.dataset.corner;
    let resize = null;
    handle.addEventListener('pointerdown', (event) => {
      if (event.button !== 0 || !document.body.classList.contains('expanded')) return;
      event.preventDefault();
      event.stopPropagation();
      handle.setPointerCapture(event.pointerId);
      resize = { x: event.screenX, y: event.screenY };
    });
    handle.addEventListener('pointermove', (event) => {
      if (!resize) return;
      const dx = event.screenX - resize.x;
      const dy = event.screenY - resize.y;
      if (dx === 0 && dy === 0) return;
      resize.x = event.screenX;
      resize.y = event.screenY;
      post({ type: 'resize', corner, dx, dy });
    });
    const finish = (event) => {
      if (!resize) return;
      resize = null;
      try {
        handle.releasePointerCapture(event.pointerId);
      } catch (_) {}
      post({ type: 'resizeEnd' });
    };
    handle.addEventListener('pointerup', finish);
    handle.addEventListener('pointercancel', finish);
  });

  document.getElementById('close-btn').addEventListener('click', () => post({ type: 'closeDialog' }));

  workspaceBtn.addEventListener('click', (event) => {
    event.stopPropagation();
    if (popoverOpen) closePopover();
    else openPopover();
  });

  document.addEventListener('pointerdown', (event) => {
    if (!popoverOpen) return;
    if (event.target.closest('#workspace-popover') || event.target.closest('#workspace-btn')) return;
    closePopover();
  });

  inputEl.addEventListener('input', () => {
    autoGrow();
    composerErrorEl.hidden = true;
    updateComposer();
  });
  inputEl.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      sendMessage();
    }
  });
  sendBtn.addEventListener('click', sendMessage);

  document.addEventListener('click', (event) => {
    const link = event.target.closest && event.target.closest('a.md-link');
    if (!link) return;
    event.preventDefault();
    const url = link.dataset.href || '';
    if (/^(https?:\/\/|mailto:)/i.test(url)) post({ type: 'openURL', url });
  });

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !event.isComposing) {
      event.preventDefault();
      event.stopPropagation();
      if (popoverOpen) closePopover();
      else post({ type: 'closeDialog' });
    }
  });

  window.applyState = applyState;
  window.applyChat = applyChat;
  window.onSendResult = onSendResult;
  window.onAnswerResult = onAnswerResult;
  window.onTaskText = onTaskText;
  window.onDialogShown = onDialogShown;
  window.setExpanded = setExpanded;
  window.finishCollapse = finishCollapse;

  updateComposer();
  applyPetState(false, false, true);
  post({ type: 'ready' });
})();
