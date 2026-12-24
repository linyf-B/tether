/**
 * 只读测守护进程延迟。不打印 token。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const token = String(JSON.parse(fs.readFileSync(path.join(os.homedir(), '.tether', 'hook-env.json'), 'utf8')).TETHER_TOKEN || '');
const state = JSON.parse(fs.readFileSync(path.join(os.tmpdir(), 'tether-safe-window.json'), 'utf8'));

async function hit(pathname, timeoutMs = 15000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const t0 = Date.now();
  try {
    const res = await fetch(`http://127.0.0.1:47823${pathname}`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: ctrl.signal,
    });
    const text = await res.text();
    return { ms: Date.now() - t0, status: res.status, bytes: text.length };
  } catch (err) {
    return { ms: Date.now() - t0, error: err.name || err.message };
  } finally {
    clearTimeout(timer);
  }
}

const ping = await hit('/api/ping', 8000);
const timeline = await hit(`/api/sessions/${encodeURIComponent(state.cursorSessionId)}/timeline?limit=4`, 20000);
const approvals = await hit('/api/approvals', 15000);
console.log(JSON.stringify({ ping, timeline, approvals, safe: Boolean(state.cursorSessionId) }));
