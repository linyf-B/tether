/**
 * 实时流健壮性：增量补拉、watch 兜底轮询、断线后 HTTP catch-up。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { defaultPortToken } from './load-hook-env.mjs';

const require = createRequire(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'package.json'));
const WebSocket = require('ws');

const { port: PORT, token: TOKEN } = defaultPortToken();
const H = { Authorization: `Bearer ${TOKEN}` };
const BASE = `http://127.0.0.1:${PORT}`;
const WS_URL = `ws://127.0.0.1:${PORT}/ws?token=${encodeURIComponent(TOKEN)}`;

let pass = 0;
let fail = 0;
const ok = (n, c, e) => {
  if (c) { pass += 1; console.log('PASS ::', n, e !== undefined ? JSON.stringify(e).slice(0, 240) : ''); }
  else { fail += 1; console.log('FAIL ::', n, e !== undefined ? JSON.stringify(e).slice(0, 320) : ''); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function assistantLine(tag, uuid) {
  return `${JSON.stringify({
    type: 'assistant',
    uuid: uuid || crypto.randomUUID(),
    parentUuid: null,
    timestamp: new Date().toISOString(),
    message: {
      id: `msg_${Date.now()}`,
      model: 'test',
      content: [{ type: 'text', text: tag }],
    },
  })}\n`;
}

const sessionId = crypto.randomUUID();
const projectKey = 'tether-realtime-resilience-test';
const projectsRoot = path.join(os.homedir(), '.claude', 'projects');
const projectDir = path.join(projectsRoot, projectKey);
const filePath = path.join(projectDir, `${sessionId}.jsonl`);

const cleanup = () => { try { fs.rmSync(projectDir, { recursive: true, force: true }); } catch { /* */ } };
process.on('exit', cleanup);
process.on('SIGINT', () => { cleanup(); process.exit(130); });
process.on('SIGTERM', () => { cleanup(); process.exit(143); });

fs.mkdirSync(projectDir, { recursive: true });
const line0 = assistantLine('TETHER_RT_LINE_0');
fs.writeFileSync(filePath, line0, 'utf8');

const streamUrl = (after) => {
  const q = after ? `after=${encodeURIComponent(after)}&` : '';
  return `${BASE}/api/sessions/${encodeURIComponent(sessionId)}/stream?${q}limit=200`;
};

const fetchStream = async (after) => {
  const r = await fetch(streamUrl(after), { headers: H });
  if (!r.ok) throw new Error(`stream ${r.status}`);
  return r.json();
};

// 1) 全量游标
let boot = await fetchStream('');
ok('临时会话 stream 可读', boot.sessionId === sessionId || boot.items?.length >= 0, { nextCursor: boot.nextCursor });
let cursor = boot.nextCursor || '';

// 2) 断线期间追加 → after 能补到
const line1 = assistantLine('TETHER_RT_LINE_1');
fs.appendFileSync(filePath, line1);
await sleep(400);
const inc1 = await fetchStream(cursor);
const texts1 = (inc1.items || []).map((it) => it.text || '').join('|');
ok('after 游标增量补拉', texts1.includes('TETHER_RT_LINE_1'), { texts1: texts1.slice(0, 120) });
if (inc1.nextCursor) cursor = inc1.nextCursor;

// 3) WS watch + debug watchers
let appends = 0;
let wsNextCursor = cursor;
const ws = await new Promise((resolve, reject) => {
  const sock = new WebSocket(WS_URL);
  sock.on('open', () => {
    sock.send(JSON.stringify({ type: 'watch', sessionId }));
    resolve(sock);
  });
  sock.on('error', reject);
  sock.on('message', (buf) => {
    const m = JSON.parse(buf.toString());
    if (m.type === 'timeline_append' && m.sessionId === sessionId) {
      appends += 1;
      if (m.nextCursor) wsNextCursor = m.nextCursor;
    }
  });
});
await sleep(1500);

const dbg = await (await fetch(`${BASE}/api/debug/watchers`, { headers: H })).json();
const w = (dbg.watchers || []).find((x) => x.sessionId === sessionId);
ok('debug watchers 有订阅', w && w.hasWatcher === true && w.subscribers >= 1, w);

// 4) 追加一行 → WS 收到 timeline_append（兜底轮询 / fs.watch）
const beforeApp = appends;
const line2 = assistantLine('TETHER_RT_LINE_2');
fs.appendFileSync(filePath, line2);
for (let i = 0; i < 10 && appends <= beforeApp; i += 1) await sleep(500);
ok('watch 后追加收到 timeline_append', appends > beforeApp, { beforeApp, appends });

// 5) 断 WS → 再追加 → HTTP after 补拉
ws.close();
await sleep(300);
const cursorAfterWs = wsNextCursor || cursor;
const line3 = assistantLine('TETHER_RT_LINE_3');
fs.appendFileSync(filePath, line3);
await sleep(400);
const inc3 = await fetchStream(cursorAfterWs);
const texts3 = (inc3.items || []).map((it) => it.text || '').join('|');
ok('WS 断开后 stream after 补拉', texts3.includes('TETHER_RT_LINE_3'), { texts3: texts3.slice(0, 120) });

if (fail === 0) console.log('\nPASS');
else console.log('\nFAIL');
console.log(`${pass}/${pass + fail} passed`);
cleanup();
process.exitCode = fail ? 1 : 0;