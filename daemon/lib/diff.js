import fsp from 'node:fs/promises';
import fs from 'node:fs';
import path from 'node:path';
import { gitRun, isGitRepo } from './git-run.js';
import { resolveSessionCwd } from './session-cwd.js';
import { findSessionFile } from './sessions.js';
import { extractCursorUuid, findTranscriptPaths, resolveCursorStorage } from './cursor-store.js';

const MUTATING_TOOL_RE = /^(write|strreplace|editnotebook|delete|applypatch|notebookedit|edit|multiedit)$/i;

function toolPathValues(input) {
  if (!input || typeof input !== 'object') return [];
  const out = [];
  for (const key of ['path', 'file_path', 'filePath', 'target_file', 'targetFile', 'notebook_path']) {
    if (typeof input[key] === 'string' && input[key].trim()) out.push(input[key].trim());
  }
  if (Array.isArray(input.paths)) {
    for (const p of input.paths) if (typeof p === 'string' && p.trim()) out.push(p.trim());
  }
  return out;
}

function mutatingInput(part) {
  const name = String(part?.name || '');
  if (MUTATING_TOOL_RE.test(name)) return part.input || {};
  if (/^calldynamictool$/i.test(name) && MUTATING_TOOL_RE.test(String(part?.input?.toolName || ''))) {
    return part.input?.arguments && typeof part.input.arguments === 'object' ? part.input.arguments : {};
  }
  return null;
}

export function touchedRelPathsFromJsonlText(text, cwd) {
  const touched = new Set();
  for (const line of String(text || '').split('\n')) {
    if (!line.trim()) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    const content = row?.message?.content;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (part?.type !== 'tool_use') continue;
      const input = mutatingInput(part);
      if (!input) continue;
      for (const raw of toolPathValues(input)) {
        const rel = relUnderCwd(cwd, raw);
        if (rel) touched.add(rel.toLowerCase());
      }
    }
  }
  return touched;
}

function relUnderCwd(cwd, raw) {
  const abs = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(cwd, raw);
  const root = path.resolve(cwd);
  const absKey = abs.toLowerCase();
  const rootKey = root.toLowerCase();
  if (absKey === rootKey) return '';
  const prefix = rootKey.endsWith('\\') || rootKey.endsWith('/') ? rootKey : rootKey + path.sep;
  if (!absKey.startsWith(prefix) && !absKey.startsWith(rootKey + '/') && !absKey.startsWith(rootKey + '\\')) return null;
  return path.relative(root, abs).replace(/\\/g, '/');
}

function sessionJsonlPaths(sessionId) {
  const found = findSessionFile(sessionId);
  const paths = [];
  if (found?.filePath && String(found.filePath).endsWith('.jsonl')) paths.push(found.filePath);
  const uuid = extractCursorUuid(sessionId);
  if (uuid) {
    const storage = resolveCursorStorage(uuid);
    if (storage?.filePath && String(storage.filePath).endsWith('.jsonl')) paths.push(storage.filePath);
    for (const hit of findTranscriptPaths(uuid)) {
      if (hit?.filePath) paths.push(hit.filePath);
    }
  }
  return [...new Set(paths)];
}

export async function sessionTouchedRelPaths(sessionId, cwd) {
  const touched = new Set();
  for (const filePath of sessionJsonlPaths(sessionId)) {
    let text = '';
    try { text = await fsp.readFile(filePath, 'utf8'); } catch { continue; }
    for (const rel of touchedRelPathsFromJsonlText(text, cwd)) touched.add(rel);
  }
  return touched;
}

function parsePorcelainZ(stdout) {
  const entries = [];
  const parts = stdout.split('\0').filter(Boolean);
  for (const p of parts) {
    if (p.length < 4) continue;
    const xy = p.slice(0, 2);
    let rest = p.slice(3);
    if (xy[0] === 'R' || xy[0] === 'C') {
      const [from, to] = rest.split('\0');
      entries.push({ path: to || from, status: xy[0] === 'R' ? 'renamed' : 'modified', from });
      continue;
    }
    const status = xy[1] === '?' ? 'untracked'
      : xy[0] === 'A' || xy[1] === 'A' ? 'added'
      : xy[0] === 'D' || xy[1] === 'D' ? 'deleted'
      : 'modified';
    entries.push({ path: rest.trim(), status });
  }
  return entries;
}

