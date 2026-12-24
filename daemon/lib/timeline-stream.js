import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { findSessionFile } from './sessions.js';
import { parseLines, markLastThinkingStreaming, enrichAnonymousMcp } from './timeline.js';
import { listLiveClaudeSessions } from './pipe-send.js';
import { listPending } from './approvals.js';
import { approvalBelongsToSession } from './session-keys.js';
import { readAcpMessages, acpStoreFingerprint } from './cursor-acp-sqlite.js';
import { deriveCursorTranscriptState, extractCursorUuid } from './cursor-store.js';
import { readComposerIncrement, loadComposerSnapshot } from './cursor-composer.js';

const pushedUuids = new Map();
const pushedTextLen = new Map();
const watchers = new Map();
const MAX_TRACKED = 5000;

function trackUuid(sessionId, uuid) {
  if (!pushedUuids.has(sessionId)) pushedUuids.set(sessionId, new Set());
  const set = pushedUuids.get(sessionId);
  if (set.size >= MAX_TRACKED) {
    const first = set.values().next().value;
    set.delete(first);
    pushedTextLen.delete(`${sessionId}:${first}`);
  }
  set.add(uuid);
}

function parseCursor(cursor) {
  if (!cursor) return { mtimeMs: 0, offset: 0 };
  const idx = cursor.lastIndexOf(':');
  if (idx < 0) return { mtimeMs: 0, offset: 0 };
  return {
    mtimeMs: Number(cursor.slice(0, idx)) || 0,
    offset: Number(cursor.slice(idx + 1)) || 0,
  };
}

function formatCursor(mtimeMs, offset) {
  return `${mtimeMs}:${offset}`;
}

function itemUuid(item) {
  if (item.id) return String(item.id);
  if (item.toolUseId) return String(item.toolUseId);
  return `${item.kind}:${item.ts}:${(item.text || '').slice(0, 40)}`;
}

function filterNewItems(sessionId, items) {
  const set = pushedUuids.get(sessionId);
  const out = [];
  for (const item of items) {
    const id = itemUuid(item);
    if (item.kind === 'user' || item.kind === 'agent') {
      const key = `${sessionId}:${id}`;
      const len = (item.text || '').length;
      const prev = pushedTextLen.get(key) || 0;
      if (set?.has(id) && len <= prev) continue;
      pushedTextLen.set(key, len);
      trackUuid(sessionId, id);
      out.push(item);
      continue;
    }
    if (item.kind === 'thinking') {
      const key = `${sessionId}:${id}`;
      const len = (item.text || '').length;
      const prev = pushedTextLen.get(key) || 0;
      if (set?.has(id) && len <= prev) continue;
      pushedTextLen.set(key, len);
      trackUuid(sessionId, id);
      out.push(item);
      continue;
    }
    if (item.kind === 'tool') {
      const key = `${sessionId}:${id}:tool`;
      const sig = `${item.stat || ''}|${item.body || ''}|${item.isError ? 1 : 0}`;
      if (set?.has(id) && pushedTextLen.get(key) === sig) continue;
      pushedTextLen.set(key, sig);
      trackUuid(sessionId, id);
      out.push(item);
      continue;
    }
    if (set?.has(id)) continue;
    trackUuid(sessionId, id);
    out.push(item);
  }
  return out;
}

async function readBytesFrom(filePath, offset) {
  const st = await fsp.stat(filePath);
  if (st.size < offset) return { reset: true, st, chunk: '', newOffset: 0 };
  const len = st.size - offset;
  if (len <= 0) return { reset: false, st, chunk: '', newOffset: offset };
  const fh = await fsp.open(filePath, 'r');
  const buf = Buffer.alloc(len);
  await fh.read(buf, 0, len, offset);
  await fh.close();
  return { reset: false, st, chunk: buf.toString('utf8'), newOffset: offset };
}

function completeLines(chunk, carry = '') {
  const combined = carry + chunk;
  const lastNl = combined.lastIndexOf('\n');
  if (lastNl < 0) return { lines: [], carry: combined };
  const complete = combined.slice(0, lastNl + 1);
  const rest = combined.slice(lastNl + 1);
  return { lines: complete.split('\n').filter((l) => l.length), carry: rest };
}

