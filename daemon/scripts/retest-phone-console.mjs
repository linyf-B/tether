/**
 * 手机控制台复测探针。不打印 token、配对码或密钥。
 * node scripts/retest-phone-console.mjs models|approvals|claude-send|claude-stop|cold
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { claudeVisibleUserText, parseLines } from '../lib/timeline.js';

const mode = process.argv[2] || 'models';
const SAFE_CLAUDE = process.env.TETHER_SAFE_CLAUDE || '9722b2c1-f2af-4435-a8d9-0b0dd3501cae';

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
  try { return JSON.parse(text); } catch { return { raw: text.slice(0, 200), status: res.status }; }
}

if (mode === 'inject-routes') {
  const { injectHealthCheck } = await import('../lib/cursor-inject.js');
  const health = await injectHealthCheck();
  const ports = [47824, 47825, 47826, 47827];
  const out = [];
  for (const port of ports) {
    const res = await fetch(`http://127.0.0.1:${port}/claude-send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token()}` },
      body: JSON.stringify({ sessionId: '', text: '' }),
    }).catch((err) => ({ status: 0, err: err.message }));
    if (!res || res.status === 0) {
      out.push({ port, status: 0 });
      continue;
    }
    const text = await res.text();
    let reason = '';
    try { reason = JSON.parse(text).reason || JSON.parse(text).error || ''; } catch { reason = text.slice(0, 40); }
    out.push({ port, status: res.status, reason });
  }
  console.log(JSON.stringify({ healthOk: Boolean(health?.ok || health?.body?.ok), ports: out }));
  process.exit(0);
}

if (mode === 'live-claude') {
  const { listLiveClaudeSessions } = await import('../lib/pipe-send.js');
  const rows = (await listLiveClaudeSessions()).filter((s) => s.alive).map((s) => ({
    id: s.sessionId,
    name: s.name || '',
    status: s.status || '',
    entry: s.entrypoint || '',
    cwd: String(s.cwd || '').split(/[/\\]/).pop(),
  }));
  console.log(JSON.stringify({ count: rows.length, rows }));
  process.exit(0);
}

if (mode === 'settings-models') {
  const raw = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.claude', 'settings.json'), 'utf8'));
  const env = raw.env || {};
  console.log(JSON.stringify({
    model: raw.model || '',
    opus: env.ANTHROPIC_DEFAULT_OPUS_MODEL || '',
    sonnet: env.ANTHROPIC_DEFAULT_SONNET_MODEL || '',
    haiku: env.ANTHROPIC_DEFAULT_HAIKU_MODEL || '',
    fable: env.ANTHROPIC_DEFAULT_FABLE_MODEL || '',
    replace: Boolean(raw.modelPicker?.replaceBuiltInOptions),
    options: (raw.modelPicker?.options || []).map((o) => ({ id: o.model, label: o.label || '' })),
    effortKeys: Object.keys(raw.modelSettings || {}),
  }));
  process.exit(0);
}

if (mode === 'composer-fields') {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(path.join(os.homedir(), 'AppData', 'Roaming', 'Cursor', 'User', 'globalStorage', 'state.vscdb'), { readOnly: true });
  const row = db.prepare('SELECT value FROM cursorDiskKV WHERE key = ?').get('composerData:757e813f-f2d5-444b-aa11-877428ed5649');
  const meta = JSON.parse(Buffer.isBuffer(row.value) ? row.value.toString('utf8') : String(row.value));
  console.log(JSON.stringify({
    keys: Object.keys(meta).slice(0, 40),
    status: meta.status || null,
    lastUpdatedAt: meta.lastUpdatedAt || null,
    modelName: meta.modelConfig?.modelName || meta.modelConfig?.selectedModels?.[0]?.modelId || null,
  }));
  db.close();
  process.exit(0);
}

if (mode === 'this-tail') {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(path.join(os.homedir(), 'AppData', 'Roaming', 'Cursor', 'User', 'globalStorage', 'state.vscdb'), { readOnly: true });
  const uuid = '757e813f-f2d5-444b-aa11-877428ed5649';
  const prefix = `composerConvHeaders:${uuid}:`;
  const rows = db.prepare('SELECT value FROM cursorDiskKV WHERE key >= ? AND key < ? ORDER BY key ASC').all(prefix, prefix.slice(0, -1) + String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1));
  const headers = [];
  for (const row of rows) {
    const text = Buffer.isBuffer(row.value) ? row.value.toString('utf8') : String(row.value);
    try {
      const chunk = JSON.parse(text);
      if (Array.isArray(chunk)) headers.push(...chunk);
    } catch { /* */ }
  }
  const tail = headers.slice(-6).map((h) => ({
    type: h.type || null,
    completed: Boolean(h.completedAtMs),
    tool: h.grouping?.toolFormerTool || h.grouping?.toolCallCase || null,
    status: h.grouping?.toolFormerStatus || null,
    add: null,
  }));
  const last = headers[headers.length - 1];
  let add = null;
  let hasResult = null;
  if (last?.bubbleId) {
    const brow = db.prepare('SELECT value FROM cursorDiskKV WHERE key = ?').get(`bubbleId:${uuid}:${last.bubbleId}`);
    if (brow) {
      const bubble = JSON.parse(Buffer.isBuffer(brow.value) ? brow.value.toString('utf8') : String(brow.value));
      add = bubble?.toolFormerData?.additionalData?.status || null;
      hasResult = Boolean(bubble?.toolFormerData?.result);
      tail[tail.length - 1].add = add;
      tail[tail.length - 1].toolStatus = bubble?.toolFormerData?.status || null;
    }
  }
  let detail = null;
  if (last?.bubbleId) {
    const brow = db.prepare('SELECT value FROM cursorDiskKV WHERE key = ?').get(`bubbleId:${uuid}:${last.bubbleId}`);
    if (brow) {
      const bubble = JSON.parse(Buffer.isBuffer(brow.value) ? brow.value.toString('utf8') : String(brow.value));
      const tool = bubble?.toolFormerData || {};
      detail = {
        name: tool.name || null,
        toolCallCase: last?.grouping?.toolCallCase || null,
        toolFormerTool: last?.grouping?.toolFormerTool ?? null,
        addKeys: tool.additionalData ? Object.keys(tool.additionalData) : [],
        started: Boolean(tool.additionalData?.startedAtMs || last?.startedAtMs),
        commandLen: String(tool.params || tool.rawArgs || '').length,
      };
    }
  }
  console.log(JSON.stringify({ headers: headers.length, tail, hasResult, detail }));
  db.close();
  process.exit(0);
}

