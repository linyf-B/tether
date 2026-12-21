/**
 * 针对用户反馈的额外验证：返回键历史、详情滚底、配对在设置、发送乐观更新。
 */
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'package.json'));
const WebSocket = require('ws');

import { defaultPortToken } from './load-hook-env.mjs';
const { port: PORT, token: TOKEN } = defaultPortToken();
const CDP = 9341;
const CHROME = ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find((p) => fs.existsSync(p));
const profile = path.join(os.tmpdir(), 'tether-ui-extra');
fs.rmSync(profile, { recursive: true, force: true });
const chrome = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${CDP}`, `--user-data-dir=${profile}`, '--no-first-run', '--disable-gpu', '--window-size=390,844', 'about:blank'], { stdio: 'ignore', windowsHide: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let target;
for (let i = 0; i < 60; i++) {
  try { const l = await (await fetch(`http://127.0.0.1:${CDP}/json/list`)).json(); target = l.find((t) => t.type === 'page'); if (target) break; } catch { /* */ }
  await sleep(250);
}
const ws = new WebSocket(target.webSocketDebuggerUrl, { maxPayload: 64 * 1024 * 1024 });
let id = 0; const pending = new Map(); const errs = [];
await new Promise((r, j) => { ws.on('open', r); ws.on('error', j); });
ws.on('message', (buf) => {
  const m = JSON.parse(buf.toString());
  if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result); return; }
  if (m.method === 'Runtime.exceptionThrown') errs.push(m.params.exceptionDetails?.exception?.description || m.params.exceptionDetails?.text);
});
const send = (method, params = {}) => { const mid = ++id; return new Promise((res, rej) => { pending.set(mid, { resolve: res, reject: rej }); ws.send(JSON.stringify({ id: mid, method, params })); }); };
async function run(code) {
  const r = await send('Runtime.evaluate', { expression: `(async () => { try { const v = await (async () => { ${code} })(); return JSON.stringify({ok:true,v}); } catch(e){ return JSON.stringify({ok:false,err:String(e&&e.message||e)}); } })()`, returnByValue: true, awaitPromise: true });
  const o = JSON.parse(r.result.value);
  if (!o.ok) throw new Error(o.err);
  return o.v;
}
let pass = 0, fail = 0;
const ok = (n, c, e) => { c ? (pass++, console.log('PASS ::', n, e !== undefined ? JSON.stringify(e).slice(0, 220) : '')) : (fail++, console.log('FAIL ::', n, e !== undefined ? JSON.stringify(e).slice(0, 300) : '')); };

await send('Runtime.enable'); await send('Page.enable');
await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await send('Page.navigate', { url: `http://127.0.0.1:${PORT}/?token=${TOKEN}` });
for (let i = 0; i < 40; i++) { if (await run('return window.__tetherReady === true').catch(() => false)) break; await sleep(250); }
await sleep(800);

// 1) 进入详情 → 返回键应回到列表（history 有记录）
const beforeLen = await run('return history.length');
await run(`const c=[...document.querySelectorAll('#sessionList .swipe .session')]; c[0] && c[0].click(); return true;`);
await sleep(3500);
ok('进入详情', await run('return document.querySelector(".panel[data-screen=detail]").classList.contains("active")'));
const afterLen = await run('return history.length');
ok('进入详情后 history 增加（返回键可回退）', afterLen > beforeLen, { before: beforeLen, after: afterLen });

// 2) 详情应滚到底部
const atBottom = await run(`const el=document.getElementById('detailScroll'); return { gap: el.scrollHeight - el.scrollTop - el.clientHeight, sh: el.scrollHeight, ch: el.clientHeight };`);
ok('详情默认滚到底部', atBottom.gap < 80, atBottom);

// 3) 返回（history.back）应回到列表而不是退出
await run('history.back(); return true;');
await sleep(800);
ok('history.back() 回到列表', await run('return document.querySelector(".panel[data-screen=sessions]").classList.contains("active")'));

// 4) 设置页有配对区块
await run(`document.querySelector('.tab[data-go="settings"]').click(); return true;`);
await sleep(600);
const hasPair = await run(`return Boolean(document.querySelector('.panel[data-screen=settings] #settingsPair') || document.getElementById('settingsPairRtt') || document.querySelector('.panel[data-screen=settings] #settingsPairQr'))`);
ok('设置页含配对区块', hasPair === true, { hasPair });

