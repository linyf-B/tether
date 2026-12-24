import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const token = String(JSON.parse(fs.readFileSync(path.join(os.homedir(), '.tether', 'hook-env.json'), 'utf8')).TETHER_TOKEN || '');
const state = JSON.parse(fs.readFileSync(path.join(os.tmpdir(), 'tether-safe-window.json'), 'utf8'));
const id = state.cursorSessionId;
const headers = { Authorization: `Bearer ${token}` };
let last = null;
for (let i = 0; i < 20; i += 1) {
  last = await fetch(`http://127.0.0.1:47823/api/sessions/${encodeURIComponent(id)}/timeline?limit=6`, { headers }).then((r) => r.json());
  if (last.state && last.state !== 'running') break;
  await new Promise((r) => setTimeout(r, 700));
}
console.log(JSON.stringify({ state: last?.state || null, items: last?.items?.length || 0 }));