if (mode === 'wait-title') {
  const listed = await api('/api/sessions');
  const pending = await api('/api/approvals');
  const ids = [...new Set((pending.pending || []).map((p) => p.sessionId))];
  const rows = ids.map((id) => {
    const row = (listed.sessions || []).find((s) => s.id === id || (s.children || []).some((c) => c.id === id));
    return { id, title: row?.title || '', state: row?.state || '', pending: row?.pendingApprovals || 0 };
  });
  console.log(JSON.stringify({ pending: (pending.pending || []).length, stats: listed.stats, rows }));
  process.exit(0);
}

if (mode === 'find-wait') {
  const listed = await api('/api/sessions');
  const want = 'cursor:e6b655a0-b7a1-4713-8684-83f2c194ce16';
  let hit = null;
  for (const s of listed.sessions || []) {
    if (s.id === want) hit = { where: 'root', title: s.title, state: s.state, pending: s.pendingApprovals || 0 };
    for (const c of s.children || []) {
      if (c.id === want) hit = { where: 'child', parent: s.title, title: c.title, state: c.state, pending: c.pendingApprovals || 0 };
    }
  }
  const waits = (listed.sessions || []).filter((s) => s.state === 'wait' || s.pendingApprovals).map((s) => ({ id: s.id, title: s.title, state: s.state, pending: s.pendingApprovals || 0 }));
  console.log(JSON.stringify({ hit, waits, total: listed.sessions?.length || 0 }));
  process.exit(0);
}

