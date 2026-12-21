/**
 * acp-sessions 列表与 IDE 会话 send 拦截
 * 用法：node scripts/test-acp.mjs [--port 8787] [--token mvp-local]
 */
import { listAcpSessions, getAcpUuidSet } from '../lib/acp-sessions.js';
import { readAcpMessages } from '../lib/cursor-acp-sqlite.js';
import { defaultPortToken } from './load-hook-env.mjs';

const argv = process.argv.slice(2);
const argOf = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
const defaults = defaultPortToken();
const PORT = argOf('--port', defaults.port);
const TOKEN = argOf('--token', defaults.token);
const BASE = `http://127.0.0.1:${PORT}`;
const H = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' };

let pass = 0;
let fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('PASS ::', name, extra ? JSON.stringify(extra).slice(0, 200) : ''); }
  else { fail++; console.log('FAIL ::', name, extra ? JSON.stringify(extra).slice(0, 300) : ''); }
}

const acpList = await listAcpSessions();
ok('listAcpSessions 可调用', Array.isArray(acpList), { n: acpList.length });
const uuids = await getAcpUuidSet();
ok('getAcpUuidSet 非空或零', uuids instanceof Set, { n: uuids.size });

const r = await fetch(`${BASE}/api/sessions`, { headers: { Authorization: `Bearer ${TOKEN}` } });
const data = await r.json();
const ideInList = (data.sessions || []).filter((s) => s.tool === 'cursor' && s.origin === 'ide');
ok('/api/sessions 含 IDE Cursor 项（本机有 acp 时）', acpList.length === 0 || ideInList.length > 0, {
  acpDirs: acpList.length,
  listed: ideInList.length,
  sample: ideInList[0]?.title,
});

const legacyId = acpList[0] ? `cursor-acp:${acpList[0].rawUuid}` : null;
const modernId = acpList[0] ? `cursor:${acpList[0].rawUuid}` : null;
const sample = ideInList[0] || (modernId ? { id: modernId } : null);
if (sample?.id) {
  const send = await fetch(`${BASE}/api/sessions/${encodeURIComponent(sample.id)}/send`, {
    method: 'POST',
    headers: H,
    body: JSON.stringify({ text: 'test-should-block' }),
  });
  const body = await send.json();
  ok('IDE cursor send ok:false + reason', body.ok === false && !!body.reason, body);
  if (legacyId && legacyId !== sample.id) {
    const send2 = await fetch(`${BASE}/api/sessions/${encodeURIComponent(legacyId)}/send`, {
      method: 'POST',
      headers: H,
      body: JSON.stringify({ text: 'test-legacy-id' }),
    });
    const body2 = await send2.json();
    ok('旧 cursor-acp: id 仍可拦截', body2.ok === false && !!body2.reason);
  }
} else {
  ok('IDE cursor send 跳过（无样本）', true);
}

if (acpList[0]?.rawUuid) {
  const read = await readAcpMessages(acpList[0].rawUuid);
  ok('readAcpMessages 可调用', read.ok === true || !!read.reason, { ok: read.ok, n: read.items?.length, reason: read.reason });
  if (sample?.id && read.ok && read.items.length) {
    const tl = await fetch(`${BASE}/api/sessions/${encodeURIComponent(sample.id)}/timeline?limit=20`, { headers: { Authorization: `Bearer ${TOKEN}` } });
    const body = await tl.json();
    ok('cursor-acp timeline 有真实消息', Array.isArray(body.items) && body.items.some((x) => x.kind === 'user' || x.kind === 'agent'), { n: body.items?.length });
  } else if (sample?.id) {
    ok('cursor-acp timeline 跳过（sqlite 不可用或无历史）', true);
  }
} else {
  ok('readAcpMessages 跳过（无 acp 目录）', true);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);