import fsp from 'node:fs/promises';
import { listAllSessions } from './sessions.js';
import { findSessionFile } from './sessions.js';
import { extractUserQuery } from './cursor-store.js';

function extractText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((c) => {
    if (typeof c === 'string') return c;
    if (c?.type === 'text') return c.text || '';
    if (c?.type === 'thinking') return c.thinking || '';
    return '';
  }).join(' ');
}

function snippet(text, q) {
  const lower = text.toLowerCase();
  const idx = lower.indexOf(q.toLowerCase());
  if (idx < 0) return text.slice(0, 120);
  const start = Math.max(0, idx - 40);
  return text.slice(start, start + 140);
}

export async function searchSessions(q, { limit = 30 } = {}) {
  const needle = String(q || '').trim();
  if (!needle) return { q: needle, hits: [] };

  const { sessions } = await listAllSessions();
  const cutoff = Date.now() - 14 * 24 * 3600 * 1000;
  const recent = sessions.filter((s) => s.lastActivityMs >= cutoff);
  const hits = [];

  for (const s of recent) {
    if (hits.length >= limit) break;
    if (s.title && s.title.toLowerCase().includes(needle.toLowerCase())) {
      hits.push({
        sessionId: s.id,
        title: s.title,
        tool: s.tool,
        field: 'title',
        snippet: snippet(s.title, needle),
        ts: s.lastActivityMs,
      });
      continue;
    }
    const found = findSessionFile(s.id);
    if (!found) continue;
    try {
      const st = await fsp.stat(found.filePath);
      if (st.mtimeMs < cutoff) continue;
      const readFrom = Math.max(0, st.size - 1_500_000);
      const fh = await fsp.open(found.filePath, 'r');
      const buf = Buffer.alloc(st.size - readFrom);
      await fh.read(buf, 0, buf.length, readFrom);
      await fh.close();
      for (const line of buf.toString('utf8').split('\n')) {
        if (hits.length >= limit) break;
        if (!line.trim()) continue;
        let o;
        try { o = JSON.parse(line); } catch { continue; }
        let field = null;
        let text = '';
        if (found.tool === 'claude') {
          if (o.type === 'user' && !o.isMeta) {
            field = 'user';
            text = extractText(o.message?.content);
          } else if (o.type === 'assistant') {
            field = 'agent';
            text = extractText(o.message?.content);
            const content = o.message?.content;
            if (Array.isArray(content)) {
              for (const c of content) {
                if (c?.type === 'tool_use') {
                  const cmd = JSON.stringify(c.input || {});
                  if (cmd.toLowerCase().includes(needle.toLowerCase())) {
                    hits.push({
                      sessionId: s.id,
                      title: s.title,
                      tool: s.tool,
                      field: 'tool',
                      snippet: snippet(cmd, needle),
                      ts: o.timestamp ? Date.parse(o.timestamp) : st.mtimeMs,
                    });
                  }
                }
              }
            }
          }
        } else {
          if (o.role === 'user') {
            field = 'user';
            text = extractUserQuery(extractText(o.message?.content));
          } else if (o.role === 'assistant') {
            field = 'agent';
            text = extractText(o.message?.content)
              .replace(/<\/?[^>]+>/g, ' ')
              .replace(/\s+/g, ' ')
              .trim();
          }
        }
        if (field && text && text.toLowerCase().includes(needle.toLowerCase())) {
          hits.push({
            sessionId: s.id,
            title: s.title,
            tool: s.tool,
            field,
            snippet: snippet(text, needle),
            ts: o.timestamp ? Date.parse(o.timestamp) : st.mtimeMs,
          });
        }
      }
    } catch { /* skip */ }
  }

  return { q: needle, hits: hits.slice(0, limit) };
}