if (mode === 'find-uuid') {
  const uuid = process.argv[3] || 'e6b655a0-b7a1-4713-8684-83f2c194ce16';
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(path.join(os.homedir(), 'AppData', 'Roaming', 'Cursor', 'User', 'globalStorage', 'state.vscdb'), { readOnly: true });
  const row = db.prepare('SELECT length(value) AS n FROM cursorDiskKV WHERE key = ?').get(`composerData:${uuid}`);
  let name = '';
  let updated = 0;
  let status = '';
  if (row) {
    const raw = db.prepare('SELECT value FROM cursorDiskKV WHERE key = ?').get(`composerData:${uuid}`);
    const meta = JSON.parse(Buffer.isBuffer(raw.value) ? raw.value.toString('utf8') : String(raw.value));
    name = meta.name || '';
    updated = meta.lastUpdatedAt || 0;
    status = meta.status || '';
  }
  console.log(JSON.stringify({ found: Boolean(row), name, status, ageMin: updated ? Math.round((Date.now() - updated) / 60000) : null }));
  db.close();
  process.exit(0);
}

if (mode === 'find-title') {
  const listed = await api('/api/sessions');
  const q = process.argv[3] || 'Git commit';
  const hits = [];
  for (const s of listed.sessions || []) {
    if (String(s.title || '').includes(q) || String(s.id || '').includes(q)) hits.push({ id: s.id, title: s.title, state: s.state });
    for (const c of s.children || []) {
      if (String(c.title || '').includes(q) || String(c.id || '').includes(q)) hits.push({ id: c.id, title: c.title, state: c.state, child: true });
    }
  }
  console.log(JSON.stringify({ hits }));
  process.exit(0);
}

if (mode === 'live-stream') {
  const id = 'cursor:757e813f-f2d5-444b-aa11-877428ed5649';
  const samples = [];
  for (let i = 0; i < 8; i += 1) {
    const timeline = await api(`/api/sessions/${encodeURIComponent(id)}/timeline?limit=30`);
    const items = timeline.items || [];
    const lastAgent = [...items].reverse().find((it) => it.kind === 'agent' || it.kind === 'assistant');
    const lastThink = [...items].reverse().find((it) => it.kind === 'thinking');
    const lastTool = [...items].reverse().find((it) => it.kind === 'tool');
    samples.push({
      state: timeline.state || null,
      agentLen: String(lastAgent?.text || '').length,
      thinkLen: String(lastThink?.text || '').length,
      tool: lastTool?.status || lastTool?.state || null,
      items: items.length,
    });
    await new Promise((r) => setTimeout(r, 500));
  }
  const agentGrew = samples.some((s, i) => i > 0 && s.agentLen !== samples[i - 1].agentLen);
  const thinkGrew = samples.some((s, i) => i > 0 && s.thinkLen !== samples[i - 1].thinkLen);
  console.log(JSON.stringify({ agentGrew, thinkGrew, samples }));
  process.exit(0);
}

if (mode === 'composer-open') {
  const id = 'cursor:e6b655a0-b7a1-4713-8684-83f2c194ce16';
  const listed = await api('/api/sessions');
  const row = (listed.sessions || []).find((s) => s.id === id);
  const timeline = await api(`/api/sessions/${encodeURIComponent(id)}/timeline?limit=20`);
  console.log(JSON.stringify({
    listed: Boolean(row),
    title: row?.title || timeline.title || '',
    state: row?.state || timeline.state || '',
    items: (timeline.items || []).length,
    timelineError: timeline.error || timeline.reason || null,
    cursorCount: listed.stats?.cursor || 0,
  }));
  process.exit(0);
}