export async function deriveSessionState(sessionId, tool) {
  const wait = listPending().some((p) => approvalBelongsToSession(p, sessionId));
  if (wait) return 'wait';
  if (tool === 'claude') {
    const live = (await listLiveClaudeSessions()).find((s) => s.sessionId === sessionId && s.alive);
    if (live) return live.status === 'idle' ? 'idle' : 'running';
    return 'done';
  }
  if (tool === 'cursor') {
    const found = findSessionFile(sessionId);
    if (!found?.filePath) return 'done';
    const fileState = await deriveCursorTranscriptState(found.filePath);
    const snap = await loadComposerSnapshot(extractCursorUuid(sessionId));
    if (snap?.state === 'running') return 'running';
    if (snap?.state === 'idle') return 'idle';
    if (!snap && fileState !== 'running') return 'running';
    return fileState;
  }
  const found = findSessionFile(sessionId);
  if (!found || !found.filePath) return 'done';
  try {
    const st = await fsp.stat(found.filePath);
    if (Date.now() - st.mtimeMs < 3 * 60 * 1000) return 'running';
  } catch { /* */ }
  return 'idle';
}

export async function readIncrement(sessionId, cursor, { limit = 200 } = {}) {
  const found = findSessionFile(sessionId);
  if (!found) {
    const err = new Error('session not found');
    err.status = 404;
    throw err;
  }

  if (!found.filePath) {
    if ((found.acpOnly || found.chatsOnly) && found.acpUuid) {
      const dbPath = found.chatsDir
        ? path.join(found.chatsDir, 'store.db')
        : undefined;
      const fp = await acpStoreFingerprint(found.acpUuid, { dbPath });
      const [mtimeMs, size] = fp.split(':').map(Number);
      const parsed = parseCursor(cursor);
      const prevCount = parsed.offset || 0;
      const acpRead = await readAcpMessages(found.acpUuid, { dbPath });
      const all = acpRead.ok ? acpRead.items : [];
      let reset = false;
      if (cursor && (parsed.mtimeMs !== mtimeMs || all.length < prevCount)) reset = true;
      const from = reset ? 0 : prevCount;
      const items = all.slice(from).slice(0, limit);
      const nextCursor = `${mtimeMs || 0}:${size || 0}:${all.length}`;
      return {
        sessionId,
        tool: found.tool,
        live: false,
        state: 'done',
        items,
        nextCursor,
        reset,
        truncated: all.length - from > limit,
      };
    }
    const state = await deriveSessionState(sessionId, found.tool);
    return {
      sessionId,
      tool: found.tool,
      live: false,
      state,
      items: [],
      nextCursor: '',
      reset: false,
      truncated: false,
    };
  }

  if (found.tool === 'cursor' && (found.filePath || found.composerOnly)) {
    const liveComposer = await readComposerIncrement(sessionId, cursor, { limit });
    if (liveComposer) {
      const state = await deriveSessionState(sessionId, found.tool);
      const items = liveComposer.items || [];
      if (found.filePath) await enrichAnonymousMcp(items, found.filePath);
      markLastThinkingStreaming(items, state, { onlyLastInSlice: true });
      return {
        sessionId,
        tool: found.tool,
        live: state === 'running' || state === 'wait' || liveComposer.live,
        state,
        items,
        nextCursor: liveComposer.nextCursor,
        reset: liveComposer.reset,
        truncated: liveComposer.truncated,
      };
    }
  }

  if (!found.filePath) {
    const state = await deriveSessionState(sessionId, found.tool);
    return {
      sessionId,
      tool: found.tool,
      live: state === 'running' || state === 'wait',
      state,
      items: [],
      nextCursor: '',
      reset: false,
      truncated: false,
    };
  }

  const { mtimeMs, offset } = parseCursor(cursor);
  let st = await fsp.stat(found.filePath);
  let reset = false;
  let readOffset = offset;
  let items = [];
  let truncated = false;

  if (!cursor) {
    const tailMax = 5_000_000;
    const readFrom = Math.max(0, st.size - tailMax);
    const fh = await fsp.open(found.filePath, 'r');
    const buf = Buffer.alloc(st.size - readFrom);
    await fh.read(buf, 0, buf.length, readFrom);
    await fh.close();
    const lines = buf.toString('utf8').split('\n');
    if (readFrom > 0) lines.shift();
    const parsed = parseLines(lines, { tool: found.tool, sessionId });
    items = parsed.items.slice(-limit);
    for (const it of items) trackUuid(sessionId, itemUuid(it));
    const newOffset = st.size;
    const state = await deriveSessionState(sessionId, found.tool);
    markLastThinkingStreaming(items, state, { onlyLastInSlice: true });
    return {
      sessionId,
      tool: found.tool,
      live: state === 'running' || state === 'wait',
      state,
      items,
      nextCursor: formatCursor(st.mtimeMs, newOffset),
      reset: false,
      truncated: false,
    };
  }

  if (st.size < offset || st.mtimeMs < mtimeMs) {
    reset = true;
    readOffset = 0;
  }

  const { chunk, newOffset: startOff, st: st2, reset: fileReset } = await readBytesFrom(found.filePath, readOffset);
  if (fileReset) {
    reset = true;
    readOffset = 0;
  }
  st = st2 || st;

  let carry = '';
  if (reset && readOffset === 0) {
    const fh = await fsp.open(found.filePath, 'r');
    const buf = Buffer.alloc(st.size);
    await fh.read(buf, 0, st.size, 0);
    await fh.close();
    const lines = buf.toString('utf8').split('\n').filter(Boolean);
    const parsed = parseLines(lines, { tool: found.tool, sessionId });
    pushedUuids.delete(sessionId);
    items = parsed.items.slice(-limit);
    for (const it of items) trackUuid(sessionId, itemUuid(it));
    truncated = parsed.items.length > limit;
  } else {
    const { lines, carry: rest } = completeLines(chunk);
    carry = rest;
    const parsed = parseLines(lines, { tool: found.tool, sessionId });
    items = filterNewItems(sessionId, parsed.items).slice(0, limit);
    truncated = parsed.items.length > limit;
  }

  let endOffset = st.size;
  if (!reset) {
    endOffset = readOffset + (chunk || '').length;
    if (carry) endOffset -= carry.length;
  }
  const state = await deriveSessionState(sessionId, found.tool);
  markLastThinkingStreaming(items, state, { onlyLastInSlice: true });

  return {
    sessionId,
    tool: found.tool,
    live: state === 'running' || state === 'wait',
    state,
    items,
    nextCursor: formatCursor(st.mtimeMs, endOffset),
    reset,
    truncated,
  };
}

