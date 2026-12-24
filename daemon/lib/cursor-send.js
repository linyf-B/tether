import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { cursorProjectsRoot } from './paths.js';
import {
  CURSOR_UUID_RE,
  findWorkspaceByUuid,
  readHeadUtf8,
  decodeProjectKey,
  workspaceFromProjectDir,
} from './cursor-store.js';

const WS_CACHE_MAX = 2000;
/** @type {Map<string, string|null>} */
const wsCache = new Map();

export function clearWorkspaceCache() {
  wsCache.clear();
}

function wsCacheSet(key, value) {
  if (wsCache.has(key)) wsCache.delete(key);
  wsCache.set(key, value);
  while (wsCache.size > WS_CACHE_MAX) {
    const oldest = wsCache.keys().next().value;
    wsCache.delete(oldest);
  }
}

function findAgentBin() {
  const home = os.homedir();
  const candidates = [
    process.env.CURSOR_AGENT_BIN,
    path.join(home, 'AppData', 'Local', 'cursor-agent', 'agent.cmd'),
    path.join(home, 'AppData', 'Local', 'cursor-agent', 'cursor-agent.cmd'),
    'agent',
    'cursor-agent',
  ].filter(Boolean);
  for (const c of candidates) {
    if (c === 'agent' || c === 'cursor-agent') return c;
    if (fs.existsSync(c)) return c;
  }
  return 'agent';
}

/** 反查：扫 ~/.cursor/projects 下的所有项目，找到包含该 projectKey 对应目录的
 *  （用于 projectKey 带 hash 后缀或别名的情况） */
function searchProjectsForWorkspace(projectKey) {
  const root = cursorProjectsRoot();
  let dirs = [];
  try { dirs = fs.readdirSync(root); } catch { return null; }
  // 精确 key 已试过，这里尝试「后缀匹配」
  const hit = dirs.find((d) => d !== projectKey && (d.endsWith(projectKey) || projectKey.endsWith(d)));
  if (!hit) return null;
  return workspaceFromProjectDir(path.join(root, hit));
}

/**
 * Resolve workspace folder for a Cursor project key
 * (folder name under ~/.cursor/projects/).
 */
export function resolveCursorWorkspace(projectKey) {
  const key = String(projectKey || '');
  if (wsCache.has(key)) return wsCache.get(key);

  const root = path.join(cursorProjectsRoot(), key);
  // 1) env override (recommended for stable roots)
  if (process.env.TETHER_DEFAULT_WORKSPACE && fs.existsSync(process.env.TETHER_DEFAULT_WORKSPACE)) {
    wsCacheSet(key, process.env.TETHER_DEFAULT_WORKSPACE);
    return process.env.TETHER_DEFAULT_WORKSPACE;
  }

  // 2) 解码 projectKey。terminals 里的 cwd 经常是仓库子目录（例如 daemon/），不能盖过项目根。
  const decoded = decodeProjectKey(key);
  const fromDir = workspaceFromProjectDir(root);
  let chosen = decoded || fromDir || null;
  if (decoded && fromDir) {
    const rootPath = path.resolve(decoded).toLowerCase();
    const hintPath = path.resolve(fromDir).toLowerCase();
    if (hintPath === rootPath || hintPath.startsWith(`${rootPath}${path.sep}`)) chosen = decoded;
    else chosen = fromDir;
  }
  if (chosen) {
    let cur = path.resolve(chosen);
    const original = cur;
    for (let i = 0; i < 8; i += 1) {
      try {
        if (fs.existsSync(path.join(cur, '.git'))) {
          chosen = cur;
          break;
        }
      } catch { /* */ }
      const parent = path.dirname(cur);
      if (!parent || parent === cur) {
        chosen = original;
        break;
      }
      cur = parent;
    }
    wsCacheSet(key, chosen);
    return chosen;
  }

  // 注意：不再做「后缀匹配其它 project 目录」。projectKey 里常含 workspace hash，
  // 后缀匹配会把 c-Users-...-Temp-<hash> 误判成 C:\Users\...\Temp。
  wsCacheSet(key, null);
  return null;
}

export function parseCursorSessionId(sessionId) {
  if (!sessionId.startsWith('cursor:')) return null;
  const rest = sessionId.slice('cursor:'.length);
  if (CURSOR_UUID_RE.test(rest)) {
    return { projectKey: null, chatId: rest };
  }
  const idx = rest.indexOf(':');
  if (idx < 0) return null;
  return {
    projectKey: rest.slice(0, idx),
    chatId: rest.slice(idx + 1),
  };
}

/**
 * Send follow-up into a Cursor agent chat via local CLI.
 * Note: runs headless; may not mirror into IDE sidebar UI, but continues that chat id on disk.
 */
export function sendToCursorSession(sessionId, text, { timeoutMs = 10 * 60 * 1000 } = {}) {
  const parsed = parseCursorSessionId(sessionId);
  if (!parsed) {
    const err = new Error('无效的 Cursor 会话 id');
    err.status = 400;
    throw err;
  }
  const workspace = parsed.projectKey
    ? resolveCursorWorkspace(parsed.projectKey)
    : findWorkspaceByUuid(parsed.chatId);
  if (!workspace) {
    const err = new Error(`无法解析 Cursor 工作区（uuid=${parsed.chatId}${parsed.projectKey ? `, project=${parsed.projectKey}` : ''}）。可设置环境变量 TETHER_DEFAULT_WORKSPACE`);
    err.status = 500;
    throw err;
  }

  const bin = findAgentBin();
  const args = [
    '--resume', parsed.chatId,
    '--print',
    '--trust',
    '--force',
    '--workspace', workspace,
    String(text),
  ];

  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      cwd: workspace,
      env: { ...process.env },
      windowsHide: true,
      shell: true, // agent.cmd on Windows
    });

    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* */ }
      reject(Object.assign(new Error('Cursor agent 发送超时'), { status: 504 }));
    }, timeoutMs);

    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(Object.assign(err, { status: 500 }));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        const msg = (stderr || stdout || `exit ${code}`).trim().slice(0, 800);
        reject(Object.assign(new Error(`Cursor agent 失败: ${msg}`), { status: 500 }));
        return;
      }
      resolve({
        ok: true,
        sessionId,
        chatId: parsed.chatId,
        workspace,
        preview: stdout.trim().slice(0, 500),
        note: '已通过本机 cursor-agent --resume 注入；若 IDE 侧栏未即时刷新，属 CLI/侧栏双通道限制。',
      });
    });
  });
}
