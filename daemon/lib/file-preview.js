import fsp from 'node:fs/promises';
import path from 'node:path';
import { resolveSessionCwd } from './session-cwd.js';

const MAX_BYTES = 512 * 1024;
const CONTEXT_LINES = 200;

function resolveSafePath(cwd, relPath) {
  const resolved = path.resolve(cwd, relPath);
  const normCwd = path.resolve(cwd);
  if (!resolved.startsWith(normCwd + path.sep) && resolved !== normCwd) return null;
  return resolved;
}

export async function readFilePreview(sessionId, relPath, line = 1) {
  const cwd = await resolveSessionCwd(sessionId);
  if (!cwd) return { ok: false, reason: '无法解析工作区' };
  if (!relPath) return { ok: false, reason: '缺少 path 参数' };
  const abs = resolveSafePath(cwd, relPath);
  // 降级而非报错：路径越界属于「不可预览」，前端置灰并显示原因
  if (!abs) return { ok: false, reason: '路径不在工作区内' };
  let st;
  try {
    st = await fsp.stat(abs);
  } catch {
    return { ok: false, reason: '文件不存在或不可读' };
  }
  if (st.isDirectory()) return { ok: false, reason: '这是一个目录，不能预览' };
  if (st.size > MAX_BYTES) {
    return { ok: false, reason: '文件超过 512KB，无法预览' };
  }
  const raw = await fsp.readFile(abs, 'utf8');
  const allLines = raw.split('\n');
  const total = allLines.length;
  const center = Math.max(1, Number(line) || 1);
  const start = Math.max(1, center - CONTEXT_LINES);
  const end = Math.min(total, center + CONTEXT_LINES);
  const lines = [];
  for (let n = start; n <= end; n++) {
    lines.push({ n, text: allLines[n - 1] ?? '' });
  }
  return {
    ok: true,
    path: relPath,
    line: center,
    total,
    lines,
    truncated: start > 1 || end < total,
  };
}