import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { cursorProjectsRoot } from './paths.js';

export const ACP_PREFIX = 'cursor-acp:';

export function acpSessionsRoot() {
  return path.join(os.homedir(), '.cursor', 'acp-sessions');
}

/** @type {Set<string>|null} */
let acpUuidCache = null;
/** @type {number} */
let acpUuidCacheAt = 0;
const ACP_CACHE_MS = 30_000;

async function readMetaJson(dirPath) {
  try {
    const raw = await fsp.readFile(path.join(dirPath, 'meta.json'), 'utf8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function dirMtimeMs(dirPath) {
  let m = 0;
  for (const name of ['meta.json', 'store.db']) {
    try {
      const st = await fsp.stat(path.join(dirPath, name));
      m = Math.max(m, st.mtimeMs);
    } catch { /* */ }
  }
  try {
    m = Math.max(m, (await fsp.stat(dirPath)).mtimeMs);
  } catch { /* */ }
  return m;
}

/**
 * 若该 uuid 在 agent-transcripts 下有 jsonl 镜像，返回文件路径。
 */
export function findTranscriptMirrorForUuid(uuid) {
  const root = cursorProjectsRoot();
  if (!fs.existsSync(root)) return null;
  for (const projectKey of fs.readdirSync(root)) {
    const transcripts = path.join(root, projectKey, 'agent-transcripts');
    if (!fs.existsSync(transcripts)) continue;
    for (const d of fs.readdirSync(transcripts)) {
      const fp = path.join(transcripts, d, `${uuid}.jsonl`);
      if (fs.existsSync(fp)) return fp;
    }
  }
  return null;
}

export async function getAcpUuidSet() {
  if (acpUuidCache && Date.now() - acpUuidCacheAt < ACP_CACHE_MS) {
    return acpUuidCache;
  }
  const set = new Set();
  const root = acpSessionsRoot();
  try {
    for (const name of await fsp.readdir(root)) {
      const dir = path.join(root, name);
      try {
        const st = await fsp.stat(dir);
        if (!st.isDirectory()) continue;
        if (fs.existsSync(path.join(dir, 'store.db')) || fs.existsSync(path.join(dir, 'meta.json'))) {
          set.add(name);
        }
      } catch { /* */ }
    }
  } catch { /* */ }
  acpUuidCache = set;
  acpUuidCacheAt = Date.now();
  return set;
}

export function clearAcpCache() {
  acpUuidCache = null;
}

export async function getAcpSessionMeta(uuid) {
  const dir = path.join(acpSessionsRoot(), uuid);
  const meta = await readMetaJson(dir);
  const title = meta?.title || meta?.name || null;
  const cwd = meta?.cwd || null;
  const lastActivityMs = await dirMtimeMs(dir);
  return {
    uuid,
    title: title || `会话 ${uuid.slice(0, 8)}`,
    cwd,
    lastActivityMs,
  };
}

/**
 * 列出 ~/.cursor/acp-sessions 下的 IDE Agent 会话（只读元数据，不解析 store.db）。
 */
export async function listAcpSessions() {
  const root = acpSessionsRoot();
  const out = [];
  try {
    for (const uuid of await fsp.readdir(root)) {
      const dir = path.join(root, uuid);
      let st;
      try { st = await fsp.stat(dir); } catch { continue; }
      if (!st.isDirectory()) continue;
      const hasStore = fs.existsSync(path.join(dir, 'store.db'));
      const hasMeta = fs.existsSync(path.join(dir, 'meta.json'));
      if (!hasStore && !hasMeta) continue;
      const meta = await readMetaJson(dir);
      const lastActivityMs = await dirMtimeMs(dir);
      const title = meta?.title || meta?.name || `会话 ${uuid.slice(0, 8)}`;
      const cwd = meta?.cwd || null;
      out.push({
        id: `${ACP_PREFIX}${uuid}`,
        rawUuid: uuid,
        tool: 'cursor',
        origin: 'ide',
        title,
        cwd,
        lastActivityMs,
      });
    }
  } catch { /* */ }
  out.sort((a, b) => b.lastActivityMs - a.lastActivityMs);
  return out;
}

export async function isUuidInAcp(uuid) {
  const set = await getAcpUuidSet();
  return set.has(uuid);
}