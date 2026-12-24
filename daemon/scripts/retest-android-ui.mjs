/**
 * 读取模拟器里已打开的 Tether 页面。不打印 token。
 * 先 adb forward tcp:9223 localabstract:webview_devtools_remote_<pid>
 */
const list = await fetch('http://127.0.0.1:9223/json').then((r) => r.json()).catch(() => null);
if (!Array.isArray(list)) {
  console.log(JSON.stringify({ ok: false, reason: 'no-cdp' }));
  process.exit(2);
}
const page = list.find((x) => x.type === 'page' && x.webSocketDebuggerUrl);
if (!page) {
  console.log(JSON.stringify({ ok: false, reason: 'no-page' }));
  process.exit(2);
}
const ws = new WebSocket(page.webSocketDebuggerUrl);
let nextId = 1;
const pending = new Map();
function send(method, params = {}) {
  const id = nextId++;
  ws.send(JSON.stringify({ id, method, params }));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout ${method}`)), 8000);
    pending.set(id, { resolve, reject, timer });
  });
}
ws.addEventListener('message', (ev) => {
  const msg = JSON.parse(String(ev.data));
  if (!msg.id || !pending.has(msg.id)) return;
  const job = pending.get(msg.id);
  pending.delete(msg.id);
  clearTimeout(job.timer);
  if (msg.error) job.reject(new Error(msg.error.message || 'cdp'));
  else job.resolve(msg.result);
});
await new Promise((resolve, reject) => {
  ws.addEventListener('open', resolve);
  ws.addEventListener('error', () => reject(new Error('ws')));
});
const preset = process.argv[2] === 'reload' ? `location.reload()` : process.argv[2] === 'live-stop' ? `(async () => {
  window.tetherGo('sessions');
  await new Promise((r) => setTimeout(r, 500));
  const row = [...document.querySelectorAll('[data-session-id]')].find((el) => String(el.dataset.sessionId || '').includes('757e813f-f2d5-444b-aa11-877428ed5649'));
  if (!row) return { found: false };
  const opener = row.querySelector('button.session') || row;
  opener.click();
  await new Promise((r) => setTimeout(r, 1800));
  const b = document.getElementById('sendBtn');
  const meta = window.__tetherState && window.__tetherState.timelineMeta;
  return {
    found: true,
    title: document.querySelector('.dhead .dh-name') ? document.querySelector('.dhead .dh-name').textContent : '',
    send: b ? b.getAttribute('aria-label') : '',
    state: meta ? meta.state : '',
  };
})()` : process.argv[2] === 'stop-btn' ? `(() => {
  const panel = document.querySelector('.panel.active');
  const b = document.getElementById('sendBtn');
  const meta = window.__tetherState && window.__tetherState.timelineMeta;
  return {
    screen: panel ? panel.getAttribute('data-screen') : '',
    send: b ? b.getAttribute('aria-label') : '',
    state: meta ? meta.state : '',
  };
})()` : process.argv[2] === 'voice-sheet' ? `(() => {
  const b = document.querySelector('[data-sheet="voice"]');
  if (b) b.click();
  const sheet = document.querySelector('#sheet-voice, .sheet.on');
  return { hasVoice: Boolean(b), open: Boolean(document.querySelector('.sheet.on')), title: document.querySelector('.sheet.on .sheet-title')?.textContent || '' };
})()` : process.argv[2] === 'claude-model' ? ` (async () => {
  window.tetherGo('sessions');
  await new Promise((r) => setTimeout(r, 400));
  const more = [...document.querySelectorAll('button')].find((b) => (b.textContent || '').includes('显示更多'));
  if (more) more.click();
  await new Promise((r) => setTimeout(r, 300));
  const row = [...document.querySelectorAll('[data-session-id]')].find((el) => el.dataset.sessionId === '9722b2c1-f2af-4435-a8d9-0b0dd3501cae');
  if (!row) return { found: false };
  const opener = row.querySelector('button.session') || row;
  opener.click();
  await new Promise((r) => setTimeout(r, 1800));
  const btn = document.getElementById('modelSeg');
  if (btn) btn.click();
  await new Promise((r) => setTimeout(r, 1200));
  return {
    found: true,
    title: document.querySelector('.dhead .dh-name')?.textContent || '',
    model: btn ? btn.textContent : '',
    open: Boolean(document.querySelector('#sheet-model.on')),
    note: (document.getElementById('modelPickNote')?.textContent || '').slice(0, 48),
    opts: [...document.querySelectorAll('#modelOptList .opt b')].map((el) => el.textContent),
    params: [...document.querySelectorAll('#modelParamList b')].map((el) => el.textContent),
  };
})()` : null;
const expression = preset || process.argv[2] || `(() => ({
  hash: location.hash,
  screen: document.querySelector('.panel.active')?.getAttribute('data-screen') || null,
  title: document.querySelector('.dhead .dh-name')?.textContent || '',
  header: ([...document.querySelectorAll('button')].map((b) => b.textContent || '').find((t) => t.includes('待审批')) || '').replace(/\\s+/g, ' ').slice(0, 80),
  inboxBadge: document.getElementById('inboxBadge')?.textContent || null,
  cards: document.querySelectorAll('[data-approval-card], .approval').length,
  sendLabel: document.getElementById('sendBtn')?.getAttribute('aria-label') || '',
  model: document.getElementById('modelSeg')?.textContent || '',
  session: (window.__tetherState && window.__tetherState.sessionId) || '',
}))()`;
const result = await send('Runtime.evaluate', { returnByValue: true, expression, awaitPromise: true });
console.log(JSON.stringify(result.result?.value ?? result));
ws.close();
