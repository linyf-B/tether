/**
 * 验证详情渲染稳定：打开会话后等 5 秒，DOM 的 key 顺序和文本必须完全不变。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { defaultPortToken } from './load-hook-env.mjs';

const { port: PORT, token: TOKEN } = defaultPortToken();
const CHROME = ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find((p) => fs.existsSync(p));
const CDP = 9363;
const profile = path.join(os.tmpdir(), 'tether-stable');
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
const ok = (n, c, e) => { c ? (pass++, console.log('PASS ::', n, e !== undefined ? JSON.stringify(e).slice(0, 240) : '')) : (fail++, console.log('FAIL ::', n, e !== undefined ? JSON.stringify(e).slice(0, 320) : '')); };

const env = JSON.parse(fs.readFileSync(`${os.homedir()}/.tether/hook-env.json`, 'utf8'));
const list = await (await fetch(`http://127.0.0.1:${PORT}/api/sessions`, { headers: { Authorization: `Bearer ${TOKEN}` } })).json();
const targets = (list.sessions || []).filter((s) => s.tool === 'claude' || s.origin === 'ide').slice(0, 3);
if (!targets.length) { console.log('SKIP :: 没有可测会话'); process.exit(0); }

await send('Runtime.enable'); await send('Page.enable');
await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });

// 注意：流式 thinking 的「思考 · Ns」计时器每秒变化，属于预期；
// 比较文本时要把它归一化，否则会误判为内容跳动。
const snapExpr = `return {
  sid: window.__tetherState.sessionId,
  name: document.querySelector('#dhName')?.textContent || '',
  keys: [...document.querySelectorAll('#thread [data-item-key]')].map(e => e.dataset.itemKey),
  texts: [...document.querySelectorAll('#thread [data-item-key]')].map(e =>
    (e.textContent || '')
      .replace(/思考中?\\s*·?\\s*\\d+s/g, '思考')   // 归一化计时器
      .replace(/\\s+/g, ' ').trim().slice(0, 40)),
  n: document.querySelectorAll('#thread [data-item-key]').length
}`;

for (const t of targets) {
  await send('Page.navigate', { url: `http://127.0.0.1:${PORT}/?token=${TOKEN}&session=${encodeURIComponent(t.id)}` });
  for (let i = 0; i < 40; i++) { if (await run('return window.__tetherReady === true').catch(() => false)) break; await sleep(250); }
  for (let i = 0; i < 80; i++) {
    const n = await run('return document.querySelectorAll("#thread > *").length').catch(() => 0);
    if (n > 0) break;
    await sleep(150);
  }
  await sleep(1500);

  const a = await run(snapExpr);
  await sleep(5000);
  const b = await run(snapExpr);

  const tag = `[${t.tool}${t.origin ? '/' + t.origin : ''}] ${(t.title || '').slice(0, 20)}`;
  ok(`${tag} 会话不变`, a.sid === b.sid, { before: String(a.sid).slice(0, 12), after: String(b.sid).slice(0, 12) });
  ok(`${tag} 标题不变`, a.name === b.name, { before: a.name.slice(0, 20), after: b.name.slice(0, 20) });

  // 会话运行中时会真实追加新条目，这不算串台。
  // 判定标准：已有的 key 序列必须是新序列的**前缀**，且新条目只出现在末尾。
  const isPrefix = (short, long) => short.every((k, i) => long[i] === k);
  const keyOk = a.keys.length <= b.keys.length && isPrefix(a.keys, b.keys);
  ok(`${tag} key 顺序不变（允许末尾追加）`, keyOk, {
    before: a.keys.slice(0, 3), after: b.keys.slice(0, 3), nA: a.n, nB: b.n, added: b.keys.length - a.keys.length,
  });

  const textOk = a.texts.length <= b.texts.length && isPrefix(a.texts, b.texts);
  ok(`${tag} 文本顺序不变（允许末尾追加）`, textOk, {
    before: a.texts.slice(0, 2), after: b.texts.slice(0, 2), added: b.texts.length - a.texts.length,
  });
}

ok('无 JS 异常', errs.length === 0, errs.slice(0, 2));
console.log(`\n${pass}/${pass + fail} passed`);
ws.close(); chrome.kill();
process.exit(fail ? 1 : 0);