if (mode === 'marker-landed') {
  const { DatabaseSync } = await import('node:sqlite');
  const marker = process.argv[3] || 'TETHER_SAFE_STREAM_20261223';
  const root = path.join(os.homedir(), '.cursor', 'projects');
  const hits = [];
  for (const project of fs.readdirSync(root)) {
    const dir = path.join(root, project, 'agent-transcripts');
    if (!fs.existsSync(dir)) continue;
    for (const uuid of fs.readdirSync(dir)) {
      const file = path.join(dir, uuid, `${uuid}.jsonl`);
      if (!fs.existsSync(file)) continue;
      if (fs.readFileSync(file, 'utf8').includes(marker)) hits.push(uuid.slice(0, 8));
    }
  }
  const db = new DatabaseSync(path.join(os.homedir(), 'AppData', 'Roaming', 'Cursor', 'User', 'globalStorage', 'state.vscdb'), { readOnly: true });
  const like = `%${marker}%`;
  const composers = db.prepare("SELECT key FROM cursorDiskKV WHERE key LIKE 'composerData:%' AND value LIKE ?").all(like).map((r) => String(r.key).slice(13, 21));
  const bubbles = db.prepare("SELECT key FROM cursorDiskKV WHERE key LIKE 'bubbleId:%' AND value LIKE ?").all(like).map((r) => String(r.key).split(':')[1].slice(0, 8));
  db.close();
  const fileHits = [];
  for (const project of fs.readdirSync(root)) {
    const dir = path.join(root, project, 'agent-transcripts');
    if (!fs.existsSync(dir)) continue;
    for (const uuid of fs.readdirSync(dir)) {
      const file = path.join(dir, uuid, `${uuid}.jsonl`);
      if (!fs.existsSync(file)) continue;
      const raw = fs.readFileSync(file, 'utf8');
      if (!raw.includes(marker)) continue;
      let user = 0;
      let other = 0;
      for (const line of raw.split('\n')) {
        if (!line.includes(marker)) continue;
        if (line.includes('<user_query>') || line.includes('"role":"user"')) user += 1;
        else other += 1;
      }
      fileHits.push({ uuid: uuid.slice(0, 8), user, other });
    }
  }
  console.log(JSON.stringify({ transcriptHits: hits, composerHits: composers, bubbleSessions: [...new Set(bubbles)], fileHits }));
  process.exit(0);
}

if (mode === 'peer') {
  const peer = {
    type: 'user',
    isMeta: true,
    origin: { kind: 'peer' },
    message: { role: 'user', content: 'Another Claude session sent a message:\n继续\n\nThis came from another Claude session — not typed by your user.' },
    uuid: 'u1',
  };
  const parsed = parseLines([JSON.stringify(peer)], { tool: 'claude', sessionId: 'safe' });
  console.log(JSON.stringify({ text: claudeVisibleUserText(peer), items: parsed.items.map((i) => `${i.kind}:${i.text}`) }));
  process.exit(0);
}

if (mode === 'models') {
  const cursor = await api('/api/models?tool=cursor&sessionId=cursor:757e813f-f2d5-444b-aa11-877428ed5649');
  const claude = await api(`/api/models?tool=claude&sessionId=${SAFE_CLAUDE}`);
  console.log(JSON.stringify({
    cursorCount: cursor.models?.length || 0,
    cursorCurrent: cursor.current || null,
    cursorHead: (cursor.models || []).slice(0, 8).map((m) => m.label),
    cursorParams: (cursor.parameters || []).map((p) => `${p.name}:${p.value}`),
    claudeCount: claude.models?.length || 0,
    claudeCurrent: claude.current || null,
    claudeLabels: (claude.models || []).map((m) => m.label),
    claudeParams: claude.parameters || [],
  }));
  process.exit(0);
}

if (mode === 'wait-fields') {
  const { listWaitingCursorApprovals } = await import('../lib/cursor-composer.js');
  const items = await listWaitingCursorApprovals();
  console.log(JSON.stringify(items.map((p) => ({
    sessionId: p.sessionId,
    title: p.title,
    commandLen: String(p.command || '').length,
    placeholder: p.command === 'Cursor 正在等待确认',
  }))));
  process.exit(0);
}

