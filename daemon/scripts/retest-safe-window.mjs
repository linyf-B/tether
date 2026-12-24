/**
 * 只操作 tether-safe-retest 窗口里的安全会话。
 * 不打印 token，不碰其他仓库的真实会话。
 *
 * node scripts/retest-safe-window.mjs create|model|stop|files|commit|approval|claude|status
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const mode = process.argv[2] || 'status';
const WORKSPACE = 'D:\\_A\\MeDOCS\\Project\\tether-safe-retest';
const STATE = path.join(os.tmpdir(), 'tether-safe-window.json');

function token() {
  const raw = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.tether', 'hook-env.json'), 'utf8'));
  return String(raw.TETHER_TOKEN || '');
}

async function api(pathname, opts = {}) {
  const res = await fetch(`http://127.0.0.1:47823${pathname}`, {
    ...opts,
    headers: {
      Authorization: `Bearer ${token()}`,
      ...(opts.body ? { 'Content-Type': 'application/json' } : {}),
      ...(opts.headers || {}),
    },
  });
  const text = await res.text();
  try { return JSON.parse(text); } catch { return { raw: text.slice(0, 180), status: res.status }; }
}

function loadState() {
  try { return JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch { return {}; }
}

function saveState(next) {
  fs.writeFileSync(STATE, JSON.stringify(next, null, 2));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitTimeline(sessionId, pred, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await api(`/api/sessions/${encodeURIComponent(sessionId)}/timeline?limit=30`);
    if (pred(last)) return last;
    await sleep(700);
  }
  return last;
}

if (mode === 'create') {
  const created = await api('/api/sessions', {
    method: 'POST',
    body: JSON.stringify({
      workspace: WORKSPACE,
      text: '只回复四个字：安全会话。不要修改文件，不要运行命令。',
    }),
  });
  const state = loadState();
  if (created.sessionId) {
    state.cursorSessionId = created.sessionId;
    saveState(state);
  }
  console.log(JSON.stringify({
    ok: Boolean(created.sessionId),
    sessionId: created.sessionId || null,
    reason: created.reason || null,
    cwd: created.cwd || created.workspace || null,
    openCount: created.openCount ?? null,
    focusedMatch: created.focusedMatch ?? null,
    visible: created.visible ?? null,
  }));
  process.exit(0);
}

const state = loadState();
const cursorId = state.cursorSessionId || '';

if (mode === 'status') {
  const timeline = cursorId
    ? await api(`/api/sessions/${encodeURIComponent(cursorId)}/timeline?limit=8`)
    : null;
  console.log(JSON.stringify({
    cursorSessionId: cursorId || null,
    claudeSessionId: state.claudeSessionId || null,
    state: timeline?.state || null,
    items: timeline?.items?.length || 0,
  }));
  process.exit(0);
}

if (mode === 'model') {
  if (!cursorId) {
    console.log(JSON.stringify({ ok: false, reason: 'no-safe-session' }));
    process.exit(0);
  }
  const before = await api(`/api/models?tool=cursor&sessionId=${encodeURIComponent(cursorId)}`);
  const current = before.current?.id || '';
  const next = (before.models || []).map((m) => m.id).find((id) => id && id !== current && id !== 'default');
  if (!next) {
    console.log(JSON.stringify({ ok: false, reason: 'no-alternate-model', current }));
    process.exit(0);
  }
  const applied = await api(`/api/sessions/${encodeURIComponent(cursorId)}/config`, {
    method: 'PATCH',
    body: JSON.stringify({ model: next }),
  });
  await sleep(800);
  const mid = await api(`/api/models?tool=cursor&sessionId=${encodeURIComponent(cursorId)}`);
  const restored = current
    ? await api(`/api/sessions/${encodeURIComponent(cursorId)}/config`, {
      method: 'PATCH',
      body: JSON.stringify({ model: current }),
    })
    : null;
  await sleep(800);
  const after = await api(`/api/models?tool=cursor&sessionId=${encodeURIComponent(cursorId)}`);
  console.log(JSON.stringify({
    before: current,
    target: next,
    appliedOk: applied.applied?.ok !== false,
    appliedReason: applied.applied?.reason || null,
    mid: mid.current?.id || null,
    switched: mid.current?.id === next,
    restored: after.current?.id || null,
    restoreOk: !current || after.current?.id === current,
    restoreReason: restored?.applied?.reason || null,
  }));
  process.exit(0);
}

if (mode === 'stop') {
  if (!cursorId) {
    console.log(JSON.stringify({ ok: false, reason: 'no-safe-session' }));
    process.exit(0);
  }
  const sent = await api(`/api/sessions/${encodeURIComponent(cursorId)}/send`, {
    method: 'POST',
    body: JSON.stringify({ text: '请连续写三十行，每行只写一个序号。不要修改文件，不要运行命令。' }),
  });
  const running = await waitTimeline(cursorId, (tl) => tl?.state === 'running' || tl?.state === 'wait', 20000);
  const stopped = await api(`/api/sessions/${encodeURIComponent(cursorId)}/stop`, { method: 'POST', body: '{}' });
  await sleep(1500);
  const after = await api(`/api/sessions/${encodeURIComponent(cursorId)}/timeline?limit=8`);
  console.log(JSON.stringify({
    sent: sent.ok !== false,
    sendReason: sent.reason || null,
    sawRunning: running?.state === 'running' || running?.state === 'wait',
    runningState: running?.state || null,
    stopOk: stopped.ok !== false,
    stopReason: stopped.reason || null,
    after: after?.state || null,
  }));
  process.exit(0);
}

if (mode === 'files') {
  if (!cursorId) {
    console.log(JSON.stringify({ ok: false, reason: 'no-safe-session' }));
    process.exit(0);
  }
  const file = path.join(WORKSPACE, 'keep-me.txt');
  await api(`/api/sessions/${encodeURIComponent(cursorId)}/send`, {
    method: 'POST',
    body: JSON.stringify({ text: '只新建 keep-me.txt，内容写成 safe-keep。不要改其他文件，不要运行命令。' }),
  });
  const deadline = Date.now() + 90000;
  while (Date.now() < deadline && !fs.existsSync(file)) await sleep(1000);
  const diff = await api(`/api/sessions/${encodeURIComponent(cursorId)}/diff`);
  const paths = (diff.files || []).map((f) => f.path);
  const undone = await api(`/api/sessions/${encodeURIComponent(cursorId)}/files/undo`, {
    method: 'POST',
    body: JSON.stringify({ path: 'keep-me.txt' }),
  });
  const gone = !fs.existsSync(file);
  console.log(JSON.stringify({
    wrote: fs.existsSync(file) || gone,
    diffHas: paths.includes('keep-me.txt'),
    undoOk: undone.ok !== false,
    undoReason: undone.reason || null,
    goneAfterUndo: gone,
  }));
  process.exit(0);
}

if (mode === 'commit') {
  if (!cursorId) {
    console.log(JSON.stringify({ ok: false, reason: 'no-safe-session' }));
    process.exit(0);
  }
  const file = path.join(WORKSPACE, 'keep-me.txt');
  if (!fs.existsSync(file)) {
    await api(`/api/sessions/${encodeURIComponent(cursorId)}/send`, {
      method: 'POST',
      body: JSON.stringify({ text: '只新建 keep-me.txt，内容写成 safe-keep。不要改其他文件，不要运行命令。' }),
    });
    const deadline = Date.now() + 90000;
    while (Date.now() < deadline && !fs.existsSync(file)) await sleep(1000);
  }
  const kept = await api(`/api/sessions/${encodeURIComponent(cursorId)}/files/keep`, {
    method: 'POST',
    body: JSON.stringify({ path: 'keep-me.txt' }),
  });
  const committed = await api(`/api/sessions/${encodeURIComponent(cursorId)}/commit`, {
    method: 'POST',
    body: JSON.stringify({ message: 'safe retest keep-me', files: ['keep-me.txt'] }),
  });
  let resolved = null;
  if (committed.pending || committed.approvalId || committed.id) {
    const id = committed.approvalId || committed.id;
    resolved = await api(`/api/approvals/${encodeURIComponent(id)}/resolve`, {
      method: 'POST',
      body: JSON.stringify({ decision: 'allow' }),
    });
  } else if (committed.ok === false || committed.auto === false) {
    const pending = await api('/api/approvals');
    const mine = (pending.pending || []).find((p) => String(p.sessionId || '').includes(cursorId.replace(/^cursor:/, '')) && String(p.title || '').startsWith('提交：'));
    if (mine) {
      resolved = await api(`/api/approvals/${encodeURIComponent(mine.id)}/resolve`, {
        method: 'POST',
        body: JSON.stringify({ decision: 'allow' }),
      });
    }
  }
  await sleep(800);
  const log = fs.existsSync(path.join(WORKSPACE, '.git'))
    ? fs.readFileSync(path.join(WORKSPACE, '.git', 'HEAD'), 'utf8').trim()
    : '';
  console.log(JSON.stringify({
    file: fs.existsSync(file),
    keepOk: kept.ok !== false,
    keepReason: kept.reason || null,
    commitOk: committed.ok !== false,
    commitAuto: Boolean(committed.auto),
    commitReason: committed.reason || committed.error || null,
    resolved: resolved ? resolved.ok !== false : null,
    head: log.slice(0, 40),
  }));
  process.exit(0);
}

if (mode === 'approval') {
  if (!cursorId) {
    console.log(JSON.stringify({ ok: false, reason: 'no-safe-session' }));
    process.exit(0);
  }
  await api(`/api/sessions/${encodeURIComponent(cursorId)}/send`, {
    method: 'POST',
    body: JSON.stringify({ text: '只运行这一条命令：echo tether-safe-approve。不要改文件。' }),
  });
  let card = null;
  const deadline = Date.now() + 60000;
  while (Date.now() < deadline) {
    const pending = await api('/api/approvals');
    card = (pending.pending || []).find((p) => String(p.sessionId || '').includes(cursorId.replace(/^cursor:/, '').split(':').pop()));
    if (card) break;
    await sleep(1000);
  }
  let resolved = null;
  if (card) {
    resolved = await api(`/api/approvals/${encodeURIComponent(card.id)}/resolve`, {
      method: 'POST',
      body: JSON.stringify({ decision: 'allow' }),
    });
  }
  console.log(JSON.stringify({
    sawCard: Boolean(card),
    title: card?.title || null,
    origin: card?.origin || null,
    resolveOk: resolved ? resolved.ok !== false : null,
    resolveReason: resolved?.reason || null,
  }));
  process.exit(0);
}

if (mode === 'claude') {
  const { createClaudeInIde } = await import('../lib/cursor-inject.js');
  const before = new Set();
  const sessionsDir = path.join(os.homedir(), '.claude', 'sessions');
  for (const name of fs.readdirSync(sessionsDir)) {
    if (!name.endsWith('.json')) continue;
    try {
      const meta = JSON.parse(fs.readFileSync(path.join(sessionsDir, name), 'utf8'));
      if (meta.sessionId) before.add(meta.sessionId);
    } catch { /* */ }
  }
  const created = await createClaudeInIde(WORKSPACE);
  let claudeId = '';
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline && !claudeId) {
    for (const name of fs.readdirSync(sessionsDir)) {
      if (!name.endsWith('.json')) continue;
      try {
        const meta = JSON.parse(fs.readFileSync(path.join(sessionsDir, name), 'utf8'));
        const cwd = String(meta.cwd || '');
        if (meta.sessionId && !before.has(meta.sessionId) && cwd.toLowerCase().includes('tether-safe-retest')) {
          claudeId = meta.sessionId;
          break;
        }
      } catch { /* */ }
    }
    if (!claudeId) await sleep(500);
  }
  if (claudeId) {
    state.claudeSessionId = claudeId;
    saveState(state);
  }
  const marker = `TETHER_SAFE_IDE_${Date.now()}`;
  let sent = null;
  let visible = false;
  if (claudeId) {
    sent = await api(`/api/sessions/${encodeURIComponent(claudeId)}/send`, {
      method: 'POST',
      body: JSON.stringify({ text: `${marker} 只回复收到。不要修改文件，不要运行命令。` }),
    });
    const projects = path.join(os.homedir(), '.claude', 'projects');
    let file = '';
    if (fs.existsSync(projects)) {
      for (const dir of fs.readdirSync(projects)) {
        const fp = path.join(projects, dir, `${claudeId}.jsonl`);
        if (fs.existsSync(fp)) file = fp;
      }
    }
    if (file) {
      const lines = fs.readFileSync(file, 'utf8').split('\n');
      for (const line of lines) {
        if (!line.includes(marker)) continue;
        try {
          const row = JSON.parse(line);
          const role = row?.message?.role || row?.type || '';
          if (!row.isMeta && role === 'user') visible = true;
        } catch { /* */ }
      }
    }
  }
  console.log(JSON.stringify({
    createdOk: created.ok !== false,
    createReason: created.reason || null,
    claudeId: claudeId || null,
    sentOk: sent ? sent.ok !== false : null,
    sendReason: sent?.reason || null,
    visibleUserBubble: visible,
  }));
  process.exit(0);
}

console.log(JSON.stringify({ ok: false, reason: 'unknown-mode' }));
