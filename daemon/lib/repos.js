import crypto from 'node:crypto';
import path from 'node:path';
import { listAllSessions } from './sessions.js';
import { gitRun, findGitRoot } from './git-run.js';

function repoId(repoPath) {
  return crypto.createHash('sha1').update(path.resolve(repoPath)).digest('hex').slice(0, 12);
}

function relTime(ms) {
  const sec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min} 分钟`;
  return `${Math.floor(min / 60)} 小时`;
}

function gitRootKey(rootPath) {
  const resolved = path.resolve(rootPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export async function listRepos() {
  const { sessions } = await listAllSessions();
  const byPath = new Map();
  for (const s of sessions) {
    const cwd = s.cwd;
    if (!cwd || cwd === '—') continue;
    const root = findGitRoot(cwd);
    const resolved = path.resolve(root || cwd);
    const key = gitRootKey(resolved);
    if (!byPath.has(key)) {
      byPath.set(key, { path: resolved, sessions: 0, gitRoot: root || null });
    }
    byPath.get(key).sessions += 1;
  }

  const repos = [];
  for (const [, meta] of byPath) {
    const p = meta.path;
    if (!meta.gitRoot) {
      repos.push({
        id: repoId(p),
        name: path.basename(p),
        path: p,
        branch: '—',
        ahead: 0,
        behind: 0,
        dirty: false,
        files: 0,
        add: 0,
        del: 0,
        sessions: meta.sessions,
        workspaceOnly: true,
      });
      continue;
    }
    const branchR = await gitRun(p, ['rev-parse', '--abbrev-ref', 'HEAD']);
    const branch = branchR.code === 0 ? branchR.stdout.trim() : '—';
    const status = await gitRun(p, ['status', '--porcelain']);
    const dirty = Boolean(status.stdout.trim());
    const files = dirty ? status.stdout.trim().split('\n').filter(Boolean).length : 0;
    const num = await gitRun(p, ['diff', '--numstat']);
    let add = 0;
    let del = 0;
    for (const line of num.stdout.split('\n')) {
      const m = line.match(/^(\d+|-)\t(\d+|-)\t/);
      if (!m) continue;
      if (m[1] !== '-') add += Number(m[1]);
      if (m[2] !== '-') del += Number(m[2]);
    }
    const aheadBehind = await gitRun(p, ['rev-list', '--left-right', '--count', `origin/${branch}...HEAD`]);
    let ahead = 0;
    let behind = 0;
    if (aheadBehind.code === 0) {
      const parts = aheadBehind.stdout.trim().split(/\s+/);
      if (parts.length >= 2) {
        behind = Number(parts[0]) || 0;
        ahead = Number(parts[1]) || 0;
      }
    }
    repos.push({
      id: repoId(p),
      name: path.basename(p),
      path: p,
      branch,
      ahead,
      behind,
      dirty,
      files,
      add,
      del,
      sessions: meta.sessions,
    });
  }
  return { repos };
}

export async function getRepoById(id) {
  const { repos } = await listRepos();
  return repos.find((r) => r.id === id) || null;
}

export async function listBranches(repoId) {
  const repo = await getRepoById(repoId);
  if (!repo) {
    const err = new Error('repo not found');
    err.status = 404;
    throw err;
  }
  const br = await gitRun(repo.path, ['branch', '--format=%(refname:short)|%(HEAD)']);
  const branches = [];
  let current = repo.branch;
  for (const line of br.stdout.split('\n')) {
    if (!line.trim()) continue;
    const [name, head] = line.split('|');
    const isCurrent = head?.trim() === '*';
    if (isCurrent) current = name.trim();
    const ab = await gitRun(repo.path, ['rev-list', '--left-right', '--count', `${name}...HEAD`]);
    let ahead;
    let behind;
    if (ab.code === 0) {
      const parts = ab.stdout.trim().split(/\s+/);
      behind = Number(parts[0]) || 0;
      ahead = Number(parts[1]) || 0;
    }
    const log = await gitRun(repo.path, ['log', '-1', '--format=%ct', name]);
    const ts = log.code === 0 ? Number(log.stdout.trim()) * 1000 : Date.now();
    branches.push({
      name: name.trim(),
      current: isCurrent,
      ahead,
      behind,
      rel: relTime(ts),
    });
  }
  return { current, branches };
}