if (mode === 'approval-raw') {
  const listed = await api('/api/sessions');
  const row = (listed.sessions || []).find((s) => s.id === 'cursor:757e813f-f2d5-444b-aa11-877428ed5649');
  const pending = await api('/api/approvals');
  console.log(JSON.stringify({
    state: row?.state,
    pending: row?.pendingApprovals,
    stats: listed.stats,
    queue: (pending.pending || []).length,
    ids: (pending.pending || []).map((p) => p.sessionId),
  }));
  process.exit(0);
}

if (mode === 'approvals') {
  const boot = await api('/api/bootstrap');
  const pending = await api('/api/approvals');
  const waits = (boot.sessions || []).filter((s) => s.state === 'wait' || s.pendingApprovals).map((s) => ({
    id: s.id,
    state: s.state,
    pending: s.pendingApprovals || 0,
  }));
  console.log(JSON.stringify({
    pending: (pending.pending || []).length,
    items: (pending.pending || []).map((p) => ({
      id: p.id,
      sessionId: p.sessionId,
      origin: p.origin || '',
      commandLen: String(p.command || '').length,
      title: p.title || '',
    })),
    waits,
    stats: boot.stats || null,
  }));
  process.exit(0);
}

if (mode === 'cold') {
  const t0 = Date.now();
  const first = await api('/api/sessions');
  const firstMs = Date.now() - t0;
  const t1 = Date.now();
  await api('/api/sessions');
  console.log(JSON.stringify({ firstMs, secondMs: Date.now() - t1, count: first.sessions?.length || 0 }));
  process.exit(0);
}

if (mode === 'claude-send') {
  const marker = `TETHER_SAFE_CLAUDE_${Date.now()}`;
  const sent = await api(`/api/sessions/${encodeURIComponent(SAFE_CLAUDE)}/send`, {
    method: 'POST',
    body: JSON.stringify({ text: `${marker} 只回复收到两个字。` }),
  });
  await new Promise((r) => setTimeout(r, 1500));
  const timeline = await api(`/api/sessions/${encodeURIComponent(SAFE_CLAUDE)}/timeline?limit=40`);
  const hit = (timeline.items || []).some((it) => String(it.text || '').includes(marker));
  console.log(JSON.stringify({
    ok: sent.ok !== false,
    reason: sent.reason || null,
    phoneSaw: hit,
    state: timeline.state || null,
    items: (timeline.items || []).length,
  }));
  process.exit(0);
}

if (mode === 'claude-stream') {
  const marker = `TETHER_SAFE_STREAM_${Date.now()}`;
  const sent = await api(`/api/sessions/${encodeURIComponent(SAFE_CLAUDE)}/send`, {
    method: 'POST',
    body: JSON.stringify({ text: `${marker} 请连续写六句中文，说明手机列表、发送和停止。不要修改文件，不要运行命令。` }),
  });
  const samples = [];
  for (let i = 0; i < 12; i += 1) {
    await new Promise((r) => setTimeout(r, 700));
    const timeline = await api(`/api/sessions/${encodeURIComponent(SAFE_CLAUDE)}/timeline?limit=30`);
    const items = timeline.items || [];
    const user = items.some((it) => String(it.text || '').includes(marker));
    const reply = [...items].reverse().find((it) => it.kind === 'agent' || it.kind === 'assistant');
    samples.push({
      state: timeline.state || null,
      user,
      replyLen: String(reply?.text || '').length,
      thinking: items.some((it) => it.kind === 'thinking'),
    });
    if (timeline.state === 'idle' && String(reply?.text || '').length > 20 && i > 2) break;
  }
  const lens = samples.map((s) => s.replyLen);
  const grew = lens.some((n, i) => i > 0 && n > lens[i - 1]);
  console.log(JSON.stringify({
    sendOk: sent.ok !== false,
    reason: sent.reason || null,
    grew,
    samples,
  }));
  process.exit(0);
}

