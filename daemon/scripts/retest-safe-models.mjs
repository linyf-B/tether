import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const token = String(JSON.parse(fs.readFileSync(path.join(os.homedir(), '.tether', 'hook-env.json'), 'utf8')).TETHER_TOKEN || '');
const state = JSON.parse(fs.readFileSync(path.join(os.tmpdir(), 'tether-safe-window.json'), 'utf8'));
const id = state.cursorSessionId || '';
const res = await fetch(`http://127.0.0.1:47823/api/models?tool=cursor&sessionId=${encodeURIComponent(id)}`, {
  headers: { Authorization: `Bearer ${token}` },
});
const data = await res.json();
console.log(JSON.stringify({
  status: res.status,
  modelCount: Array.isArray(data.models) ? data.models.length : null,
  current: data.current?.id || null,
  keys: Object.keys(data),
  error: data.error || data.reason || null,
}));
