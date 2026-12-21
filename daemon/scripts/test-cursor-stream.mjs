/**
 * Cursor 流式 run 端到端验证：
 *  1. 起 daemon（隔离 data 目录）
 *  2. 打开一个真实 Cursor 会话
 *  3. POST /send → 立刻返回 streaming:true
 *  4. GET /stream 轮询，应能看到 thinking / tool / agent 增量
 *  5. 结束后 state 变成 done
 */
import { spawn } from 'node:child_process';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DAEMON_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 8811;
const TOKEN = 'streamtest';
const BASE = `http://127.0.0.1:${PORT}`;
const H = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' };
const DATA = path.join(os.tmpdir(), 'tether-cursor-stream-test');
fs.rmSync(DATA, { recursive: true, force: true });
fs.mkdirSync(DATA, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0; let fail = 0;
const ok = (n, c, e) => { c ? (pass++, console.log('PASS ::', n, e !== undefined ? JSON.stringify(e).slice(0, 260) : '')) : (fail++, console.log('FAIL ::', n, e !== undefined ? JSON.stringify(e).slice(0, 400) : '')); };

const daemon = spawn(process.execPath, ['server.js'], {
  cwd: DAEMON_ROOT,
  env: { ...process.env, TETHER_PORT: String(PORT), TETHER_TOKEN: TOKEN, TETHER_PAIR_CODE: 'TTH-STRM', TETHER_DATA: DATA },
  stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
});
let dlog = '';
daemon.stdout.on('data', (d) => { dlog += d.toString(); });
daemon.stderr.on('data', (d) => { dlog += d.toString(); });
await sleep(4000);

// 找一个可发送的 Cursor 会话
const boot = await (await fetch(`${BASE}/api/sessions`, { headers: H })).json();
const cursor = (boot.sessions || []).find((s) => s.tool === 'cursor' && s.canSend);
if (!cursor) {
  console.log('没有可发送的 Cursor 会话，跳过');
  daemon.kill();
  process.exit(2);
}
console.log('目标会话:', cursor.id, cursor.title);
ok('找到可发送的 Cursor 会话', Boolean(cursor), { id: cursor.id });

// 发一条简单指令
const t0 = Date.now();
const sendRes = await fetch(`${BASE}/api/sessions/${encodeURIComponent(cursor.id)}/send`, {
  method: 'POST', headers: H, body: JSON.stringify({ text: '只回复两个字：收到' }),
});
const sendData = await sendRes.json();
const returnMs = Date.now() - t0;
ok('发送立刻返回（流式）', sendData.streaming === true, { ...sendData, returnMs });
ok('发送耗时 < 3s（不阻塞等整轮）', returnMs < 3000, { returnMs });

// 轮询 stream，收集增量
const seen = new Set();
let finalState = null;
let thinkingSeen = false;
let textSeen = false;
let toolSeen = false;
const started = Date.now();
while (Date.now() - started < 120000) {
  const r = await (await fetch(`${BASE}/api/sessions/${encodeURIComponent(cursor.id)}/stream?limit=200`, { headers: H })).json();
  for (const it of r.items || []) {
    const k = `${it.kind}:${it.id}`;
    if (!seen.has(k)) {
      seen.add(k);
      if (it.kind === 'thinking') thinkingSeen = true;
      if (it.kind === 'agent' && it.text) textSeen = true;
      if (it.kind === 'tool') toolSeen = true;
    }
  }
  finalState = r.state;
  if (finalState && finalState !== 'running' && !r.live) break;
  await sleep(700);
}

ok('流式期间收到 thinking 增量', thinkingSeen);
ok('流式期间收到文本产出', textSeen);
ok('结束时状态不再是 running', finalState !== 'running', { finalState });
console.log('收集到条目:', seen.size, '耗时', Date.now() - started, 'ms');

// /stop 也应可用（此处已结束，应返回 ok:false 带原因）
const stopRes = await (await fetch(`${BASE}/api/sessions/${encodeURIComponent(cursor.id)}/stop`, { method: 'POST', headers: H })).json();
ok('stop 在无运行时优雅降级', stopRes.ok === false && Boolean(stopRes.reason), stopRes);

console.log(`\n${pass}/${pass + fail} passed`);
daemon.kill();
if (fail) console.log('\ndaemon log tail:\n' + dlog.slice(-1500));
process.exit(fail ? 1 : 0);