/** @typedef {{ listeners: Set<(inc: object) => void>, watcher: import('node:fs').FSWatcher | null, timer: ReturnType<typeof setTimeout> | null, poll: ReturnType<typeof setInterval> | null, filePath: string | null, lastCursor: string, lastState: string | null }} SessionWatchHub */

/**
 * 每个 session 一个 hub：共享 fs.watch 与 tail 游标，增量扇出给所有订阅者。
 */
function ensureSessionWatchHub(sessionId, filePath) {
  /** @type {SessionWatchHub | undefined} */
  let hub = watchers.get(sessionId);
  if (hub) return hub;

  hub = {
    listeners: new Set(),
    watcher: null,
    timer: null,
    poll: null,
    filePath,
    lastCursor: '',
    lastState: null,
    firing: false,
  };

  const fire = async () => {
    if (!hub.listeners.size || hub.firing) return;
    hub.firing = true;
    try {
      const inc = await readIncrement(sessionId, hub.lastCursor, { limit: 200 });
      hub.lastCursor = inc.nextCursor;
      const prevState = hub.lastState;
      hub.lastState = inc.state;
      const stateChanged = prevState !== null && inc.state !== prevState;
      if (!inc.reset && !inc.items.length) {
        if (!stateChanged) return;
        inc.stateChanged = true;
        for (const fn of hub.listeners) {
          try { fn(inc); } catch { /* */ }
        }
        return;
      }
      inc.stateChanged = stateChanged;
      for (const fn of hub.listeners) {
        try { fn(inc); } catch { /* */ }
      }
    } catch { /* */ }
    finally { hub.firing = false; }
  };

  const scheduleFire = () => {
    clearTimeout(hub.timer);
    hub.timer = setTimeout(fire, 300);
  };

  try {
    hub.watcher = fs.watch(filePath, { persistent: false }, scheduleFire);
  } catch {
    watchers.delete(sessionId);
    return null;
  }

  readIncrement(sessionId, '').then((inc) => {
    hub.lastCursor = inc.nextCursor;
    hub.lastState = inc.state;
  }).catch(() => {});

  hub.poll = setInterval(() => {
    if (hub.listeners.size) fire();
  }, 350);

  watchers.set(sessionId, hub);
  return hub;
}

function teardownSessionWatchHub(sessionId) {
  const hub = watchers.get(sessionId);
  if (!hub) return;
  try { hub.watcher?.close(); } catch { /* */ }
  clearTimeout(hub.timer);
  clearInterval(hub.poll);
  watchers.delete(sessionId);
}

export function listWatchers() {
  return Array.from(watchers.entries()).map(([sessionId, h]) => ({
    sessionId,
    subscribers: h.listeners.size,
    hasWatcher: Boolean(h.watcher),
    lastCursor: h.lastCursor,
  }));
}

export function watchSession(sessionId, onChange) {
  const found = findSessionFile(sessionId);
  if (!found?.filePath) return () => {};

  const hub = ensureSessionWatchHub(sessionId, found.filePath);
  if (!hub) return () => {};

  hub.listeners.add(onChange);

  return () => {
    const current = watchers.get(sessionId);
    if (!current) return;
    current.listeners.delete(onChange);
    if (current.listeners.size === 0) teardownSessionWatchHub(sessionId);
  };
}