// 界面逻辑的场景测试：用 jsdom 加载 ui.html 和 app.js，按 Swift 实际会调用的顺序推送状态，断言页面结果。
// 运行：cd tests && npm install && node scenarios.js   （或在上层目录执行 sh tests/run-tests.sh）
// 注意：jsdom 没有排版，量不了位置和高度；折叠、位移这类要在真实内核里量的表现由 webkit_probe.swift 负责。
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const RESOURCES = process.env.HERDRFLOAT_RESOURCES || path.join(__dirname, '..', 'Resources');
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const results = [];

function boot() {
  const dom = new JSDOM(fs.readFileSync(path.join(RESOURCES, 'ui.html'), 'utf8'), {
    runScripts: 'outside-only', url: 'https://localhost/', pretendToBeVisual: true,
  });
  const w = dom.window;
  w.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  w.scrollTo = () => {};
  if (!w.matchMedia) w.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  const posted = [];
  w.webkit = { messageHandlers: { bridge: { postMessage: (m) => posted.push(m) } } };
  const errors = [];
  w.addEventListener('error', (e) => errors.push(e.message));
  w.eval(fs.readFileSync(path.join(RESOURCES, 'app.js'), 'utf8'));
  return { w, d: w.document, posted, errors };
}

const models = [{ id: 'm1', provider: 'p', name: 'M1', levels: ['low', 'high'] }, { id: 'm2', provider: 'p', name: 'M2', levels: ['low', 'high'] }];
const space = (status, extra = {}) => Object.assign({ id: 's1', name: 'demo', machine: '', folder: '/tmp/proj', active: true, agents: status ? [{ terminal: 't1', app: 'pi', status }] : [], terminal: status ? 't1' : null, status: status || null }, extra);
const state = (sp, extra = {}) => Object.assign({ selectedSpaceId: 's1', spaces: [sp], machines: {}, cwds: { t1: '/tmp/proj' }, error: '' }, extra);
const chat = (extra = {}) => Object.assign({ spaceId: 's1', terminal: 't1', status: 'working', messages: [], questionnaires: [], error: null, model: 'm1', modelProvider: 'p', thinking: 'high', models, hasEarlier: false }, extra);
const text = (el) => (el ? el.textContent.replace(/\s+/g, ' ').trim() : '');
const lastUserRow = (d) => [...d.querySelectorAll('#messages .msg.user')].pop();
const replies = (d) => [...d.querySelectorAll('#messages .msg.assistant .bubble')].map((b) => text(b));

function type(w, el, value) {
  el.focus();
  el.value = value;
  el.dispatchEvent(new w.Event('input', { bubbles: true }));
}
function key(w, el, name, extra = {}) {
  el.dispatchEvent(new w.KeyboardEvent('keydown', Object.assign({ key: name, bubbles: true, cancelable: true }, extra)));
}
function send(w, d, value) {
  const input = d.querySelector('#input');
  type(w, input, value);
  key(w, input, 'Enter');
}

async function test(name, fn) {
  const ctx = boot();
  try {
    await fn(ctx);
    if (ctx.errors.length) throw new Error('页面报错: ' + ctx.errors[0]);
    results.push([true, name]);
  } catch (err) {
    results.push([false, name + ' — ' + String(err.message).slice(0, 160)]);
  }
}
function check(condition, message) {
  if (!condition) throw new Error(message);
}

