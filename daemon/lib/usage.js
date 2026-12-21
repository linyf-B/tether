import fsp from 'node:fs/promises';
import { findSessionFile } from './sessions.js';

function charCount(content) {
  if (typeof content === 'string') return content.length;
  if (!Array.isArray(content)) return 0;
  let n = 0;
  for (const c of content) {
    if (typeof c === 'string') n += c.length;
    else if (c?.type === 'text') n += String(c.text || '').length;
    else if (c?.type === 'thinking') n += String(c.thinking || '').length;
    else if (c?.type === 'tool_use') {
      try { n += JSON.stringify(c.input || {}).length; } catch { /* */ }
    }
    else if (c?.type === 'tool_result') {
      if (typeof c.content === 'string') n += c.content.length;
      else n += charCount(c.content);
    }
  }
  return n;
}

export async function estimateUsage(sessionId) {
  const found = findSessionFile(sessionId);
  if (!found) {
    const err = new Error('session not found');
    err.status = 404;
    throw err;
  }
  const st = await fsp.stat(found.filePath);
  const readFrom = Math.max(0, st.size - 3_000_000);
  const fh = await fsp.open(found.filePath, 'r');
  const buf = Buffer.alloc(st.size - readFrom);
  await fh.read(buf, 0, buf.length, readFrom);
  await fh.close();
  const lines = buf.toString('utf8').split('\n');

  let inputChars = 0;
  let outputChars = 0;
  let turns = 0;
  let model = found.tool === 'cursor' ? 'Cursor Agent' : 'Claude Code';

  for (const line of lines) {
    if (!line.trim()) continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    if (found.tool === 'claude') {
      if (o.message?.model) model = o.message.model;
      if (o.type === 'user' && !o.isMeta) {
        inputChars += charCount(o.message?.content);
        turns += 1;
      }
      if (o.type === 'assistant') {
        outputChars += charCount(o.message?.content);
      }
    } else {
      const role = o.role;
      if (role === 'user') {
        inputChars += charCount(o.message?.content);
        turns += 1;
      }
      if (role === 'assistant') outputChars += charCount(o.message?.content);
    }
  }

  const inputTokens = Math.round(inputChars / 3.2);
  const outputTokens = Math.round(outputChars / 3.2);
  const contextUsed = inputTokens + outputTokens;
  const contextTotal = 200000;
  const contextPct = Math.min(100, Math.round((contextUsed / contextTotal) * 1000) / 10);

  return {
    contextUsed,
    contextTotal,
    contextPct,
    turns,
    inputTokens,
    outputTokens,
    estimated: true,
    model,
  };
}