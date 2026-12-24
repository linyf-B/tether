import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const token = String(JSON.parse(fs.readFileSync(path.join(os.homedir(), '.tether', 'hook-env.json'), 'utf8')).TETHER_TOKEN || '');
const pathname = process.argv[2] || '/api/sessions';
const ctrl = new AbortController();
const timer = setTimeout(() => ctrl.abort(), 8000);
const t0 = Date.now();
try {
  const res = await fetch(`http://127.0.0.1:47823${pathname}`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: ctrl.signal,
  });
  const text = await res.text();
  console.log(JSON.stringify({ ms: Date.now() - t0, status: res.status, bytes: text.length }));
} catch (err) {
  console.log(JSON.stringify({ ms: Date.now() - t0, error: err.name || err.message }));
} finally {
  clearTimeout(timer);
}