(async () => {
  await test('开始页：没有 pi 的工作区显示开始页，回车按所选模型和强度启动', async ({ w, d, posted }) => {
    w.applyState(state(space(null)));
    w.applyChat(chat({ terminal: null }));
    check(d.body.classList.contains('start-mode'), '没有进入开始页');
    type(w, d.querySelector('#start-input'), '你好');
    key(w, d.querySelector('#start-input'), 'Enter');
    const start = posted.find((m) => m.type === 'startAgent');
    check(start && start.text === '你好' && start.model === 'm1' && start.thinking === 'high', '启动参数不对: ' + JSON.stringify(start));
  });

  await test('问卷：显示、禁止直接发消息、选择后提交', async ({ w, d, posted }) => {
    const questionnaires = [{ toolCallId: 'call_q', questions: [{ header: '方案', question: '选哪个？', multiSelect: false, options: [{ label: 'A', description: '甲' }, { label: 'B', description: '乙' }] }] }];
    w.applyState(state(space('blocked')));
    w.applyChat(chat({ status: 'blocked', questionnaires }));
    await wait(40);
    check(text(d.querySelector('#messages')).includes('选哪个？'), '问卷没有显示');
    check(d.querySelector('#send-stop-btn').disabled, '有问卷时发送按钮应该禁用');
    send(w, d, '直接发一句');
    check(!posted.some((m) => m.type === 'send'), '有问卷时不应该把文字发出去');
    const mark = [...d.querySelectorAll('#messages .q-option-label')].find((n) => text(n) === 'A');
    const option = mark && mark.closest('.q-option');
    check(option, '找不到选项 A');
    option.click();
    await wait(20);
    // 单选题点选后直接提交；多选题要点「提交回答」。
    const submit = [...d.querySelectorAll('#messages button')].find((b) => text(b).startsWith('提交'));
    if (submit && !submit.disabled) submit.click();
    await wait(20);
    const answer = posted.find((m) => m.type === 'answerQuestion');
    check(answer && answer.answers[0].optionIndexes[0] === 0, '提交内容不对: ' + JSON.stringify(answer));
  });

  await test('补全：斜杠命令、文件过滤、Esc 关闭、输入法确认候选词的回车不生效', async ({ w, d, posted }) => {
    w.applyState(state(space('idle')));
    w.applyChat(chat({ status: 'idle' }));
    const input = d.querySelector('#input');
    type(w, input, '/');
    await wait(40);
    check(!d.querySelector('#suggest').hidden, '输入 / 后没有出现补全');
    key(w, input, 'Escape');
    await wait(20);
    check(d.querySelector('#suggest').hidden, 'Esc 后补全没有关闭');
    type(w, input, '@re');
    await wait(40);
    w.onFileCompletions({ spaceId: 's1', files: ['readme.md', 'src/render.js', 'notes.txt'] });
    await wait(40);
    const options = [...d.querySelectorAll('#suggest [role=option], #suggest .suggest-item, #suggest button')].map(text);
    check(options.length === 2 && options.includes('readme.md'), '文件补全没有按输入过滤: ' + JSON.stringify(options));
    type(w, input, '你好');
    key(w, input, 'Enter', { keyCode: 229 });
    check(!posted.some((m) => m.type === 'send'), '输入法确认候选词的回车不应该发送');
  });

  await test('发送：消息直接出现、成功后仍是同一行、落盘后换成正式消息且不淡入、失败时退回文字', async ({ w, d, posted }) => {
    w.applyState(state(space('working')));
    w.applyChat(chat({ messages: [{ id: 'u0', role: 'user', ts: 1, text: '之前的话' }] }));
    await wait(40);
    send(w, d, '排队的话');
    const sent = posted.find((m) => m.type === 'send');
    check(sent, '没有发出 send');
    const row = lastUserRow(d);
    check(row && text(row) === '排队的话' && !row.classList.contains('enter'), '发出的消息应该直接出现、不带淡入');
    w.onSendResult({ id: sent.id, ok: true, error: '' });
    await wait(40);
    check(lastUserRow(d) === row, '发送成功后应该还是同一个节点');
    w.applyChat(chat({ messages: [{ id: 'u0', role: 'user', ts: 1, text: '之前的话' }, { id: 'u1', role: 'user', ts: 3, text: '排队的话' }] }));
    await wait(40);
    check(lastUserRow(d) !== row && !lastUserRow(d).classList.contains('enter'), '落盘后应该换成正式消息，且不再淡入');
    send(w, d, '再发一句');
    const failed = posted.filter((m) => m.type === 'send').pop();
    w.onSendResult({ id: failed.id, ok: false, error: 't10m has finished' });
    await wait(40);
    check(d.querySelector('#input').value === '再发一句' && text(d.querySelector('#composer-error')).includes('发送失败'), '发送失败时应该把文字退回输入框并提示');
  });

  await test('斜杠命令：发送成功后不留下「待发送」', async ({ w, d, posted }) => {
    w.applyState(state(space('idle')));
    w.applyChat(chat({ status: 'idle', messages: [{ id: 'u0', role: 'user', ts: 1, text: '你好' }] }));
    await wait(40);
    send(w, d, '/help');
    const sent = posted.find((m) => m.type === 'send');
    w.onSendResult({ id: sent.id, ok: true, error: '' });
    await wait(1350);
    w.applyChat(chat({ status: 'idle', messages: [{ id: 'u0', role: 'user', ts: 1, text: '你好' }, { id: 'a0', role: 'assistant', ts: 2, blocks: [{ type: 'text', text: '帮助内容' }] }] }));
    await wait(40);
    check(!/待发送/.test(text(d.querySelector('#messages'))), '/help 发送后不应该留下待发送气泡');
  });

  await test('加载更早：按顺序插到前面，没有更早时按钮消失', async ({ w, d, posted }) => {
    w.applyState(state(space('idle')));
    w.applyChat(chat({ status: 'idle', hasEarlier: true, messages: [{ id: 'u2', role: 'user', ts: 20, text: '第二轮' }, { id: 'a2', role: 'assistant', ts: 21, blocks: [{ type: 'text', text: '答二' }] }] }));
    await wait(40);
    d.querySelector('.load-earlier').click();
    await wait(20);
    check(posted.some((m) => m.type === 'loadEarlier' && m.beforeId === 'u2'), '没有发出加载更早');
    w.onEarlier({ spaceId: 's1', messages: [{ id: 'u1', role: 'user', ts: 10, text: '第一轮' }, { id: 'a1', role: 'assistant', ts: 11, blocks: [{ type: 'text', text: '答一' }] }], hasEarlier: false });
    await wait(40);
    const order = [...d.querySelectorAll('#messages .msg')].map((n) => text(n).slice(0, 3)).join(' → ');
    check(order === '第一轮 → 答一 → 第二轮 → 答二', '顺序不对: ' + order);
    check(!d.querySelector('.load-earlier'), '没有更早的内容时按钮应该消失');
  });

  await test('错误与草稿：错误能显示，草稿能恢复，切工作区后清空', async ({ w, d, posted }) => {
    w.applyState(state(space('working'), { error: '读不到 Herdr 窗口：超时' }));
    check(text(d.querySelector('#conn-error')) === '读不到 Herdr 窗口：超时', '状态错误没有显示');
    w.applyState(state(space('working')));
    w.applyChat(chat({ error: '读会话失败：磁盘坏了' }));
    await wait(30);
    check(text(d.querySelector('#messages .empty-state')) === '读会话失败：磁盘坏了', '会话错误没有显示');
    w.applyChat(chat({}));
    await wait(30);
    type(w, d.querySelector('#input'), '还没发的草稿');
    await wait(400);
    check(posted.some((m) => m.type === 'saveDraft' && m.text === '还没发的草稿'), '草稿没有保存');
    const again = boot();
    again.w.applyState(state(space('working')));
    again.w.applyChat(chat({}));
    again.w.onDrafts({ s1: '上次留的草稿' });
    await wait(40);
    check(again.d.querySelector('#input').value === '上次留的草稿', '草稿没有恢复');
    if (again.errors.length) throw new Error('页面报错: ' + again.errors[0]);
  });

  const turn = (blocks) => [{ id: 'u1', role: 'user', ts: 100, text: '新问题' }, { id: 'a1', role: 'assistant', ts: 130, blocks }];

  await test('一轮结束：回复停下后留在原处，过程组进入收起过渡，正式消息到了原地换成完整文本', async ({ w, d }) => {
    const blocks = [{ type: 'thinking', text: '思考内容。'.repeat(40) }, { type: 'text', text: '这是最终答复，正在逐字出现' }];
    w.applyState(state(space('working')));
    w.applyChat(chat({ messages: [{ id: 'u1', role: 'user', ts: 100, text: '新问题' }] }));
    await wait(40);
    w.onLiveStream({ spaceId: 's1', message: { id: 'live-stream', role: 'assistant', ts: 105, blocks } });
    await wait(60);
    check(replies(d).length === 1 && d.querySelector('.process-group.running') && d.querySelector('.stream-cursor'), '流式中应该显示回复、运行中的过程组和光标');
    w.applyState(state(space('idle')));
    w.onLiveStream({ spaceId: 's1', message: null });
    await wait(60);
    const body = d.querySelector('.process-group').querySelector(':scope > .process-body');
    check(replies(d).length === 1 && replies(d)[0].includes('最终答复'), '实时流停下后回复不应该消失');
    check(!d.querySelector('.stream-cursor'), '停下后光标应该消失');
    // jsdom 没有排版，量不到旧高度，收起过渡要在真实内核里验（webkit_probe.swift）；这里只验它确实收起了。
    check(body && body.hidden, '停下后过程组应该收起');
    w.applyChat(chat({ status: 'idle', messages: turn([{ type: 'thinking', text: '思考内容。'.repeat(40) }, { type: 'text', text: '这是最终答复，正在逐字出现，现在整段都写完了' }]) }));
    await wait(60);
    check(replies(d).length === 1 && replies(d)[0].endsWith('写完了'), '正式消息到了应该只有一条完整回复: ' + JSON.stringify(replies(d)));
    const prose = d.querySelector('#messages .msg.assistant:last-of-type');
    check(prose && !prose.classList.contains('enter'), '正式消息换上来时不应该再淡入');
  });

  await test('实时去重：新回复的开头和旧回复相同时，不会顶掉旧回复', async ({ w, d }) => {
    const old = '审查后发现并修复了 3 个问题，已发布 **v2.3.81**：\n\n- 第一条\n- 第二条';
    w.applyState(state(space('working')));
    w.applyChat(chat({ messages: [{ id: 'u0', role: 'user', ts: 1, text: '先前的问题' }, { id: 'a0', role: 'assistant', ts: 2, blocks: [{ type: 'text', text: old }] }, { id: 'u1', role: 'user', ts: 3, text: '新的问题' }] }));
    await wait(40);
    w.onLiveStream({ spaceId: 's1', message: { id: 'live-stream', role: 'assistant', ts: Date.now(), blocks: [{ type: 'text', text: '审查后发现并修复了 3 个问题，已发布 **v2.3.' }] } });
    await wait(60);
    check(text(d.querySelector('#messages')).includes('第一条'), '旧回复被顶掉了');
  });

  await test('折叠：点标题收起进入过渡，再点一下反向，子元素的过渡事件不会提前结束它', async ({ w, d }) => {
    const tool = { id: 'c1', name: 'bash', summary: 'ls', state: 'done', detail: 'ls', output: 'a', image: null };
    w.applyState(state(space('working')));
    w.applyChat(chat({ messages: turn([{ type: 'thinking', text: '思考内容' }, { type: 'tool', tool }]) }));
    await wait(40);
    const group = d.querySelector('.process-group');
    const body = group.querySelector(':scope > .process-body');
    check(group.classList.contains('open'), '运行中的过程组应该展开');
    group.querySelector('.process-head').click();
    check(body.dataset.animTo === 'close', '点一下应该开始收起');
    group.querySelector('.process-head').click();
    check(body.dataset.animTo === 'open' && !body.hidden, '再点一下应该反向展开');
    group.querySelector('.process-head').click();
    await wait(30);
    body.firstElementChild.dispatchEvent(new w.TransitionEvent('transitionend', { bubbles: true }));
    check(body.classList.contains('animating'), '子元素冒泡的过渡事件不应该结束收起过渡');
  });

  await test('切换思考强度：点击立即显示，终端没有响应时还原并提示', async ({ w, d, posted }) => {
    w.applyState(state(space('idle')));
    w.applyChat(chat({ status: 'idle' }));
    await wait(40);
    d.querySelector('#thinking-btn').click();
    await wait(30);
    [...d.querySelectorAll('#meta-options .meta-option')].find((o) => text(o).startsWith('低')).click();
    await wait(30);
    check(text(d.querySelector('#thinking-name')) === '思考 低', '点击后应该立即显示新的强度: ' + text(d.querySelector('#thinking-name')));
    const command = posted.find((m) => m.type === 'setThinking');
    w.onCommandResult({ id: command.id, kind: 'thinking', ok: false });
    await wait(30);
    check(text(d.querySelector('#thinking-name')) === '思考 高', '失败后应该还原成原来的强度');
    check(text(d.querySelector('#composer-error')).includes('切换思考强度失败'), '失败后应该有提示');
    d.querySelector('#thinking-btn').click();
    await wait(30);
    [...d.querySelectorAll('#meta-options .meta-option')].find((o) => text(o).startsWith('低')).click();
    await wait(30);
    w.onCommandResult({ id: posted.filter((m) => m.type === 'setThinking').pop().id, kind: 'thinking', ok: true });
    await wait(30);
    check(text(d.querySelector('#thinking-name')) === '思考 低' && d.querySelector('#composer-error').hidden, '成功后应该保持新的强度且没有错误提示');
  });

  await test('工具结果里的图片：展开时才向 Swift 要，拿到后显示', async ({ w, d, posted }) => {
    const tool = { id: 'shot', name: 'read', summary: '/tmp/a.png', state: 'done', detail: '/tmp/a.png', output: '', image: null, hasImage: true };
    w.applyState(state(space('idle')));
    w.applyChat(chat({ status: 'idle', messages: turn([{ type: 'tool', tool }]) }));
    await wait(40);
    check(!posted.some((m) => m.type === 'toolImage'), '没展开就不应该请求图片');
    const head = d.querySelector('.process-group .process-head');
    head.click();
    await wait(40);
    const request = posted.find((m) => m.type === 'toolImage');
    check(request && request.toolCallId === 'shot', '展开后应该按工具编号请求图片');
    const img = d.querySelector('.detail-image');
    check(img && !img.getAttribute('src'), '图片到达前不应该有地址');
    w.onToolImage({ toolCallId: 'shot', image: 'data:image/png;base64,AAAA' });
    check(img.getAttribute('src') === 'data:image/png;base64,AAAA', '图片到达后应该显示出来');
  });

  await test('实时思考：文本变化时原地更新，不重建过程组', async ({ w, d }) => {
    w.applyState(state(space('working')));
    w.applyChat(chat({ messages: [{ id: 'u1', role: 'user', ts: 100, text: '新问题' }] }));
    await wait(40);
    w.onLiveStream({ spaceId: 's1', message: { id: 'live-stream', role: 'assistant', ts: 105, blocks: [{ type: 'thinking', text: '第一段思考' }] } });
    await wait(60);
    const group = d.querySelector('.process-group');
    const body = group.querySelector('.think-body');
    w.onLiveStream({ spaceId: 's1', message: { id: 'live-stream', role: 'assistant', ts: 105, blocks: [{ type: 'thinking', text: '第一段思考，第二段思考' }] } });
    await wait(60);
    check(d.querySelector('.process-group') === group && group.querySelector('.think-body') === body, '思考文本变化时不应该重建过程组');
    check(text(body).includes('第二段思考'), '思考文本应该原地更新: ' + text(body));
    w.onLiveStream({ spaceId: 's1', message: { id: 'live-stream', role: 'assistant', ts: 105, blocks: [{ type: 'thinking', text: '第一段思考，第二段思考' }, { type: 'tool', tool: { id: 'c9', name: 'bash', summary: 'ls', state: 'pending', detail: 'ls', output: '' } }] } });
    await wait(60);
    check(d.querySelector('.process-group') !== group, '多了工具调用后应该重建（结构变了）');
  });

  const failed = results.filter((r) => !r[0]);
  for (const [ok, name] of results) console.log((ok ? '通过  ' : '失败  ') + name);
  console.log(`场景测试：${results.length - failed.length}/${results.length} 通过`);
  process.exit(failed.length ? 1 : 0);
})();
