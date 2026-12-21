import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import WebSocket from 'ws';
import { defaultPortToken } from './load-hook-env.mjs';

const { port: PORT, token: TOKEN } = defaultPortToken();
const CHROME = ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find((p) => fs.existsSync(p));
const CDP = 9362;
const profile = path.join(os.tmpdir(), 'tether-order-e2e');
fs.rmSync(profile, { recursive: true, force: true });
const chrome = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${CDP}`, `--user-data-dir=${profile}`, '--no-first-run', '--disable-gpu', '--window-size=1440,900', 'about:blank'], { stdio: 'ignore', windowsHide: true });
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

function hashId(s) {
  let h = 0;
  const x = String(s);
  for (let i = 0; i < x.length; i += 1) h = ((h << 5) - h) + x.charCodeAt(i);
  return `h${Math.abs(h)}`;
}
function itemKey(it) {
  if (it?.id) return String(it.id);
  if (it?.messageId) return `msg:${it.messageId}`;
  if (it?._i != null) return `local:${it._i}`;
  const text = String(it.text || it.body || it.cmd || '').slice(0, 200);
  return `${it.kind || 'x'}:${hashId(text)}`;
}
function textSnippet(it) {
  const t = String(it.text || it.body || it.cmd || '').trim();
  return t.slice(0, 20);
}

const isFixtureSession = (s) => s.model === 'test' || String(s.last?.text || '').includes('TETHER_RT_');
const list = await (await fetch(`http://127.0.0.1:${PORT}/api/sessions`, { headers: { Authorization: `Bearer ${TOKEN}` } })).json();
const claude = (list.sessions || []).filter((s) => s.tool === 'claude' && !isFixtureSession(s));
let picked = null;
let streamData = null;
const candidates = claude.slice(0, 5);
for (const s of candidates) {
  const stream = await (await fetch(`http://127.0.0.1:${PORT}/api/sessions/${encodeURIComponent(s.id)}/stream?limit=200`, { headers: { Authorization: `Bearer ${TOKEN}` } })).json();
  const n = (stream.items || []).length;
  if (n >= 120) {
    picked = s;
    streamData = stream;
    break;
  }
  if (!picked || n > (streamData?.items?.length || 0)) {
    picked = s;
    streamData = stream;
  }
}
if (!picked) {
  console.log('FAIL :: 无可用 Claude 会话');
  ws.close(); chrome.kill();
  process.exit(1);
}
const streamItems = streamData.items || [];
const lastItem = streamItems[streamItems.length - 1];
const expectedKey = lastItem ? itemKey(lastItem) : '';
const expectedText = lastItem ? textSnippet(lastItem) : '';
console.log('目标会话:', picked.id, '| stream items:', streamItems.length, '| lastKey:', expectedKey);

await send('Runtime.enable'); await send('Page.enable');
await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });

await send('Page.navigate', { url: `http://127.0.0.1:${PORT}/?token=${TOKEN}&session=${picked.id}` });
for (let i = 0; i < 40; i++) { if (await run('return window.__tetherReady === true').catch(() => false)) break; await sleep(250); }
for (let i = 0; i < 80; i++) {
  const n = await run('return document.querySelectorAll("#thread [data-item-key]").length').catch(() => 0);
  if (n > 0) break;
  await sleep(150);
}
await sleep(1500);

const minExpected = Math.min(200, streamItems.length);
const snap = await run(`return (() => {
  const keys = [...document.querySelectorAll("#thread [data-item-key]")];
  const last = keys[keys.length - 1];
  const scroll = document.getElementById("detailScroll") || document.querySelector('.panel[data-screen="detail"] .scroll');
  const gap = scroll ? scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight : 999;
  return {
    keyCount: keys.length,
    lastKey: last ? last.dataset.itemKey : '',
    lastText: last ? (last.textContent || '').trim().slice(0, 80) : '',
    gap,
  };
})()`);

const countFloor = Math.floor(minExpected * 0.85);
ok('线程条目数量合理', snap.keyCount > 0 && (streamItems.length < 50 || snap.keyCount >= countFloor), {
  dom: snap.keyCount, stream: streamItems.length, countFloor,
});
if (lastItem?.id || lastItem?.messageId) {
  ok('最后一条 DOM 的 itemKey 与 stream 末条一致', snap.lastKey === expectedKey, {
    expected: expectedKey, actual: snap.lastKey,
  });
} else if (expectedText) {
  const needle = expectedText.slice(0, Math.min(20, expectedText.length));
  const textOk = needle.length > 0 && snap.lastText.includes(needle);
  ok('最后一条 DOM 含预期文本片段', textOk, { expected: expectedText, actual: snap.lastText.slice(0, 40) });
}
ok('滚动在底部', snap.gap <= 80, { gap: snap.gap });
ok('无 JS 异常', errs.length === 0, errs.slice(0, 2));

console.log(`\n${pass}/${pass + fail} passed`);
ws.close(); chrome.kill();
process.exit(fail ? 1 : 0);