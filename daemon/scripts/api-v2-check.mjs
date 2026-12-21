/**
 * 后端接口回归。
 * 用法：node scripts/api-v2-check.mjs [--port 8787] [--token mvp-local]
 * 默认连本机生产 daemon（8787 / mvp-local）。
 */
import { defaultPortToken } from './load-hook-env.mjs';
const argv = process.argv.slice(2);
const argOf = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
const defaults = defaultPortToken();
const PORT = argOf('--port', defaults.port);
const TOKEN = argOf('--token', defaults.token);
const BASE = `http://127.0.0.1:${PORT}`;
const H = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' };
let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('PASS ::', name, extra ? JSON.stringify(extra).slice(0, 200) : ''); }
  else { fail++; console.log('FAIL ::', name, extra ? JSON.stringify(extra).slice(0, 300) : ''); }
}
async function j(p, o = {}) {
  const r = await fetch(BASE + p, { ...o, headers: { ...H, ...(o.headers || {}) } });
  const t = await r.text();
  let d; try { d = JSON.parse(t); } catch { d = { raw: t.slice(0, 200) }; }
  return { status: r.status, d };
}

const SID = 'd8b0f4fb-a649-4079-af88-43fc11fbfed8';

(async () => {
  // bootstrap
  let r = await j('/api/bootstrap');
  ok('bootstrap 200', r.status === 200, { sessions: r.d.sessions?.length, stats: r.d.stats });
  const cwd = (r.d.sessions || []).find(s => s.id === SID)?.cwd;
  ok('bootstrap 有 cwd', !!cwd, { cwd });

  // sessions
  r = await j('/api/sessions');
  ok('sessions 列表', Array.isArray(r.d.sessions) && r.d.sessions.length > 0, { n: r.d.sessions?.length });

  // stream
  r = await j(`/api/sessions/${SID}/stream?limit=300`);
  ok('stream 首屏', r.status === 200 && r.d.items?.length > 0, { items: r.d.items?.length, cur: r.d.nextCursor });
  const kinds = {}; (r.d.items || []).forEach(i => kinds[i.kind] = (kinds[i.kind] || 0) + 1);
  ok('stream 含 thinking', (kinds.thinking || 0) > 0, kinds);
  const cur = r.d.nextCursor;
  r = await j(`/api/sessions/${SID}/stream?after=${encodeURIComponent(cur)}`);
  ok('stream 增量第二次为空', r.d.items?.length === 0, { n: r.d.items?.length, reset: r.d.reset });

  // timeline
  r = await j(`/api/sessions/${SID}/timeline?limit=40`);
  ok('timeline 200', r.status === 200 && r.d.items?.length > 0, { n: r.d.items?.length });

  // diff
  r = await j(`/api/sessions/${SID}/diff`);
  ok('diff 200', r.status === 200, { ok: r.d.ok, git: r.d.git, files: r.d.files?.length, reason: r.d.reason });
  if (r.d.files?.length) {
    const f = r.d.files[0];
    ok('diff 文件结构', !!f.path && !!f.status && Array.isArray(f.hunks), { path: f.path, hunks: f.hunks?.length });
    const h = f.hunks?.[0];
    if (h) ok('diff hunk 行结构', Array.isArray(h.rows) && h.rows.every(x => 'kind' in x), { rows: h.rows?.length, sample: h.rows?.[0] });
  }

  // usage
  r = await j(`/api/sessions/${SID}/usage`);
  ok('usage 200', r.status === 200 && r.d.estimated === true, r.d);

  // subagents
  r = await j(`/api/sessions/${SID}/subagents`);
  ok('subagents 200', r.status === 200 && Array.isArray(r.d.subagents), { n: r.d.subagents?.length });

  // file preview
  r = await j(`/api/sessions/${SID}/file?path=server.js&line=1`);
  ok('file preview 200', r.status === 200 && r.d.ok !== false, { ok: r.d.ok, total: r.d.total, lines: r.d.lines?.length, reason: r.d.reason });

  // file preview 穿越
  r = await j(`/api/sessions/${SID}/file?path=../../../etc/passwd`);
  ok('file preview 拒绝穿越', r.d.ok === false, { ok: r.d.ok, reason: r.d.reason });

  // queue
  r = await j(`/api/sessions/${SID}/queue`);
  ok('queue GET', r.status === 200 && Array.isArray(r.d.queue), { n: r.d.queue?.length });
  r = await j(`/api/sessions/${SID}/queue`, { method: 'POST', body: JSON.stringify({ text: 'queue-test-1' }) });
  ok('queue POST', r.d.ok === true && r.d.item?.id, { id: r.d.item?.id });
  const qid = r.d.item?.id;
  r = await j(`/api/sessions/${SID}/queue/${qid}/promote`, { method: 'POST' });
  ok('queue promote', r.d.ok === true, { n: r.d.queue?.length });
  r = await j(`/api/sessions/${SID}/queue/${qid}`, { method: 'DELETE' });
  ok('queue DELETE', r.d.ok === true);

  // session meta
  r = await j(`/api/sessions/${SID}`, { method: 'PATCH', body: JSON.stringify({ muted: true }) });
  ok('PATCH meta muted', r.d.muted === true, r.d);
  r = await j('/api/sessions');
  const s = (r.d.sessions || []).find(x => x.id === SID);
  ok('PATCH 生效到列表', s?.muted === true, { muted: s?.muted });
  await j(`/api/sessions/${SID}`, { method: 'PATCH', body: JSON.stringify({ muted: false }) });

  // config
  r = await j(`/api/sessions/${SID}/config`, { method: 'PATCH', body: JSON.stringify({ mode: 'plan', model: 'opus' }) });
  ok('PATCH config', r.d.ok === true && r.d.config?.mode === 'plan', r.d.config);

  // stop (claude not live -> should degrade, not crash)
  r = await j(`/api/sessions/${SID}/stop`, { method: 'POST' });
  ok('stop 不崩溃', r.status === 200, { ok: r.d.ok, reason: r.d.reason });

  // cursor stop
  r = await j(`/api/sessions/cursor:test:x/stop`, { method: 'POST' });
  ok('cursor stop 降级', r.d.ok === false && !!r.d.reason, r.d);

  // search
  r = await j('/api/search?q=tether');
  ok('search 200', r.status === 200 && Array.isArray(r.d.hits), { n: r.d.hits?.length });

  // repos
  r = await j('/api/repos');
  ok('repos 200', r.status === 200 && Array.isArray(r.d.repos), { n: r.d.repos?.length, first: r.d.repos?.[0]?.name });
  const repo = r.d.repos?.[0];
  if (repo) {
    r = await j(`/api/repos/${repo.id}/branches`);
    ok('branches 200', r.status === 200 && Array.isArray(r.d.branches), { current: r.d.current, n: r.d.branches?.length });
  }

  // audit
  r = await j('/api/audit');
  ok('audit 200', r.status === 200 && Array.isArray(r.d.entries), { n: r.d.entries?.length });

  // uploads
  r = await j('/api/uploads', { method: 'POST', body: JSON.stringify({ name: 'x.txt', dataBase64: Buffer.from('hello').toString('base64') }) });
  ok('uploads 200', r.status === 200 && r.d.ok === true, { ok: r.d.ok, size: r.d.size, reason: r.d.reason });

  // 404
  r = await j('/api/nope');
  ok('未知路由 404', r.status === 404);

  // auth
  const r2 = await fetch(BASE + '/api/sessions');
  ok('未授权 401', r2.status === 401);

  console.log(`\n${pass}/${pass + fail} passed`);
  process.exit(fail ? 1 : 0);
})();
