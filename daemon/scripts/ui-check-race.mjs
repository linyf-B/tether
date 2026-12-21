/**
 * 验证会话详情不「串台」：
 *  1) 打开会话 A，记录标题与首条消息
 *  2) 等待多次 WS 刷新（sessions_changed 等）
 *  3) 断言标题与内容未变
 *  4) 快速切换 A→B，断言最终显示 B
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

const CDP = 9351;
const profile = path.join(os.tmpdir(), 'tether-race-check');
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
const ok = (n, c, e) => { c ? (pass++, console.log('PASS ::', n, e !== undefined ? JSON.stringify(e).slice(0, 240) : '')) : (fail++, console.log('FAIL ::', n, e !== undefined ? JSON.stringify(e).slice(0, 300) : '')); };

await send('Runtime.enable'); await send('Page.enable');
await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await send('Page.navigate', { url: `http://127.0.0.1:${PORT}/?token=${TOKEN}` });
for (let i = 0; i < 40; i++) { if (await run('return window.__tetherReady === true').catch(() => false)) break; await sleep(250); }
await sleep(800);

// 取前两个会话
const ids = await run(`return [...document.querySelectorAll('#sessionList .swipe')].slice(0,2).map(e=>e.dataset.sessionId)`);
if (!ids || ids.length < 2) { console.log('SKIP :: 会话不足 2 个'); ws.close(); chrome.kill(); process.exit(0); }
console.log('测试会话:', ids);

// 打开 A
await run(`document.querySelector('#sessionList .swipe .session').click(); return true;`);
await sleep(3500);
const snapA = await run(`return { id: window.__tetherState.sessionId, name: document.querySelector('#dhName')?.textContent || '', first: document.querySelector('#thread > *')?.textContent?.slice(0,80) || '' }`);
ok('打开会话 A', snapA.id === ids[0], { id: snapA.id, name: snapA.name.slice(0, 30) });

// 触发多次刷新（模拟 sessions_changed / approvals_changed / 8s 巡检）
await run(`
  const ws = window.__tetherState.ws;
  for (let i = 0; i < 5; i++) {
    setTimeout(() => { try { ws.send(JSON.stringify({type:'ping', t:Date.now()})); } catch(e){} }, i * 100);
  }
  // 直接用前端内部函数触发 refreshBootstrap
  if (typeof window.tetherGo === 'function') {
    // 触发两轮 bootstrap（等同于 sessions_changed 的效果）
    fetch('/api/bootstrap', {headers:{Authorization:'Bearer ${TOKEN}'}}).then(r=>r.json()).then(d=>{
      window.__tetherState.bootstrap = d;
    });
  }
  return true;
`);
await sleep(6000);

const snapA2 = await run(`return { id: window.__tetherState.sessionId, name: document.querySelector('#dhName')?.textContent || '', first: document.querySelector('#thread > *')?.textContent?.slice(0,80) || '' }`);
ok('6s 后仍是会话 A（不串台）', snapA2.id === snapA.id, { before: snapA.id, after: snapA2.id });
ok('标题未被覆盖', snapA2.name === snapA.name, { before: snapA.name.slice(0, 40), after: snapA2.name.slice(0, 40) });
ok('首条消息未被覆盖', snapA2.first === snapA.first, { before: snapA.first.slice(0, 50), after: snapA2.first.slice(0, 50) });

// 快速切到 B
await run(`window.tetherGo('sessions'); return true;`);
await sleep(400);
await run(`document.querySelectorAll('#sessionList .swipe .session')[1].click(); return true;`);
await sleep(3500);
const snapB = await run(`return { id: window.__tetherState.sessionId, name: document.querySelector('#dhName')?.textContent || '' }`);
ok('切到会话 B 成功', snapB.id === ids[1], { id: snapB.id, expect: ids[1] });

// 再等一轮刷新，确认 B 不被 A 覆盖
await sleep(5000);
const snapB2 = await run(`return { id: window.__tetherState.sessionId, name: document.querySelector('#dhName')?.textContent || '' }`);
ok('刷新后仍是 B（无回退）', snapB2.id === snapB.id, { before: snapB.id, after: snapB2.id });

ok('无 JS 异常', errs.length === 0, errs.slice(0, 2));
console.log(`\n${pass}/${pass + fail} passed`);
ws.close(); chrome.kill();
process.exit(fail ? 1 : 0);