if (mode === 'claude-stream-fast') {
  const marker = `TETHER_SAFE_FAST_${Date.now()}`;
  const sendPromise = api(`/api/sessions/${encodeURIComponent(SAFE_CLAUDE)}/send`, {
    method: 'POST',
    body: JSON.stringify({ text: `${marker} 请写十二句中文，逐句说明停止、审批和模型。不要修改文件，不要运行命令。` }),
  });
  const samples = [];
  const started = Date.now();
  while (Date.now() - started < 9000) {
    const timeline = await api(`/api/sessions/${encodeURIComponent(SAFE_CLAUDE)}/timeline?limit=40`);
    const stream = await api(`/api/sessions/${encodeURIComponent(SAFE_CLAUDE)}/stream?limit=40`);
    const items = timeline.items || [];
    const reply = [...items].reverse().find((it) => (it.kind === 'agent' || it.kind === 'assistant') && String(it.text || '').length);
    samples.push({
      t: Date.now() - started,
      state: timeline.state || null,
      user: items.some((it) => String(it.text || '').includes(marker)),
      replyLen: String(reply?.text || '').length,
      streamItems: (stream.items || []).length,
      thinking: items.filter((it) => it.kind === 'thinking').length,
    });
    if (samples.length > 4 && timeline.state === 'idle' && samples.at(-1).replyLen > 40) break;
    await new Promise((r) => setTimeout(r, 250));
  }
  const sent = await sendPromise;
  const lens = samples.map((s) => s.replyLen);
  console.log(JSON.stringify({
    sendOk: sent.ok !== false,
    reason: sent.reason || null,
    grew: lens.some((n, i) => i > 0 && n > lens[i - 1]),
    firstUserAt: samples.find((s) => s.user)?.t ?? null,
    samples: samples.filter((_, i) => i % 2 === 0).slice(0, 12),
  }));
  process.exit(0);
}

if (mode === 'claude-tail') {
  const timeline = await api(`/api/sessions/${encodeURIComponent(SAFE_CLAUDE)}/timeline?limit=12`);
  const items = (timeline.items || []).map((it) => ({
    kind: it.kind,
    len: String(it.text || '').length,
    marker: /TETHER_SAFE_/.test(String(it.text || '')),
  }));
  console.log(JSON.stringify({ state: timeline.state || null, items }));
  process.exit(0);
}

if (mode === 'claude-reply-kind') {
  const timeline = await api(`/api/sessions/${encodeURIComponent(SAFE_CLAUDE)}/timeline?limit=8`);
  const reply = [...(timeline.items || [])].reverse().find((it) => it.kind === 'agent');
  const text = String(reply?.text || '');
  const flags = ['API', 'key', 'login', 'model', 'trust', 'credit', 'quota', 'auth', 'overloaded', 'invalid', 'error', '失败', '无法'];
  console.log(JSON.stringify({
    len: text.length,
    flags: flags.filter((f) => text.toLowerCase().includes(f.toLowerCase())),
    mentionsAstra: text.includes('gpt-6.3-astra') || text.includes('Astra'),
    mentionsOpus: /opus/i.test(text),
    httpish: (text.match(/\b[45]\d\d\b/) || [])[0] || null,
    mentionsList: text.includes('列表'),
    sentenceBreaks: (text.match(/[。！？]/g) || []).length,
  }));
  process.exit(0);
}

if (mode === 'claude-status') {
  const { listLiveClaudeSessions } = await import('../lib/pipe-send.js');
  const row = (await listLiveClaudeSessions()).find((s) => s.sessionId === SAFE_CLAUDE);
  const timeline = await api(`/api/sessions/${encodeURIComponent(SAFE_CLAUDE)}/timeline?limit=6`);
  console.log(JSON.stringify({
    alive: Boolean(row?.alive),
    status: row?.status || null,
    timeline: timeline.state || null,
  }));
  process.exit(0);
}

