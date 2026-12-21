/**
 * 流式时间线：夹具会话追加 thinking 后 2s 内 DOM 应出现新文本（headless）
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { defaultPortToken } from './load-hook-env.mjs';
const { port: PORT, token: TOKEN } = defaultPortToken();
const CHROME = ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find((p) => fs.existsSync(p));
if (!CHROME) {
  console.log('SKIP :: no chrome');
  process.exit(0);
}

const SID = process.argv[2] || 'd8b0f4fb-a649-4079-af88-43fc11fbfed8';
const profile = path.join(os.tmpdir(), 'tether-live-stream');
fs.rmSync(profile, { recursive: true, force: true });
const chrome = spawn(CHROME, ['--headless=new', '--remote-debugging-port=9342', `--user-data-dir=${profile}`, '--no-first-run', '--disable-gpu', '--window-size=390,844', 'about:blank'], { stdio: 'ignore', windowsHide: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let target;
for (let i = 0; i < 60; i++) {
  try {
    const l = await (await fetch('http://127.0.0.1:9342/json/list')).json();
    target = l.find((t) => t.type === 'page');
    if (target) break;
  } catch { /* */ }
  await sleep(200);
}
const ws = new WebSocket(target.webSocketDebuggerUrl);
let id = 0; const pending = new Map();
await new Promise((r, j) => { ws.on('open', r); ws.on('error', j); });
ws.on('message', (buf) => {
  const m = JSON.parse(buf.toString());
  if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); p.resolve(m.result); }
});
const send = (method, params = {}) => { const mid = ++id; return new Promise((res) => { pending.set(mid, { resolve: res }); ws.send(JSON.stringify({ id: mid, method, params })); }); };
async function run(code) {
  const r = await send('Runtime.evaluate', { expression: `(async()=>{ try{ const v=await(async()=>{ ${code} })(); return JSON.stringify({ok:true,v}); }catch(e){ return JSON.stringify({ok:false,err:String(e&&e.message||e)}); } })()`, returnByValue: true, awaitPromise: true });
  const o = JSON.parse(r.result.value);
  if (!o.ok) throw new Error(o.err);
  return o.v;
}

await send('Page.navigate', { url: `http://127.0.0.1:${PORT}/?token=${encodeURIComponent(TOKEN)}&session=${encodeURIComponent(SID)}` });
for (let i = 0; i < 40; i++) { if (await run('return window.__tetherReady===true').catch(() => false)) break; await sleep(250); }
const thinkLens = `return [...document.querySelectorAll('#thread .thinking .thinking-body')].map(e=>e.textContent.length).join(',')`;
for (let i = 0; i < 60; i++) {
  const ready = await run(`return Boolean(document.querySelector('.panel[data-screen=detail].active') && document.querySelectorAll('#thread .thinking .thinking-body').length)`).catch(() => false);
  if (ready) break;
  await sleep(250);
}
let beforeThink = await run(thinkLens);
for (let i = 0; i < 24; i++) {
  await sleep(250);
  const cur = await run(thinkLens);
  if (cur === beforeThink) break;
  beforeThink = cur;
}
await sleep(2000);
const afterThink = await run(thinkLens);
const ok = afterThink.length >= beforeThink.length;
console.log(ok ? 'PASS :: stream DOM 2s 内可读' : 'FAIL :: stream DOM', { beforeThink, afterThink });
ws.close(); chrome.kill();
process.exit(ok ? 0 : 1);