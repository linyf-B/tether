import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const token = String(JSON.parse(fs.readFileSync(path.join(os.homedir(), '.tether', 'hook-env.json'), 'utf8')).TETHER_TOKEN || '');

async function hit(pathname, timeoutMs = 20000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const t0 = Date.now();
  try {
    const res = await fetch(`http://127.0.0.1:47823${pathname}`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: ctrl.signal,
    });
    const text = await res.text();
    let count = null;
    try { count = JSON.parse(text).sessions?.length ?? JSON.parse(text).items?.length ?? null; } catch { /* */ }
    return { ms: Date.now() - t0, status: res.status, bytes: text.length, count };
  } catch (err) {
    return { ms: Date.now() - t0, error: err.name || err.message };
  } finally {
    clearTimeout(timer);
  }
}

const ping1 = await hit('/api/ping', 8000);
const sessions = await hit('/api/sessions', 20000);
const ping2 = await hit('/api/ping', 8000);
console.log(JSON.stringify({ ping1, sessions, ping2 }));
