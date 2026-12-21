import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import WebSocket from 'ws';
import { defaultPortToken } from './load-hook-env.mjs';

const { port: PORT, token: TOKEN } = defaultPortToken();
const CHROME = ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find((p) => fs.existsSync(p));
const CDP = 9361;
const profile = path.join(os.tmpdir(), 'tether-detail-e2e');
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

// 用一个正在运行的 Claude 会话
const env = JSON.parse(fs.readFileSync(`${os.homedir()}/.tether/hook-env.json`, 'utf8'));
const list = await (await fetch(`http://127.0.0.1:${PORT}/api/sessions`, { headers: { Authorization: `Bearer ${TOKEN}` } })).json();
const isFixtureSession = (s) => s.model === 'test' || String(s.last?.text || '').includes('TETHER_RT_');
const eligible = (list.sessions || []).filter((s) => !isFixtureSession(s));
const e2eSessionId = process.env.TETHER_E2E_SESSION;
const running = e2eSessionId
  ? (list.sessions || []).find((s) => s.id === e2eSessionId)
  : eligible.find((s) => s.tool === 'claude' && s.state === 'running') || eligible.find((s) => s.tool === 'claude');
console.log('目标会话:', running.id, '| state:', running.state);

await send('Page.navigate', { url: `http://127.0.0.1:${PORT}/?token=${TOKEN}&session=${running.id}` });
for (let i = 0; i < 40; i++) { if (await run('return window.__tetherReady === true').catch(() => false)) break; await sleep(250); }
// 等详情渲染
for (let i = 0; i < 80; i++) {
  const n = await run('return document.querySelectorAll("#thread > *").length').catch(() => 0);
  if (n > 0) break;
  await sleep(150);
}
await sleep(1500);

const snap1 = await run(`return {
  sid: window.__tetherState.sessionId,
  name: document.querySelector('#dhName')?.textContent || '',
  thinking: document.querySelectorAll('#thread .thinking').length,
  streaming: document.querySelectorAll('#thread .thinking.streaming').length,
  placeholder: document.querySelectorAll('#thread .thinking.placeholder').length,
  tools: document.querySelectorAll('#thread .tool').length,
  toolKinds: [...document.querySelectorAll('#thread .tool .t-kind')].map((e) => (e.textContent || '').trim()),
  firstTool: document.querySelector('#thread .tool .t-kind')?.textContent || ''
}`);
ok('详情已打开', snap1.sid === running.id, { sid: snap1.sid });
ok('标题不是 uuid', !/^[0-9a-f]{8}-/.test(snap1.name), { name: snap1.name.slice(0, 40) });
ok('有 tool 卡', snap1.tools > 0, { tools: snap1.tools });
// 单个工具是 BASH 很正常（真跑了 shell）。要断言的是「不是所有工具都被错标成 BASH」。
ok('工具徽标不是全 BASH', (snap1.toolKinds || []).some((k) => k && k !== 'BASH') || snap1.tools <= 1, {
  kinds: [...new Set(snap1.toolKinds || [])].slice(0, 6),
  first: snap1.firstTool,
});

// 等 6 秒看是否串台
await sleep(6000);
const snap2 = await run(`return {
  sid: window.__tetherState.sessionId,
  name: document.querySelector('#dhName')?.textContent || '',
  thinking: document.querySelectorAll('#thread .thinking').length,
  streaming: document.querySelectorAll('#thread .thinking.streaming').length,
  placeholder: document.querySelectorAll('#thread .thinking.placeholder').length
}`);
ok('6s 后会话不变（不串台）', snap2.sid === snap1.sid, { before: snap1.sid, after: snap2.sid });
ok('6s 后标题不变', snap2.name === snap1.name, { before: snap1.name.slice(0, 30), after: snap2.name.slice(0, 30) });
ok('思考块可见或运行占位', snap2.thinking > 0 || snap2.streaming > 0 || snap2.placeholder > 0, {
  thinking: snap2.thinking, streaming: snap2.streaming, placeholder: snap2.placeholder,
});

// 运行中应有 streaming 或 placeholder
if (running.state === 'running') {
  ok('运行中有 streaming/占位', snap2.streaming > 0 || snap2.placeholder > 0, {
    streaming: snap2.streaming, placeholder: snap2.placeholder,
  });
}

ok('无 JS 异常', errs.length === 0, errs.slice(0, 2));
console.log(`\n${pass}/${pass + fail} passed`);
ws.close(); chrome.kill();
process.exit(fail ? 1 : 0);