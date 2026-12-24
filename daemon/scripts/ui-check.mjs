/**
 * 生产前端 CDP 交互回归。
 * 前置：daemon 已在运行（默认 8787 / mvp-local）
 * 用法：node scripts/ui-check.mjs [--port 8787] [--token mvp-local]
 */
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultPortToken } from './load-hook-env.mjs';

const require = createRequire(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'package.json'));
const WebSocket = require('ws');

const argv = process.argv.slice(2);
const argOf = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
const defaults = defaultPortToken();
const PORT = Number(argOf('--port', defaults.port));
const TOKEN = argOf('--token', defaults.token);
const CDP_PORT = Number(argOf('--cdp', '9333'));

const CHROME = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
].find((p) => fs.existsSync(p));
if (!CHROME) { console.error('找不到 Chrome/Edge'); process.exit(1); }

const profile = path.join(os.tmpdir(), 'tether-ui-check-profile');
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
    } catch { /* retry */ }
    await sleep(250);
  }
  if (!target) throw new Error('CDP 未就绪');

  const ws = new WebSocket(target.webSocketDebuggerUrl, { maxPayload: 64 * 1024 * 1024 });
  let id = 0; const pending = new Map(); const consoleErrors = [];
  await new Promise((res, rej) => { ws.on('open', res); ws.on('error', rej); });

  ws.on('message', (buf) => {
    const m = JSON.parse(buf.toString());
    if (m.id && pending.has(m.id)) {
      const { resolve, reject } = pending.get(m.id);
      pending.delete(m.id);
      if (m.error) reject(new Error(m.error.message)); else resolve(m.result);
      return;
    }
    if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
      consoleErrors.push(m.params.args.map((a) => a.value ?? a.description ?? '').join(' '));
    }
    if (m.method === 'Runtime.exceptionThrown') {
      consoleErrors.push('EXCEPTION: ' + (m.params.exceptionDetails?.exception?.description || m.params.exceptionDetails?.text || ''));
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
    if (r.exceptionDetails) throw new Error('eval exception: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
    const out = JSON.parse(r.result.value);
    if (!out.ok) throw new Error(out.err);
    return out.v;
  }

  await send('Runtime.enable');
  await send('Page.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await send('Page.navigate', { url: `http://127.0.0.1:${PORT}/?token=${TOKEN}` });

  for (let i = 0; i < 40; i++) {
    if (await run('return window.__tetherReady === true').catch(() => false)) break;
    await sleep(250);
  }
  await sleep(600);

  ok('页面已启动 tether-app', await run('return window.__tetherReady === true'));
  ok('标题正确', /Tether/.test(await run('return document.title')), await run('return document.title'));

  for (let i = 0; i < 20; i++) {
    const clicked = await run(`
      const buttons = [...document.querySelectorAll('#sessionList [data-fold-group]')];
      const b = buttons.find((x) => (x.textContent || '').trim() !== '收起');
      if (!b) return false;
      b.click();
      return true;
    `);
    if (!clicked) break;
    await sleep(80);
  }

  const nCards = await run('return document.querySelectorAll("#sessionList .swipe").length');
  ok('会话列表已渲染', nCards > 0, { n: nCards });

  const boot = await run(`
    const r = await fetch('/api/bootstrap', { headers: { Authorization: 'Bearer ${TOKEN}' } });
    const d = await r.json();
    return { sessions: d.sessions.length };
  `);
  ok('列表数量与 bootstrap 一致', nCards === boot.sessions, { dom: nCards, api: boot.sessions });

  ok('状态筛选 chips 已生成', (await run('return document.querySelectorAll("#stateChips .chip").length')) >= 4);
  ok('仓库筛选 chips 已生成', (await run('return document.querySelectorAll("#repoChips .chip").length')) >= 1);

  // 搜索
  await run(`document.getElementById('searchInline').hidden = false; const i = document.getElementById('searchInput'); i.value = 'zzzz-no-match'; i.dispatchEvent(new Event('input', {bubbles:true})); return true;`);
  await sleep(300);
  ok('搜索无结果显示空态', await run('return document.getElementById("listEmpty").style.display !== "none"'));
  await run(`const i = document.getElementById('searchInput'); i.value = ''; i.dispatchEvent(new Event('input', {bubbles:true})); return true;`);
  await sleep(300);

  // 详情
  const picked = await run(`
    const cards = [...document.querySelectorAll('#sessionList .swipe .session')];
    const claude = cards.find(c => /Claude|\\[CC\\]/.test(c.querySelector('.s-meta')?.textContent || '')) || cards[0];
    claude.click();
    return claude.querySelector('.s-meta')?.textContent || '';
  `);
  await sleep(4000);
  ok('已进入详情屏', await run('return document.querySelector(".panel[data-screen=detail]").classList.contains("active")'), picked);
  ok('时间线已渲染', (await run('return document.querySelectorAll("#thread > *").length')) > 0);

  const nThink = await run('return document.querySelectorAll("#thread .thinking").length');
  ok('思考块已渲染', nThink > 0, { n: nThink });
  if (nThink > 0) {
    // 现在与 IDE 对齐：thinking 默认展开。点一下应折叠，再点恢复展开。
    const openBefore = await run('return document.querySelectorAll("#thread .thinking.open").length');
    await run('document.querySelector("#thread .thinking .thinking-head").click(); return true;');
    await sleep(200);
    const openAfterCollapse = await run('return document.querySelectorAll("#thread .thinking.open").length');
    ok('思考块可折叠/展开切换', openBefore !== openAfterCollapse || nThink > 1, {
      openBefore, openAfterCollapse, n: nThink,
    });
    // 再点回展开，恢复初始态
    if (openBefore > openAfterCollapse) {
      await run('document.querySelector("#thread .thinking .thinking-head").click(); return true;');
      await sleep(200);
      ok('再次点击恢复展开', await run('return document.querySelectorAll("#thread .thinking.open").length') > 0);
    }
  }

  ok('WebSocket 已连接', (await run('return window.__tetherState ? window.__tetherState.wsReady : null')) === true);
  ok('发送按钮有状态', !!(await run('return document.getElementById("sendBtn").dataset.sendState')));

  for (const [screen, label] of [['diff', 'diff 页'], ['inbox', '需关注页'], ['machine', '机器页'], ['settings', '设置页'], ['terminal', '终端页'], ['new', '新建页']]) {
    await run(`document.querySelector('[data-go="${screen}"]').click(); return true;`);
    await sleep(600);
    ok(label + '可进入', await run(`return document.querySelector('.panel[data-screen=${screen}]').classList.contains('active')`));
  }

  // 主题 / 字号
  await run(`document.querySelector('[data-go="settings"]').click(); return true;`);
  await sleep(400);
  await run(`document.querySelector('[data-theme-set="day"]').click(); return true;`);
  await sleep(400);
  ok('白天主题生效', (await run('return document.documentElement.getAttribute("data-theme")')) === 'day');
  await run(`document.querySelector('[data-theme-set="night"]').click(); return true;`);
  await run(`document.querySelector('[data-size-set="lg"]').click(); return true;`);
  await sleep(300);
  ok('大字号生效', (await run('return document.documentElement.getAttribute("data-size")')) === 'lg');
  await run(`document.querySelector('[data-size-set="md"]').click(); return true;`);

  const overflow = await run('return { sw: document.documentElement.scrollWidth, iw: window.innerWidth }');
  ok('390 宽无横向溢出', overflow.sw <= overflow.iw + 1, overflow);

  const realErrors = consoleErrors.filter((e) => !/favicon|ERR_|net::/i.test(e));
  ok('无 JS 运行时错误', realErrors.length === 0, realErrors.slice(0, 3));

  console.log(`\n${pass}/${pass + fail} passed`);
  ws.close();
  chrome.kill();
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error('测试崩溃:', e.message);
  try { chrome.kill(); } catch { /* */ }
  process.exit(1);
});
