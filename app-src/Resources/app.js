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

  // 流式 Markdown 分块缓存（参考 PI-Desktop）：已完成块复用节点，只重解析增长的尾块。
  const markdownBlockCache = new Map();

  function splitMarkdownBlocks(text) {
    const source = String(text || '').replace(/\r\n?/g, '\n');
    if (!source) return { complete: [], tail: '' };
    const lines = source.split('\n');
    const complete = [];
    let current = [];
    let fence = false;
    const push = () => {
      if (current.length) {
        complete.push(current.join('\n'));
        current = [];
      }
    };
    for (const line of lines) {
      if (/^\s*```/.test(line)) {
        fence = !fence;
        current.push(line);
        continue;
      }
      if (!fence && !line.trim()) {
        push();
        continue;
      }
      current.push(line);
    }
    const tail = current.length ? current.join('\n') : '';
    if (tail) return { complete, tail };
    return { complete, tail: '' };
  }

  function appendStreamingMarkdown(container, text, cacheKey) {
    if (!cacheKey) {
      appendMarkdown(container, text);
      return;
    }
    const { complete, tail } = splitMarkdownBlocks(text);
    let entry = markdownBlockCache.get(cacheKey);
    if (!entry || !String(text).startsWith(entry.source || '')) {
      entry = { source: '', complete: [] };
    }
    entry.source = String(text);
    const nextComplete = [];
    for (let i = 0; i < complete.length; i++) {
      const src = complete[i];
      const prev = entry.complete[i];
      if (prev && prev.src === src) {
        nextComplete.push(prev);
        continue;
      }
      const temp = document.createElement('div');
      appendMarkdown(temp, src);
      nextComplete.push({ src, nodes: Array.from(temp.childNodes) });
    }
    entry.complete = nextComplete;
    markdownBlockCache.set(cacheKey, entry);
    for (const block of nextComplete) {
      for (const node of block.nodes) container.appendChild(node);
    }
    if (tail) appendMarkdown(container, tail);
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

  // 轻量代码高亮：按行缓存 token，避免每帧重复解析；不支持的语言保持纯文本。
  const CODE_LANG_ALIASES = {
    js: 'js', javascript: 'js', jsx: 'js', ts: 'js', typescript: 'js', tsx: 'js', mjs: 'js', cjs: 'js',
    json: 'json', jsonc: 'json',
    sh: 'sh', bash: 'sh', shell: 'sh', zsh: 'sh',
    py: 'py', python: 'py',
    go: 'go', golang: 'go',
    rs: 'rs', rust: 'rs',
  };
  const CODE_KEYWORDS = {
    js: ['const', 'let', 'var', 'function', 'return', 'if', 'else', 'for', 'while', 'do', 'class', 'new', 'import', 'export', 'from', 'default', 'async', 'await', 'try', 'catch', 'finally', 'throw', 'switch', 'case', 'break', 'continue', 'typeof', 'instanceof', 'in', 'of', 'this', 'null', 'undefined', 'true', 'false', 'extends', 'super', 'yield', 'static', 'get', 'set', 'delete', 'void', 'with', 'interface', 'type', 'enum', 'implements', 'readonly', 'public', 'private', 'protected', 'as', 'namespace', 'declare'],
    py: ['def', 'class', 'return', 'if', 'elif', 'else', 'for', 'while', 'in', 'not', 'and', 'or', 'is', 'None', 'True', 'False', 'import', 'from', 'as', 'with', 'try', 'except', 'finally', 'raise', 'pass', 'break', 'continue', 'lambda', 'yield', 'global', 'nonlocal', 'assert', 'del', 'async', 'await', 'self', 'print'],
    sh: ['if', 'then', 'else', 'elif', 'fi', 'for', 'in', 'do', 'done', 'case', 'esac', 'function', 'while', 'until', 'select', 'time', 'return', 'exit', 'export', 'local', 'readonly', 'declare', 'typeset', 'unset', 'shift', 'source', 'alias', 'eval', 'exec', 'set', 'trap', 'break', 'continue', 'true', 'false'],
    go: ['package', 'import', 'func', 'return', 'if', 'else', 'for', 'range', 'switch', 'case', 'default', 'break', 'continue', 'type', 'struct', 'interface', 'map', 'chan', 'go', 'defer', 'var', 'const', 'nil', 'true', 'false', 'fallthrough', 'goto', 'select'],
    rs: ['fn', 'let', 'mut', 'const', 'static', 'struct', 'enum', 'impl', 'trait', 'pub', 'use', 'mod', 'match', 'if', 'else', 'loop', 'while', 'for', 'in', 'return', 'break', 'continue', 'move', 'ref', 'as', 'where', 'unsafe', 'async', 'await', 'self', 'Self', 'super', 'crate', 'type', 'dyn', 'true', 'false', 'Some', 'None', 'Ok', 'Err'],
  };
  const tokenLineCache = new Map();
  function codeLangKey(raw) {
    const k = String(raw || '').trim().toLowerCase().split(/\s+/)[0] || '';
    return CODE_LANG_ALIASES[k] || '';
  }
  function tokenizeCodeLine(lang, line) {
    const out = [];
    const pushPlain = (text) => { if (text) out.push({ text, cls: '' }); };
    let regex, classify;
    if (lang === 'json') {
      regex = /(\/\/.*$)|("(?:\\.|[^"\\])*")(?=\s*:)|("(?:\\.|[^"\\])*")|(\b(?:true|false|null)\b)|(-?\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b)/g;
      classify = (m) => (m[1] ? 'tok-com' : m[2] ? 'tok-prop' : m[3] ? 'tok-str' : m[4] ? 'tok-kw' : 'tok-num');
    } else if (lang === 'sh') {
      regex = /(#[^\n]*)|("(?:\\.|[^"\\])*"|'[^']*')|(\$\{[^}]*\}|\$[A-Za-z_]\w*|\$[0-9@#?*!$-])|(\b[A-Za-z_][\w-]*\b)(?=\s*\()|(\b(?:if|then|else|elif|fi|for|in|do|done|case|esac|function|while|until|select|time|return|exit|export|local|readonly|declare|typeset|unset|shift|source|alias|eval|exec|set|trap|break|continue|true|false)\b)|(\b\d+(?:\.\d+)?\b)|(\|[|&]?|&&|\|\||[<>]=?|<<|>>)/g;
      classify = (m) => (m[1] ? 'tok-com' : m[2] ? 'tok-str' : m[3] ? 'tok-var' : m[4] ? 'tok-fn' : m[5] ? 'tok-kw' : m[6] ? 'tok-num' : 'tok-op');
    } else if (lang === 'py') {
      regex = /(#[^\n]*)|("""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|(\b[A-Za-z_]\w*\b)(?=\s*\()|(@[A-Za-z_]\w*)|(\b\d+(?:\.\d+)?\b)|(\b[A-Za-z_]\w*\b)/g;
      const kw = new Set(CODE_KEYWORDS.py);
      classify = (m) => (m[1] ? 'tok-com' : m[2] ? 'tok-str' : m[3] ? 'tok-fn' : m[4] ? 'tok-prop' : m[5] ? 'tok-num' : kw.has(m[6]) ? 'tok-kw' : '');
    } else {
      const kw = new Set(CODE_KEYWORDS[lang] || CODE_KEYWORDS.js);
      regex = /(\/\/.*$|\/\*.*?\*\/)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|(\b\d[\w.]*\b)|(\b[A-Za-z_$][\w$]*\b)(?=\s*\()|([A-Za-z_$][\w$]*)(?=\s*:)|(\b[A-Za-z_$][\w$]*\b)/g;
      classify = (m) => (m[1] ? 'tok-com' : m[2] ? 'tok-str' : m[3] ? 'tok-num' : m[4] ? 'tok-fn' : m[5] ? 'tok-prop' : kw.has(m[6]) ? 'tok-kw' : '');
    }
    let last = 0;
    let m;
    regex.lastIndex = 0;
    while ((m = regex.exec(line))) {
      if (m.index > last) pushPlain(line.slice(last, m.index));
      const cls = classify(m);
      if (cls) out.push({ text: m[0], cls });
      else pushPlain(m[0]);
      last = m.index + m[0].length;
      if (m[0].length === 0) regex.lastIndex += 1;
    }
    if (last < line.length) pushPlain(line.slice(last));
    return out;
  }
  function codeTokens(lang, line) {
    const key = lang + '\u0000' + line;
    const cached = tokenLineCache.get(key);
    if (cached) return cached;
    const tokens = tokenizeCodeLine(lang, line);
    if (tokenLineCache.size > 4000) tokenLineCache.delete(tokenLineCache.keys().next().value);
    tokenLineCache.set(key, tokens);
    return tokens;
  }
  function renderCodeWithHighlight(codeEl, codeText, rawLang) {
    const lang = codeLangKey(rawLang);
    if (!lang) {
      codeEl.textContent = codeText;
      return;
    }
    const lines = String(codeText || '').split('\n');
    const frag = document.createDocumentFragment();
    for (let li = 0; li < lines.length; li++) {
      if (li > 0) frag.appendChild(document.createTextNode('\n'));
      const tokens = codeTokens(lang, lines[li]);
      for (const token of tokens) {
        if (token.cls) frag.appendChild(el('span', token.cls, token.text));
        else frag.appendChild(document.createTextNode(token.text));
      }
    }
    codeEl.appendChild(frag);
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
        const codeText = codeLines.join('\n');
        const wrap = el('div', 'code-wrap');
        const langTag = (fence[1] || '').trim().split(/\s+/)[0];
        if (langTag) wrap.appendChild(el('span', 'code-lang', langTag));
        const pre = el('pre', 'code-block');
        const codeEl = el('code');
        renderCodeWithHighlight(codeEl, codeText, langTag);
        pre.appendChild(codeEl);
        wrap.appendChild(pre);
        container.appendChild(wrap);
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

  const inputEl = document.getElementById('input');
  const inputWrap = document.getElementById('input-wrap');
  const sendStopBtn = document.getElementById('send-stop-btn');
  const messagesEl = document.getElementById('messages');
  const composerErrorEl = document.getElementById('composer-error');
  const workspaceBtn = document.getElementById('workspace-btn');
  const workspacePopover = document.getElementById('workspace-popover');
  const wsName = document.getElementById('ws-name');
  const modelBtn = document.getElementById('model-btn');
  const modelNameEl = document.getElementById('model-name');
  const thinkingBtn = document.getElementById('thinking-btn');
  const thinkingNameEl = document.getElementById('thinking-name');
  const metaPopover = document.getElementById('meta-popover');
  const metaOptionsEl = document.getElementById('meta-options');
  const pinBtn = document.getElementById('pin-btn');
  const todoBtn = document.getElementById('todo-btn');
  const todoCountEl = document.getElementById('todo-count');
  const todoPopover = document.getElementById('todo-popover');
  const todoListEl = document.getElementById('todo-list');
  const todoProgressEl = document.getElementById('todo-progress');
  const todoProgressFill = document.getElementById('todo-progress-fill');
  const minimapEl = document.getElementById('minimap');
  const minimapPopover = document.getElementById('minimap-popover');
  const newMsgBtn = document.getElementById('new-msg-btn');
  const suggestEl = document.getElementById('suggest');
  const startViewEl = document.getElementById('start-view');
  const startTitleEl = document.getElementById('start-title');
  const startInputEl = document.getElementById('start-input');
  const startModelBtn = document.getElementById('start-model-btn');
  const startThinkingBtn = document.getElementById('start-thinking-btn');
  const startModelNameEl = document.getElementById('start-model-name');
  const startThinkingNameEl = document.getElementById('start-thinking-name');
  const startErrorEl = document.getElementById('start-error');
  const startWorkspaceBtn = document.getElementById('start-workspace-btn');
  const startWsNameEl = document.getElementById('start-ws-name');

  let state = null;
  let chat = null;
  let renderedSpacesKey = '';
  let lastChatRenderKey = '';
  let pendingScroll = false;
  let scrollOnChatLoad = false;
  let followBottom = true;
  let pendingBySpace = new Map();
  const qDrafts = new Map();
  let answerSeq = 0;
  const inputHistoryBySpace = new Map();
  let historyIndex = -1;
  let historyDraft = '';
  let historyNavigating = false;
  let pendingAnswer = null;
  let sending = false;
  let pendingSend = null;
  let sendSeq = 0;
  let popoverOpen = false;
  let metaOpen = null;
  let lastMetaOptionsKey = '';
  let todoOpen = false;
  const groupToggles = new Map();
  const itemToggles = new Map();
  let pointerDown = false;
  let pendingChatRender = false;
  let renderedSpaceId = null;
  let seenEntryKeys = new Set();
  let seenPartKeys = new Set();
  let enterAnimate = false;
  let renderedItems = [];
  let suppressEnterOnce = false;
  let suppressNewMsgOnce = false;
  const START_PLACEHOLDER = '输入任务，回车启动 pi…';
  let startSel = null;
  let startSelSpaceId = null;
  let startSelDirty = false;
  let starting = false;
  let drafts = {};
  let liveStream = null;
  const toolImages = new Map(); // 工具结果里的图片，按工具调用编号取（展开时才向 Swift 要）
  const pendingToolImages = new Map();
  let commandSeq = 0; // 切换模型/思考强度的序号，用来把结果对回发起的那一次
  let pendingCommand = null;
  let liveGhost = null; // 实时流刚结束时的最后内容，等会话文件里的正式消息到了再换下
  let liveGhostUntil = 0;
  let ackedDone = {};
  let collapsedMachines = new Set();
  let liveSeq = 0;
  let chatSeq = 0;
  let pendingLivePayload = null;
  let pendingLiveFrame = 0;
  const liveSmooth = { source: '', revealed: 0, raf: 0, last: 0, frac: 0 };
  const prefersReducedMotion = () => Boolean(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  let lastPasteTarget = null;
  let pendingStartText = '';
  let olderMessages = [];
  let olderSpaceId = null;
  let moreEarlier = null;
  let earlierLoading = false;
  const chatCache = new Map();
  const CHAT_CACHE_MAX = 8;
  const scrollBySpace = new Map();
  const SCROLL_CACHE_MAX = 30;
  let pendingScrollTop = null;
  function touchChatCache(spaceId, entry) {
    chatCache.delete(spaceId);
    chatCache.set(spaceId, entry);
    while (chatCache.size > CHAT_CACHE_MAX) chatCache.delete(chatCache.keys().next().value);
  }
  function rememberScroll(spaceId) {
    if (!spaceId || !messagesEl) return;
    scrollBySpace.delete(spaceId);
    scrollBySpace.set(spaceId, { top: messagesEl.scrollTop, follow: followBottom, at: Date.now() });
    while (scrollBySpace.size > SCROLL_CACHE_MAX) scrollBySpace.delete(scrollBySpace.keys().next().value);
  }

  // hc send 会给经 API 送进终端的消息包一层 <hc from="主机/ppid:123">…</hc>，气泡显示时剥掉。
  function stripHcTag(text) {
    const wrapped = /^\s*<hc\b[^>]*>([\s\S]*)<\/hc>\s*$/.exec(text);
    return wrapped ? wrapped[1] : text;
  }

  function formatTokens(count) {
    const n = Number(count) || 0;
    if (n >= 1000000) return `${(n / 1000000).toFixed(1)}M`;
    if (n >= 1000) return `${(n / 1000).toFixed(1)}K`;
    return String(Math.round(n));
  }

  function messageSelectionActive() {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !messagesEl) return false;
    // 只有真正选中了消息里的文字才算；选中输入框/按钮/弹出层里的文字不阻塞消息重绘。
    const anchor = sel.anchorNode;
    const focus = sel.focusNode;
    return Boolean(anchor && focus && messagesEl.contains(anchor) && messagesEl.contains(focus));
  }

  const selectedSpace = () => {
    if (!state) return null;
    return state.spaces.find((space) => space.id === state.selectedSpaceId) || null;
  };

  let workspaceAnchor = workspaceBtn;

  function openPopover(anchor) {
    if (popoverOpen) return;
    closeTodoPopover();
    closeMetaPopover();
    workspaceAnchor = anchor || workspaceBtn;
    popoverOpen = true;
    workspacePopover.hidden = false;
    positionPopoverAbove(workspacePopover, workspaceAnchor, 202);
    workspaceBtn.setAttribute('aria-expanded', 'true');
    if (startWorkspaceBtn) startWorkspaceBtn.setAttribute('aria-expanded', 'true');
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
    if (startWorkspaceBtn) startWorkspaceBtn.setAttribute('aria-expanded', 'false');
  }

  const THINKING_LABEL = { off: '关闭', minimal: '最低', low: '低', medium: '中', high: '高', xhigh: '超高', max: '最高' };
  const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

  function currentChatObj() {
    const space = selectedSpace();
    return space && chat && chat.spaceId === space.id ? chat : null;
  }

  function closeMetaPopover() {
    if (!metaOpen) return;
    metaOpen = null;
    lastMetaOptionsKey = '';
    metaPopover.hidden = true;
    metaPopover.classList.remove('start');
    modelBtn.setAttribute('aria-expanded', 'false');
    thinkingBtn.setAttribute('aria-expanded', 'false');
    if (startModelBtn) startModelBtn.setAttribute('aria-expanded', 'false');
    if (startThinkingBtn) startThinkingBtn.setAttribute('aria-expanded', 'false');
  }

  function matchedModel(c) {
    const models = (c && c.models) || [];
    if (!c || !c.model) return null;
    return models.find((m) => m.id === c.model && (!c.modelProvider || m.provider === c.modelProvider))
      || models.find((m) => m.id === c.model)
      || null;
  }

  function isStartMode() {
    const space = selectedSpace();
    return Boolean(space && !space.terminal);
  }

  // 弹出菜单统一贴着触发按钮：同宽、正上方、以按钮中心为缩放原点。
  function positionPopoverAbove(popover, trigger, minWidth = 40) {
    if (!popover || !trigger) return;
    const r = trigger.getBoundingClientRect();
    const gap = 6;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const width = Math.max(minWidth, Math.round(r.width));
    let left = Math.round(r.left);
    if (left + width > vw - 4) left = Math.max(4, vw - 4 - width);
    if (left < 4) left = 4;
    popover.style.left = left + 'px';
    popover.style.right = 'auto';
    popover.style.width = width + 'px';
    popover.style.bottom = Math.round(vh - r.top + gap) + 'px';
    popover.style.top = 'auto';
    popover.style.marginLeft = '0';
    popover.style.transformOrigin = `${Math.round(r.left + r.width / 2 - left)}px 100%`;
  }

  function renderMetaOptions() {
    const c = currentChatObj();
    const space = selectedSpace();
    if (!c || !metaOpen || !space) return;
    const startMode = isStartMode();
    const sel = startMode
      ? (startSel || { model: c.model || '', provider: c.modelProvider || '', thinking: c.thinking || '' })
      : { model: c.model || '', provider: c.modelProvider || '', thinking: c.thinking || '' };
    const models = c.models || [];
    const optionKey = JSON.stringify([
      metaOpen, startMode, sel.model, sel.provider, sel.thinking,
      models.map((m) => `${m.provider}/${m.id}`).join(','),
    ]);
    if (optionKey === lastMetaOptionsKey) return;
    lastMetaOptionsKey = optionKey;
    metaOptionsEl.textContent = '';
    if (metaOpen === 'model') {
      if (!models.length) {
        metaOptionsEl.appendChild(el('div', 'meta-empty', '读不到模型列表'));
        return;
      }
      for (const m of models) {
        const current = m.id === sel.model && (!sel.provider || m.provider === sel.provider);
        const row = el('button', 'meta-option' + (current ? ' selected' : ''));
        row.type = 'button';
        row.appendChild(el('span', 'meta-option-name', m.name || m.id));
        if (current) row.appendChild(el('span', 'meta-option-mark', '✓'));
        row.addEventListener('click', () => {
          closeMetaPopover();
          if (current) return;
          if (startMode) {
            startSel = { model: m.id, provider: m.provider, thinking: sel.thinking || '' };
            if (m.levels && m.levels.length && !m.levels.includes(startSel.thinking)) {
              startSel.thinking = m.levels.includes('high') ? 'high' : m.levels[0];
            }
            startSelDirty = true;
            renderMeta();
          } else {
            // 先在界面上立即显示所选模型，再通知终端；会话文件刷新回来后以真实值为准。
            const prev = chat && chat.spaceId === space.id ? { model: chat.model, provider: chat.modelProvider, thinking: chat.thinking } : null;
            if (prev) {
              chat.model = m.id;
              chat.modelProvider = m.provider;
              lastMetaOptionsKey = '';
              renderMeta();
            }
            const commandId = ++commandSeq;
            pendingCommand = { id: commandId, prev };
            post({ type: 'setModel', terminal: space.terminal, provider: m.provider, id: m.id, commandId });
          }
        });
        metaOptionsEl.appendChild(row);
      }
      return;
    }
    const matched = models.find((m) => m.id === sel.model && (!sel.provider || m.provider === sel.provider))
      || models.find((m) => m.id === sel.model);
    const levels = matched && matched.levels && matched.levels.length ? matched.levels : THINKING_LEVELS;
    for (const level of levels) {
      const current = sel.thinking === level;
      const row = el('button', 'meta-option' + (current ? ' selected' : ''));
      row.type = 'button';
      row.appendChild(el('span', 'meta-option-name', THINKING_LABEL[level] || level));
      if (current) row.appendChild(el('span', 'meta-option-mark', '✓'));
      row.addEventListener('click', () => {
        closeMetaPopover();
        if (current) return;
        if (startMode) {
          startSel = Object.assign({}, sel, { thinking: level });
          startSelDirty = true;
          renderMeta();
        } else {
          // 先在界面上立即显示所选强度，再通知终端；会话文件刷新回来后以真实值为准。
          const prev = chat && chat.spaceId === space.id ? { model: chat.model, provider: chat.modelProvider, thinking: chat.thinking } : null;
          if (prev) {
            chat.thinking = level;
            lastMetaOptionsKey = '';
            renderMeta();
          }
          const commandId = ++commandSeq;
          pendingCommand = { id: commandId, prev };
          post({ type: 'setThinking', terminal: space.terminal, level, id: commandId });
        }
      });
      metaOptionsEl.appendChild(row);
    }
  }

  function renderStart() {
    const space = selectedSpace();
    const startMode = Boolean(space && !space.terminal);
    document.body.classList.toggle('start-mode', startMode);
    if (startViewEl) startViewEl.hidden = !startMode;
    if (!startMode) {
      if (starting) {
        starting = false;
        pendingStartText = '';
        if (startInputEl) {
          startInputEl.disabled = false;
          startInputEl.placeholder = START_PLACEHOLDER;
        }
      }
      return;
    }
    const c = currentChatObj();
    const spaceId = space && space.id;
    if (startSelSpaceId !== spaceId) {
      startSelSpaceId = spaceId;
      startSel = c && c.model ? { model: c.model, provider: c.modelProvider || '', thinking: c.thinking || '' } : null;
      startSelDirty = false;
      starting = false;
      if (startInputEl) {
        startInputEl.disabled = false;
        startInputEl.value = drafts[spaceId] || '';
        startInputEl.placeholder = START_PLACEHOLDER;
        startInputEl.style.height = '40px';
      }
      if (startErrorEl) startErrorEl.hidden = true;
      if (startInputEl) setTimeout(() => { if (isStartMode() && !startInputEl.disabled) startInputEl.focus(); }, 30);
      if (startInputEl) autoGrowStart();
    } else if (!startSel && c && c.model && !startSelDirty) {
      startSel = { model: c.model, provider: c.modelProvider || '', thinking: c.thinking || '' };
    }
    if (startTitleEl) {
      startTitleEl.textContent = '';
      startTitleEl.appendChild(el('div', 'start-title-kicker', '工作区'));
      startTitleEl.appendChild(el('div', 'start-title-name', space.name || '未命名'));
    }
    if (startWsNameEl) startWsNameEl.textContent = `工作区 · ${space.name || '未命名'}`;
  }

  function renderMeta() {
    renderStart();
    const c = currentChatObj();
    const models = (c && c.models) || [];
    const startMode = isStartMode();
    const sel = startMode && startSel
      ? startSel
      : { model: (c && c.model) || '', provider: (c && c.modelProvider) || '', thinking: (c && c.thinking) || '' };
    const matched = models.find((m) => m.id === sel.model && (!sel.provider || m.provider === sel.provider))
      || models.find((m) => m.id === sel.model)
      || null;
    const modelLabel = (matched && matched.name) || sel.model || '模型';
    const thinkingLabel = sel.thinking ? '思考 ' + (THINKING_LABEL[sel.thinking] || sel.thinking) : '思考';
    modelNameEl.textContent = modelLabel;
    thinkingNameEl.textContent = thinkingLabel;
    if (startModelNameEl) startModelNameEl.textContent = modelLabel;
    if (startThinkingNameEl) startThinkingNameEl.textContent = thinkingLabel;
    const ready = Boolean(c && models.length);
    modelBtn.disabled = !ready;
    thinkingBtn.disabled = !ready;
    if (startModelBtn) startModelBtn.disabled = !ready;
    if (startThinkingBtn) startThinkingBtn.disabled = !ready;
    renderHeader();
    if (metaOpen) renderMetaOptions();
  }

  let metaAnchor = null;

  function openMetaPopover(kind, trigger) {
    if (metaOpen === kind) {
      closeMetaPopover();
      return;
    }
    closePopover();
    closeTodoPopover();
    metaOpen = kind;
    lastMetaOptionsKey = '';
    metaAnchor = trigger || (kind === 'model' ? modelBtn : thinkingBtn);
    metaPopover.hidden = false;
    positionPopoverAbove(metaPopover, metaAnchor, 200);
    metaPopover.classList.toggle('start', isStartMode());
    modelBtn.setAttribute('aria-expanded', kind === 'model' ? 'true' : 'false');
    thinkingBtn.setAttribute('aria-expanded', kind === 'thinking' ? 'true' : 'false');
    if (startModelBtn) startModelBtn.setAttribute('aria-expanded', kind === 'model' ? 'true' : 'false');
    if (startThinkingBtn) startThinkingBtn.setAttribute('aria-expanded', kind === 'thinking' ? 'true' : 'false');
    renderMetaOptions();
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
    updateSendStopButton(space, ready);
  }

  function isTaskWorking() {
    const space = selectedSpace();
    return Boolean(space && space.terminal && space.status === 'working');
  }

  function updateSendStopButton(space = selectedSpace(), ready = null) {
    if (!sendStopBtn) return;
    sendStopBtn.classList.remove('stop');
    sendStopBtn.title = '发送（回车）';
    sendStopBtn.setAttribute('aria-label', '发送');
    const canSend = (ready !== null ? ready : Boolean(space && space.terminal && !currentQuestionnaires().length))
      && !sending && Boolean(inputEl && inputEl.value.trim());
    sendStopBtn.disabled = !canSend;
  }

  function stopTask() {
    const space = selectedSpace();
    if (!space || !space.terminal || !isTaskWorking()) return;
    post({ type: 'stop', terminal: space.terminal });
  }

  let draftTimer = 0;
  let draftPending = null;

  function flushDraft() {
    if (draftTimer) {
      clearTimeout(draftTimer);
      draftTimer = 0;
    }
    if (!draftPending) return;
    post({ type: 'saveDraft', spaceId: draftPending.spaceId, text: draftPending.text });
    draftPending = null;
  }

  function saveCurrentDraft() {
    const space = selectedSpace();
    if (!space) return;
    const el = space.terminal ? inputEl : startInputEl;
    if (!el) return;
    const text = el.value;
    if (text) drafts[space.id] = text;
    else delete drafts[space.id];
    draftPending = { spaceId: space.id, text };
    if (draftTimer) clearTimeout(draftTimer);
    draftTimer = setTimeout(flushDraft, 220);
  }

  function applyDraftForSpace() {
    const space = selectedSpace();
    if (!space) return;
    const text = drafts[space.id] || '';
    if (space.terminal) {
      if (inputEl && inputEl.value !== text) {
        inputEl.value = text;
        inputEl.style.height = '32px';
        autoGrow();
      }
    } else if (startInputEl && startInputEl.value !== text) {
      startInputEl.value = text;
      autoGrowStart();
    }
    updateComposer();
  }

  function insertAtCursor(el, text) {
    const startPos = el.selectionStart == null ? el.value.length : el.selectionStart;
    const endPos = el.selectionEnd == null ? el.value.length : el.selectionEnd;
    const before = el.value.slice(0, startPos);
    const after = el.value.slice(endPos);
    const lead = before && !/\s$/.test(before) ? ' ' : '';
    const tail = after && !/^\s/.test(after) ? ' ' : '';
    const inserted = lead + text + tail;
    el.value = before + inserted + after;
    const pos = (before + inserted).length;
    if (el.setSelectionRange) el.setSelectionRange(pos, pos);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }

  function onPasteImage(path) {
    if (!path) return;
    let el = lastPasteTarget;
    if (el !== inputEl && el !== startInputEl) {
      el = document.activeElement === startInputEl ? startInputEl : inputEl;
    }
    lastPasteTarget = null;
    if (!el) return;
    insertAtCursor(el, path);
    if (el.focus) el.focus();
  }

  function handleImagePaste(event) {
    const items = event.clipboardData && event.clipboardData.items;
    if (!items) return;
    let hasImage = false;
    for (const item of items) {
      if (item.kind === 'file' && item.type && item.type.startsWith('image/')) {
        hasImage = true;
        break;
      }
    }
    if (!hasImage) return;
    event.preventDefault();
    lastPasteTarget = event.target;
    post({ type: 'pasteImage' });
  }

  const SLASH_COMMANDS = [
    { name: 'model', desc: '切换模型', hint: '<provider/model>' },
    { name: 'thinking', desc: '设置思考强度', hint: '<level>' },
    { name: 'settings', desc: '打开设置' },
    { name: 'scoped-models', desc: '启用/禁用 Ctrl+P 循环的模型' },
    { name: 'compact', desc: '压缩上下文' },
    { name: 'new', desc: '开始新会话' },
    { name: 'resume', desc: '恢复其他会话' },
    { name: 'session', desc: '会话信息与统计' },
    { name: 'name', desc: '设置会话显示名' },
    { name: 'tree', desc: '在会话树中导航' },
    { name: 'fork', desc: '从之前的消息分叉' },
    { name: 'clone', desc: '复制当前会话' },
    { name: 'copy', desc: '复制最后一条回复' },
    { name: 'export', desc: '导出会话' },
    { name: 'import', desc: '导入 JSONL 会话' },
    { name: 'share', desc: '分享会话' },
    { name: 'login', desc: '配置模型凭证', hint: '<provider>' },
    { name: 'logout', desc: '移除凭证', hint: '<provider>' },
    { name: 'trust', desc: '保存项目信任决定' },
    { name: 'reload', desc: '重载扩展、技能与主题' },
    { name: 'changelog', desc: '查看更新日志' },
    { name: 'hotkeys', desc: '查看快捷键' },
    { name: 'bug', desc: '反馈问题', hint: '<description>' },
    { name: 'quit', desc: '退出 pi' },
  ];
  let suggest = null;
  const fileCache = {};
  let filePending = null;

  function closeSuggest() {
    if (suggestEl) suggestEl.hidden = true;
    suggest = null;
  }

  function renderSuggest() {
    if (!suggestEl || !suggest) return;
    suggestEl.textContent = '';
    suggest.items.forEach((item, index) => {
      const row = el('button', 'suggest-row' + (index === suggest.index ? ' selected' : ''));
      row.type = 'button';
      row.appendChild(el('span', 'suggest-name', item.label));
      if (item.desc) row.appendChild(el('span', 'suggest-desc', item.desc));
      row.addEventListener('mousedown', (event) => event.preventDefault());
      row.addEventListener('mousemove', () => {
        if (!suggest || suggest.index === index) return;
        suggest.index = index;
        renderSuggest();
      });
      row.addEventListener('click', () => {
        if (!suggest) return;
        suggest.index = index;
        applySuggest();
      });
      suggestEl.appendChild(row);
    });
    const selected = suggestEl.children[suggest.index];
    if (selected && selected.scrollIntoView) selected.scrollIntoView({ block: 'nearest' });
  }

  function showSuggest(kind, items, start, el) {
    suggest = { kind, items, index: 0, start, el };
    if (!suggestEl) return;
    suggestEl.hidden = false;
    positionPopoverAbove(suggestEl, el);
    renderSuggest();
  }

  function matchFiles(files, query) {
    const q = (query || '').toLowerCase();
    if (!q) return files.slice(0, 20);
    const starts = [];
    const contains = [];
    for (const file of files) {
      const lower = file.toLowerCase();
      const base = lower.split('/').pop() || lower;
      if (lower.startsWith(q) || base.startsWith(q)) starts.push(file);
      else if (lower.includes(q)) contains.push(file);
      if (starts.length + contains.length > 80) break;
    }
    return starts.concat(contains).slice(0, 20);
  }

  function updateSuggest(el) {
    if (!el || el.disabled) { closeSuggest(); return; }
    const pos = el.selectionStart == null ? el.value.length : el.selectionStart;
    if (el.selectionEnd !== pos) { closeSuggest(); return; }
    const value = el.value;
    if (el === inputEl) {
      const m = /^\/([A-Za-z0-9_-]*)$/.exec(value);
      if (m) {
        const q = m[1].toLowerCase();
        const items = SLASH_COMMANDS
          .filter((c) => c.name.startsWith(q))
          .slice(0, 12)
          .map((c) => ({ value: '/' + c.name + ' ', label: '/' + c.name, desc: c.desc + (c.hint ? ' ' + c.hint : '') }));
        if (items.length) { showSuggest('slash', items, 0, el); return; }
        closeSuggest();
        return;
      }
    }
    const before = value.slice(0, pos);
    const at = before.lastIndexOf('@');
    if (at >= 0 && (at === 0 || /\s/.test(before[at - 1]))) {
      const query = before.slice(at + 1);
      if (!/\s/.test(query)) {
        const space = selectedSpace();
        if (space) {
          const files = fileCache[space.id];
          if (files) {
            const items = matchFiles(files, query).map((f) => ({ value: '@' + f + ' ', label: f, desc: '' }));
            if (items.length) { showSuggest('file', items, at, el); return; }
          } else if (filePending !== space.id) {
            filePending = space.id;
            post({ type: 'completeFiles', spaceId: space.id });
          }
        }
      }
    }
    closeSuggest();
  }

  function handleSuggestKey(event, el) {
    if (!suggest || suggest.el !== el) return false;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      suggest.index = (suggest.index + 1) % suggest.items.length;
      renderSuggest();
      return true;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      suggest.index = (suggest.index - 1 + suggest.items.length) % suggest.items.length;
      renderSuggest();
      return true;
    }
    if (event.key === 'Tab' || (event.key === 'Enter' && !event.isComposing && event.keyCode !== 229)) {
      event.preventDefault();
      applySuggest();
      return true;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeSuggest();
      return true;
    }
    return false;
  }

  function applySuggest() {
    if (!suggest) return;
    const { el, items, index, start } = suggest;
    const item = items[index];
    if (!item) { closeSuggest(); return; }
    const pos = el.selectionStart == null ? el.value.length : el.selectionStart;
    const before = el.value.slice(0, start);
    const after = el.value.slice(pos);
    el.value = before + item.value + after;
    const caret = before.length + item.value.length;
    if (el.setSelectionRange) el.setSelectionRange(caret, caret);
    closeSuggest();
    if (el.focus) el.focus();
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }

  function autoGrowStart() {
    if (!startInputEl) return;
    startInputEl.style.height = '40px';
    const next = Math.min(Math.max(startInputEl.scrollHeight, 40), 160);
    startInputEl.style.height = next + 'px';
  }

  function submitStart() {
    if (starting || !startInputEl) return;
    const space = selectedSpace();
    if (!space || space.terminal) return;
    const text = startInputEl.value.trim();
    if (!text) return;
    const c = currentChatObj();
    const sel = startSel || {
      model: (c && c.model) || '',
      provider: (c && c.modelProvider) || '',
      thinking: (c && c.thinking) || '',
    };
    starting = true;
    pendingStartText = text;
    startInputEl.disabled = true;
    startInputEl.placeholder = '正在启动 pi…';
    if (startErrorEl) startErrorEl.hidden = true;
    post({ type: 'startAgent', text, model: sel.model || '', provider: sel.provider || '', thinking: sel.thinking || '' });
    startInputEl.value = '';
    autoGrowStart();
    saveCurrentDraft();
    setTimeout(() => {
      if (starting && isStartMode()) {
        starting = false;
        if (startInputEl) {
          startInputEl.disabled = false;
          startInputEl.placeholder = START_PLACEHOLDER;
          if (!startInputEl.value && pendingStartText) {
            startInputEl.value = pendingStartText;
            autoGrowStart();
            saveCurrentDraft();
          }
        }
        if (startErrorEl) {
          startErrorEl.textContent = '启动超时，请查看 Herdr 终端';
          startErrorEl.hidden = false;
        }
      }
    }, 8000);
  }

  function onStartResult(result) {
    if (!result || !isStartMode()) return;
    if (!result.ok) {
      starting = false;
      if (startInputEl) {
        startInputEl.disabled = false;
        startInputEl.placeholder = START_PLACEHOLDER;
        if (!startInputEl.value && pendingStartText) {
          startInputEl.value = pendingStartText;
          autoGrowStart();
          saveCurrentDraft();
        }
        startInputEl.focus();
      }
      if (startErrorEl) {
        startErrorEl.textContent = '启动失败：' + (result.error || '未知错误');
        startErrorEl.hidden = false;
      }
    }
  }

  function liveTextOf(msg) {
    if (!msg || !Array.isArray(msg.blocks)) return '';
    const block = msg.blocks.find((item) => item && item.type === 'text');
    return block ? String(block.text || '') : '';
  }

  function liveSig(msg) {
    if (!msg) return '';
    return (msg.blocks || []).map((block) => {
      if (!block) return '';
      if (block.type === 'text') {
        const t = String(block.text || '');
        return `t:${t.length}:${t.slice(-24)}`;
      }
      if (block.type === 'thinking') {
        const t = String(block.text || '');
        return `k:${t.length}:${t.slice(-24)}`;
      }
      if (block.type === 'tool' && block.tool) {
        return `o:${block.tool.id || ''}:${block.tool.state || ''}:${(block.tool.output || '').length}:${(block.tool.summary || '').slice(-24)}`;
      }
      return '';
    }).join('|');
  }

  function sliceSurrogate(text, length) {
    let end = Math.max(0, Math.min(length, text.length));
    if (end > 0 && end < text.length) {
      const code = text.charCodeAt(end - 1);
      if (code >= 0xd800 && code <= 0xdbff) end = Math.min(end + 1, text.length);
    }
    return text.slice(0, end);
  }

  function resetLiveSmooth() {
    if (liveSmooth.raf) cancelAnimationFrame(liveSmooth.raf);
    liveSmooth.source = '';
    liveSmooth.revealed = 0;
    liveSmooth.raf = 0;
    liveSmooth.last = 0;
    liveSmooth.frac = 0;
    if (typeof markdownBlockCache !== 'undefined') {
      for (const key of [...markdownBlockCache.keys()]) {
        if (String(key).startsWith('md:text:live-stream:')) markdownBlockCache.delete(key);
      }
    }
  }

  function liveSmoothTick(now) {
    liveSmooth.raf = 0;
    const source = liveSmooth.source;
    if (!liveStream || !source) return;
    if (liveSmooth.revealed >= source.length) {
      liveSmooth.last = 0;
      liveSmooth.frac = 0;
      return;
    }
    if (!liveSmooth.last) liveSmooth.last = now;
    const elapsed = now - liveSmooth.last;
    if (elapsed < 60) {
      liveSmooth.raf = requestAnimationFrame(liveSmoothTick);
      return;
    }
    liveSmooth.last = now;
    const backlog = source.length - liveSmooth.revealed;
    if (prefersReducedMotion()) {
      liveSmooth.revealed = source.length;
    } else {
      const speed = backlog > 30 ? backlog / 0.5 : 60;
      const dt = Math.min(elapsed, 100) / 1000;
      const advance = liveSmooth.frac + speed * dt;
      const whole = Math.floor(advance);
      liveSmooth.frac = advance - whole;
      if (whole <= 0) {
        liveSmooth.raf = requestAnimationFrame(liveSmoothTick);
        return;
      }
      liveSmooth.revealed = Math.min(source.length, liveSmooth.revealed + whole);
    }
    liveSeq += 1;
    renderChat();
    if (liveSmooth.revealed < source.length) {
      liveSmooth.raf = requestAnimationFrame(liveSmoothTick);
    } else {
      liveSmooth.last = 0;
      liveSmooth.frac = 0;
    }
  }

  function startLiveSmooth() {
    const source = liveSmooth.source;
    if (!source || liveSmooth.revealed >= source.length) return;
    if (prefersReducedMotion()) {
      liveSmooth.revealed = source.length;
      return;
    }
    if (!liveSmooth.raf) {
      liveSmooth.last = 0;
      liveSmooth.raf = requestAnimationFrame(liveSmoothTick);
    }
  }

  function visibleLiveStream() {
    if (!liveStream) return null;
    const source = liveTextOf(liveStream);
    if (!source) return liveStream;
    if (liveSmooth.source !== source) {
      // The live payload was replaced (e.g. Swift push raced the frame).
      const previous = liveSmooth.source;
      liveSmooth.source = source;
      if (previous && source.startsWith(previous)) {
        liveSmooth.revealed = Math.min(liveSmooth.revealed, source.length);
      } else {
        liveSmooth.revealed = previous ? 0 : source.length;
      }
    }
    startLiveSmooth();
    if (liveSmooth.revealed >= source.length) return liveStream;
    const shown = sliceSurrogate(source, liveSmooth.revealed);
    return {
      ...liveStream,
      blocks: liveStream.blocks.map((block) => (block && block.type === 'text' ? { ...block, text: shown } : block)),
    };
  }

  function applyLiveStream(next) {
    if (next) {
      liveGhost = null;
    } else if (liveStream) {
      liveGhost = liveStream;
      liveGhostUntil = Date.now() + 3000;
    }
    if (!next) {
      resetLiveSmooth();
    } else {
      const source = liveTextOf(next);
      if (!source) {
        resetLiveSmooth();
      } else {
        const previous = liveSmooth.source;
        if (!previous || source.startsWith(previous)) {
          liveSmooth.source = source;
          if (!previous) liveSmooth.revealed = source.length; // first chunk shows immediately; later chunks reveal smoothly
          else if (liveSmooth.revealed > source.length) liveSmooth.revealed = source.length;
        } else {
          // New response / retry: show its first chunk and animate the rest.
          liveSmooth.source = source;
          liveSmooth.revealed = source.length;
          if (liveSmooth.raf) { cancelAnimationFrame(liveSmooth.raf); liveSmooth.raf = 0; }
          liveSmooth.last = 0;
          liveSmooth.frac = 0;
        }
      }
    }
    liveStream = next;
    liveSeq += 1;
    if (next) startLiveSmooth();
    renderChat();
  }

  function applyState(next) {
    if (!next || typeof next !== 'object') return;
    const previousSelection = state ? state.selectedSpaceId : undefined;
    if (previousSelection && next.selectedSpaceId !== previousSelection) {
      rememberScroll(previousSelection);
    }
    state = next;

    const liveSpaces = new Set((state.spaces || []).map((space) => space.id));
    for (const spaceId of [...pendingBySpace.keys()]) {
      if (!liveSpaces.has(spaceId)) pendingBySpace.delete(spaceId);
    }
    for (const spaceId of [...chatCache.keys()]) {
      if (!liveSpaces.has(spaceId)) chatCache.delete(spaceId);
    }
    for (const spaceId of [...scrollBySpace.keys()]) {
      if (!liveSpaces.has(spaceId)) scrollBySpace.delete(spaceId);
    }
    for (const [id, draft] of [...qDrafts]) {
      if (draft.spaceId && !liveSpaces.has(draft.spaceId)) qDrafts.delete(id);
    }
    if (previousSelection !== state.selectedSpaceId) {
      // 切换工作区：先复用内存里该工作区上次的聊天快照，Swift 后台刷新回来再替换。
      const cached = state.selectedSpaceId ? chatCache.get(state.selectedSpaceId) : null;
      if (cached) touchChatCache(state.selectedSpaceId, cached);
      chat = cached ? cached.chat : null;
      olderMessages = cached ? cached.olderMessages.slice() : [];
      moreEarlier = cached ? cached.moreEarlier : null;
      olderSpaceId = cached ? cached.chat.spaceId : null;
      earlierLoading = false;
      seenEntryKeys = new Set();
      seenPartKeys = new Set();
      historyIndex = -1;
      historyDraft = '';
      resetLiveSmooth();
      liveStream = null;
      liveGhost = null;
      liveSeq += 1;
      closeSuggest();
      lastChatRenderKey = '';
      const savedScroll = scrollBySpace.get(state.selectedSpaceId);
      const useSaved = Boolean(cached && savedScroll && !savedScroll.follow);
      followBottom = useSaved ? false : true;
      pendingScrollTop = useSaved ? savedScroll.top : null;
      pendingScroll = !useSaved;
      scrollOnChatLoad = !cached;
    }
    document.getElementById('conn-error').textContent = state.error || '';
    renderSpaces();
    renderHeader();
    if (previousSelection !== state.selectedSpaceId) {
      renderChat();
      applyDraftForSpace();
    }
    updateComposer();
  }

  function applyChat(next) {
    if (!next || typeof next !== 'object') return;
    if (!state || next.spaceId !== state.selectedSpaceId) return;
    // 正式消息到了，留着的最后一份实时内容就可以换下去了。
    if (liveGhost) {
      const persisted = (next.messages || []).find((m) => liveMatchesMessage({ ...liveGhost, finished: true }, m));
      if (persisted) {
        // 它就是刚才留着的那条：各块的 key 记成「见过」，换上来时不再淡入一遍。
        (persisted.blocks || []).forEach((block, bi) => {
          seenEntryKeys.add(`text:${persisted.id}:${bi}`);
          seenEntryKeys.add(`act:${persisted.id}:${bi}`);
          if (block && block.type === 'thinking') seenPartKeys.add(`think:${persisted.id}:${bi}`);
        });
        liveGhost = null;
      }
    }
    if (olderSpaceId !== next.spaceId) {
      olderSpaceId = next.spaceId;
      olderMessages = [];
      moreEarlier = null;
      earlierLoading = false;
      seenEntryKeys = new Set();
      seenPartKeys = new Set();
    } else if (chat && chat.spaceId === next.spaceId && next.messages && next.messages.length) {
      // 同一工作区继续对话：把已显示但滑出后端 5 轮窗口的旧消息并入 olderMessages，不丢历史；
      // 只有切换工作区才重新按 5 轮统计。
      const newIds = new Set(next.messages.map((m) => m.id));
      const olderIds = new Set(olderMessages.map((m) => m.id));
      const dropped = (chat.messages || []).filter((m) => m.id && !newIds.has(m.id) && !olderIds.has(m.id));
      if (dropped.length) {
        olderMessages = olderMessages.concat(dropped);
        moreEarlier = true;
      }
      // 去掉 older 里已被新窗口覆盖的部分（加载更早后后端窗口可能前移）。
      if (olderMessages.length) {
        const firstNewId = next.messages[0].id;
        const idx = olderMessages.findIndex((m) => m.id === firstNewId);
        if (idx >= 0) olderMessages = olderMessages.slice(0, idx);
      }
      if (next.hasEarlier) moreEarlier = true;
    }
    // 空占位 DTO 不覆盖已有缓存，避免切换瞬间把内容冲成空白。
    const isEmpty = (next.messages || []).length === 0
      && (next.questionnaires || []).length === 0
      && !next.error
      && !(next.models || []).length
      && !next.todo;
    if (isEmpty && chatCache.has(next.spaceId)) return;
    chat = next;
    chatSeq += 1;
    touchChatCache(next.spaceId, {
      chat: next,
      olderMessages: (olderSpaceId === next.spaceId ? olderMessages : []).slice(),
      moreEarlier: olderSpaceId === next.spaceId ? moreEarlier : null,
      at: Date.now(),
    });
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
    renderTodo();
  }

  function closeTodoPopover() {
    if (!todoOpen) return;
    todoOpen = false;
    todoPopover.hidden = true;
    todoBtn.setAttribute('aria-expanded', 'false');
  }

  const TODO_STATE_LABEL = { doing: '进行中', stuck: '滞留中', discuss: '讨论中', shelved: '搁置', done: '已完成' };

  function todoStats(items) {
    let total = 0;
    let done = 0;
    const walk = (list) => {
      for (const item of list || []) {
        if (!item) continue;
        total += 1;
        if (item.state === 'done') done += 1;
        walk(item.children || []);
      }
    };
    walk(items);
    return { total, done, open: total - done, pct: total ? Math.round((done / total) * 100) : 0 };
  }

  function todoChildStats(item) {
    const stats = todoStats(item.children || []);
    return stats.total ? `${stats.done}/${stats.total}` : '';
  }

  function todoHasOpenDescendant(item) {
    for (const kid of item.children || []) {
      if (!kid) continue;
      if (kid.state !== 'done' || todoHasOpenDescendant(kid)) return true;
    }
    return false;
  }

  function todoRowEl(item, child) {
    const state = item.state || 'doing';
    const wrap = el('div', (child ? 'todo-child' : 'todo-row') + (state === 'done' ? ' todo-done' : ''));
    const line = el('div', 'todo-line');
    line.appendChild(el('span', 'todo-dot ' + state));
    const titleWrap = el('span', 'todo-title-wrap');
    titleWrap.appendChild(el('span', 'todo-title', item.title || '未命名'));
    if (state !== 'doing') titleWrap.appendChild(el('span', 'todo-state ' + state, TODO_STATE_LABEL[state] || state));
    line.appendChild(titleWrap);
    if (!child) {
      const kidText = todoChildStats(item);
      if (kidText) line.appendChild(el('span', 'todo-kid-count', kidText));
    }
    wrap.appendChild(line);
    if (item.note) wrap.appendChild(el('div', 'todo-note', item.note));
    for (const kid of item.children || []) {
      if (kid && (kid.state !== 'done' || todoHasOpenDescendant(kid))) wrap.appendChild(todoRowEl(kid, true));
    }
    return wrap;
  }

  function renderTodoList() {
    const c = currentChatObj();
    todoListEl.textContent = '';
    if (!c) {
      if (todoProgressEl) todoProgressEl.textContent = '';
      if (todoProgressFill) todoProgressFill.style.width = '0%';
      todoListEl.appendChild(el('div', 'meta-empty', '还没有对话'));
      return;
    }
    const items = (c.todo && c.todo.items) || [];
    const stats = todoStats(items);
    if (todoProgressEl) {
      todoProgressEl.textContent = stats.total ? `已完成 ${stats.done}/${stats.total} · ${stats.pct}%` : '';
    }
    if (todoProgressFill) {
      todoProgressFill.style.width = (stats.total ? stats.pct : 0) + '%';
      todoProgressFill.parentElement.hidden = !stats.total;
    }
    if (!items.length) {
      todoListEl.appendChild(el('div', 'meta-empty', '这个工作区没有 .brain/todo.md'));
      return;
    }
    const open = items.filter((item) => item.state !== 'done' || todoHasOpenDescendant(item));
    if (open.length) {
      todoListEl.appendChild(el('div', 'todo-section-head', `进行中 ${open.length}`));
      for (const item of open) todoListEl.appendChild(todoRowEl(item, false));
    } else {
      todoListEl.appendChild(el('div', 'todo-empty-open', '没有未完成的待办'));
    }
  }

  function renderTodo() {
    if (!todoBtn) return;
    const c = currentChatObj();
    const space = selectedSpace();
    const items = (c && c.todo && c.todo.items) || [];
    const stats = todoStats(items);
    todoCountEl.textContent = stats.open ? String(stats.open) : '';
    todoBtn.title = stats.total
      ? `待办（${stats.open} 项未完成 / 共 ${stats.total} 项）`
      : '待办';
    todoBtn.disabled = !space || !space.terminal || !c;
    if (todoOpen) renderTodoList();
  }

  function hideMinimapPopover() {
    if (minimapPopover) minimapPopover.hidden = true;
  }

  function showMinimapPopover(marker, text) {
    if (!minimapPopover || !text) return;
    minimapPopover.textContent = text;
    minimapPopover.hidden = false;
    const wrap = minimapPopover.parentElement;
    const wrapRect = wrap.getBoundingClientRect();
    const markerRect = marker.getBoundingClientRect();
    let top = markerRect.top - wrapRect.top - 6;
    const maxTop = wrapRect.height - minimapPopover.offsetHeight - 6;
    top = Math.max(6, Math.min(top, Math.max(6, maxTop)));
    minimapPopover.style.top = top + 'px';
  }

  let minimapCount = -1;

  function minimapRows() {
    return messagesEl ? [...messagesEl.querySelectorAll('.msg.user:not(.pending)')] : [];
  }

  function updateMinimapActive() {
    if (!minimapEl || minimapEl.hidden || !messagesEl) return;
    const rows = minimapRows();
    const markerEls = [...minimapEl.children];
    if (!rows.length || !markerEls.length) return;
    // 拉到最底时固定高亮最后一条；否则取视口上 30% 处最近的那条。
    const atBottom = messagesEl.scrollTop + messagesEl.clientHeight >= messagesEl.scrollHeight - 4;
    let active = rows.length - 1;
    if (!atBottom) {
      const anchor = messagesEl.scrollTop + messagesEl.clientHeight * 0.3;
      active = 0;
      rows.forEach((row, index) => {
        if (row.offsetTop <= anchor) active = index;
      });
    }
    markerEls.forEach((marker, index) => marker.classList.toggle('active', index === active));
  }

  // 标签只在用户消息数量变化时重建，否则只切高亮，避免刷新时整列闪动。
  function ensureMinimapMarkers(count) {
    if (minimapCount === count && minimapEl.children.length === count) return;
    minimapEl.textContent = '';
    for (let index = 0; index < count; index += 1) {
      const marker = el('button', 'minimap-marker');
      marker.type = 'button';
      marker.addEventListener('click', () => {
        const row = minimapRows()[index];
        if (row) messagesEl.scrollTo({ top: Math.max(0, row.offsetTop - 8), behavior: 'smooth' });
      });
      marker.addEventListener('mouseenter', () => {
        const row = minimapRows()[index];
        const bubble = row && row.querySelector('.bubble');
        const text = (bubble ? bubble.textContent : '').replace(/\s+/g, ' ').trim();
        showMinimapPopover(marker, clipText(text, 160));
      });
      marker.addEventListener('mouseleave', hideMinimapPopover);
      minimapEl.appendChild(marker);
    }
    minimapCount = count;
    minimapEl.style.setProperty('--minimap-count', String(count));
  }

  let minimapUpdateAt = 0;
  let minimapTimer = 0;
  function scheduleMinimapUpdate() {
    const now = performance.now();
    const wait = 120 - (now - minimapUpdateAt);
    if (wait <= 0) {
      minimapUpdateAt = now;
      requestAnimationFrame(updateMinimap);
    } else if (!minimapTimer) {
      minimapTimer = setTimeout(() => {
        minimapTimer = 0;
        minimapUpdateAt = performance.now();
        requestAnimationFrame(updateMinimap);
      }, wait);
    }
  }

  // 左侧滚动标签：每个用户消息一条短横，整列居中连续排列，当前所在位置高亮，点一下跳过去。
  function updateMinimap() {
    if (!minimapEl || !messagesEl) return;
    const rows = minimapRows();
    const overflows = messagesEl.scrollHeight - messagesEl.clientHeight > 4;
    if (rows.length < 2 || !overflows) {
      minimapEl.hidden = true;
      hideMinimapPopover();
      return;
    }
    minimapEl.hidden = false;
    ensureMinimapMarkers(rows.length);
    updateMinimapActive();
  }

  let lastHeaderKey = null;
  function headerUsage() {
    const c = currentChatObj();
    if (!c) return '';
    const matched = matchedModel(c);
    const ctxWindow = Number((matched && matched.contextWindow) || 0);
    if (c.contextTokens != null && ctxWindow > 0) {
      return `${((Number(c.contextTokens) / ctxWindow) * 100).toFixed(1)}%/${formatTokens(ctxWindow)}`;
    }
    if (c.contextTokens != null) return formatTokens(c.contextTokens);
    return '';
  }

  function renderHeader() {
    const space = selectedSpace();
    const c = currentChatObj();
    const matched = matchedModel(c);
    const usage = headerUsage();
    const headerKey = (space
      ? [space.id, space.name, space.machine, space.terminal, space.status, space.agents ? space.agents.length : 0].join('|')
      : 'none') + '||' + ((state && state.error) || '') + '||'
      + (c ? [c.model || '', c.modelProvider || '', c.thinking || '', c.contextTokens == null ? '' : c.contextTokens, matched ? matched.contextWindow || '' : ''].join('|') : '');
    if (headerKey === lastHeaderKey) return;
    lastHeaderKey = headerKey;
    const nameEl = document.getElementById('chat-name');
    const subEl = document.getElementById('chat-sub');
    if (!space) {
      nameEl.textContent = state && state.error ? '读不到 Herdr' : '选择工作区';
      subEl.textContent = '';
      wsName.textContent = '工作区';
      workspaceBtn.title = '切换工作区';
      inputWrap.className = 'input-wrap';
      return;
    }
    nameEl.textContent = space.name || '未命名';
    const machineLabel = space.machine ? space.machine : '本机';
    const parts = [machineLabel];
    if (space.terminal) parts.push(space.terminal);
    if (space.agents && space.agents.length > 1) parts.push(`${space.agents.length} 个 AI`);
    const baseSub = space.terminal ? parts.join(' · ') : `${machineLabel} · 没有运行中的 AI`;
    subEl.textContent = usage ? `${baseSub} · ${usage}` : baseSub;

    wsName.textContent = `工作区 · ${space.name || '未命名'}`;
    workspaceBtn.title = `切换工作区（当前：${space.name || '未命名'}）`;
    inputWrap.className = 'input-wrap' + (space.status === 'blocked' || space.status === 'error' ? ' status-' + space.status : '');
  }

  function doneSigOf(space) {
    return (space.agents || []).filter((a) => a && a.status === 'done')
      .map((a) => `${a.app || ''}:done`).sort().join('|');
  }

  function ackDoneSpace(space) {
    const sig = doneSigOf(space);
    if (!sig) return;
    ackedDone[space.id] = sig;
    post({ type: 'ackDone', id: space.id, sig });
  }

  const SPACE_TINTS = ['#f2c14e', '#34b7a7', '#4a9eff', '#f0784a', '#b18cff', '#e86a92'];

  function spaceTint(space) {
    const name = String(space.name || '');
    if (name === '~' || name === 'root') return SPACE_TINTS[0];
    let h = 0;
    for (const ch of String(space.id || name)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    return SPACE_TINTS[h % SPACE_TINTS.length];
  }

  function folderIconSvg(tint) {
    return `<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" style="display:block"><path d="M1.6 4c0-.75.6-1.35 1.35-1.35h3.1l1.35 1.5h5.75c.75 0 1.35.6 1.35 1.35v6.15c0 .75-.6 1.35-1.35 1.35h-10.2c-.75 0-1.35-.6-1.35-1.35z" fill="${tint}"/><path d="M1.6 5.6h12.5" stroke="rgba(0,0,0,.22)" stroke-width="1.1"/><path d="M4.2 8.7h5.2M4.2 10.8h3.4" stroke="rgba(255,255,255,.72)" stroke-width="1.05" stroke-linecap="round"/></svg>`;
  }

  function machineIconSvg(local) {
    if (local) {
      return '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="2.4" width="12" height="8.4" rx="1.6"/><path d="M5.2 13.4h5.6M8 10.8v2.6"/></svg>';
    }
    return '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2.2" y="2.2" width="11.6" height="4.3" rx="1.2"/><rect x="2.2" y="9.5" width="11.6" height="4.3" rx="1.2"/><path d="M4.6 4.35h.01M4.6 11.65h.01M7.4 4.35h2.2M7.4 11.65h2.2"/></svg>';
  }

  function agentGlyphHtml(app) {
    const key = String(app || '').toLowerCase();
    if (key === 'pi') {
      return '<svg viewBox="0 0 800 800" width="12" height="12" fill="currentColor" aria-hidden="true"><path fill-rule="evenodd" d="M165.29 165.29H517.36V400H400V517.36H282.65V634.72H165.29ZM282.65 282.65V400H400V282.65Z"/><path d="M517.36 400H634.72V634.72H517.36Z"/></svg>';
    }
    return el('span', '', glyphFor(app)).outerHTML;
  }

  function renderSpaces() {
    if (!state) return;
    const container = document.getElementById('spaces');
    const key = JSON.stringify([state.spaces, state.machines, state.selectedSpaceId, ackedDone, [...collapsedMachines]]);
    if (key === renderedSpacesKey) return;
    renderedSpacesKey = key;
    const previousScroll = container.scrollTop;
    container.textContent = '';

    // 已完成状态被点开过后清掉；之后状态离开 done 或出现新的 done，再重新提示。
    for (const space of state.spaces) {
      if (!(space.id in ackedDone)) continue;
      const sig = doneSigOf(space);
      if (!sig || sig !== ackedDone[space.id]) {
        delete ackedDone[space.id];
        post({ type: 'unackDone', id: space.id });
      }
    }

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
      const collapsed = collapsedMachines.has(group.machine);
      const head = el('div', 'machine-head' + (collapsed ? ' collapsed' : ''));
      head.setAttribute('role', 'button');
      head.tabIndex = 0;
      head.title = group.connected ? `${group.label} · 已连接` : `${group.label} · ${state.machines[group.machine] || '未连接'}`;
      const machineIcon = el('span', 'machine-icon');
      machineIcon.innerHTML = machineIconSvg(group.machine === '');
      head.appendChild(machineIcon);
      head.appendChild(el('span', 'machine-name', group.label));
      if (group.connected) {
        const add = el('button', 'machine-add', '+');
        add.type = 'button';
        add.title = '新建工作区';
        add.addEventListener('click', (event) => {
          event.stopPropagation();
          closePopover();
          post({ type: 'newSpace', machine: group.machine });
        });
        head.appendChild(add);
      }
      const dot = el('span', 'machine-dot' + (group.connected ? ' connected' : ''));
      dot.title = group.connected ? '已连接' : (state.machines[group.machine] || '未连接');
      head.appendChild(dot);
      const chevron = el('span', 'machine-chevron');
      chevron.innerHTML = '<svg viewBox="0 0 10 10" width="10" height="10" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m2.4 3.7 2.6 2.6 2.6-2.6"/></svg>';
      head.appendChild(chevron);
      head.addEventListener('click', () => {
        if (collapsedMachines.has(group.machine)) collapsedMachines.delete(group.machine);
        else collapsedMachines.add(group.machine);
        renderedSpacesKey = '';
        renderSpaces();
      });
      head.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); head.click(); }
      });
      container.appendChild(head);
      if (collapsed) continue;

      const list = el('div', 'space-group-list');
      for (const space of group.spaces) {
        const row = el('button', 'space-row' + (space.id === state.selectedSpaceId ? ' selected' : ''));
        row.type = 'button';
        row.title = space.machine ? `${space.name} · ${space.machine}` : `${space.name} · 本机`;
        const wsIcon = el('span', 'space-tint-icon');
        wsIcon.innerHTML = space.iconSvg || folderIconSvg(spaceTint(space));
        row.appendChild(wsIcon);
        row.appendChild(el('span', 'space-name', space.name || '未命名'));
        if (space.agents && space.agents.length) {
          const dots = el('span', 'agent-dots');
          for (const agent of space.agents) {
            const status = agent.status || 'idle';
            // 与主系统一致：点开过的工作区，其「已完成」蓝色描边回到默认样式，切到别的工作区也不恢复。
            const acked = ackedDone[space.id] && ackedDone[space.id] === doneSigOf(space);
            const shown = status === 'done' && (space.id === state.selectedSpaceId || acked) ? 'idle' : status;
            const wrap = el('span', 'agent ' + shown);
            wrap.title = `${agent.app || 'agent'} · ${statusLabel(status)}`;
            const spin = el('span', 'agent-spin');
            spin.innerHTML = '<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true"><path d="M12 2.4a9.6 9.6 0 0 1 9.6 9.6"/></svg>';
            const core = el('span', 'agent-core');
            core.innerHTML = agentGlyphHtml(agent.app);
            wrap.append(spin, core);
            dots.appendChild(wrap);
          }
          row.appendChild(dots);
        }
        row.addEventListener('click', () => {
          ackDoneSpace(space);
          renderedSpacesKey = '';
          renderSpaces();
          closePopover();
          if (space.id !== state.selectedSpaceId) post({ type: 'selectSpace', id: space.id });
          if (inputEl && !inputEl.disabled) inputEl.focus();
        });
        list.appendChild(row);
      }
      container.appendChild(list);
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
        if (event.key === 'Enter' && !event.isComposing && event.keyCode !== 229) {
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

  function clipText(text, limit) {
    const value = String(text || '');
    return value.length > limit ? value.slice(0, limit) + '…' : value;
  }

  const ICONS = {
    sparkle: '<svg viewBox="0 0 12 12" width="12" height="12" aria-hidden="true"><path d="M6 1.2 7.3 4.7 10.8 6 7.3 7.3 6 10.8 4.7 7.3 1.2 6 4.7 4.7Z" fill="currentColor"/></svg>',
    run: '<svg viewBox="0 0 12 12" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="1.5" y="2.2" width="9" height="7.6" rx="1.6"/><path d="M3.6 4.7 5.4 6 3.6 7.3M6.4 7.3h2"/></svg>',
    read: '<svg viewBox="0 0 12 12" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 1.8h4l2 2v6.4H3z"/><path d="M7 1.8v2h2M4.4 5.4h3.2M4.4 7.4h2.4"/></svg>',
    edit: '<svg viewBox="0 0 12 12" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8.4 1.9 10.1 3.6 4.6 9.1 2.4 9.6l.5-2.2z"/></svg>',
    search: '<svg viewBox="0 0 12 12" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="5.3" cy="5.3" r="3.3"/><path d="m8 8 2.4 2.4"/></svg>',
    fetch: '<svg viewBox="0 0 12 12" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="6" cy="6" r="4.4"/><path d="M1.8 6h8.4M6 1.6c1.4 1.3 2 2.7 2 4.4s-.6 3.1-2 4.4c-1.4-1.3-2-2.7-2-4.4s.6-3.1 2-4.4z"/></svg>',
    list: '<svg viewBox="0 0 12 12" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 3h8M2 6h8M2 9h5"/></svg>',
    ask: '<svg viewBox="0 0 12 12" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 2.6h8v5.2H5.6L3.4 9.8V7.8H2z"/></svg>',
    think: '<svg viewBox="0 0 12 12" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 1.7a3.1 3.1 0 0 0-1.9 5.5c.3.2.5.5.5.9v.4h2.8v-.4c0-.4.2-.7.5-.9A3.1 3.1 0 0 0 6 1.7z"/><path d="M4.8 10.1h2.4M5.2 11.2h1.6"/></svg>',
    tool: '<svg viewBox="0 0 12 12" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7.6 1.8a2.6 2.6 0 0 0-2.5 3.4L2 8.3V10h1.7l3.1-3.1a2.6 2.6 0 0 0 3.4-2.5l-1.5 1.5-1.4-.4-.4-1.4z"/></svg>',
  };

  function iconEl(name, className) {
    const node = el('span', className || 'tool-icon');
    node.innerHTML = ICONS[name] || ICONS.tool;
    return node;
  }

  function toolArgs(call) {
    if (!call || !call.detail) return null;
    const text = String(call.detail).trim();
    if (!text.startsWith('{')) return null;
    try {
      const obj = JSON.parse(text);
      return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : null;
    } catch {
      return null;
    }
  }

  function diffInfoFor(call) {
    const args = toolArgs(call);
    if (!args) return null;
    const name = String(call && call.name || '').toLowerCase();
    if (name.includes('edit')) {
      const edits = [];
      if (Array.isArray(args.edits)) {
        for (const item of args.edits) {
          if (item && typeof item === 'object') {
            edits.push({ oldText: String(item.oldText ?? ''), newText: String(item.newText ?? '') });
          }
        }
      } else if (typeof args.oldText === 'string' || typeof args.newText === 'string') {
        edits.push({ oldText: String(args.oldText ?? ''), newText: String(args.newText ?? '') });
      }
      if (!edits.length) return null;
      return { kind: 'edit', path: typeof args.path === 'string' ? args.path : '', edits };
    }
    if (name.includes('write')) {
      if (typeof args.content !== 'string') return null;
      return { kind: 'write', path: typeof args.path === 'string' ? args.path : '', content: args.content };
    }
    return null;
  }

  function diffBlockEl(info) {
    const wrap = el('div', 'diff-block');
    if (info.path) wrap.appendChild(el('div', 'diff-path', info.path));
    const pre = el('pre', 'diff-pre');
    let lines = 0;
    const addLine = (sign, cls, text) => {
      if (lines >= 80) return;
      lines += 1;
      const row = el('div', 'diff-line ' + cls);
      row.appendChild(el('span', 'diff-sign', sign));
      row.appendChild(el('span', 'diff-text', text));
      pre.appendChild(row);
    };
    if (info.kind === 'edit') {
      for (const edit of info.edits) {
        const oldLines = edit.oldText ? edit.oldText.split('\n') : [];
        const newLines = edit.newText ? edit.newText.split('\n') : [];
        for (const line of oldLines) addLine('-', 'del', line);
        for (const line of newLines) addLine('+', 'add', line);
      }
    } else {
      const contentLines = info.content ? info.content.split('\n') : [];
      for (const line of contentLines) addLine('+', 'add', line);
    }
    if (lines >= 80) pre.appendChild(el('div', 'diff-more', '… 改动较长，已截断显示前 80 行'));
    wrap.appendChild(pre);
    return wrap;
  }

  function toolKind(name) {
    const n = (name || '').toLowerCase();
    const has = (words) => words.some((word) => n.includes(word));
    if (has(['question', 'ask'])) return { label: '询问', past: '发起了询问', icon: 'ask' };
    if (has(['bash', 'exec', 'shell', 'terminal', 'run'])) return { label: '执行命令', past: '执行了命令', icon: 'run' };
    if (has(['edit', 'write', 'patch', 'create'])) return { label: '编辑文件', past: '编辑了文件', icon: 'edit' };
    if (has(['read'])) return { label: '读取文件', past: '读取了文件', icon: 'read' };
    if (has(['search', 'grep', 'find'])) return { label: '搜索', past: '搜索了代码', icon: 'search' };
    if (has(['fetch', 'browse', 'http', 'web'])) return { label: '抓取网页', past: '抓取了网页', icon: 'fetch' };
    if (has(['list', 'glob', 'ls'])) return { label: '列出文件', past: '列出了文件', icon: 'list' };
    const raw = (name || '工具').replace(/^mcp__/i, '');
    return { label: raw, past: `调用了 ${raw}`, icon: 'tool' };
  }

  const ACTIVITY_BUCKET_ORDER = ['thinking', 'search', 'read', 'list', 'write', 'edit', 'run', 'fetch', 'ask', 'use'];
  const ACTIVITY_BUCKET_LABELS = {
    thinking: '进行了思考',
    search: '搜索',
    read: '读取文件',
    list: '列出文件',
    write: '写入文件',
    edit: '编辑文件',
    run: '执行命令',
    fetch: '联网获取',
    ask: '询问',
    use: '调用工具',
  };

  function toolBucket(name) {
    const n = String(name || '').toLowerCase();
    const has = (words) => words.some((word) => n.includes(word));
    if (has(['question', 'ask'])) return 'ask';
    if (has(['search', 'grep', 'find'])) return 'search';
    if (has(['read'])) return 'read';
    if (has(['list', 'glob', 'ls'])) return 'list';
    if (has(['write', 'create'])) return 'write';
    if (has(['edit', 'patch'])) return 'edit';
    if (has(['bash', 'exec', 'shell', 'terminal', 'run'])) return 'run';
    if (has(['fetch', 'browse', 'http', 'web'])) return 'fetch';
    return 'use';
  }

  function activitySummary(parts) {
    const counts = new Map();
    let tools = 0;
    let thinking = 0;
    for (const part of parts || []) {
      if (!part) continue;
      if (part.type === 'thinking') {
        thinking += 1;
        counts.set('thinking', (counts.get('thinking') || 0) + 1);
      } else if (part.type === 'tool' && part.call) {
        tools += 1;
        const bucket = toolBucket(part.call.name);
        counts.set(bucket, (counts.get(bucket) || 0) + 1);
      }
    }
    const rank = (id) => {
      const index = ACTIVITY_BUCKET_ORDER.indexOf(id);
      return index < 0 ? 99 : index;
    };
    const present = [...counts.entries()].map(([id, count]) => ({ id, count }));
    present.sort((a, b) => b.count - a.count || rank(a.id) - rank(b.id));
    const hidden = Math.max(0, present.length - 3);
    const named = present.slice(0, 3).sort((a, b) => rank(a.id) - rank(b.id));
    const words = named.map((b) => ACTIVITY_BUCKET_LABELS[b.id] || ACTIVITY_BUCKET_LABELS.use);
    let phrase = '';
    if (words.length === 1) phrase = words[0];
    else if (words.length === 2) phrase = `${words[0]}并${words[1]}`;
    else if (words.length === 3) phrase = hidden > 0 ? `${words[0]}、${words[1]}、${words[2]}等` : `${words[0]}、${words[1]}并${words[2]}`;
    const ops = tools > 0 ? `${tools} 次操作` : (thinking > 0 ? `${thinking} 段` : '');
    return { phrase, ops };
  }

  function joinPast(phrases) {
    if (!phrases.length) return '';
    if (phrases.length === 1) return phrases[0];
    if (phrases.length === 2) return `${phrases[0]}并${phrases[1]}`;
    if (phrases.length === 3) return `${phrases[0]}、${phrases[1]}并${phrases[2]}`;
    return `${phrases[0]}、${phrases[1]}、${phrases[2]}等`;
  }

  // 折叠/展开用高度过渡，避免内容一下子消失或撑开；动画期间才限制溢出，平时不影响内部滚动。
  function animateBodyHeight(body, toOpen, fromHeight) {
    if (!body) return;
    if (prefersReducedMotion()) { body.hidden = !toOpen; return; }
    const token = (body._animToken = (body._animToken || 0) + 1);
    // 正在收起时又点开：从当前高度接着往回走，不先跳到 0。
    const closing = body.dataset.animTo === 'close' && body.classList.contains('animating');
    const start = fromHeight != null ? fromHeight : (toOpen ? (closing ? body.offsetHeight : 0) : body.offsetHeight);
    if (toOpen || fromHeight != null) body.hidden = false;
    body.dataset.animTo = toOpen ? 'open' : 'close';
    body.classList.add('animating');
    body.style.transition = 'none';
    body.style.height = `${start}px`;
    body.style.opacity = toOpen ? (closing ? '1' : '0') : '1';
    void body.offsetHeight;
    // 刚从隐藏变成可见的元素，同一帧里再改高度不会产生过渡，要等下一帧再改。
    requestAnimationFrame(() => {
      if (body._animToken !== token) return;
      body.style.transition = '';
      body.style.height = `${toOpen ? body.scrollHeight : 0}px`;
      body.style.opacity = toOpen ? '1' : '0';
    });
    const finish = (event) => {
      // 过渡事件会从子元素冒泡上来，只认自己的；旧动画留下的回调也不能结束新动画。
      if (event && event.target !== body) return;
      if (body._animToken !== token || !body.classList.contains('animating')) return;
      body._animToken = 0;
      body.classList.remove('animating');
      delete body.dataset.animTo;
      body.style.height = '';
      body.style.opacity = '';
      body.style.transition = '';
      if (!toOpen) body.hidden = true;
      body.removeEventListener('transitionend', finish);
    };
    body.addEventListener('transitionend', finish);
    setTimeout(finish, 450);
  }

  function toggleableItem(key, head, body, caretHost, fill, defaultOpen = false) {
    const open = itemToggles.has(key) ? Boolean(itemToggles.get(key)) : Boolean(defaultOpen);
    const item = el('div', 'item' + (open ? ' open' : ''));
    item.dataset.key = key;
    head.classList.add('item-head');
    head.type = 'button';
    head.setAttribute('aria-expanded', open ? 'true' : 'false');
    (caretHost || head).appendChild(el('span', 'item-caret', '›'));
    body.classList.add('item-body');
    body.hidden = !open;
    let filled = false;
    const ensure = () => {
      if (filled || !fill) return;
      filled = true;
      fill();
    };
    if (open) ensure();
    head.addEventListener('click', () => {
      const next = body.hidden || body.dataset.animTo === 'close';
      if (next) ensure();
      if (next) expandBody(body); else collapseBody(body);
      item.classList.toggle('open', next);
      head.setAttribute('aria-expanded', next ? 'true' : 'false');
      itemToggles.set(key, next);
      if (key.startsWith('think:')) {
        const desc = head.querySelector('.tool-row-desc');
        if (desc) desc.classList.toggle('is-unpainted', next);
      }
    });
    item.appendChild(head);
    item.appendChild(body);
    return item;
  }

  function visibleThinkingExcerpt(text) {
    const collapsed = String(text || '').replace(/\s+/g, ' ').trim();
    const chars = Array.from(collapsed);
    return chars.length > 48 ? '…' + chars.slice(-48).join('') : collapsed;
  }

  function thinkItemEl(item, active, forceOpen = false) {
    const open = itemToggles.has(item.key) ? Boolean(itemToggles.get(item.key)) : Boolean(active || forceOpen);
    const head = el('button', 'think-head' + (active ? ' active' : ''));
    const top = el('span', 'tool-row-top');
    top.appendChild(iconEl('think', 'item-mark think-mark'));
    top.appendChild(el('span', 'think-label' + (active ? ' active' : ''), active ? '思考中...' : '已思考'));
    head.appendChild(top);
    const excerpt = visibleThinkingExcerpt(item.text);
    if (excerpt) {
      // 正文展开时摘录留位但不显示（与 PI-Desktop 一致），避免和正文重复、也避免宽度跳动。
      head.appendChild(el('span', 'tool-row-desc' + (open ? ' is-unpainted' : ''), excerpt));
    }
    const body = el('div', 'think-body bubble' + (forceOpen ? ' live-body' : ''));
    const cacheKey = 'md:' + item.key;
    if (!active) markdownBlockCache.delete(cacheKey);
    return toggleableItem(item.key, head, body, top, () => {
      if (item.text) {
        if (active) appendStreamingMarkdown(body, item.text, cacheKey);
        else appendMarkdown(body, item.text);
      } else body.appendChild(el('div', 'item-empty', '没有思考内容'));
    }, active);
  }

  function toolItemEl(call, live) {
    const running = call.state === 'pending' && live;
    const state = call.state === 'error' ? 'error' : running ? 'running' : call.state === 'pending' ? 'pending' : 'done';
    const kind = toolKind(call.name);
    const head = el('button', 'tool-head ' + state);
    const top = el('span', 'tool-row-top');
    top.appendChild(iconEl(kind.icon, 'tool-icon'));
    top.appendChild(el('span', 'tool-label', kind.label));
    if (state === 'error') top.appendChild(el('span', 'tool-state-tag', '失败'));
    head.appendChild(top);
    if (call.summary) head.appendChild(el('span', 'tool-row-desc', call.summary));
    const body = el('div', 'tool-body');
    return toggleableItem('tool:' + (call.id || call.name), head, body, top, () => {
      if (call.detail) {
        const section = el('div', 'detail-section');
        section.appendChild(el('div', 'detail-title', '输入'));
        const diff = diffInfoFor(call);
        if (diff) section.appendChild(diffBlockEl(diff));
        else section.appendChild(el('pre', 'detail-pre', call.detail));
        body.appendChild(section);
      }
      const outSection = el('div', 'detail-section');
      outSection.appendChild(el('div', 'detail-title', state === 'error' ? '输出（出错）' : '输出'));
      if (call.hasImage) {
        const img = el('img', 'detail-image');
        img.alt = '读取的图片';
        const cached = toolImages.get(call.id);
        if (cached) {
          img.src = cached;
        } else {
          // 图片数据不随刷新下发，展开到这里才向 Swift 要。
          pendingToolImages.set(call.id, img);
          post({ type: 'toolImage', toolCallId: call.id });
        }
        outSection.appendChild(img);
      }
      if (call.output) {
        const pre = el('pre', 'detail-pre' + (state === 'error' ? ' error' : ''), call.output);
        if (running) pre.dataset.follow = '1';
        outSection.appendChild(pre);
      } else outSection.appendChild(el('div', 'item-empty', running ? '运行中…' : '没有输出'));
      body.appendChild(outSection);
    }, Boolean(call.hasImage));
  }

  // PI-Desktop 的做法：连续的多个工具调用收成一行「执行了命令并搜索了代码」，点开才是逐条命令。
  function toolRunGroupEl(run, turnRunning) {
    const phrases = [];
    for (const item of run) {
      const past = toolKind(item.call.name).past;
      if (!phrases.includes(past)) phrases.push(past);
    }
    const key = 'tools:' + (run[0].call.id || run[0].call.name);
    const open = itemToggles.has(key) ? itemToggles.get(key) : turnRunning;
    const groupRunning = turnRunning && run.some((item) => item.call.state === 'pending');
    const group = el('div', 'item tool-group' + (open ? ' open' : '') + (groupRunning ? ' running' : ''));
    const head = el('button', 'tool-group-head item-head');
    head.type = 'button';
    head.setAttribute('aria-expanded', open ? 'true' : 'false');
    head.appendChild(iconEl('run', 'item-mark tool-group-icon'));
    head.appendChild(el('span', 'tool-group-phrase', joinPast(phrases)));
    if (run.length > 1) head.appendChild(el('span', 'tool-group-count', run.length + ' 次操作'));
    head.appendChild(el('span', 'item-caret', '›'));
    const body = el('div', 'item-body tool-group-body');
    body.hidden = !open;
    let filled = false;
    const ensure = () => {
      if (filled) return;
      filled = true;
      for (const item of run) body.appendChild(toolItemEl(item.call, turnRunning));
    };
    if (open) ensure();
    head.addEventListener('click', () => {
      const next = body.hidden || body.dataset.animTo === 'close';
      if (next) ensure();
      if (next) expandBody(body); else collapseBody(body);
      group.classList.toggle('open', next);
      head.setAttribute('aria-expanded', next ? 'true' : 'false');
      itemToggles.set(key, next);
    });
    group.appendChild(head);
    group.appendChild(body);
    return group;
  }

  function formatDuration(ms, forceZero) {
    if (!Number.isFinite(ms) || ms < 0) ms = 0;
    const total = Math.floor(ms / 1000);
    if (total < 1) return forceZero ? '0s' : '';
    if (total < 60) return `${total}s`;
    const m = Math.floor(total / 60);
    const s = total % 60;
    if (m < 60) return s ? `${m}m ${s}s` : `${m}m`;
    return `${Math.floor(m / 60)}h ${m % 60}m`;
  }

  // 新条目淡入：上次渲染没有过的 key 才加 .enter（seen 集合按工作区重置，只增不减）。
  function markEnter(node, key, isPart) {
    if (!key) return node;
    const seen = isPart ? seenPartKeys : seenEntryKeys;
    if (enterAnimate && !seen.has(key)) node.classList.add('enter');
    seen.add(key);
    return node;
  }

  function proseRowEl(text, live, key) {
    const row = el('div', 'msg assistant');
    const bubble = el('div', 'bubble');
    const cacheKey = key ? 'md:' + key : '';
    if (live && cacheKey) appendStreamingMarkdown(bubble, text, cacheKey);
    else {
      if (cacheKey) markdownBlockCache.delete(cacheKey);
      appendMarkdown(bubble, text);
    }
    if (live && text) {
      const last = bubble.lastElementChild;
      const host = last && /^(P|LI|H[1-6]|BLOCKQUOTE|TD|TH)$/.test(last.tagName) ? last : bubble;
      host.appendChild(el('span', 'stream-cursor'));
    }
    row.appendChild(bubble);
    return row;
  }

  // 过程组：连续的 thinking / 工具调用折成一条带用时的标题；正文不折，按原顺序单独成段。
  const expandBody = (body) => animateBodyHeight(body, true);
  const collapseBody = (body) => animateBodyHeight(body, false);

  // 实时流里只有思考文本的那一段：文字每次都在变，原地改文字，不每次重建节点。
  // 重建会产生大量垃圾，网页进程的内存会一直居高不下。
  function updateProcessGroup(node, entry) {
    const running = Boolean(entry.running);
    node.classList.toggle('running', running);
    const label = node.querySelector('.process-label');
    if (label) {
      label.textContent = running ? '思考中…' : '已思考';
      label.classList.toggle('shimmer', running);
    }
    (entry.parts || []).forEach((part) => {
      const item = node.querySelector(`[data-key="${part.key}"]`);
      if (!item) return;
      const desc = item.querySelector('.tool-row-desc');
      if (desc) desc.textContent = visibleThinkingExcerpt(part.text);
      const body = item.querySelector('.think-body');
      if (body) {
        body.textContent = '';
        appendStreamingMarkdown(body, part.text || '', 'md:' + part.key);
        if (body.classList.contains('live-body')) body.scrollTop = body.scrollHeight;
      }
    });
  }

  function processGroupEl(entry, running) {
    const open = groupToggles.has(entry.key) ? groupToggles.get(entry.key) : running;
    const group = el('div', 'process-group' + (open ? ' open' : '') + (running ? ' running' : ''));
    const head = el('button', 'process-head');
    head.type = 'button';
    head.setAttribute('aria-expanded', open ? 'true' : 'false');
    head.appendChild(iconEl('sparkle', 'process-mark'));
    const parts = entry.parts || [];
    const lastPart = parts[parts.length - 1];
    const onlyThinking = parts.length > 0 && parts.every((part) => part.type === 'thinking');
    const thinkingNow = running && Boolean(lastPart && lastPart.type === 'thinking');
    const startTs = entry.startTs || (running ? Date.now() : 0);
    const durationText = running
      ? formatDuration(Date.now() - startTs, true)
      : formatDuration((entry.endTs || 0) - (entry.startTs || 0), false);
    if (!running) {
      for (const part of parts) {
        if (part.type === 'thinking') markdownBlockCache.delete('md:' + part.key);
      }
    }
    const label = running
      ? (thinkingNow ? '思考中…' : '处理中…')
      : (onlyThinking
        ? (durationText ? '已思考，用时' : '已思考')
        : (durationText ? '已完成，用时' : '已完成'));
    head.appendChild(el('span', 'process-label' + (running ? ' shimmer' : ''), label));
    if (durationText) {
      const dur = el('span', 'process-dur', durationText);
      if (running && startTs) dur.dataset.start = String(startTs);
      head.appendChild(dur);
    }
    const summary = activitySummary(parts);
    const summaryText = [summary.phrase, summary.ops].filter(Boolean).join(' · ');
    if (summaryText) head.appendChild(el('span', 'process-summary', summaryText));
    head.appendChild(el('span', 'process-caret', '›'));
    const body = el('div', 'process-body');
    body.hidden = !open;
    let bodyBuilt = false;
    const buildBody = () => {
      if (bodyBuilt) return;
      bodyBuilt = true;
      let index = 0;
      while (index < parts.length) {
        const part = parts[index];
        if (part.type === 'thinking') {
          const liveOpen = running && Boolean(part.live);
          const thinkNode = thinkItemEl(part, running && part === lastPart, liveOpen);
          body.appendChild(markEnter(thinkNode, part.key, true));
          if (liveOpen) {
            const liveBody = thinkNode.querySelector('.live-body');
            if (liveBody) requestAnimationFrame(() => { liveBody.scrollTop = liveBody.scrollHeight; });
          }
          index += 1;
          continue;
        }
        const run = [part];
        let next = index + 1;
        while (next < parts.length && parts[next].type === 'tool') {
          run.push(parts[next]);
          next += 1;
        }
        if (run.length === 1) {
          const toolNode = toolItemEl(part.call, running);
          body.appendChild(markEnter(toolNode, 'tool:' + (part.call.id || part.call.name), true));
        } else {
          const groupNode = toolRunGroupEl(run, running);
          body.appendChild(markEnter(groupNode, 'tgroup:' + (run[0].call.id || run[0].call.name), true));
        }
        index = next;
      }
    };
    if (open) buildBody();
    head.addEventListener('click', () => {
      const next = body.hidden || body.dataset.animTo === 'close';
      if (next) buildBody();
      if (next) expandBody(body); else collapseBody(body);
      group.classList.toggle('open', next);
      head.setAttribute('aria-expanded', next ? 'true' : 'false');
      groupToggles.set(entry.key, next);
    });
    group.appendChild(head);
    group.appendChild(body);
    return group;
  }

  function noteRowEl(note) {
    const LABEL = { compaction: '上下文已压缩', branch: '分支摘要', custom: '扩展消息' };
    const head = el('button', 'note-head');
    const top = el('span', 'tool-row-top');
    top.appendChild(iconEl('sparkle', 'item-mark process-mark'));
    top.appendChild(el('span', 'note-label', LABEL[note.kind] || LABEL.custom));
    const preview = String(note.text || '').replace(/\s+/g, ' ').trim();
    if (preview) top.appendChild(el('span', 'note-preview', clipText(preview, 80)));
    head.appendChild(top);
    const body = el('div', 'note-body bubble prose-bubble');
    return toggleableItem(note.key, head, body, top, () => {
      appendMarkdown(body, note.text || '');
    });
  }

  function requestOlderMessages() {
    if (earlierLoading || !state) return;
    const currentChat = chat && chat.spaceId === state.selectedSpaceId ? chat : null;
    if (!currentChat) return;
    const canLoadEarlier = moreEarlier === null ? Boolean(currentChat.hasEarlier) : moreEarlier;
    if (!canLoadEarlier) return;
    const liveMessages = currentChat.messages || [];
    const oldest = olderMessages[0] || liveMessages[0];
    if (!oldest || !oldest.id) return;
    earlierLoading = true;
    suppressNewMsgOnce = true;
    lastChatRenderKey = '';
    renderChat();
    post({ type: 'loadEarlier', beforeId: oldest.id });
  }

  // 实时消息和某条已落盘的助手消息是不是同一条：工具 id 相同，或思考尾部相同，或正文以实时正文开头。
  // 能对上的只会是它自己落盘的那一条（落盘时间不早于实时消息开始）；更早的回复即使开头相同也不算。
  function liveMatchesMessage(live, m) {
    if (!live || !m || m.role !== 'assistant') return false;
    const liveTs = Number(live.ts) || 0;
    if (liveTs && Number(m.ts) && Number(m.ts) < liveTs - 5000) return false;
    // 已结束的那份实时内容不会再变：它的正式版本一定在它开始之后才落盘。
    // 不能放宽到「开始前几秒」，否则紧接着的上一轮回复会被认成它，这份内容就不显示了。
    if (live.finished) return Boolean(liveTs) && Number(m.ts) >= liveTs;
    const liveBlocks = live.blocks || [];
    const blocks = m.blocks || [];
    const liveToolIds = new Set(liveBlocks.filter((b) => b && b.type === 'tool' && b.tool && b.tool.id).map((b) => b.tool.id));
    if (liveToolIds.size > 0 && blocks.some((b) => b && b.type === 'tool' && b.tool && liveToolIds.has(b.tool.id))) return true;
    const liveThink = liveBlocks.filter((b) => b && b.type === 'thinking').map((b) => String(b.text || '')).join('').replace(/^…/, '');
    const thinkTail = liveThink.length >= 24 ? liveThink.slice(-120) : '';
    if (thinkTail && blocks.some((b) => b && b.type === 'thinking' && String(b.text || '').includes(thinkTail))) return true;
    const liveText = liveBlocks.filter((b) => b && b.type === 'text').map((b) => String(b.text || '')).join('').replace(/^…/, '');
    const joinedText = blocks.filter((b) => b && b.type === 'text').map((b) => String(b.text || '')).join('');
    return liveText.length >= 12 && joinedText.startsWith(liveText);
  }

  function renderChat() {
    if (!messagesEl || !state) return;
    const space = selectedSpace();
    const currentChat = chat && chat.spaceId === state.selectedSpaceId ? chat : null;
    const pendingList = pendingBySpace.get(state.selectedSpaceId) || [];
    const questionnaires = currentChat ? (currentChat.questionnaires || []) : [];
    // armed 决定要不要显示「待发送」，也要算进 key，否则到点那次刷新会被当成没变化而跳过。
    const pendingKey = pendingList.map((p) => [p.id, p.state, p.armed ? 1 : 0]);
    const key = JSON.stringify([state.selectedSpaceId, space && space.terminal, space && space.status, state.error || '', chatSeq, currentChat ? currentChat.error || '' : '', pendingKey, olderMessages.length, moreEarlier, earlierLoading, liveSeq]);
    if (key === lastChatRenderKey && !pendingScroll) return;
    // 拖选或已选中消息文字时不重建 DOM，免得选中被清掉/串成全选；等松开且选中消失再补渲染。
    if (renderedSpaceId === state.selectedSpaceId && (pointerDown || messageSelectionActive())) {
      pendingChatRender = true;
      return;
    }
    pendingChatRender = false;
    renderedSpaceId = state.selectedSpaceId;
    lastChatRenderKey = key;

    const previousScrollTop = messagesEl.scrollTop;
    const nearBottom = messagesEl.children.length === 0 || followBottom;
    const liveMessages = space && space.terminal && currentChat ? currentChat.messages : [];
    const messages = olderMessages.length && currentChat ? olderMessages.concat(liveMessages) : liveMessages.slice();
    const working = Boolean(space && space.status === 'working');
    if (!working && liveSmooth.raf) { cancelAnimationFrame(liveSmooth.raf); liveSmooth.raf = 0; }
    if (liveGhost && (liveStream || Date.now() > liveGhostUntil)) liveGhost = null;
    // 一轮结束时实时流先停，会话文件里的正式消息要等下一次刷新才到。这段时间把最后的内容当成
    // 「已结束」的消息留着，等正式消息到了再换下去，最终回复就不会先消失再突然冒出来。
    const liveRunning = working && Boolean(liveStream);
    let visibleLive = null;
    if (liveRunning) visibleLive = visibleLiveStream();
    else if (liveStream || liveGhost) visibleLive = { ...(liveStream || liveGhost), finished: true };
    const liveUsable = Boolean(visibleLive && currentChat && visibleLive.role === 'assistant');
    if (liveUsable) {
      // 正在进行的消息可能已经写进会话文件：找到同源的助手消息就原地替换，不再重复追加。
      // 还没落盘时按消息开始时间插入，避免中途新发的用户消息把实时思考/工具挤到后面。
      let matchIndex = -1;
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        if (liveMatchesMessage(visibleLive, messages[i])) { matchIndex = i; break; }
      }
      if (matchIndex >= 0) {
        // 已结束的那份是旧的，正式消息更完整：保留正式消息，不拿它覆盖。
        if (!visibleLive.finished) messages[matchIndex] = visibleLive;
      } else {
        const liveTs = Number(visibleLive.ts) || Date.now();
        let insertAt = messages.length;
        for (let i = 0; i < messages.length; i += 1) {
          const ts = Number(messages[i] && messages[i].ts) || 0;
          if (ts && ts > liveTs) { insertAt = i; break; }
        }
        messages.splice(insertAt, 0, visibleLive);
      }
    }

    // 组装渲染项：每项带稳定 key 与签名，签名没变的复用旧节点（增量更新，不整块重建）。
    const items = [];
    const pushEmpty = (text) => {
      items.push({ key: 'empty', sig: text, build: () => el('div', 'empty-state', text) });
    };
    if (!space) {
      pushEmpty((state && state.error) || '点下方「工作区」选择工作区');
    } else if (!space.terminal) {
      pushEmpty('这个工作区没有运行中的 AI');
    } else if (!currentChat) {
      pushEmpty('正在加载对话…');
    } else if (currentChat.error && !messages.length) {
      pushEmpty(currentChat.error);
    } else if (!messages.length && !pendingList.length && !questionnaires.length && !working) {
      pushEmpty('这个工作区还没有 pi 对话');
    } else {
      const canLoadEarlier = moreEarlier === null ? Boolean(currentChat && currentChat.hasEarlier) : moreEarlier;
      if (canLoadEarlier) {
        items.push({
          key: 'earlier',
          sig: earlierLoading ? 'loading' : 'ready',
          build: () => {
            const btn = el('button', 'load-earlier' + (earlierLoading ? ' loading' : ''), earlierLoading ? '加载中…' : '加载更早的消息');
            btn.type = 'button';
            btn.disabled = earlierLoading;
            btn.addEventListener('click', () => requestOlderMessages());
            return btn;
          },
        });
      }
      const lastIndex = messages.length - 1;
      const lastMessage = messages[lastIndex];
      const entries = [];
      let group = null;
      let lastUserTs = 0;
      for (let index = 0; index < messages.length; index++) {
        const message = messages[index];
        if (message.role === 'user') {
          group = null;
          lastUserTs = message.ts || lastUserTs;
          entries.push({ type: 'user', key: `user:${message.id || index}`, message });
          continue;
        }
        if (message.role === 'note') {
          group = null;
          entries.push({ type: 'note', key: `note:${message.id || index}`, kind: message.kind, text: message.text });
          continue;
        }
        if (message.role !== 'assistant') continue;
        const blocks = message.blocks || [];
        const msgKey = message.id || `i${index}`;
        // 标成已结束的实时消息沿用原来的 key，折叠和替换才能接着原来的节点做，不会重新淡入。
        const isLiveMessage = message.id === 'live-stream' && !message.finished;
        blocks.forEach((block, bi) => {
          if (block.type === 'text' && block.text) {
            group = null;
            entries.push({ type: 'prose', key: `text:${msgKey}:${bi}`, text: block.text, live: isLiveMessage });
            return;
          }
          const isBlock = (block.type === 'thinking' && block.text) || (block.type === 'tool' && block.tool);
          if (!isBlock) return;
          if (!group) {
            group = { type: 'activity', key: `act:${msgKey}:${bi}`, parts: [], startTs: lastUserTs || message.ts || 0, endTs: 0, live: isLiveMessage };
            entries.push(group);
          }
          if (block.type === 'thinking') {
            group.parts.push({ type: 'thinking', key: `think:${msgKey}:${bi}`, text: block.text, live: isLiveMessage });
          } else {
            group.parts.push({ type: 'tool', call: block.tool });
          }
          group.endTs = message.ts || group.endTs;
        });
      }
      // 排在最后的活动组，以及实时流对应的活动组，都算「处理中」；其余算已完成。
      const tailEntry = entries[entries.length - 1];
      for (const entry of entries) {
        if (entry.type !== 'activity') continue;
        entry.running = working && (entry === tailEntry || Boolean(entry.live));
      }
      const hasRunningGroup = entries.some((entry) => entry.type === 'activity' && entry.running);

      for (const entry of entries) {
        if (entry.type === 'user') {
          items.push({
            key: entry.key,
            sig: entry.message.text,
            build: () => {
              const row = el('div', 'msg user');
              const bubble = el('div', 'bubble');
              appendMarkdown(bubble, stripHcTag(entry.message.text));
              row.appendChild(bubble);
              return markEnter(row, 'utext:' + entry.message.text, false);
            },
          });
          continue;
        }
        if (entry.type === 'prose') {
          items.push({
            key: entry.key,
            sig: entry.text,
            build: () => markEnter(proseRowEl(entry.text, Boolean(entry.live), entry.key), entry.key, false),
          });
          continue;
        }
        if (entry.type === 'note') {
          items.push({
            key: entry.key,
            sig: `${entry.kind}:${entry.text}`,
            build: () => markEnter(noteRowEl(entry), entry.key, false),
          });
          continue;
        }
        const parts = entry.parts || [];
        const partsSig = parts.map((part) => part.type === 'thinking'
          ? 'k:' + part.key + ':' + (part.text || '').length
          : 't:' + (part.call.id || part.call.name) + ':' + part.call.state + ':' + (part.call.output || '').length).join('|');
        // 签名：能原地更新的只看结构（运行中与否、几段思考），其余照旧把内容长度算进去。
        const inPlace = Boolean(entry.live) && parts.length > 0 && parts.every((part) => part.type === 'thinking');
        items.push({
          key: entry.key,
          sig: inPlace ? `${entry.running ? 1 : 0}:${parts.length}` : `${entry.running ? 1 : 0}:${entry.startTs || 0}:${entry.endTs || 0}:${partsSig}`,
          build: () => markEnter(processGroupEl(entry, entry.running), entry.key, false),
          update: inPlace ? (node) => updateProcessGroup(node, entry) : undefined,
        });
      }
      const paintPending = (row, pending) => {
        row.classList.toggle('pending', Boolean(pending.armed));
        const bubble = row.firstElementChild;
        let tag = bubble.querySelector('.pending-tag');
        if (pending.armed) {
          if (!tag) tag = el('div', 'pending-tag');
          tag.textContent = pending.state === 'sending' ? '发送中…' : '待发送';
          bubble.appendChild(tag);
        } else if (tag) {
          tag.remove();
        }
      };
      for (const pending of pendingList) {
        items.push({
          key: `pending:${pending.id}`,
          // 发送中 → 排队 → 显示「待发送」都原地改同一个节点，不重建，免得节点一换闪一下。
          sig: pending.text,
          build: () => {
            const row = el('div', 'msg user');
            row.appendChild(el('div', 'bubble', pending.text));
            paintPending(row, pending);
            // 自己发出的消息直接出现，不做淡入；记下这个 key，落盘后的正式消息也不再淡入。
            seenEntryKeys.add('utext:' + pending.text);
            return row;
          },
          update: (node) => paintPending(node, pending),
        });
      }
      if (working && !hasRunningGroup && !liveUsable && (!lastMessage || lastMessage.role === 'user' || entries.every((entry) => entry.type !== 'activity'))) {
        items.push({
          key: 'live-turn',
          sig: 'live',
          build: () => markEnter(processGroupEl({ key: 'live-turn', parts: [], startTs: lastUserTs || Date.now(), endTs: 0 }, true), 'live-turn', false),
        });
      }
      for (const questionnaire of questionnaires) {
        const draft = qDrafts.get(questionnaire.toolCallId);
        items.push({
          key: `q:${questionnaire.toolCallId}`,
          sig: `${JSON.stringify(questionnaire)}|${(draft && draft.status) || ''}`,
          build: () => renderQuestionnaire(questionnaire),
        });
      }
    }

    // 增量 reconcile：复用相同 key+签名的前缀节点，删掉后面旧节点，再追加新节点。
    const keepStill = suppressEnterOnce; // 加载更早后视口会重新锚定，行不要再做位移
    enterAnimate = !keepStill && seenEntryKeys.size > 0;
    suppressEnterOnce = false;
    let reused = 0;
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      const prev = renderedItems[i];
      if (prev && prev.key === item.key && prev.sig === item.sig && prev.node.parentNode === messagesEl) {
        if (item.update) item.update(prev.node);
        reused = i + 1;
        continue;
      }
      break;
    }
    const motion = !prefersReducedMotion();
    // 位移动画只在视口位置不变时做：贴底跟随时视口会跟着滚，这时再位移反而多跳一下。
    const flip = motion && !keepStill && !(nearBottom || pendingScroll) && pendingScrollTop === null;
    const beforeByKey = new Map();
    if (motion) {
      for (const old of renderedItems) {
        if (old.node.parentNode !== messagesEl) continue;
        // 高度要在节点被移除之前量，移除后量到的是 0。
        const openBody = old.node.classList.contains('open') ? old.node.querySelector(':scope > .process-body') : null;
        const openH = openBody ? openBody.offsetHeight : 0;
        // 正在淡入的行位置还在变，量它只会量到一个假位移。
        const entering = old.node.classList.contains('enter') || Boolean(old.node.style.transform);
        beforeByKey.set(old.key, { top: flip && !entering ? old.node.getBoundingClientRect().top : 0, entering, openH });
      }
    }
    for (let i = renderedItems.length - 1; i >= reused; i -= 1) {
      const old = renderedItems[i];
      if (old.node.parentNode === messagesEl) messagesEl.removeChild(old.node);
    }
    const nextItems = renderedItems.slice(0, reused);
    for (let i = reused; i < items.length; i += 1) {
      const item = items[i];
      const node = item.build();
      messagesEl.appendChild(node);
      nextItems.push({ key: item.key, sig: item.sig, node });
    }
    renderedItems = nextItems;
    enterAnimate = false;
    if (motion) {
      const moved = [];
      for (const item of nextItems) {
        const before = beforeByKey.get(item.key);
        if (!before) continue;
        if (before.openH > 0 && !item.node.classList.contains('open')) {
          animateBodyHeight(item.node.querySelector(':scope > .process-body'), false, before.openH);
        }
        if (!flip || before.entering || item.node.classList.contains('enter') || item.node.style.transform) continue;
        const delta = before.top - item.node.getBoundingClientRect().top;
        if (Math.abs(delta) > 1) moved.push([item.node, delta]);
      }
      for (const [node, delta] of moved) {
        node.style.transition = 'none';
        node.style.transform = `translateY(${delta}px)`;
      }
      void messagesEl.offsetHeight;
      for (const [node] of moved) {
        clearTimeout(node._flipTimer);
        node.style.transition = 'transform 0.28s cubic-bezier(0.2, 0.8, 0.2, 1)';
        node.style.transform = '';
        node._flipTimer = setTimeout(() => { node.style.transition = ''; }, 500);
      }
    }

    if (nearBottom || pendingScroll) {
      messagesEl.scrollTop = messagesEl.scrollHeight;
      pendingScrollTop = null;
      followBottom = true;
      if (newMsgBtn) newMsgBtn.hidden = true;
    } else if (pendingScrollTop !== null) {
      const restoreTop = pendingScrollTop;
      pendingScrollTop = null;
      messagesEl.scrollTop = Math.min(restoreTop, messagesEl.scrollHeight);
      if (newMsgBtn) newMsgBtn.hidden = messagesEl.scrollTop + messagesEl.clientHeight >= messagesEl.scrollHeight - 30;
    } else {
      messagesEl.scrollTop = previousScrollTop;
      if (newMsgBtn && !suppressNewMsgOnce) newMsgBtn.hidden = false;
    }
    suppressNewMsgOnce = false;
    pendingScroll = false;
    renderMeta();
    scheduleMinimapUpdate();
    if (working && messagesEl.querySelector('.detail-pre[data-follow]')) {
      requestAnimationFrame(() => {
        messagesEl.querySelectorAll('.detail-pre[data-follow]').forEach((pre) => {
          pre.scrollTop = pre.scrollHeight;
        });
      });
    }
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
    const history = inputHistoryBySpace.get(space.id) || [];
    if (history[history.length - 1] !== text) history.push(text);
    inputHistoryBySpace.set(space.id, history.slice(-50));
    historyIndex = -1;
    historyDraft = '';
    const messages = chat && chat.spaceId === space.id ? chat.messages : [];
    const existing = pendingsFor(space.id).filter((pending) => pending.text === text).length;
    const targetCount = userTextCount(messages, text) + existing + 1;
    const id = ++sendSeq;
    const list = pendingsFor(space.id).slice();
    // 先按普通消息显示，过 1.2 秒还没被对话记录接手（说明确实在排队）才标「待发送」，避免闪一下。
    list.push({ id, text, state: 'sending', targetCount, armed: false });
    setTimeout(() => {
      const current = pendingsFor(space.id).find((entry) => entry.id === id);
      if (!current || current.armed) return;
      current.armed = true;
      renderChat();
    }, 1200);
    pendingBySpace.set(space.id, list);
    sending = true;
    composerErrorEl.hidden = true;
    pendingSend = { id, terminal: space.terminal, text, spaceId: space.id };
    inputEl.value = '';
    autoGrow();
    saveCurrentDraft();
    pendingScroll = true;
    pendingScrollTop = null;
    followBottom = true;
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
      if (/^\s*\//.test(pending.text)) {
        // 斜杠命令不会作为用户消息写进会话，没法靠「看到它落盘」来清除，发送成功就直接移除。
        const rest = list.filter((entry) => entry.id !== pending.id);
        if (rest.length) pendingBySpace.set(pending.spaceId, rest);
        else pendingBySpace.delete(pending.spaceId);
      } else {
        if (item) item.state = 'queued';
        const current = chat && chat.spaceId === pending.spaceId ? chat.messages : [];
        reconcilePending(pending.spaceId, current);
      }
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
        saveCurrentDraft();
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

  // Card header: drag to move.
  // 标题条：按下交给原生窗口做系统拖动（performDrag），跟手顺滑。
  document.querySelectorAll('.drag-handle').forEach((handle) => {
    handle.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      if (event.target.closest && event.target.closest('button')) return;
      event.preventDefault();
      post({ type: 'dragStart', x: event.clientX, y: event.clientY });
    });
  });

  document.getElementById('close-btn').addEventListener('click', () => { flushDraft(); post({ type: 'closeDialog' }); });

  if (pinBtn) {
    pinBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      const next = pinBtn.getAttribute('aria-pressed') !== 'true';
      pinBtn.setAttribute('aria-pressed', next ? 'true' : 'false');
      pinBtn.title = next ? '取消固定' : '固定在最上层';
      pinBtn.setAttribute('aria-label', next ? '取消固定' : '固定在最上层');
      post({ type: 'setPinned', pinned: next });
    });
  }
  window.onAckedDone = (obj) => {
    ackedDone = (obj && typeof obj === 'object') ? obj : {};
    renderedSpacesKey = '';
    renderSpaces();
  };
  window.onToolImage = (payload) => {
    if (!payload || !payload.toolCallId) return;
    while (toolImages.size >= 8) toolImages.delete(toolImages.keys().next().value);
    toolImages.set(payload.toolCallId, payload.image);
    const img = pendingToolImages.get(payload.toolCallId);
    if (img) { img.src = payload.image; pendingToolImages.delete(payload.toolCallId); }
  };

  // Swift 把切换模型/思考强度的结果送回来：失败就还原成原来的显示并提示。
  window.onCommandResult = (result) => {
    if (!result || !pendingCommand || result.id !== pendingCommand.id) return;
    const prev = pendingCommand.prev;
    pendingCommand = null;
    if (result.ok) {
      if (composerErrorEl.textContent.startsWith('切换')) composerErrorEl.hidden = true;
    } else {
      if (prev && chat) {
        chat.model = prev.model;
        chat.modelProvider = prev.provider;
        chat.thinking = prev.thinking;
      }
      composerErrorEl.textContent = (result.kind === 'model' ? '切换模型失败：' : '切换思考强度失败：') + '终端没有响应，请到终端里切换';
      composerErrorEl.hidden = false;
    }
    lastMetaOptionsKey = '';
    renderMeta();
  };

  window.onPinned = (pinned) => {
    if (!pinBtn) return;
    const on = Boolean(pinned);
    pinBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
    pinBtn.title = on ? '取消固定' : '固定在最上层';
    pinBtn.setAttribute('aria-label', on ? '取消固定' : '固定在最上层');
  };

  const toggleWorkspacePopover = (event) => {
    event.stopPropagation();
    closeMetaPopover();
    closeTodoPopover();
    if (popoverOpen) closePopover();
    else openPopover(event.currentTarget);
  };
  workspaceBtn.addEventListener('click', toggleWorkspacePopover);
  if (startWorkspaceBtn) startWorkspaceBtn.addEventListener('click', toggleWorkspacePopover);

  modelBtn.addEventListener('click', (event) => {
    event.stopPropagation();
    if (!modelBtn.disabled) openMetaPopover('model', modelBtn);
  });

  thinkingBtn.addEventListener('click', (event) => {
    event.stopPropagation();
    if (!thinkingBtn.disabled) openMetaPopover('thinking', thinkingBtn);
  });

  if (startModelBtn) {
    startModelBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      if (!startModelBtn.disabled) openMetaPopover('model', startModelBtn);
    });
  }
  if (startThinkingBtn) {
    startThinkingBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      if (!startThinkingBtn.disabled) openMetaPopover('thinking', startThinkingBtn);
    });
  }
  if (startInputEl) {
    startInputEl.addEventListener('input', () => {
      autoGrowStart();
      if (startErrorEl) startErrorEl.hidden = true;
      saveCurrentDraft();
      updateSuggest(startInputEl);
    });
    startInputEl.addEventListener('paste', handleImagePaste);
    startInputEl.addEventListener('keydown', (event) => {
      if (handleSuggestKey(event, startInputEl)) return;
      if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
        event.preventDefault();
        submitStart();
      }
    });
  }

  todoBtn.addEventListener('click', (event) => {
    event.stopPropagation();
    if (todoBtn.disabled) return;
    if (todoOpen) {
      closeTodoPopover();
      return;
    }
    closePopover();
    closeMetaPopover();
    todoOpen = true;
    todoPopover.hidden = false;
    todoBtn.setAttribute('aria-expanded', 'true');
    renderTodoList();
  });

  document.addEventListener('pointerdown', (event) => {
    if (suggest && !event.target.closest('#suggest') && event.target !== suggest.el) closeSuggest();
    if (metaOpen && !event.target.closest('#meta-popover') && !event.target.closest('#model-btn') && !event.target.closest('#thinking-btn') && !event.target.closest('#start-model-btn') && !event.target.closest('#start-thinking-btn')) {
      closeMetaPopover();
    }
    if (todoOpen && !event.target.closest('#todo-popover') && !event.target.closest('#todo-btn')) {
      closeTodoPopover();
    }
    if (!popoverOpen) return;
    if (event.target.closest('#workspace-popover') || event.target.closest('#workspace-btn') || event.target.closest('#start-workspace-btn')) return;
    closePopover();
  });

  let smoothTarget = null;
  let smoothFrame = 0;
  const stepSmoothScroll = () => {
    if (smoothTarget === null) { smoothFrame = 0; return; }
    const current = messagesEl.scrollTop;
    const diff = smoothTarget - current;
    if (Math.abs(diff) < 0.5) {
      messagesEl.scrollTop = smoothTarget;
      smoothTarget = null;
      smoothFrame = 0;
      return;
    }
    messagesEl.scrollTop = current + diff * 0.28;
    smoothFrame = requestAnimationFrame(stepSmoothScroll);
  };
  // 鼠标滚轮（按行滚动）做缓动；触控板原生已是平滑像素滚动，不拦截。
  messagesEl.addEventListener('wheel', (event) => {
    if (event.ctrlKey || event.deltaMode !== 1) return;
    event.preventDefault();
    pointerDown = false;
    if (event.deltaY < 0) { followBottom = false; pendingScrollTop = null; }
    const maxTop = Math.max(0, messagesEl.scrollHeight - messagesEl.clientHeight);
    const base = smoothTarget === null ? messagesEl.scrollTop : smoothTarget;
    smoothTarget = Math.max(0, Math.min(maxTop, base + event.deltaY * 48));
    if (!smoothFrame) smoothFrame = requestAnimationFrame(stepSmoothScroll);
  }, { passive: false });
  messagesEl.addEventListener('wheel', (event) => {
    if (event.deltaMode === 1 && event.deltaY < 0) followBottom = false;
  }, { passive: true });

  messagesEl.addEventListener('pointerdown', () => { pointerDown = true; smoothTarget = null; });
  // 在消息区外按下（如底栏模型按钮）时清掉拖选标志，避免遗留 pointerDown 卡住重绘/交互。
  document.addEventListener('pointerdown', (event) => {
    if (!messagesEl.contains(event.target)) {
      pointerDown = false;
      smoothTarget = null;
    }
  }, true);
  let minimapFrame = 0;
  const scheduleMinimapActive = () => {
    if (minimapFrame) return;
    minimapFrame = requestAnimationFrame(() => {
      minimapFrame = 0;
      followBottom = messagesEl.scrollTop + messagesEl.clientHeight >= messagesEl.scrollHeight - 80;
      rememberScroll(state && state.selectedSpaceId);
      updateMinimapActive();
      // 回到最底：收起“有新消息”提示。
      if (newMsgBtn && messagesEl.scrollTop + messagesEl.clientHeight >= messagesEl.scrollHeight - 30) {
        newMsgBtn.hidden = true;
      }
      // 滚到顶自动加载更早的历史。
      if (messagesEl.scrollTop <= 24 && messagesEl.scrollHeight > messagesEl.clientHeight + 24) requestOlderMessages();
    });
  };
  messagesEl.addEventListener('scroll', scheduleMinimapActive, { passive: true });
  if (window.ResizeObserver) {
    new ResizeObserver(() => updateMinimap()).observe(messagesEl);
  }
  window.addEventListener('resize', () => {
    if (popoverOpen) positionPopoverAbove(workspacePopover, workspaceAnchor, 202);
    if (metaOpen) positionPopoverAbove(metaPopover, metaAnchor, 200);
  });

  if (newMsgBtn) {
    newMsgBtn.addEventListener('click', () => {
      newMsgBtn.hidden = true;
      followBottom = true;
      messagesEl.scrollTo({ top: messagesEl.scrollHeight, behavior: 'smooth' });
    });
  }
  const releasePointer = () => {
    pointerDown = false;
    if (!pendingChatRender) return;
    // 放到下一拍，先让点击（如过程组展开）落完再重建。
    setTimeout(() => {
      if (!pendingChatRender || messageSelectionActive()) return;
      pendingChatRender = false;
      renderChat();
    }, 0);
  };
  document.addEventListener('pointerup', releasePointer);
  document.addEventListener('pointercancel', releasePointer);
  window.addEventListener('blur', releasePointer);
  window.addEventListener('pagehide', flushDraft);
  window.addEventListener('beforeunload', flushDraft);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flushDraft(); });
  document.addEventListener('selectionchange', () => {
    if (!pendingChatRender || pointerDown || messageSelectionActive()) return;
    pendingChatRender = false;
    renderChat();
  });

  inputEl.addEventListener('input', () => {
    if (!historyNavigating) historyIndex = -1;
    autoGrow();
    composerErrorEl.hidden = true;
    updateComposer();
    saveCurrentDraft();
    updateSuggest(inputEl);
  });
  inputEl.addEventListener('paste', handleImagePaste);
  inputEl.addEventListener('keydown', (event) => {
    if (handleSuggestKey(event, inputEl)) return;
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
      event.preventDefault();
      sendMessage();
      return;
    }
    if (!suggest && !event.shiftKey && !event.altKey && !event.metaKey && !event.ctrlKey
        && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
      const space = selectedSpace();
      const list = space ? (inputHistoryBySpace.get(space.id) || []) : [];
      if (!list.length) return;
      const start = inputEl.selectionStart == null ? inputEl.value.length : inputEl.selectionStart;
      const end = inputEl.selectionEnd == null ? inputEl.value.length : inputEl.selectionEnd;
      let next = null;
      if (event.key === 'ArrowUp' && start === 0 && end === 0) {
        if (historyIndex === -1) {
          historyDraft = inputEl.value;
          historyIndex = list.length - 1;
          next = list[historyIndex];
        } else if (historyIndex > 0) {
          historyIndex -= 1;
          next = list[historyIndex];
        } else {
          next = list[0];
        }
      } else if (event.key === 'ArrowDown' && historyIndex >= 0
          && start === inputEl.value.length && end === inputEl.value.length) {
        if (historyIndex < list.length - 1) {
          historyIndex += 1;
          next = list[historyIndex];
        } else {
          historyIndex = -1;
          next = historyDraft;
        }
      }
      if (next !== null) {
        event.preventDefault();
        historyNavigating = true;
        inputEl.value = next;
        const pos = next.length;
        if (inputEl.setSelectionRange) inputEl.setSelectionRange(pos, pos);
        inputEl.dispatchEvent(new Event('input', { bubbles: true }));
        historyNavigating = false;
      }
    }
  });
  if (sendStopBtn) {
    sendStopBtn.addEventListener('click', () => {
      if (!sendStopBtn.disabled) sendMessage();
    });
  }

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
      if (metaOpen) closeMetaPopover();
      else if (todoOpen) closeTodoPopover();
      else if (popoverOpen) closePopover();
      else if (suggest) closeSuggest();
      else if (isTaskWorking()) stopTask();
      else {
        flushDraft();
        post({ type: 'closeDialog' });
      }
    }
  });

  setInterval(() => {
    document.querySelectorAll('.process-dur[data-start]').forEach((node) => {
      const start = Number(node.dataset.start || 0);
      if (!start) return;
      node.textContent = formatDuration(Date.now() - start, true);
    });
  }, 1000);

  function onEarlier(payload) {
    earlierLoading = false;
    if (!payload || !state || payload.spaceId !== state.selectedSpaceId) return;
    const existing = new Set(olderMessages.map((m) => m.id));
    const incoming = (payload.messages || []).filter((m) => !existing.has(m.id));
    const beforeHeight = messagesEl.scrollHeight;
    const beforeTop = messagesEl.scrollTop;
    olderMessages = incoming.concat(olderMessages);
    moreEarlier = Boolean(payload.hasEarlier);
    if (chat) {
      const entry = chatCache.get(chat.spaceId);
      if (entry) touchChatCache(chat.spaceId, { ...entry, olderMessages: olderMessages.slice(), moreEarlier, at: Date.now() });
    }
    suppressEnterOnce = true;
    suppressNewMsgOnce = true;
    lastChatRenderKey = '';
    renderChat();
    // 上面插入新内容后把视口锚在原处，不跳。
    messagesEl.scrollTop = beforeTop + (messagesEl.scrollHeight - beforeHeight);
  }

  window.onEarlier = onEarlier;
  window.onFileCompletions = (payload) => {
    if (!payload) return;
    filePending = null;
    if (payload.spaceId) fileCache[payload.spaceId] = payload.files || [];
    const ae = document.activeElement;
    if (ae === inputEl || ae === startInputEl) updateSuggest(ae);
  };
  window.onLiveStream = (payload) => {
    pendingLivePayload = payload;
    if (pendingLiveFrame) return;
    pendingLiveFrame = requestAnimationFrame(() => {
      pendingLiveFrame = 0;
      const current = pendingLivePayload;
      pendingLivePayload = null;
      let next = null;
      if (current && current.message) {
        const space = selectedSpace();
        if (space && current.spaceId === space.id) next = current.message;
      }
      if (liveSig(next) === liveSig(liveStream)) return;
      applyLiveStream(next);
    });
  };
  window.onStartResult = onStartResult;
  window.onPasteImage = onPasteImage;
  window.onDrafts = (obj) => {
    const saved = (obj && typeof obj === 'object') ? obj : {};
    drafts = Object.assign({}, saved, drafts);
    const space = selectedSpace();
    const el = space ? (space.terminal ? inputEl : startInputEl) : null;
    if (!el || !el.value) applyDraftForSpace();
    else saveCurrentDraft();
  };
  window.applyState = applyState;
  window.applyChat = applyChat;
  window.onSendResult = onSendResult;
  window.onAnswerResult = onAnswerResult;
  window.onDialogShown = onDialogShown;
  window.setExpanded = setExpanded;
  window.finishCollapse = finishCollapse;

  if (window.__DIALOG_ONLY__) document.body.classList.add('expanded');
  updateComposer();
  post({ type: 'loadDrafts' });
  post({ type: 'ready' });
})();
