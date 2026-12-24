import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { tetherDataDir } from './paths.js';
import { canonicalSessionId } from './session-keys.js';

function ensureDir() {
  const d = tetherDataDir();
  fs.mkdirSync(d, { recursive: true });
  return d;
}

function storePath() {
  return path.join(ensureDir(), 'approvals.json');
}

function auditPath() {
  return path.join(ensureDir(), 'audit.jsonl');
}

function alwaysPath() {
  return path.join(ensureDir(), 'always-allow.json');
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJson(file, data) {
  fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf8');
}

function load() {
  return readJson(storePath(), { pending: [], resolved: [] });
}

function save(data) {
  writeJson(storePath(), data);
}

function loadAlways() {
  return readJson(alwaysPath(), { patterns: [] });
}

function saveAlways(data) {
  writeJson(alwaysPath(), data);
}

function appendAudit(entry) {
  fs.appendFileSync(auditPath(), `${JSON.stringify({ ...entry, at: new Date().toISOString() })}\n`, 'utf8');
}

export function matchAlways(command) {
  const { patterns } = loadAlways();
  const cmd = String(command || '');
  return patterns.some((p) => cmd.includes(p) || (p.startsWith('re:') && new RegExp(p.slice(3)).test(cmd)));
}

export function listPending() {
  const data = load();
  const now = Date.now();
  data.pending = data.pending.filter((p) => !p.expiresAt || p.expiresAt > now);
  save(data);
  return data.pending;
}

export function syncIdeApprovals(items) {
  const data = load();
  const now = Date.now();
  const incoming = new Map((items || []).map((item) => [item.id, item]));
  data.pending = data.pending.filter((p) => {
    if (!p.expiresAt || p.expiresAt > now) {
      if (p.origin === 'Cursor IDE' && !incoming.has(p.id)) return false;
      return true;
    }
    return false;
  });
  const have = new Set(data.pending.map((p) => p.id));
  for (const item of incoming.values()) {
    if (have.has(item.id)) {
      const cur = data.pending.find((p) => p.id === item.id);
      if (cur && item.command && cur.command !== item.command) cur.command = item.command;
      continue;
    }
    data.pending.unshift({
      id: item.id,
      sessionId: item.sessionId || null,
      tool: item.tool || 'cursor',
      title: item.title || '需确认的操作',
      command: item.command || '',
      risk: item.risk || 'mid',
      note: item.note || '',
      origin: 'Cursor IDE',
      ide: true,
      createdAt: now,
      expiresAt: now + 30 * 60 * 1000,
      status: 'pending',
    });
  }
  save(data);
  return data.pending;
}

export function createApproval({
  sessionId,
  tool = 'claude',
  title,
  command,
  risk,
  note = '',
  origin = '',
  timeoutMs = 30 * 60 * 1000,
}) {
  if (sessionId) sessionId = canonicalSessionId(sessionId);
  if (matchAlways(command)) {
    return { id: null, auto: true, decision: 'allow' };
  }
  // 调用方没给 risk 时按命令内容推导（默认 'mid' 会吞掉高风险判定）
  const effectiveRisk = risk || riskFromCommand(command);
  const data = load();
  const item = {
    id: crypto.randomUUID(),
    sessionId: sessionId || null,
    tool,
    title: title || '需确认的操作',
    command: command || '',
    risk: effectiveRisk,
    note,
    origin,
    createdAt: Date.now(),
    expiresAt: Date.now() + timeoutMs,
    status: 'pending',
  };
  data.pending.unshift(item);
  save(data);
  appendAudit({ type: 'approval_created', id: item.id, command: item.command, risk: effectiveRisk });
  return item;
}

export function resolveApproval(id, decision, { rememberPattern } = {}) {
  const data = load();
  const idx = data.pending.findIndex((p) => p.id === id);
  if (idx < 0) {
    const err = new Error('approval not found');
    err.status = 404;
    throw err;
  }
  const item = data.pending.splice(idx, 1)[0];
  item.status = decision;
  item.resolvedAt = Date.now();
  data.resolved.unshift(item);
  data.resolved = data.resolved.slice(0, 200);
  save(data);

  if (decision === 'always' && (rememberPattern || item.command)) {
    const always = loadAlways();
    const pat = rememberPattern || item.command.slice(0, 120);
    if (!always.patterns.includes(pat)) always.patterns.push(pat);
    saveAlways(always);
  }

  appendAudit({ type: 'approval_resolved', id, decision, command: item.command });
  return item;
}

export function getDecision(id) {
  const data = load();
  const pending = data.pending.find((p) => p.id === id);
  if (pending) return { status: 'pending' };
  const resolved = data.resolved.find((p) => p.id === id);
  if (resolved) return { status: resolved.status, item: resolved };
  return { status: 'missing' };
}

export async function waitDecision(id, { timeoutMs = 30 * 60 * 1000, intervalMs = 800 } = {}) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const d = getDecision(id);
    if (d.status === 'allow' || d.status === 'always') return 'allow';
    if (d.status === 'deny') return 'deny';
    if (d.status === 'missing') return 'deny';
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return 'deny';
}

export function readAudit({ limit = 50 } = {}) {
  const file = auditPath();
  try {
    const raw = fs.readFileSync(file, 'utf8');
    const lines = raw.trim().split('\n').filter(Boolean);
    return lines.slice(-limit).map((l) => {
      try { return JSON.parse(l); } catch { return null; }
    }).filter(Boolean).reverse().map((e) => ({
      at: e.at,
      type: e.type,
      id: e.id,
      decision: e.decision,
      command: e.command,
      risk: e.risk,
    }));
  } catch {
    return [];
  }
}

export function riskFromCommand(cmd) {
  const c = String(cmd || '').toLowerCase();
  if (/force|push --force|rm -rf|drop table|format |del \/s|remove-item -recurse/.test(c)) return 'high';
  if (/rm |del |push|deploy|chmod|chown|\.env|secret|password/.test(c)) return 'mid';
  return 'low';
}
