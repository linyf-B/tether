import fsp from 'node:fs/promises';
import { findSessionFile } from './sessions.js';
import { parseCursorSessionId, resolveCursorWorkspace } from './cursor-send.js';
import { findWorkspaceByUuid } from './cursor-store.js';

export async function resolveSessionCwd(sessionId) {
  const found = findSessionFile(sessionId);
  if (!found) return null;
  if (found.tool === 'cursor') {
    const parsed = parseCursorSessionId(sessionId);
    if (!parsed) return null;
    return parsed.projectKey
      ? resolveCursorWorkspace(parsed.projectKey)
      : findWorkspaceByUuid(parsed.chatId);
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