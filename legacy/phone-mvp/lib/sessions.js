import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

const CLAUDE_HOME = process.env.CLAUDE_CONFIG_DIR
  || path.join(os.homedir(), '.claude');

export function claudePaths() {
  return {
    home: CLAUDE_HOME,
    projects: path.join(CLAUDE_HOME, 'projects'),
    sessions: path.join(CLAUDE_HOME, 'sessions'),
  };
}

function relTime(ms) {
  const sec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m`;
  const hr = Math.floor(min / 60);
  if (hr < 48) return `${hr}h`;
  const d = Math.floor(hr / 24);
  return `${d}d`;
}

function projectLabel(dirName, cwdHint) {
  if (cwdHint) {
    const norm = cwdHint.replace(/\\/g, '/');
    const parts = norm.split('/').filter(Boolean);
    if (parts.length >= 2) return parts.slice(-2).join('/');
    return parts[parts.length - 1] || cwdHint;
  }
  return dirName.replace(/^-/, '').replace(/--/g, '/').slice(0, 48);
}

function extractText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const c of content) {
    if (typeof c === 'string') parts.push(c);
    else if (c && c.type === 'text' && c.text) parts.push(c.text);
  }
  return parts.join('');
}

function isReadableUserText(text, entry) {
  if (!text || !text.trim()) return false;
  if (entry.isMeta) return false;
  if (text.startsWith('<local-command') || text.startsWith('<command-')) return false;
  if (text.includes("'signature':") || text.includes('"signature"')) return false;
  return true;
}

export async function listLiveSessions() {
  const { sessions } = claudePaths();
  const out = [];
  let names = [];
  try {
    names = await fsp.readdir(sessions);
  } catch {
    return out;
  }
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    try {
      const raw = await fsp.readFile(path.join(sessions, name), 'utf8');
      const meta = JSON.parse(raw);
      const pid = meta.pid;
      let alive = false;
      try {
        process.kill(pid, 0);
        alive = true;
      } catch {
        alive = false;
      }
      out.push({
        pid,
        alive,
        sessionId: meta.sessionId,
        cwd: meta.cwd,
        status: meta.status || 'unknown',
        name: meta.name || null,
        messagingSocketPath: meta.messagingSocketPath || null,
        updatedAt: meta.updatedAt || meta.statusUpdatedAt || null,
        entrypoint: meta.entrypoint || null,
        keyFile: null,
      });
    } catch {
      /* skip */
    }
  }

  // attach peerToken key file path
  for (const s of out) {
    if (!s.messagingSocketPath) continue;
    const needle = path.basename(s.messagingSocketPath).replace(/^LOCAL\\/, '');
    const match = names.find((n) => n.startsWith(`${s.pid}.`) && n.endsWith('.key'));
    if (match) s.keyFile = path.join(sessions, match);
  }
  return out;
}

async function scanSessionFile(filePath) {
  const st = await fsp.stat(filePath);
  const sessionId = path.basename(filePath, '.jsonl');
  let title = null;
  let cwd = null;
  let gitBranch = null;
  let lastUser = null;
  let lastTs = st.mtimeMs;

  // Read tail for recent title/cwd; also scan last ~2MB for ai-title
  const size = st.size;
  const readFrom = Math.max(0, size - 2_000_000);
  const fh = await fsp.open(filePath, 'r');
  try {
    const buf = Buffer.alloc(size - readFrom);
    await fh.read(buf, 0, buf.length, readFrom);
    const text = buf.toString('utf8');
    const lines = text.split('\n');
    // if we started mid-line, drop first fragment
    if (readFrom > 0) lines.shift();
    for (const line of lines) {
      if (!line.trim()) continue;
      let o;
      try {
        o = JSON.parse(line);
      } catch {
        continue;
      }
      if (o.type === 'ai-title' && o.aiTitle) title = o.aiTitle;
      if (o.cwd) cwd = o.cwd;
      if (o.gitBranch) gitBranch = o.gitBranch;
      if (o.timestamp) {
        const t = Date.parse(o.timestamp);
        if (!Number.isNaN(t)) lastTs = t;
      }
      if (o.type === 'user' && !o.isMeta) {
        const t = extractText(o.message?.content);
        if (isReadableUserText(t, o)) lastUser = t.slice(0, 80);
      }
    }
  } finally {
    await fh.close();
  }

  if (!title) title = lastUser || sessionId.slice(0, 8);

  return {
    sessionId,
    title,
    cwd,
    gitBranch,
    mtimeMs: st.mtimeMs,
    lastActivityMs: lastTs,
    rel: relTime(lastTs),
    filePath,
  };
}

export async function listProjects() {
  const { projects } = claudePaths();
  const live = await listLiveSessions();
  const liveById = new Map(live.filter((s) => s.alive).map((s) => [s.sessionId, s]));

  let dirs = [];
  try {
    dirs = await fsp.readdir(projects);
  } catch {
    return { projects: [], live: live.filter((s) => s.alive), claudeHome: CLAUDE_HOME };
  }

  const projectList = [];
  for (const dirName of dirs) {
    const dirPath = path.join(projects, dirName);
    let st;
    try {
      st = await fsp.stat(dirPath);
    } catch {
      continue;
    }
    if (!st.isDirectory()) continue;

    const files = (await fsp.readdir(dirPath)).filter((f) => f.endsWith('.jsonl'));
    const sessions = [];
    for (const f of files) {
      try {
        const meta = await scanSessionFile(path.join(dirPath, f));
        const liveMeta = liveById.get(meta.sessionId);
        sessions.push({
          ...meta,
          live: Boolean(liveMeta),
          liveStatus: liveMeta?.status || null,
          livePid: liveMeta?.pid || null,
        });
      } catch {
        /* skip broken */
      }
    }
    sessions.sort((a, b) => b.lastActivityMs - a.lastActivityMs);
    if (!sessions.length) continue;
    // Prefer a live session cwd for this folder; else most recent transcript cwd.
    const liveHit = sessions.find((s) => s.live && s.cwd);
    const cwd = liveHit?.cwd || sessions.find((s) => s.cwd)?.cwd || null;
    projectList.push({
      id: dirName,
      label: cwd || projectLabel(dirName, null),
      cwd,
      sessions,
    });
  }

  projectList.sort((a, b) => {
    const am = Math.max(0, ...(a.sessions.map((s) => s.lastActivityMs)));
    const bm = Math.max(0, ...(b.sessions.map((s) => s.lastActivityMs)));
    return bm - am;
  });

  return {
    projects: projectList,
    live: live.filter((s) => s.alive),
    claudeHome: CLAUDE_HOME,
    host: os.hostname(),
  };
}

export async function listMessages(sessionId, { limit = 80 } = {}) {
  const { projects } = claudePaths();
  let filePath = null;
  const dirs = await fsp.readdir(projects);
  for (const d of dirs) {
    const candidate = path.join(projects, d, `${sessionId}.jsonl`);
    if (fs.existsSync(candidate)) {
      filePath = candidate;
      break;
    }
  }
  if (!filePath) {
    const err = new Error('session not found');
    err.status = 404;
    throw err;
  }

  const st = await fsp.stat(filePath);
  const readFrom = Math.max(0, st.size - 4_000_000);
  const fh = await fsp.open(filePath, 'r');
  const buf = Buffer.alloc(st.size - readFrom);
  await fh.read(buf, 0, buf.length, readFrom);
  await fh.close();
  const lines = buf.toString('utf8').split('\n');
  if (readFrom > 0) lines.shift();

  const messages = [];
  let gitBranch = null;
  let cwd = null;
  let title = null;

  for (const line of lines) {
    if (!line.trim()) continue;
    let o;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    if (o.type === 'ai-title' && o.aiTitle) title = o.aiTitle;
    if (o.cwd) cwd = o.cwd;
    if (o.gitBranch) gitBranch = o.gitBranch;
    if (o.type !== 'user' && o.type !== 'assistant') continue;
    const text = extractText(o.message?.content);
    if (!isReadableUserText(text, o) && o.type === 'user') continue;
    if (o.type === 'assistant' && !text.trim()) continue;
    // skip pure thinking blobs
    if (o.type === 'assistant' && text.trim().startsWith('[{') && text.includes('signature')) continue;
    messages.push({
      id: o.uuid || `${o.type}-${o.timestamp}`,
      role: o.type,
      text: text.trim(),
      timestamp: o.timestamp || null,
      gitBranch: o.gitBranch || null,
    });
  }

  const sliced = messages.slice(-limit);
  const live = (await listLiveSessions()).find((s) => s.sessionId === sessionId && s.alive);

  return {
    sessionId,
    title,
    cwd,
    gitBranch,
    live: Boolean(live),
    liveStatus: live?.status || null,
    messages: sliced,
    filePath,
  };
}

export function watchClaude(onChange) {
  const { projects, sessions } = claudePaths();
  const watchers = [];
  const fire = () => {
    try {
      onChange();
    } catch {
      /* ignore */
    }
  };
  let timer = null;
  const debounced = () => {
    clearTimeout(timer);
    timer = setTimeout(fire, 400);
  };
  for (const dir of [projects, sessions]) {
    try {
      if (!fs.existsSync(dir)) continue;
      watchers.push(fs.watch(dir, { recursive: true }, debounced));
    } catch {
      /* ignore */
    }
  }
  return () => watchers.forEach((w) => w.close());
}
