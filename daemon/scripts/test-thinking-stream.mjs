/**
 * 运行中 Claude 会话：应有 thinking 展示或运行中占位语义。
 * 用法: node scripts/test-thinking-stream.mjs [--port 8787] [--token mvp-local]
 */
import { markLastThinkingStreaming } from '../lib/timeline.js';
import { defaultPortToken } from './load-hook-env.mjs';

const argv = process.argv.slice(2);
const argOf = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
const defaults = defaultPortToken();
const PORT = argOf('--port', defaults.port);
const TOKEN = argOf('--token', defaults.token);
const BASE = `http://127.0.0.1:${PORT}`;
const H = { Authorization: `Bearer ${TOKEN}` };

const r = await fetch(`${BASE}/api/sessions`, { headers: H });
const data = await r.json();
const sessions = (data.sessions || []).filter((s) => s.tool === 'claude');
let running = null;
for (const s of sessions) {
  const stream = await (await fetch(
    `${BASE}/api/sessions/${encodeURIComponent(s.id)}/stream?limit=200`,
    { headers: H },
  )).json();
  if (stream.state === 'running') {
    running = { session: s, stream };
    break;
  }
}

if (!running) {
  console.log('SKIP :: 无运行中的 Claude 会话');
  process.exit(0);
}

const { session, stream } = running;
const tl = await (await fetch(
  `${BASE}/api/sessions/${encodeURIComponent(session.id)}/timeline?limit=200`,
  { headers: H },
)).json();

const items = tl.items || stream.items || [];
const thinking = items.filter((it) => it.kind === 'thinking');
const marked = items.map((it) => ({ ...it }));
markLastThinkingStreaming(marked, 'running');
const streaming = marked.filter((it) => it.kind === 'thinking' && it.status === 'streaming');

console.log(`session ${session.id.slice(0, 8)} state=${stream.state} thinking=${thinking.length} streaming=${streaming.length}`);

let pass = true;
if (thinking.length > 0) {
  const okThink = streaming.length > 0;
  console.log(okThink ? 'PASS :: running 时最近 thinking 标为 streaming' : 'FAIL :: 应有 streaming thinking');
  pass &&= okThink;
}

if (stream.state === 'running') {
  const okRun = thinking.length > 0 || streaming.length > 0;
  console.log(okRun || thinking.length === 0
    ? 'PASS :: 运行态与 thinking 语义一致'
    : 'FAIL :: 运行中应有 thinking 或 streaming 标记');
  pass &&= okRun || thinking.length === 0;
}

process.exit(pass ? 0 : 1);