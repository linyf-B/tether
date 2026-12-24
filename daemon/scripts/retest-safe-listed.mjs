import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const token = String(JSON.parse(fs.readFileSync(path.join(os.homedir(), '.tether', 'hook-env.json'), 'utf8')).TETHER_TOKEN || '');
const res = await fetch('http://127.0.0.1:47823/api/sessions', { headers: { Authorization: `Bearer ${token}` } });
const data = await res.json();
const rows = (data.sessions || []).filter((s) => String(s.cwd || s.workspace || '').toLowerCase().includes('tether-safe-retest'));
if (rows[0]?.id) {
  const statePath = path.join(os.tmpdir(), 'tether-safe-window.json');
  let state = {};
  try { state = JSON.parse(fs.readFileSync(statePath, 'utf8')); } catch { state = {}; }
  state.cursorSessionId = rows[0].id;
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2));
}
console.log(JSON.stringify({
  count: rows.length,
  rows: rows.map((s) => ({
    idTail: String(s.id || '').slice(-8),
    title: String(s.title || s.name || '').slice(0, 30),
    state: s.state || s.status || '',
  })),
}));
