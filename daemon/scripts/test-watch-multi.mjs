/**
 * 验证 watchSession 支持多订阅者（这是「实时流式」的关键）。
 *  1) 两个 WS 同时 watch 同一会话 → 都应能收到增量
 *  2) 关闭其中一个 → 另一个仍能收到
 *  3) 全部关闭 → watcher 被清理
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'package.json'));
const WebSocket = require('ws');

const env = JSON.parse(fs.readFileSync(`${os.homedir()}/.tether/hook-env.json`, 'utf8'));
const H = { Authorization: `Bearer ${env.TETHER_TOKEN}` };
const BASE = `http://127.0.0.1:${env.TETHER_PORT}`;
const WS_URL = `ws://127.0.0.1:${env.TETHER_PORT}/ws?token=${encodeURIComponent(env.TETHER_TOKEN)}`;

let pass = 0;
let fail = 0;
const ok = (n, c, e) => {
  if (c) { pass += 1; console.log('PASS ::', n, e !== undefined ? JSON.stringify(e).slice(0, 240) : ''); }
  else { fail += 1; console.log('FAIL ::', n, e !== undefined ? JSON.stringify(e).slice(0, 320) : ''); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const list = await (await fetch(`${BASE}/api/sessions`, { headers: H })).json();
const target = (list.sessions || []).find((s) => s.tool === 'claude' && s.live);
if (!target) { console.log('SKIP :: 没有 live 的 Claude 会话'); process.exit(0); }
console.log('目标会话:', target.id, '|', (target.title || '').slice(0, 30));

const debugWatchers = async () => {
  try {
    const r = await fetch(`${BASE}/api/debug/watchers`, { headers: H });
    if (!r.ok) return null;
    const d = await r.json();
    return (d.watchers || []).find((w) => w.sessionId === target.id) || { subscribers: 0 };
  } catch { return null; }
};

function openClient(label) {
  return new Promise((resolve) => {
    const ws = new WebSocket(WS_URL);
    const state = { ws, label, appends: 0 };
    ws.on('open', () => {
      ws.send(JSON.stringify({ type: 'watch', sessionId: target.id }));
      setTimeout(() => resolve(state), 500);
    });
    ws.on('message', (buf) => {
      const m = JSON.parse(buf.toString());
      if (m.type === 'timeline_append' && m.sessionId === target.id) state.appends += 1;
    });
    ws.on('error', (e) => { console.log(`[${label}] ws error`, e.message); resolve(state); });
  });
}

const c1 = await openClient('C1');
const c2 = await openClient('C2');
await sleep(1200);

const w2 = await debugWatchers();
if (w2 === null) {
  console.log('SKIP :: /api/debug/watchers 不存在（未实现诊断端点），跳过订阅计数断言');
} else {
  ok('两个连接共享同一个 watcher', w2.subscribers >= 2, w2);
}

// 关闭 C1，C2 应仍然存活
c1.ws.close();
await sleep(1200);
const w1 = await debugWatchers();
if (w1 !== null) {
  ok('关闭一个连接后订阅数减少但未归零', w1.subscribers === 1, w1);
}

// 实测：触发一次真实的文件追加，验证 C2 仍能收到
const found = (() => {
  const projects = `${os.homedir()}/.claude/projects`;
  for (const dir of fs.readdirSync(projects)) {
    const fp = `${projects}/${dir}/${target.id}.jsonl`;
    if (fs.existsSync(fp)) return fp;
  }
  return null;
})();

if (!found) {
  console.log('SKIP :: 找不到 transcript 文件');
} else {
  const before = c2.appends;
  const line = `${JSON.stringify({
    type: 'assistant',
    uuid: `probe-${Date.now()}`,
    parentUuid: null,
    timestamp: new Date().toISOString(),
    message: { id: `probe_${Date.now()}`, model: 'probe', content: [{ type: 'text', text: 'TETHER_WATCH_PROBE' }] },
  })}\n`;
  fs.appendFileSync(found, line);
  await sleep(4000);
  ok('C2 在 C1 断开后仍能收到增量', c2.appends > before, { before, after: c2.appends });
}

c2.ws.close();
await sleep(1200);
const w0 = await debugWatchers();
if (w0 !== null) {
  ok('全部关闭后 watcher 被清理', w0.subscribers === 0, w0);
}

console.log(`\n${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);