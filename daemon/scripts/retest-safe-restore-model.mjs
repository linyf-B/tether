import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const token = String(JSON.parse(fs.readFileSync(path.join(os.homedir(), '.tether', 'hook-env.json'), 'utf8')).TETHER_TOKEN || '');
const state = JSON.parse(fs.readFileSync(path.join(os.tmpdir(), 'tether-safe-window.json'), 'utf8'));
const id = state.cursorSessionId;
const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
const applied = await fetch(`http://127.0.0.1:47823/api/sessions/${encodeURIComponent(id)}/config`, {
  method: 'PATCH',
  headers,
  body: JSON.stringify({ model: 'grok-4.7' }),
}).then((r) => r.json());
let current = '';
for (let i = 0; i < 20; i += 1) {
  const catalog = await fetch(`http://127.0.0.1:47823/api/models?tool=cursor&sessionId=${encodeURIComponent(id)}`, {
    headers: { Authorization: `Bearer ${token}` },
  }).then((r) => r.json());
  current = catalog.current?.id || '';
  if (current === 'grok-4.7') break;
  await new Promise((r) => setTimeout(r, 400));
}
console.log(JSON.stringify({
  appliedOk: applied.applied?.ok !== false,
  reason: applied.applied?.reason || null,
  current,
}));
