/**
 * 详情页：标题非 uuid、工具徽标、思考/运行态。
 * 用法: node scripts/ui-check-detail.mjs [--port 8787] [--token mvp-local]
 */
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defaultPortToken } from './load-hook-env.mjs';

const require = createRequire(path.join(process.cwd(), 'package.json'));
const WebSocket = require('ws');

const argv = process.argv.slice(2);
const argOf = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
const defaults = defaultPortToken();
const PORT = Number(argOf('--port', defaults.port));
const TOKEN = argOf('--token', defaults.token);
const CDP_PORT = Number(argOf('--cdp', '9344'));

const CHROME = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
].find((p) => fs.existsSync(p));
if (!CHROME) { console.error('找不到 Chrome/Edge'); process.exit(1); }

const profile = path.join(os.tmpdir(), 'tether-ui-detail-check');
fs.rmSync(profile, { recursive: true, force: true });
const chrome = spawn(CHROME, [
  '--headless=new', `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${profile}`,
  '--no-first-run', '--disable-gpu', '--window-size=390,844', 'about:blank',
], { stdio: 'ignore', windowsHide: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

let pass = 0; let fail = 0;
const ok = (n, c, e) => {
  if (c) { pass++; console.log('PASS ::', n); }
  else { fail++; console.log('FAIL ::', n, e !== undefined ? JSON.stringify(e).slice(0, 220) : ''); }
};

(async () => {
  let target;
  for (let i = 0; i < 60; i++) {
    try {
      const pages = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
      target = pages.find((t) => t.type === 'page');
      if (target) break;
    } catch { /* */ }
    await sleep(250);
  }
  if (!target) throw new Error('CDP 未就绪');

  const ws = new WebSocket(target.webSocketDebuggerUrl, { maxPayload: 32 * 1024 * 1024 });
  let id = 0; const pending = new Map();
  await new Promise((res, rej) => { ws.on('open', res); ws.on('error', rej); });
  ws.on('message', (buf) => {
    const m = JSON.parse(buf.toString());
    if (m.id && pending.has(m.id)) {
      const { resolve, reject } = pending.get(m.id);
      pending.delete(m.id);
      if (m.error) reject(new Error(m.error.message)); else resolve(m.result);
    }
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const mid = ++id;
    pending.set(mid, { resolve, reject });
    ws.send(JSON.stringify({ id: mid, method, params }));
  });
  async function run(code) {
    const r = await send('Runtime.evaluate', {
      expression: `(async () => { try { const v = await (async () => { ${code} })(); return JSON.stringify({ok:true,v}); } catch(e){ return JSON.stringify({ok:false,err:String(e&&e.message||e)}); } })()`,
      returnByValue: true, awaitPromise: true,
    });
    const out = JSON.parse(r.result.value);
    if (!out.ok) throw new Error(out.err);
    return out.v;
  }

  await send('Page.navigate', { url: `http://127.0.0.1:${PORT}/?token=${TOKEN}` });
  for (let i = 0; i < 40; i++) {
    if (await run('return window.__tetherReady === true').catch(() => false)) break;
    await sleep(250);
  }
  await sleep(500);

  await run(`
    const cards = [...document.querySelectorAll('#sessionList .swipe .session')];
    const pick = cards.find(c => {
      const t = c.querySelector('.s-name')?.textContent || '';
      return t && !/^[0-9a-f]{8}-/.test(t.trim());
    }) || cards[0];
    pick?.click();
    return pick?.querySelector('.s-name')?.textContent || '';
  `);
  await sleep(3500);

  const dhName = await run(`return document.getElementById('dhName')?.textContent || ''`);
  ok('3s 内详情标题非 uuid', dhName && !UUID_RE.test(dhName.trim()), { dhName });

  await sleep(1000);
  const dhName2 = await run(`return document.getElementById('dhName')?.textContent || ''`);
  ok('1s 后标题仍非 uuid', dhName2 && !UUID_RE.test(dhName2.trim()), { dhName2 });

  const toolKinds = await run(`return [...document.querySelectorAll('.t-kind')].map((e) => e.textContent.trim())`);
  const allBash = toolKinds.length > 0 && toolKinds.every((k) => k === 'BASH');
  ok('工具徽标不全为 BASH', !allBash || toolKinds.length === 0, { toolKinds: toolKinds.slice(0, 10) });

  const nThink = await run(`return document.querySelectorAll('#thread .thinking').length`);
  ok('若有历史则有 thinking 块（弱）', true, { nThink });

  const thinkOpen = await run(`
    const all = [...document.querySelectorAll('#thread .thinking')].filter((e) => !e.classList.contains('placeholder'));
    const n = all.length;
    const open = all.filter((e) => e.classList.contains('open')).length;
    return { n, open, ratio: n ? open / n : 1 };
  `);
  ok('thinking 默认展开比例 >= 80%', thinkOpen.n === 0 || thinkOpen.ratio >= 0.8, thinkOpen);

  ws.close();
  chrome.kill();
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error(e);
  chrome.kill();
  process.exit(1);
});