function parseNumstat(stdout) {
  const map = new Map();
  for (const line of stdout.split('\n')) {
    if (!line.trim()) continue;
    const m = line.match(/^(\d+|-)\t(\d+|-)\t(.+)$/);
    if (!m) continue;
    const add = m[1] === '-' ? 0 : Number(m[1]);
    const del = m[2] === '-' ? 0 : Number(m[2]);
    map.set(m[3], { add, del, binary: m[1] === '-' && m[2] === '-' });
  }
  return map;
}

/** 解析 @@ -a,b +c,d @@ 里的起始行号，用于给每行标注左右行号 */
function parseHunkHeader(header) {
  const m = String(header || '').match(/@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@/);
  if (!m) return { l: 0, r: 0 };
  return { l: Number(m[1]), r: Number(m[3]) };
}

function parseDiffHunks(diffText, maxRows = 400) {
  const hunks = [];
  let current = null;
  let rowCount = 0;
  let truncated = false;
  let lnL = 0;
  let lnR = 0;
  const lines = diffText.split('\n');
  for (const line of lines) {
    if (line.startsWith('@@')) {
      if (current) hunks.push(current);
      current = { header: line, rows: [] };
      const start = parseHunkHeader(line);
      lnL = start.l;
      lnR = start.r;
      continue;
    }
    if (!current) continue;
    if (rowCount >= maxRows) {
      truncated = true;
      break;
    }
    if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff ')) continue;
    if (line.startsWith('\\')) continue;
    let kind = 'ctx';
    let text = line;
    if (line.startsWith('+')) { kind = 'add'; text = line.slice(1); }
    else if (line.startsWith('-')) { kind = 'del'; text = line.slice(1); }
    else if (line.startsWith(' ')) text = line.slice(1);

    // 行号推进：del 只吃左号，add 只吃右号，ctx 两边都吃
    let l = '';
    let r = '';
    if (kind === 'del') { l = String(lnL++); }
    else if (kind === 'add') { r = String(lnR++); }
    else { l = String(lnL++); r = String(lnR++); }

    current.rows.push({ kind, l, r, text });
    rowCount += 1;
  }
  if (current) hunks.push(current);
  return { hunks, truncated };
}

async function diffForFile(cwd, relPath, status) {
  if (status === 'untracked') {
    const abs = path.join(cwd, relPath);
    let content;
    try {
      content = await fsp.readFile(abs, 'utf8');
    } catch {
      return { hunks: [], truncated: false, binary: true };
    }
    const allLines = content.split('\n');
    // 文件末尾换行会多出一个空串，统计时去掉
    if (allLines.length && allLines[allLines.length - 1] === '') allLines.pop();
    const rows = allLines.slice(0, 400).map((text, i) => ({
      kind: 'add', l: '', r: String(i + 1), text,
    }));
    return {
      hunks: [{ header: '@@ new file @@', rows }],
      truncated: allLines.length > 400,
      binary: false,
      add: allLines.length,
      del: 0,
    };
  }
  const { stdout } = await gitRun(cwd, ['diff', '-U3', '--', relPath]);
  let out = stdout;
  if (!out.trim() && status === 'added') {
    const c = await gitRun(cwd, ['diff', '-U3', '--cached', '--', relPath]);
    out = c.stdout;
  }
  return parseDiffHunks(out);
}

function resolveSafePath(cwd, relPath) {
  const resolved = path.resolve(cwd, relPath);
  const normCwd = path.resolve(cwd);
  if (!resolved.startsWith(normCwd + path.sep) && resolved !== normCwd) {
    const err = new Error('path escapes workspace');
    err.status = 403;
    throw err;
  }
  return resolved;
}

