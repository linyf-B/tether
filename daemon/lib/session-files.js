import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { resolveSessionCwd } from './session-cwd.js';
import { gitRun, findGitRoot } from './git-run.js';

const SKIP = new Set(['node_modules', '.git', 'dist', 'build', '.gradle']);

async function walkFiles(root, limit, out, prefix = '') {
  if (out.length >= limit) return;
  let entries;
  try {
    entries = await fsp.readdir(path.join(root, prefix), { withFileTypes: true });
  } catch {
    return;
  }
  for (const ent of entries) {
    if (out.length >= limit) break;
    const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
    if (SKIP.has(ent.name)) continue;
    if (ent.isDirectory()) {
      await walkFiles(root, limit, out, rel.replace(/\\/g, '/'));
    } else if (ent.isFile()) {
      out.push(rel.replace(/\\/g, '/'));
    }
  }
}

export async function listSessionRepoFiles(sessionId, q = '') {
  const cwd = await resolveSessionCwd(sessionId);
  if (!cwd || !fs.existsSync(cwd)) {
    return { ok: false, reason: '无法解析会话工作目录', files: [] };
  }
  const root = findGitRoot(cwd) || cwd;
  const needle = String(q || '').trim().toLowerCase();
  let paths = [];

  const gitList = await gitRun(root, ['ls-files']);
  if (gitList.code === 0 && gitList.stdout.trim()) {
    paths = gitList.stdout.trim().split('\n').map((p) => p.replace(/\\/g, '/'));
  } else {
    await walkFiles(root, 500, paths);
  }

  if (needle) {
    paths = paths.filter((p) => p.toLowerCase().includes(needle));
  }
  paths = paths.slice(0, 200);
  return {
    ok: true,
    root,
    files: paths.map((p) => ({ path: p, kind: 'file' })),
  };
}