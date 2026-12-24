/**
 * 用本机 Chrome 打开控制台，写入本地登录态后读取界面。
 * 不打印 token、配对码或配对地址。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const chrome = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const port = 9333;
const profile = path.join(os.tmpdir(), 'tether-browser-retest');
const token = String(JSON.parse(fs.readFileSync(path.join(os.homedir(), '.tether', 'hook-env.json'), 'utf8')).TETHER_TOKEN || '');

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitJson(url, tries = 20) {
  for (let i = 0; i < tries; i += 1) {
    const data = await fetch(url).then((r) => r.json()).catch(() => null);
    if (data) return data;
    await sleep(250);
  }
  return null;
}

if (!fs.existsSync(chrome)) {
  console.log(JSON.stringify({ ok: false, reason: 'no-chrome' }));
  process.exit(2);
}

fs.mkdirSync(profile, { recursive: true });
const child = spawn(chrome, [
  `--remote-debugging-port=${port}`,
  `--user-data-dir=${profile}`,
  '--no-first-run',
  '--disable-extensions',
  'about:blank',
], { stdio: 'ignore', detached: true });
child.unref();

const version = await waitJson(`http://127.0.0.1:${port}/json/version`);
if (!version?.webSocketDebuggerUrl) {
  console.log(JSON.stringify({ ok: false, reason: 'chrome-debug' }));
  process.exit(2);
}

const pages = await waitJson(`http://127.0.0.1:${port}/json`);
const page = Array.isArray(pages) ? pages.find((p) => p.type === 'page') : null;
if (!page?.webSocketDebuggerUrl) {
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
    const timer = setTimeout(() => reject(new Error(`timeout ${method}`)), 12000);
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

await send('Page.enable');
await send('Page.navigate', { url: 'http://127.0.0.1:47823/' });
await sleep(800);
await send('Runtime.evaluate', {
  expression: `localStorage.setItem('tether_token', ${JSON.stringify(token)}); location.reload();`,
});
await sleep(1800);
const view = await send('Runtime.evaluate', {
  returnByValue: true,
  expression: `(() => ({
    hash: location.hash,
    screen: document.querySelector('.panel.active')?.getAttribute('data-screen') || '',
    header: ([...document.querySelectorAll('button')].map((b) => b.textContent || '').find((t) => t.includes('待审批')) || '').replace(/\\s+/g, ' ').slice(0, 80),
    sessions: document.querySelectorAll('[data-session-id]').length,
    machine: (document.body.innerText.match(/本机|在线|离线/) || [''])[0],
    loggedIn: Boolean(localStorage.getItem('tether_token')),
  }))()`,
});
const value = view.result?.value || {};
console.log(JSON.stringify({
  ok: Boolean(value.loggedIn) && Number(value.sessions) > 0,
  screen: value.screen || '',
  header: value.header || '',
  sessions: value.sessions || 0,
  loggedIn: Boolean(value.loggedIn),
}));
ws.close();
try { process.kill(child.pid); } catch { /* */ }
