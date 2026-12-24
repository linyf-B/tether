import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const token = String(JSON.parse(fs.readFileSync(path.join(os.homedir(), '.tether', 'hook-env.json'), 'utf8')).TETHER_TOKEN || '');
const port = Number(process.argv[2] || 47826);
const res = await fetch(`http://127.0.0.1:${port}/debug-composers`, {
  headers: { Authorization: `Bearer ${token}` },
});
const text = await res.text();
let body = {};
try { body = JSON.parse(text); } catch { body = { raw: text.slice(0, 80) }; }
console.log(JSON.stringify({
  status: res.status,
  count: body.count ?? null,
  reason: body.reason || null,
  focusChanged: body.focusChanged ?? null,
  focusIsTarget: body.focusIsTarget ?? null,
  openChanged: body.openChanged ?? null,
  openIsTarget: body.openIsTarget ?? null,
  focusError: body.focusError || null,
  openError: body.openError || null,
  storedSelected: body.storedSelected ?? null,
  liveInStore: body.liveInStore ?? null,
}));
