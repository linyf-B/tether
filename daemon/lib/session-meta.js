import fs from 'node:fs';
import path from 'node:path';
import { tetherDataDir } from './paths.js';
import { canonicalSessionId, metaForSession } from './session-keys.js';

function storePath() {
  return path.join(tetherDataDir(), 'session-meta.json');
}

function readStore() {
  try {
    return JSON.parse(fs.readFileSync(storePath(), 'utf8'));
  } catch {
    return {};
  }
}

function writeStore(data) {
  fs.mkdirSync(tetherDataDir(), { recursive: true });
  fs.writeFileSync(storePath(), JSON.stringify(data, null, 2), 'utf8');
}

export function getMeta(sessionId) {
  const all = readStore();
  return metaForSession(all, sessionId) || all[sessionId] || {};
}

export function patchMeta(sessionId, patch) {
  const all = readStore();
  const id = canonicalSessionId(sessionId) || sessionId;
  const prev = metaForSession(all, id) || all[id] || {};
  const next = { ...prev, ...patch, updatedAt: Date.now() };
  all[id] = next;
  writeStore(all);
  return next;
}

export function allMeta() {
  return readStore();
}

function applyMeta(session, meta) {
  const m = metaForSession(meta, session.id);
  const children = Array.isArray(session.children)
    ? session.children
      .filter((c) => !metaForSession(meta, c.id)?.archived)
      .map((c) => applyMeta(c, meta))
    : session.children;
  if (!m) return children === session.children ? session : { ...session, children };
  return {
    ...session,
    title: m.title ?? session.title,
    muted: Boolean(m.muted),
    config: m.config || session.config || undefined,
    children,
  };
}

export function mergeSessionMeta(sessions) {
  const meta = allMeta();
  return sessions
    .filter((s) => !metaForSession(meta, s.id)?.archived)
    .map((s) => applyMeta(s, meta));
}