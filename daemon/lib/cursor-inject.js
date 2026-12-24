import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadHookEnv } from '../scripts/load-hook-env.mjs';

const DEFAULT_INJECT_PORT = 47824;
const INJECT_TIMEOUT_MS = 15_000;
const INJECT_PORT_SPAN = 16;

function injectPort() {
  const fromEnv = process.env.TETHER_INJECT_PORT;
  if (fromEnv) return Number(fromEnv);
  const env = loadHookEnv();
  if (env.TETHER_INJECT_PORT) return Number(env.TETHER_INJECT_PORT);
  return DEFAULT_INJECT_PORT;
}

function injectToken() {
  const env = loadHookEnv();
  return process.env.TETHER_TOKEN || env.TETHER_TOKEN || 'mvp-local';
}

function registryPath() {
  return path.join(os.homedir(), '.tether', 'inject-ports.json');
}

function normPath(p) {
  return String(p || '').replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
}

function workspaceMatches(workspaces, workspace) {
  if (!workspace) return true;
  if (!Array.isArray(workspaces) || !workspaces.length) return true;
  const want = normPath(workspace);
  return workspaces.some((w) => {
    const got = normPath(w);
    return got === want || got.startsWith(`${want}\\`) || want.startsWith(`${got}\\`);
  });
}

function readRegistryEntries() {
  try {
    const raw = JSON.parse(fs.readFileSync(registryPath(), 'utf8'));
    const ports = Array.isArray(raw?.ports) ? raw.ports : [];
    return ports
      .map((p) => ({
        port: Number(p.port),
        workspaces: Array.isArray(p.workspaces) ? p.workspaces : [],
        at: Number(p.at) || 0,
      }))
      .filter((p) => Number.isFinite(p.port) && p.port > 0)
      .sort((a, b) => b.at - a.at);
  } catch {
    return [];
  }
}

function readRegistryPorts() {
  return readRegistryEntries().map((p) => p.port);
}

function portAccepts(port, timeoutMs = 400) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    const done = (ok) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.on('connect', () => done(true));
    socket.on('timeout', () => done(false));
    socket.on('error', () => done(false));
  });
}

function candidatePorts() {
  const base = injectPort();
  const set = new Set([...readRegistryPorts(), base]);
  for (let i = 0; i < INJECT_PORT_SPAN; i += 1) set.add(base + i);
  return [...set];
}

function getJson(port, pathname, timeoutMs = 8000) {
  return new Promise((resolve) => {
    const req = http.get(
      { host: '127.0.0.1', port, path: pathname, timeout: timeoutMs },
      (res) => {
        let raw = '';
        res.on('data', (d) => { raw += d.toString(); });
        res.on('end', () => {
          try {
            resolve({ ok: true, status: res.statusCode, body: JSON.parse(raw || '{}') });
          } catch {
            resolve({ ok: false, status: res.statusCode, raw: raw.slice(0, 200) });
          }
        });
      },
    );
    req.on('timeout', () => {
      req.destroy();
      resolve({ ok: false, reason: 'timeout' });
    });
    req.on('error', (err) => resolve({ ok: false, reason: err.message || String(err) }));
  });
}

async function resolveInjectTarget(workspace) {
  const entries = readRegistryEntries();
  const preferred = workspace
    ? entries.filter((entry) => entry.workspaces.length && workspaceMatches(entry.workspaces, workspace))
    : entries;
  const seen = new Set();
  for (const entry of preferred) {
    if (seen.has(entry.port)) continue;
    seen.add(entry.port);
    if (!(await portAccepts(entry.port))) continue;
    const health = await getJson(entry.port, '/health', 900);
    if (health.ok && health.status === 200) {
      const workspaces = health.body?.workspaces || entry.workspaces;
      if (!workspace || workspaceMatches(workspaces, workspace)) return { port: entry.port, health };
      continue;
    }
    return {
      port: entry.port,
      health: { ok: true, body: { workspaces: entry.workspaces } },
    };
  }

  const ports = candidatePorts();
  let fallback = null;
  for (const port of ports) {
    if (seen.has(port)) continue;
    const health = await getJson(port, '/health', 900);
    if (!health.ok || health.status !== 200) continue;
    const workspaces = health.body?.workspaces || [];
    if (!fallback) fallback = { port, health };
    if (workspaceMatches(workspaces, workspace)) return { port, health };
  }
  if (workspace && fallback) {
    return {
      port: null,
      health: fallback.health,
      reason: '当前没有打开该仓库的 Cursor 窗口，请先在 Cursor 里打开对应项目',
    };
  }
  if (fallback) return fallback;
  return { port: injectPort(), health: null };
}

/**
 * POST text into Cursor composer via extension local HTTP (SendKeys).
 * @param {string} text
 * @param {{ submit?: boolean, sessionId?: string, workspace?: string }} [opts]
 */
