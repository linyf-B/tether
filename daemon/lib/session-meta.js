import fs from 'node:fs';
import path from 'node:path';
import { tetherDataDir } from './paths.js';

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
  return all[sessionId] || {};
}

export function patchMeta(sessionId, patch) {
  const all = readStore();
  const prev = all[sessionId] || {};
  const next = { ...prev, ...patch, updatedAt: Date.now() };
  all[sessionId] = next;
  writeStore(all);
  return next;
}

export function allMeta() {
  return readStore();
}

export function mergeSessionMeta(sessions) {
  const meta = allMeta();
  return sessions
    .filter((s) => !meta[s.id]?.archived)
    .map((s) => {
      const m = meta[s.id];
      if (!m) return s;
      return {
        ...s,
        title: m.title ?? s.title,
        muted: Boolean(m.muted),
        config: m.config || undefined,
      };
    });
}