import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { findSessionFile } from './sessions.js';
import { parseCursorSessionId, resolveCursorWorkspace } from './cursor-send.js';
import { findWorkspaceByUuid } from './cursor-store.js';

function liftWorkspaceRoot(cwd) {
  if (!cwd) return null;
  let cur = path.resolve(String(cwd));
  const original = cur;
  for (let i = 0; i < 8; i += 1) {
    try {
      if (fs.existsSync(path.join(cur, '.git'))) return cur;
    } catch { /* */ }
    const parent = path.dirname(cur);
    if (!parent || parent === cur) break;
    cur = parent;
  }
  return original;
}

export async function resolveSessionCwd(sessionId) {
  const found = findSessionFile(sessionId);
  if (!found) return null;
  if (found.tool === 'cursor') {
    const parsed = parseCursorSessionId(sessionId);
    if (!parsed) return null;
    const cwd = parsed.projectKey
      ? resolveCursorWorkspace(parsed.projectKey)
      : findWorkspaceByUuid(parsed.chatId);
    return liftWorkspaceRoot(cwd);
  }
  try {
    const st = await fsp.stat(found.filePath);
    const readFrom = Math.max(0, st.size - 500_000);
    const fh = await fsp.open(found.filePath, 'r');
    const buf = Buffer.alloc(st.size - readFrom);
    await fh.read(buf, 0, buf.length, readFrom);
    await fh.close();
    const lines = buf.toString('utf8').split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i].trim()) continue;
      try {
        const o = JSON.parse(lines[i]);
        if (o.cwd) return o.cwd;
      } catch { /* */ }
    }
  } catch { /* */ }
  return null;
}