export async function injectToCursor(text, { submit = false, sessionId = '', workspace = '' } = {}) {
  const target = await resolveInjectTarget(workspace);
  if (!target.port) {
    return { ok: false, reason: target.reason || 'Cursor 扩展未运行或未启用注入端口' };
  }
  const port = target.port;
  const token = injectToken();
  const body = JSON.stringify({
    text: String(text),
    submit: Boolean(submit),
    sessionId: sessionId || '',
  });
  const host = '127.0.0.1';

  return new Promise((resolve) => {
    const req = http.request(
      {
        host,
        port,
        path: '/inject',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
          Authorization: `Bearer ${token}`,
        },
        timeout: INJECT_TIMEOUT_MS,
      },
      (res) => {
        let raw = '';
        res.on('data', (d) => { raw += d.toString(); });
        res.on('end', () => {
          try {
            const parsed = JSON.parse(raw || '{}');
            if (parsed.ok) resolve(parsed);
            else {
              resolve({
                ok: false,
                reason: parsed.reason || parsed.error || `inject HTTP ${res.statusCode}`,
              });
            }
          } catch {
            resolve({
              ok: false,
              reason: raw.trim().slice(0, 200) || `inject HTTP ${res.statusCode}`,
            });
          }
        });
      },
    );
    req.on('timeout', () => {
      req.destroy();
      resolve({ ok: false, reason: 'Cursor 注入超时（扩展未响应）' });
    });
    req.on('error', (err) => {
      const code = err?.code || '';
      if (code === 'ECONNREFUSED' || code === 'ENOTFOUND') {
        resolve({ ok: false, reason: 'Cursor 扩展未运行或未启用注入端口' });
        return;
      }
      resolve({ ok: false, reason: err.message || String(err) });
    });
    req.write(body);
    req.end();
  });
}

async function postInject(pathname, payload, timeoutMs = INJECT_TIMEOUT_MS, workspace = '') {
  const target = await resolveInjectTarget(workspace);
  if (!target.port) {
    return { ok: false, reason: target.reason || 'Cursor 扩展未运行或未启用注入端口' };
  }
  const port = target.port;
  const token = injectToken();
  const body = JSON.stringify(payload || {});
  return new Promise((resolve) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: pathname,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
          Authorization: `Bearer ${token}`,
        },
        timeout: timeoutMs,
      },
      (res) => {
        let raw = '';
        res.on('data', (d) => { raw += d.toString(); });
        res.on('end', () => {
          try {
            const parsed = JSON.parse(raw || '{}');
            if (res.statusCode === 404) {
              resolve({ ok: false, reason: '当前 Cursor 扩展还不支持这个操作，请重载 Tether 扩展' });
              return;
            }
            if (parsed.ok) resolve(parsed);
            else {
              resolve({
                ok: false,
                reason: parsed.reason || parsed.error || `inject HTTP ${res.statusCode}`,
              });
            }
          } catch {
            resolve({
              ok: false,
              reason: raw.trim().slice(0, 200) || `inject HTTP ${res.statusCode}`,
            });
          }
        });
      },
    );
    req.on('timeout', () => {
      req.destroy();
      resolve({ ok: false, reason: 'Cursor 注入超时（扩展未响应）' });
    });
    req.on('error', (err) => {
      const code = err?.code || '';
      if (code === 'ECONNREFUSED' || code === 'ENOTFOUND') {
        resolve({ ok: false, reason: 'Cursor 扩展未运行或未启用注入端口' });
        return;
      }
      resolve({ ok: false, reason: err.message || String(err) });
    });
    req.write(body);
    req.end();
  });
}

/** 在 Cursor IDE 里新建 Agent 会话，并可写入首条消息。 */
export async function createIdeSession({ text = '', submit = true, mode, model, workspace } = {}) {
  return postInject('/new-session', {
    text: String(text || ''),
    submit: Boolean(submit),
    mode: mode || 'agent',
    model: model || '',
    workspace: workspace || '',
  }, 45_000, workspace || '');
}

/** GET /health on inject server (for diagnostics). */
export async function injectHealthCheck() {
  const target = await resolveInjectTarget('');
  const port = target.port || injectPort();
  return getJson(port, '/health', 5000);
}

export async function stopIdeSession(sessionId, workspace = '') {
  return postInject('/stop', { sessionId: sessionId || '' }, 20_000, workspace || '');
}

export async function resolveIdeApproval({ sessionId = '', decision = 'allow', command = '', workspace = '' } = {}) {
  return postInject('/approval', {
    sessionId,
    decision,
    command,
  }, 20_000, workspace || '');
}

export async function applyIdeModel({ sessionId = '', workspace = '', model = '', parameters = null, effort = '' } = {}) {
  if (String(sessionId).startsWith('cursor:')) {
    return postInject('/model', { sessionId, model, parameters, effort }, 20_000, workspace || '');
  }
  return { ok: false, reason: 'Claude 模型切换走会话命令' };
}

export async function sendClaudeInIde({ sessionId = '', text = '', workspace = '' } = {}) {
  return postInject('/claude-send', { sessionId, text }, 25_000, workspace || '');
}

export async function createClaudeInIde(workspace = '') {
  return postInject('/claude-new', { workspace: workspace || '' }, 20_000, workspace || '');
}
