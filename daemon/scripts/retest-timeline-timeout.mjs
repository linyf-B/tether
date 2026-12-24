import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const token = String(JSON.parse(fs.readFileSync(path.join(os.homedir(), '.tether', 'hook-env.json'), 'utf8')).TETHER_TOKEN || '');
const state = JSON.parse(fs.readFileSync(path.join(os.tmpdir(), 'tether-safe-window.json'), 'utf8'));
const id = state.cursorSessionId;
const ctrl = new AbortController();
const timer = setTimeout(() => ctrl.abort(), 8000);
const t0 = Date.now();
try {
  const res = await fetch(`http://127.0.0.1:47823/api/sessions/${encodeURIComponent(id)}/timeline?limit=4`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: ctrl.signal,
  });
  const data = await res.json();
  console.log(JSON.stringify({ ms: Date.now() - t0, state: data.state || null, items: data.items?.length || 0 }));
} catch (err) {
  console.log(JSON.stringify({ ms: Date.now() - t0, error: err.name || err.message }));
} finally {
  clearTimeout(timer);
}
