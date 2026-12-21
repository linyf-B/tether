/**
 * 会话列表：标题不横向溢出、无 CLICLI 重复标签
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
const CDP_PORT = Number(argOf('--cdp', '9334'));

const CHROME = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
].find((p) => fs.existsSync(p));
if (!CHROME) { console.error('找不到 Chrome/Edge'); process.exit(1); }

const profile = path.join(os.tmpdir(), 'tether-ui-check-list');
fs.rmSync(profile, { recursive: true, force: true });
const chrome = spawn(CHROME, [
  '--headless=new', `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${profile}`,
  '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--window-size=390,844', 'about:blank',
], { stdio: 'ignore', windowsHide: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0; let fail = 0;
const ok = (n, c, e) => {
  if (c) { pass++; console.log('PASS ::', n, e !== undefined ? JSON.stringify(e).slice(0, 220) : ''); }
  else { fail++; console.log('FAIL ::', n, e !== undefined ? JSON.stringify(e).slice(0, 300) : ''); }
};

(async () => {
  let target;
  for (let i = 0; i < 60; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
      target = list.find((t) => t.type === 'page');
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
  function send(method, params = {}) {
    const mid = ++id;
    return new Promise((resolve, reject) => { pending.set(mid, { resolve, reject }); ws.send(JSON.stringify({ id: mid, method, params })); });
  }
  async function run(code) {
    const r = await send('Runtime.evaluate', {
      expression: `(async () => { try { const v = await (async () => { ${code} })(); return JSON.stringify({ok:true,v}); } catch(e){ return JSON.stringify({ok:false,err:String(e&&e.message||e)}); } })()`,
      returnByValue: true, awaitPromise: true,
    });
    const out = JSON.parse(r.result.value);
    if (!out.ok) throw new Error(out.err);
    return out.v;
  }

  await send('Page.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await send('Page.navigate', { url: `http://127.0.0.1:${PORT}/?token=${TOKEN}` });
  for (let i = 0; i < 40; i++) {
    if (await run('return window.__tetherReady === true').catch(() => false)) break;
    await sleep(250);
  }
  await sleep(800);

  const layout = await run(`
    const names = [...document.querySelectorAll('#sessionList .s-name')];
    // 真正的问题是可横向滚动的容器（会出现左右滑动、文字被裁），
    // 而不是 text-overflow:ellipsis 造成的 scrollWidth > clientWidth（那是正常截断）。
    const bad = names.filter((el) => {
      const ox = getComputedStyle(el).overflowX;
      return ox === 'auto' || ox === 'scroll';
    });
    const clicli = [...document.querySelectorAll('#sessionList .s-meta')].filter((el) => /CLICLI/i.test(el.textContent || ''));
    let lineOk = true;
    let lineGap = null;
    if (names[0]) {
      const card = names[0].closest('.session');
      if (card) {
        const cr = card.getBoundingClientRect();
        const nr = names[0].getBoundingClientRect();
        lineGap = Math.round((nr.left - (cr.left + 2)) * 10) / 10;
        lineOk = lineGap >= 16;
      }
    }
    return { n: names.length, bad: bad.length, clicli: clicli.length, lineOk, lineGap,
             sample: names[0] ? { ox: getComputedStyle(names[0]).overflowX, sw: names[0].scrollWidth, cw: names[0].clientWidth } : null };
  `);
  ok('列表有会话卡片', layout.n > 0, layout);
  ok('.s-name 无横向溢出', layout.bad === 0, { bad: layout.bad });
  ok('meta 无 CLICLI', layout.clicli === 0, { clicli: layout.clicli });
  ok('标题与竖线间距 >= 16px', layout.lineOk, { lineGap: layout.lineGap });

  console.log(`\n${pass}/${pass + fail} passed`);
  ws.close();
  chrome.kill();
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error('测试崩溃:', e.message);
  try { chrome.kill(); } catch { /* */ }
  process.exit(1);
});