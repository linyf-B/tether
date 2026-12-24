/**
 * 只读探针：扩展路由、守护进程、安全会话时间线、审批扫描。
 * 不打印 token、配对码或密钥。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { getTimeline } from '../lib/timeline.js';
import { listWaitingCursorApprovals } from '../lib/cursor-composer.js';

const token = String(JSON.parse(fs.readFileSync(path.join(os.homedir(), '.tether', 'hook-env.json'), 'utf8')).TETHER_TOKEN || '');
const statePath = path.join(os.tmpdir(), 'tether-safe-window.json');
const state = fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath, 'utf8')) : {};

function timed(fn, ms) {
  const t0 = Date.now();
  return Promise.race([
    fn().then((value) => ({ ms: Date.now() - t0, value })),
    new Promise((resolve) => setTimeout(() => resolve({ ms: Date.now() - t0, timeout: true }), ms)),
  ]);
}

async function fetchJson(url, opts = {}, timeoutMs = 8000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const t0 = Date.now();
  try {
    const res = await fetch(url, { ...opts, signal: ctrl.signal });
    const text = await res.text();
    let body = null;
    try { body = JSON.parse(text); } catch { body = { raw: text.slice(0, 80) }; }
    return { ms: Date.now() - t0, status: res.status, body };
  } catch (err) {
    return { ms: Date.now() - t0, error: err.name || err.message };
  } finally {
    clearTimeout(timer);
  }
}

let daemon = { pid: null, node: '', cmd: '' };
try {
  const pid = String(fs.readFileSync(path.join(os.homedir(), '.tether', 'daemon.pid'), 'utf8')).trim();
  daemon.pid = Number(pid) || null;
  const raw = execSync(`powershell -NoProfile -Command "(Get-CimInstance Win32_Process -Filter \\"ProcessId=${Number(pid)}\\").CommandLine"`, { encoding: 'utf8' });
  daemon.cmd = String(raw || '').trim().slice(0, 180);
  daemon.node25 = /v25\.1\.0\\node\.exe/i.test(daemon.cmd) || /v25\.1\.0\/node\.exe/i.test(daemon.cmd);
} catch (err) {
  daemon.error = err.message || String(err);
}

const ping = await fetchJson('http://127.0.0.1:47823/api/ping', {}, 4000);
const ports = [47824, 47825, 47826, 47827];
const inject = [];
for (const port of ports) {
  const health = await fetchJson(`http://127.0.0.1:${port}/health`, {}, 3000);
  const stop = await fetchJson(`http://127.0.0.1:${port}/stop`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ sessionId: '' }),
  }, 4000);
  const claude = await fetchJson(`http://127.0.0.1:${port}/claude-send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ sessionId: '', text: '' }),
  }, 4000);
  inject.push({
    port,
    health: health.body?.ok || false,
    version: health.body?.version || '',
    workspaces: (health.body?.workspaces || []).map((w) => String(w).split(/[/\\]/).pop()),
    stopStatus: stop.status || 0,
    stopReason: stop.body?.reason || stop.error || '',
    claudeStatus: claude.status || 0,
    claudeReason: claude.body?.reason || claude.error || '',
  });
}

const approval = await timed(async () => {
  const items = await listWaitingCursorApprovals();
  return { count: items.length };
}, 8000);

const direct = state.cursorSessionId
  ? await timed(async () => {
    const data = await getTimeline(state.cursorSessionId, { limit: 4 });
    return { state: data.state || null, items: data.items?.length || 0 };
  }, 8000)
  : { missing: true };

const apiTimeline = state.cursorSessionId
  ? await fetchJson(`http://127.0.0.1:47823/api/sessions/${encodeURIComponent(state.cursorSessionId)}/timeline?limit=4`, {
    headers: { Authorization: `Bearer ${token}` },
  }, 20000)
  : { missing: true };

const approvalsApi = await fetchJson('http://127.0.0.1:47823/api/approvals', {
  headers: { Authorization: `Bearer ${token}` },
}, 20000);

console.log(JSON.stringify({
  daemon,
  ping: { ms: ping.ms, status: ping.status, error: ping.error || '' },
  inject,
  approvalScan: approval.timeout ? { ms: approval.ms, timeout: true } : { ms: approval.ms, count: approval.value.count },
  directTimeline: direct.timeout ? { ms: direct.ms, timeout: true } : direct,
  apiTimeline: apiTimeline.error
    ? { ms: apiTimeline.ms, error: apiTimeline.error }
    : { ms: apiTimeline.ms, status: apiTimeline.status, state: apiTimeline.body?.state || null, items: apiTimeline.body?.items?.length || 0 },
  approvalsApi: approvalsApi.error
    ? { ms: approvalsApi.ms, error: approvalsApi.error }
    : {
      ms: approvalsApi.ms,
      status: approvalsApi.status,
      count: approvalsApi.body?.pending?.length || 0,
      tails: (approvalsApi.body?.pending || []).map((p) => String(p.sessionId || '').slice(-8)),
    },
  safeCursor: Boolean(state.cursorSessionId),
}, null, 2));
