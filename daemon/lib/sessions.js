import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { claudeHome, tetherDataDir } from './paths.js';
import { loadDispatched } from './dispatch-registry.js';
import { listLiveClaudeSessions } from './pipe-send.js';
import { listPending } from './approvals.js';
import { ACP_PREFIX } from './acp-sessions.js';
import {
  buildCursorListSessions,
  extractCursorUuid,
  findSessionFileForCursor,
  findSessionFileLegacy,
  findSubagentTranscriptPath,
  getAcpMetaForSession,
  resolveCursorStorage,
} from './cursor-store.js';
import { repoNameFromCwd, isDescendantPath } from './git-run.js';
import { loadComposerListHint } from './cursor-composer.js';
import { canonicalSessionId, cursorUuidOf } from './session-keys.js';

export const ORPHAN_DISPATCHED_GROUP_ID = '__tether_orphan_dispatched__';
export const SESSION_READONLY_REASON = '这是只读的派发/子 Agent 会话，不能直接发送。请在父会话里下达指令。';

function normalizeWorkspaceKey(cwd) {
  if (!cwd || cwd === '—') return '';
  try {
    return path.resolve(String(cwd).replace(/\//g, path.sep)).toLowerCase();
  } catch {
    return String(cwd).toLowerCase();
  }
}

function findClaudeParentForWorkspace(claudeSessions, workspace) {
  const key = normalizeWorkspaceKey(workspace);
  if (!key) return null;
  const matches = claudeSessions.filter((s) => normalizeWorkspaceKey(s.cwd) === key);
  if (!matches.length) return null;
  matches.sort((a, b) => (b.lastActivityMs || 0) - (a.lastActivityMs || 0));
  return matches[0];
}

const CURSOR_LIST_MAX_AGE_MS = 30 * 24 * 3600 * 1000;
const CURSOR_LIST_TOP_N = 80;

/** 列表裁剪后补齐 subagent 的父会话，避免子项落入「Tether 派发」孤儿分组 */
export function trimCursorRowsForList(rows) {
  const byId = new Map(rows.map((s) => [s.id, s]));
  const fresh = rows.filter((s) => Date.now() - s.lastActivityMs < CURSOR_LIST_MAX_AGE_MS);
  const ideFresh = fresh.filter((s) => s.origin === 'ide');
  const otherFresh = fresh.filter((s) => s.origin !== 'ide');
  ideFresh.sort((a, b) => b.lastActivityMs - a.lastActivityMs);
  otherFresh.sort((a, b) => b.lastActivityMs - a.lastActivityMs);

  const picked = [];
  const pickedIds = new Set();
  const pin = (s) => {
    if (!s || pickedIds.has(s.id)) return;
    picked.push(s);
    pickedIds.add(s.id);
  };
  // 正在跑或待审批的会话必须留在列表里，不能被 TOP_N 裁掉。
  for (const s of fresh) {
    if (s.state === 'live' || s.state === 'wait') pin(s);
  }
  const takeUpToCap = (list) => {
    for (const s of list) {
      if (picked.length >= CURSOR_LIST_TOP_N) break;
      pin(s);
    }
  };
  takeUpToCap(ideFresh);
  takeUpToCap(otherFresh);

  const pinParent = (parentId) => {
    if (!parentId || pickedIds.has(parentId)) return;
    const parent = byId.get(parentId);
    if (!parent || (parent.origin !== 'ide' && parent.origin !== 'cli')) return;
    picked.push(parent);
    pickedIds.add(parentId);
  };

  for (const s of picked) {
    if (s.origin === 'subagent' && s.parentId) pinParent(s.parentId);
  }

  picked.sort((a, b) => b.lastActivityMs - a.lastActivityMs);
  return picked;
}

function attachSessionChildren(claudeSessions, cursorRows) {
  const topCursor = cursorRows.filter((s) => s.origin === 'ide' || s.origin === 'cli');
  const childCursor = cursorRows.filter((s) => s.origin === 'dispatched' || s.origin === 'subagent');
  const byId = new Map();

  for (const s of claudeSessions) {
    s.children = Array.isArray(s.children) ? s.children : [];
    byId.set(s.id, s);
  }
  for (const s of topCursor) {
    s.children = [];
    byId.set(s.id, s);
  }

  const orphans = [];
  for (const child of childCursor) {
    let parent = null;
    if (child.parentId && byId.has(child.parentId)) {
      parent = byId.get(child.parentId);
    }
    if (!parent && child.origin === 'dispatched') {
      parent = findClaudeParentForWorkspace(claudeSessions, child.cwd);
    }
    if (!parent && child.origin === 'subagent' && child.parentId) {
      parent = byId.get(child.parentId);
    }
    if (parent) {
      parent.children.push(child);
    } else {
      orphans.push(child);
    }
  }

  for (const s of [...claudeSessions, ...topCursor]) {
    if (s.children?.length) {
      s.children.sort((a, b) => (b.lastActivityMs || 0) - (a.lastActivityMs || 0));
    }
  }

  const roots = [...claudeSessions, ...topCursor];
  if (orphans.length) {
    orphans.sort((a, b) => (b.lastActivityMs || 0) - (a.lastActivityMs || 0));
    roots.push({
      id: ORPHAN_DISPATCHED_GROUP_ID,
      kind: 'group',
      tool: 'group',
      title: 'Tether 派发',
      origin: 'dispatched',
      readOnly: true,
      state: 'done',
      live: false,
      cwd: '—',
      gitBranch: '—',
      last: { kind: 'text', text: `${orphans.length} 个派发会话` },
      rel: '',
      lastActivityMs: orphans[0]?.lastActivityMs || 0,
      canSend: false,
      children: orphans,
    });
  }
  return { roots, topCursor, childCursor, orphans };
}

function relTime(ms) {
  const sec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min} 分钟`;
  const hr = Math.floor(min / 60);
  if (hr < 48) return `${hr} 小时`;
  return `${Math.floor(hr / 24)} 天前`;
}

/** 父子 cwd 归并到最短祖先路径的 basename，仅影响展示用 repo */
function applyRepoPathGrouping(sessions) {
  const rawCwds = [...new Set(
    sessions.map((s) => s.cwd).filter((c) => c && c !== '—'),
  )];
  if (rawCwds.length < 2) return;
  const resolved = [...new Set(rawCwds.map((c) => path.resolve(String(c))))];
  resolved.sort((a, b) => a.length - b.length);
  const cwdToRepo = new Map();
  for (const p of resolved) {
    let groupRoot = p;
    for (const anc of resolved) {
      if (anc.length >= p.length) continue;
      if (isDescendantPath(anc, p)) {
        groupRoot = anc;
        break;
      }
    }
    cwdToRepo.set(p, path.basename(groupRoot));
  }
  for (const s of sessions) {
    if (!s.cwd || s.cwd === '—') continue;
    const key = path.resolve(String(s.cwd));
    if (cwdToRepo.has(key)) s.repo = cwdToRepo.get(key);
  }
}

function extractText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((c) => {
    if (typeof c === 'string') return c;
    if (c?.type === 'text') return c.text || '';
    return '';
  }).join('');
}

function readable(text, entry) {
  if (!text?.trim()) return false;
  if (entry?.isMeta) return false;
  if (text.startsWith('<')) return false;
  if (text.includes("'signature'") || text.includes('"signature"')) return false;
  return true;
}

async function scanClaudeJsonl(filePath) {
  const st = await fsp.stat(filePath);
  const sessionId = path.basename(filePath, '.jsonl');
  const readFrom = Math.max(0, st.size - 2_500_000);
  const fh = await fsp.open(filePath, 'r');
  const buf = Buffer.alloc(st.size - readFrom);
  await fh.read(buf, 0, buf.length, readFrom);
  await fh.close();
  const lines = buf.toString('utf8').split('\n');
  if (readFrom > 0) lines.shift();

  let title = null;
  let cwd = null;
  let gitBranch = null;
  let lastUser = null;
  let lastAssistant = null;
  let lastTool = null;
  let lastTs = st.mtimeMs;
  let model = null;

  for (const line of lines) {
    if (!line.trim()) continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    if (o.type === 'ai-title' && o.aiTitle) title = o.aiTitle;
    if (o.cwd) cwd = o.cwd;
    if (o.gitBranch) gitBranch = o.gitBranch;
    if (o.timestamp) {
      const t = Date.parse(o.timestamp);
      if (!Number.isNaN(t)) lastTs = t;
    }
    if (o.type === 'assistant' && o.message?.model) model = o.message.model;
    if (o.type === 'user' || (o.type === 'attachment' && o.attachment?.type === 'queued_command')) {
      const t = o.isMeta || o.type === 'attachment'
        ? String((o.type === 'attachment' ? o.attachment?.prompt : '') || '').trim()
          || String(extractText(o.message?.content) || '').replace(/^Another Claude session sent a message(?: while you were working)?:\s*/m, '').split('\n\nThis came from another Claude session')[0].trim()
        : extractText(o.message?.content);
      if (readable(t, { ...o, isMeta: false })) lastUser = t.slice(0, 120);
    }
    if (o.type === 'assistant') {
      const t = extractText(o.message?.content);
      if (t && !t.trim().startsWith('[{')) lastAssistant = t.slice(0, 120);
      const content = o.message?.content;
      if (Array.isArray(content)) {
        for (const c of content) {
          if (c?.type === 'tool_use') {
            lastTool = { name: c.name, input: c.input };
          }
        }
      }
    }
  }

  return {
    sessionId,
    title: title || lastUser || sessionId.slice(0, 8),
    cwd,
    gitBranch,
    lastActivityMs: lastTs,
    rel: relTime(lastTs),
    lastUser,
    lastAssistant,
    lastTool,
    model,
    filePath,
    tool: 'claude',
  };
}

const gitBranchCache = new Map();
/** @type {Map<string, { mtimeMs: number, size: number, meta: object }>} */
const fileScanCache = new Map();
let claudeScanCacheLoaded = false;
let claudeScanCacheTimer = null;

function claudeScanCachePath() {
  return path.join(tetherDataDir(), 'claude-list-cache.json');
}

function loadClaudeScanCache() {
  if (claudeScanCacheLoaded) return;
  claudeScanCacheLoaded = true;
  try {
    const raw = JSON.parse(fs.readFileSync(claudeScanCachePath(), 'utf8'));
    for (const [key, value] of Object.entries(raw || {})) {
      if (value && typeof value === 'object' && value.meta) fileScanCache.set(key, value);
    }
  } catch { /* 没有缓存时照常扫描 */ }
}

function scheduleClaudeScanCacheSave() {
  if (claudeScanCacheTimer) return;
  claudeScanCacheTimer = setTimeout(() => {
    claudeScanCacheTimer = null;
    try {
      fs.mkdirSync(tetherDataDir(), { recursive: true });
      fs.writeFileSync(claudeScanCachePath(), JSON.stringify(Object.fromEntries(fileScanCache)), 'utf8');
    } catch { /* */ }
  }, 200);
}

async function scanClaudeJsonlCached(filePath) {
  loadClaudeScanCache();
  const st = await fsp.stat(filePath);
  const hit = fileScanCache.get(filePath);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
    const meta = hit.meta;
    return { ...meta, rel: relTime(meta.lastActivityMs) };
  }
  const meta = await scanClaudeJsonl(filePath);
  fileScanCache.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, meta });
  scheduleClaudeScanCacheSave();
  return meta;
}

function parseGitHead(content) {
  const line = String(content || '').trim().split('\n')[0].trim();
  const ref = line.match(/^ref: refs\/heads\/(.+)$/);
  if (ref) return ref[1];
  if (/^[0-9a-f]{40}$/i.test(line)) return line.slice(0, 7);
  return null;
}

async function readGitBranch(workspace) {
  if (!workspace) return null;
  const headPath = path.join(workspace, '.git', 'HEAD');
  try {
    const st = await fsp.stat(headPath);
    const cached = gitBranchCache.get(workspace);
    if (cached && cached.mtimeMs === st.mtimeMs) return cached.branch;
    const branch = parseGitHead(await fsp.readFile(headPath, 'utf8')) || '—';
    gitBranchCache.set(workspace, { branch, mtimeMs: st.mtimeMs });
    return branch;
  } catch {
    return null;
  }
}

function lastPreview(s) {
  if (s.lastTool?.name) {
    const name = s.lastTool.name;
    const input = s.lastTool.input || {};
    if (name === 'Bash' || name === 'Shell') {
      const cmd = input.command || input.cmd || '';
      return { kind: 'tool', text: `正在运行 ${String(cmd).slice(0, 80)}` };
    }
    if (name === 'Read' || name === 'read_file') {
      return { kind: 'tool', text: `正在读取 ${input.path || input.file_path || ''}` };
    }
    return { kind: 'tool', text: `${name}` };
  }
  if (s.lastAssistant) return { kind: 'text', text: s.lastAssistant };
  if (s.lastUser) return { kind: 'text', text: s.lastUser };
  return { kind: 'text', text: '' };
}

let listCache = null;
let listCacheAt = 0;
let listInflight = null;
const listHintCache = new Map();

function listSnapshotPath() {
  return path.join(tetherDataDir(), 'sessions-list-cache.json');
}

function readListSnapshot() {
  try {
    const parsed = JSON.parse(fs.readFileSync(listSnapshotPath(), 'utf8'));
    if (parsed && Array.isArray(parsed.sessions)) return parsed;
  } catch { /* */ }
  return null;
}

function writeListSnapshot(listed) {
  try {
    fs.mkdirSync(tetherDataDir(), { recursive: true });
    fs.writeFileSync(listSnapshotPath(), JSON.stringify(listed), 'utf8');
  } catch { /* */ }
}

function startListRebuild() {
  if (listInflight) return listInflight;
  listInflight = listAllSessionsNow()
    .then((listed) => {
      listCache = listed;
      listCacheAt = Date.now();
      writeListSnapshot(listed);
      return listed;
    })
    .finally(() => { listInflight = null; });
  return listInflight;
}

function overlayPending(listed) {
  if (!listed?.sessions) return listed;
  const pending = listPending();
  const counts = new Map();
  for (const item of pending) {
    const uuid = cursorUuidOf(item.sessionId);
    const keys = new Set([item.sessionId, canonicalSessionId(item.sessionId), uuid].filter(Boolean));
    for (const key of keys) counts.set(key, (counts.get(key) || 0) + 1);
  }
  const sessions = listed.sessions.map((s) => {
    const wait = counts.get(s.id) || counts.get(s.rawUuid) || 0;
    if (!wait) return s.pendingApprovals ? { ...s, pendingApprovals: 0, state: s.state === 'wait' ? 'idle' : s.state } : s;
    return { ...s, pendingApprovals: wait, state: 'wait', live: true };
  });
  return {
    ...listed,
    sessions,
    stats: { ...(listed.stats || {}), pendingApprovals: pending.length },
  };
}

export async function listAllSessions() {
  if (listCache && Date.now() - listCacheAt < 1500) return overlayPending(listCache);
  if (listCache) {
    startListRebuild();
    return overlayPending(listCache);
  }
  const snap = readListSnapshot();
  if (snap) {
    listCache = snap;
    listCacheAt = 0;
    startListRebuild();
    return overlayPending(snap);
  }
  return overlayPending(await startListRebuild());
}

async function listAllSessionsNow() {
  const seenScanPaths = new Set();
  const live = await listLiveClaudeSessions();
  const liveById = new Map(live.filter((s) => s.alive).map((s) => [s.sessionId, s]));
  const pending = listPending();
  const pendingBySession = new Map();
  for (const p of pending) {
    if (!p.sessionId) continue;
    const keys = new Set([p.sessionId, canonicalSessionId(p.sessionId)]);
    const uuid = cursorUuidOf(p.sessionId);
    if (uuid) keys.add(uuid);
    for (const key of keys) {
      if (!key) continue;
      pendingBySession.set(key, (pendingBySession.get(key) || 0) + 1);
    }
  }

  const sessions = [];

  // Claude
  const projectsDir = path.join(claudeHome(), 'projects');
  try {
    for (const dirName of await fsp.readdir(projectsDir)) {
      const dirPath = path.join(projectsDir, dirName);
      let st;
      try { st = await fsp.stat(dirPath); } catch { continue; }
      if (!st.isDirectory()) continue;
      for (const f of await fsp.readdir(dirPath)) {
        if (!f.endsWith('.jsonl')) continue;
        try {
          const fp = path.join(dirPath, f);
          seenScanPaths.add(fp);
          const meta = await scanClaudeJsonlCached(fp);
          const liveMeta = liveById.get(meta.sessionId);
          const wait = pendingBySession.get(meta.sessionId) || 0;
          let state = 'idle';
          if (wait) state = 'wait';
          else if (liveMeta) state = liveMeta.status === 'idle' ? 'idle' : 'live';
          else if (Date.now() - meta.lastActivityMs > 6 * 3600 * 1000) state = 'done';
          else state = 'idle';

          sessions.push({
            id: meta.sessionId,
            tool: 'claude',
            title: meta.title,
            model: meta.model || 'Claude Code',
            cwd: meta.cwd,
            repo: repoNameFromCwd(meta.cwd),
            gitBranch: meta.gitBranch || '—',
            state,
            live: Boolean(liveMeta),
            liveStatus: liveMeta?.status || null,
            pendingApprovals: wait,
            last: lastPreview(meta),
            rel: meta.rel,
            lastActivityMs: meta.lastActivityMs,
            canSend: Boolean(liveMeta),
          });
        } catch { /* skip */ }
        await new Promise((resolve) => setImmediate(resolve));
      }
    }
  } catch { /* no claude projects */ }

  const dispatchedIds = new Set(loadDispatched().map((x) => x.sessionId));
  const workspaceBranches = new Map();
  const claudeSessions = sessions.filter((s) => s.tool === 'claude');

  let cursorRows = await buildCursorListSessions({
    dispatchedIds,
    pendingBySession,
    workspaceBranches,
    readGitBranch,
    seenScanPaths,
  });
  cursorRows = trimCursorRowsForList(cursorRows);
  for (const s of cursorRows) {
    s.repo = repoNameFromCwd(s.cwd);
    if (s.rawUuid && s.state !== 'wait') {
      try {
        const cachedHint = listHintCache.get(s.rawUuid);
        const hintTtl = s.state === 'live' ? 2000 : 8000;
        const hint = cachedHint && Date.now() - cachedHint.at < hintTtl ? cachedHint.hint : await loadComposerListHint(s.rawUuid);
        if (hint) listHintCache.set(s.rawUuid, { at: Date.now(), hint });
        if (hint) {
          s.state = hint.state === 'running' ? 'live' : 'idle';
          s.live = s.state === 'live';
          s.liveStatus = s.state;
          if (hint.preview) s.last = hint.preview;
          if (hint.activityMs && hint.activityMs > (s.lastActivityMs || 0)) {
            s.lastActivityMs = hint.activityMs;
            const sec = Math.max(0, Math.floor((Date.now() - hint.activityMs) / 1000));
            s.rel = sec < 60 ? `${sec}s` : (sec < 3600 ? `${Math.floor(sec / 60)} 分钟` : `${Math.floor(sec / 3600)} 小时`);
          }
        }
      } catch { /* 列表仍用 transcript 预览 */ }
    }
    await new Promise((resolve) => setImmediate(resolve));
  }

  for (const s of claudeSessions) {
    s.children = [];
    s.readOnly = false;
  }

  const { roots } = attachSessionChildren(claudeSessions, cursorRows);
  const trimmed = roots.sort((a, b) => b.lastActivityMs - a.lastActivityMs);

  applyRepoPathGrouping(trimmed);

  const running = trimmed.filter((s) => s.state === 'live').length;
  const waiting = pending.length;

  for (const key of fileScanCache.keys()) {
    if (!seenScanPaths.has(key)) fileScanCache.delete(key);
  }

  return {
    sessions: trimmed,
    stats: {
      running,
      pendingApprovals: waiting,
      total: trimmed.length,
      claude: claudeSessions.length,
      cursor: cursorRows.length,
    },
  };
}

const IDE_SEND_BLOCK = 'IDE 内会话请直接在 Cursor 操作；Tether 的 CLI 注入会写到另一个存储，IDE 看不到';

export function findCursorSessionRow(sessionId, sessions) {
  const find = (list) => {
    for (const s of list || []) {
      if (s.id === sessionId) return s;
      for (const c of s.children || []) {
        if (c.id === sessionId) return c;
      }
    }
    return null;
  };
  return find(sessions);
}

/** 子 Agent / Tether 派发等不可发送（注入与 CLI 均禁止）。 */
export function cursorReadonlySendReason(sessionId) {
  const rawId = extractCursorUuid(sessionId);
  if (!rawId) return null;
  if (findSubagentTranscriptPath(rawId)) return SESSION_READONLY_REASON;
  const dispatchedIds = new Set(loadDispatched().map((x) => x.sessionId));
  if (dispatchedIds.has(rawId)) return SESSION_READONLY_REASON;
  return null;
}

/** Cursor CLI 流式 run：ACP/仅 IDE 存储无独立 CLI 工件，写入对 IDE 不可见。 */
export function cursorCliSendBlockedReason(sessionId) {
  const ro = cursorReadonlySendReason(sessionId);
  if (ro) return ro;
  const rawId = extractCursorUuid(sessionId);
  if (!rawId) return null;
  const found = findSessionFileForCursor(sessionId);
  if (found?.acpOnly || found?.acpMirror) {
    return IDE_SEND_BLOCK;
  }
  const storage = resolveCursorStorage(rawId);
  if (storage?.kind === 'acp') return IDE_SEND_BLOCK;
  return null;
}

/** 任意发送前的只读校验（IDE SendKeys 注入不受 ACP 存储限制）。 */
export function cursorSendBlockedReason(sessionId) {
  return cursorReadonlySendReason(sessionId);
}

/** Cursor IDE 会话：走扩展 SendKeys 注入（非 CLI 流式 run）。 */
export async function isCursorIdeInjectSession(sessionId) {
  if (!String(sessionId || '').startsWith('cursor:')) return false;
  if (cursorReadonlySendReason(sessionId)) return false;
  const rawId = extractCursorUuid(sessionId);
  if (!rawId) return false;
  const storage = resolveCursorStorage(rawId);
  return storage?.kind === 'acp' || storage?.kind === 'chats' || storage?.kind === 'transcript' || storage?.kind === 'composer';
}

export function isSessionReadOnly(sessionId, sessions) {
  const find = (list) => {
    for (const s of list) {
      if (s.id === sessionId) return s;
      for (const c of s.children || []) {
        if (c.id === sessionId) return c;
      }
    }
    return null;
  };
  const hit = find(sessions || []);
  if (hit?.readOnly) return true;
  const rawId = extractCursorUuid(sessionId);
  if (rawId && findSubagentTranscriptPath(rawId)) return true;
  if (rawId && loadDispatched().some((x) => x.sessionId === rawId)) return true;
  return false;
}

export function findSessionFile(sessionId) {
  if (sessionId.startsWith(ACP_PREFIX) || sessionId.startsWith('cursor:')) {
    const modern = findSessionFileForCursor(sessionId);
    if (modern) return modern;
    if (sessionId.startsWith('cursor:')) return findSessionFileLegacy(sessionId);
    return null;
  }
  const projectsDir = path.join(claudeHome(), 'projects');
  if (!fs.existsSync(projectsDir)) return null;
  for (const dirName of fs.readdirSync(projectsDir)) {
    const fp = path.join(projectsDir, dirName, `${sessionId}.jsonl`);
    if (fs.existsSync(fp)) return { tool: 'claude', filePath: fp, sessionId };
  }
  return null;
}

export async function resolveAcpTimelineMeta(sessionId) {
  if (!extractCursorUuid(sessionId)) return null;
  const meta = await getAcpMetaForSession(sessionId);
  return meta;
}