export async function getSessionDiff(sessionId) {
  const cwd = await resolveSessionCwd(sessionId);
  if (!cwd) {
    return { ok: false, reason: '无法解析工作区' };
  }
  if (!isGitRepo(cwd)) {
    return {
      sessionId,
      cwd,
      git: false,
      reason: '不是 git 仓库',
      files: [],
      totals: { files: 0, add: 0, del: 0 },
    };
  }

  const touched = await sessionTouchedRelPaths(sessionId, cwd);
  const st = await gitRun(cwd, ['status', '--porcelain=v1', '-z']);
  const entries = parsePorcelainZ(st.stdout).filter((e) => touched.has(String(e.path || '').replace(/\\/g, '/').toLowerCase()));
  const num = parseNumstat(
    (await gitRun(cwd, ['diff', '--numstat'])).stdout
    + '\n'
    + (await gitRun(cwd, ['diff', '--numstat', '--cached'])).stdout,
  );
  const cached = await gitRun(cwd, ['diff', '--name-only', '--cached']);

  const files = [];
  let totalAdd = 0;
  let totalDel = 0;
  let anyTruncated = false;

  for (const e of entries) {
    const rel = e.path.replace(/\\/g, '/');
    const ns = num.get(rel) || { add: 0, del: 0, binary: false };
    const { hunks, truncated, binary, add: fileAdd, del: fileDel } = await diffForFile(cwd, rel, e.status);
    if (truncated) anyTruncated = true;
    const kept = cached.stdout.split('\n').some((n) => n.trim() === rel);
    // untracked 在 numstat 里没有记录，用实际文件行数补
    const addCount = ns.add || fileAdd || 0;
    const delCount = ns.del || fileDel || 0;
    totalAdd += addCount;
    totalDel += delCount;
    files.push({
      path: rel,
      status: e.status,
      add: addCount,
      del: delCount,
      binary: ns.binary || binary,
      kept,
      hunks,
      truncated: truncated || false,
    });
  }

  return {
    sessionId,
    cwd,
    git: true,
    reason: null,
    files,
    totals: { files: files.length, add: totalAdd, del: totalDel },
    truncated: anyTruncated,
  };
}

export async function keepFile(sessionId, relPath) {
  const cwd = await resolveSessionCwd(sessionId);
  if (!cwd) return { ok: false, reason: '无法解析工作区' };
  resolveSafePath(cwd, relPath);
  const touched = await sessionTouchedRelPaths(sessionId, cwd);
  if (!touched.has(String(relPath).replace(/\\/g, '/').toLowerCase())) {
    return { ok: false, reason: '这个会话没有改过该文件' };
  }
  const r = await gitRun(cwd, ['add', '--', relPath]);
  if (r.code !== 0) return { ok: false, reason: r.stderr || 'git add failed' };
  return { ok: true, path: relPath, kept: true };
}

export async function undoFile(sessionId, relPath) {
  const cwd = await resolveSessionCwd(sessionId);
  if (!cwd) return { ok: false, reason: '无法解析工作区' };
  const abs = resolveSafePath(cwd, relPath);
  const st = await gitRun(cwd, ['status', '--porcelain=v1', '-z']);
  const entries = parsePorcelainZ(st.stdout);
  const rel = relPath.replace(/\\/g, '/');
  const ent = entries.find((e) => e.path.replace(/\\/g, '/') === rel);
  if (!ent) return { ok: false, reason: '文件不在变更列表中' };
  const touched = await sessionTouchedRelPaths(sessionId, cwd);
  if (!touched.has(rel.toLowerCase())) return { ok: false, reason: '这个会话没有改过该文件' };
  if (ent.status === 'untracked') {
    await fsp.unlink(abs);
    return { ok: true, path: relPath, undone: true };
  }
  const r = await gitRun(cwd, ['checkout', '--', relPath]);
  if (r.code !== 0) return { ok: false, reason: r.stderr || 'checkout failed' };
  return { ok: true, path: relPath, undone: true };
}