import fsp from 'node:fs/promises';
import fs from 'node:fs';
import path from 'node:path';
import { findSessionFile } from './sessions.js';
import { parseCursorSessionId } from './cursor-send.js';
import { cursorProjectsRoot } from './paths.js';

function relTime(ms) {
  const sec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min} 分钟`;
  return `${Math.floor(min / 60)} 小时`;
}

export async function listSubagents(sessionId) {
  const found = findSessionFile(sessionId);
  if (!found) {
    const err = new Error('session not found');
    err.status = 404;
    throw err;
  }

  if (found.tool === 'claude') {
    const st = await fsp.stat(found.filePath);
    const readFrom = Math.max(0, st.size - 2_000_000);
    const fh = await fsp.open(found.filePath, 'r');
    const buf = Buffer.alloc(st.size - readFrom);
    await fh.read(buf, 0, buf.length, readFrom);
    await fh.close();
    const groups = new Map();
    for (const line of buf.toString('utf8').split('\n')) {
      if (!line.trim()) continue;
      let o;
      try { o = JSON.parse(line); } catch { continue; }
      if (!o.isSidechain) continue;
      const key = o.parentToolUseId || o.sidechainId || o.uuid || 'side';
      if (!groups.has(key)) {
        groups.set(key, {
          id: key,
          label: String(o.sidechainLabel || o.title || '子 Agent').slice(0, 80),
          status: 'running',
          startedAt: o.timestamp ? Date.parse(o.timestamp) : st.mtimeMs,
          steps: 0,
          lastLine: '',
        });
      }
      const g = groups.get(key);
      g.steps += 1;
      if (o.timestamp) {
        const t = Date.parse(o.timestamp);
        if (!Number.isNaN(t)) g.startedAt = Math.min(g.startedAt, t);
      }
      if (o.type === 'assistant' || o.role === 'assistant') {
        const content = o.message?.content;
        if (typeof content === 'string') g.lastLine = content.slice(0, 120);
        else if (Array.isArray(content)) {
          for (const c of content) {
            if (c?.type === 'text' && c.text) g.lastLine = c.text.slice(0, 120);
          }
        }
        g.status = 'done';
      }
    }
    const subagents = [...groups.values()].map((g) => ({
      ...g,
      rel: relTime(g.startedAt),
    }));
    return { subagents };
  }

  const parsed = parseCursorSessionId(sessionId);
  if (!parsed) return { subagents: [] };
  let projectKey = parsed.projectKey || found.projectKey || null;
  if (!projectKey && found.filePath) {
    const parts = String(found.filePath).replace(/\\/g, '/').split('/');
    const idx = parts.lastIndexOf('agent-transcripts');
    if (idx > 0) projectKey = parts[idx - 1];
  }
  if (!projectKey && parsed.chatId) {
    try {
      for (const d of await fsp.readdir(cursorProjectsRoot())) {
        const candidate = path.join(cursorProjectsRoot(), d, 'agent-transcripts', parsed.chatId);
        try {
          await fsp.stat(candidate);
          projectKey = d;
          break;
        } catch { /* next */ }
      }
    } catch { /* */ }
  }
  if (!projectKey) return { subagents: [] };
  const transcripts = path.join(cursorProjectsRoot(), projectKey, 'agent-transcripts');
  const subagents = [];
  try {
    for (const d of await fsp.readdir(transcripts)) {
      const dir = path.join(transcripts, d);
      let dst;
      try { dst = await fsp.stat(dir); } catch { continue; }
      if (!dst.isDirectory()) continue;
      for (const f of await fsp.readdir(dir)) {
        if (!f.includes('subagent') || !f.endsWith('.jsonl')) continue;
        const fp = path.join(dir, f);
        const fst = await fsp.stat(fp);
        let lastLine = '';
        let steps = 0;
        const tail = await fsp.readFile(fp, 'utf8');
        for (const line of tail.split('\n')) {
          if (!line.trim()) continue;
          steps += 1;
          try {
            const o = JSON.parse(line);
            if (o.role === 'assistant') {
              const c = o.message?.content;
              if (typeof c === 'string') lastLine = c.slice(0, 120);
            }
          } catch { /* */ }
        }
        subagents.push({
          id: f.replace(/\.jsonl$/, ''),
          label: f.replace(/\.jsonl$/, '').slice(0, 40),
          status: Date.now() - fst.mtimeMs < 5 * 60 * 1000 ? 'running' : 'done',
          startedAt: fst.birthtimeMs || fst.mtimeMs,
          rel: relTime(fst.mtimeMs),
          steps,
          lastLine,
        });
      }
    }
  } catch { /* */ }
  return { subagents };
}