if (mode === 'claude-jsonl') {
  const crypto = await import('node:crypto');
  const root = path.join(os.homedir(), '.claude', 'projects');
  let file = '';
  for (const dir of fs.readdirSync(root)) {
    const fp = path.join(root, dir, `${SAFE_CLAUDE}.jsonl`);
    if (fs.existsSync(fp)) file = fp;
  }
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
  const rows = [];
  for (const line of lines.slice(-20)) {
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    const role = row?.message?.role || row?.type || '';
    const content = row?.message?.content;
    let text = '';
    if (typeof content === 'string') text = content;
    else if (Array.isArray(content)) text = content.map((p) => p?.text || '').join('');
    rows.push({
      type: row.type || '',
      role,
      meta: Boolean(row.isMeta),
      len: text.length,
      hash: crypto.createHash('sha1').update(text).digest('hex').slice(0, 8),
      marker: /TETHER_SAFE_/.test(text),
    });
  }
  console.log(JSON.stringify({ lines: lines.length, rows }));
  process.exit(0);
}

if (mode === 'claude-hash') {
  const crypto = await import('node:crypto');
  const timeline = await api(`/api/sessions/${encodeURIComponent(SAFE_CLAUDE)}/timeline?limit=12`);
  const items = (timeline.items || []).map((it) => ({
    kind: it.kind,
    len: String(it.text || '').length,
    hash: crypto.createHash('sha1').update(String(it.text || '')).digest('hex').slice(0, 8),
  }));
  console.log(JSON.stringify({ items }));
  process.exit(0);
}

if (mode === 'claude-stop-run') {
  const marker = `TETHER_SAFE_STOP_${Date.now()}`;
  const sendPromise = api(`/api/sessions/${encodeURIComponent(SAFE_CLAUDE)}/send`, {
    method: 'POST',
    body: JSON.stringify({ text: `${marker} 请写三十句中文，慢慢说明列表折叠。不要修改文件，不要运行命令。` }),
  });
  let runningAt = null;
  for (let i = 0; i < 20; i += 1) {
    await new Promise((r) => setTimeout(r, 300));
    const timeline = await api(`/api/sessions/${encodeURIComponent(SAFE_CLAUDE)}/timeline?limit=10`);
    if (timeline.state === 'running') { runningAt = i; break; }
  }
  const stopped = await api(`/api/sessions/${encodeURIComponent(SAFE_CLAUDE)}/stop`, { method: 'POST' });
  await sendPromise.catch(() => null);
  await new Promise((r) => setTimeout(r, 1500));
  const after = await api(`/api/sessions/${encodeURIComponent(SAFE_CLAUDE)}/timeline?limit=8`);
  const live = await api('/api/sessions');
  const row = (live.sessions || []).find((s) => s.id === SAFE_CLAUDE);
  console.log(JSON.stringify({
    runningAt,
    stopOk: stopped.ok !== false,
    stopped: stopped.stopped ?? null,
    reason: stopped.reason || null,
    after: after.state || null,
    listState: row?.state || null,
    liveStatus: row?.liveStatus || null,
  }));
  process.exit(0);
}

if (mode === 'claude-stop') {
  const before = await api(`/api/sessions/${encodeURIComponent(SAFE_CLAUDE)}/timeline?limit=20`);
  const stopped = await api(`/api/sessions/${encodeURIComponent(SAFE_CLAUDE)}/stop`, { method: 'POST' });
  await new Promise((r) => setTimeout(r, 1200));
  const after = await api(`/api/sessions/${encodeURIComponent(SAFE_CLAUDE)}/timeline?limit=20`);
  console.log(JSON.stringify({
    before: before.state || null,
    stopOk: stopped.ok !== false,
    reason: stopped.reason || null,
    after: after.state || null,
  }));
  process.exit(0);
}

console.log(JSON.stringify({ error: 'unknown mode' }));
process.exit(1);
