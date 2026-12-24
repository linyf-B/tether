import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const token = String(JSON.parse(fs.readFileSync(path.join(os.homedir(), '.tether', 'hook-env.json'), 'utf8')).TETHER_TOKEN || '');
const res = await fetch('http://127.0.0.1:47823/api/approvals', {
  headers: { Authorization: `Bearer ${token}` },
});
const data = await res.json();
const pending = (data.pending || []).map((p) => ({
  idTail: String(p.id || '').slice(-6),
  sessionTail: String(p.sessionId || '').slice(-8),
  title: String(p.title || '').slice(0, 40),
  origin: p.origin || '',
  ide: Boolean(p.ide),
}));
console.log(JSON.stringify({ count: pending.length, pending }));
