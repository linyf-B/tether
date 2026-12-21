/**
 * 验证 App 的 Markdown 渲染（表格/代码/列表/链接），并截图。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { fileURLToPath } from 'node:url';
import { defaultPortToken } from './load-hook-env.mjs';

const DAEMON_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

const { port: PORT, token: TOKEN } = defaultPortToken();
const CHROME = ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find((p) => fs.existsSync(p));
if (!CHROME) { console.log('SKIP :: no chrome'); process.exit(0); }

const CDP = 9349;
const profile = path.join(os.tmpdir(), 'tether-md-check');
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
const ok = (n, c, e) => { c ? (pass++, console.log('PASS ::', n, e !== undefined ? JSON.stringify(e).slice(0, 300) : '')) : (fail++, console.log('FAIL ::', n, e !== undefined ? JSON.stringify(e).slice(0, 350) : '')); };

await send('Runtime.enable'); await send('Page.enable');
await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await send('Page.navigate', { url: `http://127.0.0.1:${PORT}/?token=${TOKEN}` });
for (let i = 0; i < 40; i++) { if (await run('return window.__tetherReady === true').catch(() => false)) break; await sleep(250); }
await sleep(500);

ok('formatAgentHtml 已挂到 window', await run('return typeof window.__tetherFormatMd === "function"'));

// 用用户截图里的真实内容
const MD = [
  '已完成。',
  '',
  '**Skill 更新：默认产品版本 7.1.5.0 → 7.1.5.1**（`SKILL.md` / `config.json` / `field-map.md`）。',
  '',
  '**企微表 3 条**（版本 7.1.5.1，状态：修复中，修复人：林雨甫）：',
  '',
  '| record_id | 问题 |',
  '| --- | --- |',
  '| ESm8Pe | EXCHANGE_ERROR_MAP 只 put 不 remove |',
  '| n2MKO9 | BodyLogger 对 InputStream readAllBytes 导致后续丢 body |',
  '| GNbdAv | HandleResolvingDataSource ThreadLocal 不清理 → 错池提交 |',
].join('\n');

const html = await run(`return window.__tetherFormatMd(${JSON.stringify(MD)})`);
ok('生成表格结构', html.includes('md-table') && html.includes('<th>record_id</th>'), { len: html.length });
ok('表格有 3 行数据', (html.match(/<tr>/g) || []).length >= 4, { trCount: (html.match(/<tr>/g) || []).length });
ok('行内代码有 md-code', html.includes('md-code'));

// 渲染到页面里看实际样式
await run(`
  const host = document.createElement('div');
  host.id = 'md-test-host';
  host.style.cssText = 'position:fixed;inset:0;z-index:99999;background:var(--screen);padding:16px;overflow:auto';
  host.innerHTML = '<div class="agent-text" style="font-size:13px;line-height:1.6">' + window.__tetherFormatMd(${JSON.stringify(MD)}) + '</div>';
  document.body.appendChild(host);
  return true;
`);
await sleep(500);

const tableCols = await run(`
  const t = document.querySelector('#md-test-host .md-table');
  if (!t) return null;
  const cs = getComputedStyle(t);
  const th = t.querySelector('th');
  return { width: t.getBoundingClientRect().width, borderCollapse: cs.borderCollapse,
           thBg: th ? getComputedStyle(th).backgroundColor : null,
           rows: t.querySelectorAll('tbody tr').length };
`);
ok('表格实际渲染成 table 且有样式', tableCols && tableCols.rows === 3 && tableCols.borderCollapse === 'collapse', tableCols);

const shot = await send('Page.captureScreenshot', { format: 'png' });
fs.writeFileSync(path.join(DAEMON_ROOT, 'public', '_md-preview.png'), Buffer.from(shot.data, 'base64'));

ok('无 JS 异常', errs.length === 0, errs.slice(0, 2));
console.log(`\n${pass}/${pass + fail} passed`);
ws.close(); chrome.kill();
process.exit(fail ? 1 : 0);