// 5) 发送乐观更新（mock fetch，不向真实会话 POST）
await run(`document.querySelector('.tab[data-go="sessions"]').click(); return true;`);
await sleep(500);
const picked = await run(`
  const cards=[...document.querySelectorAll('#sessionList .swipe .session')];
  const c=cards.find(x=>/Claude|\\[CC\\]/.test(x.querySelector('.s-meta')?.textContent||''))||cards[0];
  c.click(); return c.querySelector('.s-meta')?.textContent||'';
`);
await sleep(3000);
const uiTestText = '[ui-test] optimistic bubble';
const sendState = await run(`return document.getElementById('sendBtn')?.dataset.sendState || '';`);
await run(`
  window.__tetherUiOrigFetch = window.fetch;
  window.__tetherFetchLog = [];
  window.__tetherMockQueue = null;
  window.fetch = function (url, opts) {
    const u = String(url);
    const method = (opts && opts.method) || 'GET';
    if (/\\/api\\/sessions\\/[^/]+\\/queue$/.test(u)) {
      if (method === 'POST') {
        window.__tetherFetchLog.push({ url: u, body: opts.body, method });
        try {
          const body = JSON.parse(opts.body || '{}');
          window.__tetherMockQueue = [{ id: 'ui-test-queue', text: body.text || '' }];
        } catch { /* */ }
        return Promise.resolve(new Response(JSON.stringify({ ok: true }), {
          status: 200, headers: { 'Content-Type': 'application/json' },
        }));
      }
      if (method === 'GET' && window.__tetherMockQueue) {
        return Promise.resolve(new Response(JSON.stringify({ queue: window.__tetherMockQueue }), {
          status: 200, headers: { 'Content-Type': 'application/json' },
        }));
      }
    }
    if (/\\/api\\/sessions\\/[^/]+\\/send$/.test(u) && method === 'POST') {
      window.__tetherFetchLog.push({ url: u, body: opts.body, method });
      return Promise.resolve(new Response(JSON.stringify({ ok: true, streaming: false }), {
        status: 200, headers: { 'Content-Type': 'application/json' },
      }));
    }
    return window.__tetherUiOrigFetch.apply(this, arguments);
  };
  return true;
`);
const beforeMsg = await run('return document.querySelectorAll("#thread .msg.user").length');
await run(`const i=document.getElementById('msgInput'); i.value=${JSON.stringify(uiTestText)}; i.dispatchEvent(new Event('input',{bubbles:true})); return true;`);
await run(`document.getElementById('sendBtn').click(); return true;`);
await sleep(700);
const afterMsg = await run('return document.querySelectorAll("#thread .msg.user").length');
const fetchLog = await run('return window.__tetherFetchLog || []');
const threadHasUiTest = await run(`const el=document.getElementById('thread'); return el ? el.textContent.includes(${JSON.stringify(uiTestText)}) : false`);
if (sendState === 'running') {
  const hitQueue = fetchLog.some((e) => /\/queue$/.test(e.url) && e.method === 'POST');
  ok('入队路径走了 /queue', hitQueue, { sendState, fetchLog, beforeMsg, afterMsg, picked });
  ok('入队后 thread 含测试文案', threadHasUiTest, { sendState, threadHasUiTest, picked });
} else {
  const hitSend = fetchLog.some((e) => /\/send$/.test(e.url) && e.method === 'POST');
  ok('发送后立刻出现 user 气泡', afterMsg > beforeMsg, { sendState, beforeMsg, afterMsg, picked });
  ok('发送路径走了 /send', hitSend, { sendState, fetchLog, picked });
}
await run(`
  if (window.__tetherUiOrigFetch) window.fetch = window.__tetherUiOrigFetch;
  delete window.__tetherUiOrigFetch;
  delete window.__tetherFetchLog;
  delete window.__tetherMockQueue;
  return true;
`);

ok('无 JS 异常', errs.length === 0, errs.slice(0, 2));
console.log(`\n${pass}/${pass + fail} passed`);
ws.close(); chrome.kill();
process.exit(fail ? 1 : 0);