import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';

const execFileAsync = promisify(execFile);

export async function gitRun(cwd, args) {
  try {
    const { stdout, stderr } = await execFileAsync('git', args, {
      cwd,
      timeout: 15000,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
      shell: false,
    });
    return { stdout: String(stdout || ''), stderr: String(stderr || ''), code: 0 };
  } catch (e) {
    return {
      stdout: String(e.stdout || ''),
      stderr: String(e.stderr || e.message || ''),
      code: e.code ?? 1,
    };
  }
}

export function isGitRepo(cwd) {
  if (!cwd || cwd === '—') return false;
  return Boolean(findGitRoot(cwd));
}

/** 自 cwd 向上找含 .git 的目录 */
export function findGitRoot(cwd) {
  if (!cwd || cwd === '—') return null;
  let dir = path.resolve(String(cwd));
  for (let i = 0; i < 48; i++) {
    try {
      if (fs.existsSync(path.join(dir, '.git'))) return dir;
    } catch { /* */ }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

const PROJECT_MARKER_FILES = [
  'package.json',
  'pyproject.toml',
  'go.mod',
  'pom.xml',
  'build.gradle',
  'build.gradle.kts',
  'Cargo.toml',
  '.tether-project',
];

function dirHasProjectMarker(dir) {
  if (path.basename(dir).toLowerCase() === 'node_modules') return false;
  try {
    if (fs.existsSync(path.join(dir, '.git'))) return true;
    for (const name of PROJECT_MARKER_FILES) {
      if (fs.existsSync(path.join(dir, name))) return true;
    }
  } catch { /* */ }
  return false;
}

/** 项目根：.git 或常见工程标记文件（向上查找） */
export function findProjectRoot(cwd) {
  if (!cwd || cwd === '—') return null;
  let dir = path.resolve(String(cwd));
  let hit = null;
  for (let i = 0; i < 48; i++) {
    if (dirHasProjectMarker(dir)) hit = dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return hit;
}

export function repoNameFromCwd(cwd) {
  const root = findGitRoot(cwd) || findProjectRoot(cwd);
  if (root) return path.basename(root);
  const seg = String(cwd || '').split(/[\\/]/).filter(Boolean).pop();
  return seg || 'other';
}

/** cwd 是否为 ancestor 的子孙路径（含相等） */
export function isDescendantPath(ancestor, descendant) {
  const a = path.resolve(String(ancestor));
  const d = path.resolve(String(descendant));
  if (a === d) return true;
  const rel = path.relative(a, d);
  return Boolean(rel && !rel.startsWith('..') && !path.isAbsolute(rel));
}