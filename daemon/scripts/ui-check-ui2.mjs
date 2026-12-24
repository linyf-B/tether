/**
 * 验证两个 UI 修复：
 *  1) thinking 头部不含 '?'
 *  2) 输入文字不发送时仍在底部；发送后滚到底
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { defaultPortToken } from './load-hook-env.mjs';

const { port: PORT, token: TOKEN } = defaultPortToken();
const CHROME = ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find((p) => fs.existsSync(p));
if (!CHROME) { console.log('SKIP :: no chrome'); process.exit(0); }

const SID = process.argv[2] || 'd8b0f4fb-a649-4079-af88-43fc11fbfed8';
const CDP = 9347;
const profile = path.join(os.tmpdir(), 'tether-ui2');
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
const ok = (n, c, e) => { c ? (pass++, console.log('PASS ::', n, e !== undefined ? JSON.stringify(e).slice(0, 260) : '')) : (fail++, console.log('FAIL ::', n, e !== undefined ? JSON.stringify(e).slice(0, 300) : '')); };

await send('Runtime.enable'); await send('Page.enable');
await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await send('Page.navigate', { url: `http://127.0.0.1:${PORT}/?token=${TOKEN}&session=${SID}` });
for (let i = 0; i < 40; i++) { if (await run('return window.__tetherReady === true').catch(() => false)) break; await sleep(250); }
// 等详情渲染
for (let i = 0; i < 100; i++) {
  const n = await run('return document.querySelectorAll("#thread > *").length').catch(() => 0);
  if (n > 0) break;
  await sleep(150);
}
await sleep(1200);

// 1) thinking 头部不含 '?'
const heads = await run(`return [...document.querySelectorAll('#thread .thinking .thinking-head span:first-child')].map(e=>e.textContent.trim())`);
const bad = (heads || []).filter((h) => h.includes('?'));
ok('thinking 头部不含问号', bad.length === 0, { total: heads?.length, bad: bad.slice(0, 3), sample: heads?.slice(0, 4) });

// 2) 输入文字不发送时仍在底部
const gapBefore = await run(`const el=document.getElementById('detailScroll'); return el.scrollHeight-el.scrollTop-el.clientHeight`);
await run(`const i=document.getElementById('msgInput'); i.value='[ui-check] typing without send'; i.dispatchEvent(new Event('input',{bubbles:true})); return true;`);
await sleep(500);
let gapAfter = await run(`const el=document.getElementById('detailScroll'); return el.scrollHeight-el.scrollTop-el.clientHeight`);
if (gapAfter >= 120) {
  await sleep(600);
  gapAfter = await run(`const el=document.getElementById('detailScroll'); return el.scrollHeight-el.scrollTop-el.clientHeight`);
}
ok('输入不发送仍在底部', gapAfter < 120, { gapBefore, gapAfter });

// 3) 发送后滚到底（mock fetch，不发真实消息）
await run(`
  window.__origF = window.fetch;
  window.fetch = function (url, opts) {
    const u = String(url);
    if (/\\/api\\/sessions\\/[^/]+\\/(send|queue)$/.test(u) && opts && opts.method === 'POST') {
      return Promise.resolve(new Response(JSON.stringify({ ok: true, streaming: false }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    }
    return window.__origF.apply(this, arguments);
  };
  return true;
`);
// mock 下 GET /queue 也要放行真实请求（loadQueue 会调）
await run(`document.getElementById('sendBtn').click(); return true;`);
await sleep(900);
const gapSend = await run(`const el=document.getElementById('detailScroll'); return el.scrollHeight-el.scrollTop-el.clientHeight`);
ok('发送后滚到底部', gapSend < 120, { gapSend });
await run(`if (window.__origF) window.fetch = window.__origF; return true;`);

ok('无 JS 异常', errs.length === 0, errs.slice(0, 2));
console.log(`\n${pass}/${pass + fail} passed`);
ws.close(); chrome.kill();
process.exit(fail ? 1 : 0);