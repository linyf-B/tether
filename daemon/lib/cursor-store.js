import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';
import {
  acpSessionsRoot, cursorChatsRoot, cursorProjectsRoot, tetherDataDir,
} from './paths.js';

export const CURSOR_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 旧版 IDE 专用 id 前缀，归一化为 cursor:<uuid> */
export const LEGACY_ACP_PREFIX = 'cursor-acp:';

export function formatCursorSessionId(uuid) {
  return `cursor:${uuid}`;
}

/**
 * @returns {string|null} 裸 uuid
 */
export function extractCursorUuid(sessionId) {
  if (!sessionId || typeof sessionId !== 'string') return null;
  if (sessionId.startsWith(LEGACY_ACP_PREFIX)) {
    const u = sessionId.slice(LEGACY_ACP_PREFIX.length);
    return CURSOR_UUID_RE.test(u) ? u : null;
  }
  if (!sessionId.startsWith('cursor:')) return null;
  const rest = sessionId.slice('cursor:'.length);
  if (CURSOR_UUID_RE.test(rest)) return rest;
  const tail = rest.split(':').pop();
  return CURSOR_UUID_RE.test(tail) ? tail : null;
}

function relTime(ms) {
  const sec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min} 分钟`;
  const hr = Math.floor(min / 60);
  if (hr < 48) return `${hr} 小时`;
  return `${Math.floor(hr / 24)} 天前`;
}

function extractText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((c) => {
    if (typeof c === 'string') return c;
    if (c?.type === 'text') return c.text || '';
    return '';
  }).join('');
}

/** 从 Cursor/Claude 包装的 user 正文里取出真实用户话术（去掉系统标签块） */
export function extractUserQuery(raw) {
  const s = String(raw || '');
  const m = s.match(/<user_query>([\s\S]*?)<\/user_query>/i);
  if (m) {
    return m[1]
      .replace(/<timestamp>[\s\S]*?<\/timestamp>/gi, '')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }
  // Cursor 会把系统说明写成 user 角色；没有 user_query 的系统块不能进会话气泡。
  if (/<\/?(?:available_subagent_types|agent_skills|user_info|system_notification|always_applied_workspace_rules|dynamic_tools?|agent_transcripts)\b/i.test(s)) {
    return '';
  }
  return s
    .replace(/<timestamp>[\s\S]*?<\/timestamp>/gi, '')
    .replace(/<message_address>[\s\S]*?<\/message_address>/gi, '')
    .replace(/<user_info>[\s\S]*?<\/user_info>/gi, '')
    .replace(/<agent_transcripts>[\s\S]*?<\/agent_transcripts>/gi, '')
    .replace(/<uploaded_documents>[\s\S]*?<\/uploaded_documents>/gi, '')
    .replace(/<communication>[\s\S]*?<\/communication>/gi, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function stripQueryTags(text) {
  return extractUserQuery(text);
}

function userQueryPlain(text) {
  return extractUserQuery(text);
}

/** 会话列表主标题最大长度（副标题仍用 last 预览） */
export const CURSOR_LIST_TITLE_MAX = 40;

/** 详情/悬停「完整标题」上限（长于列表 40 字，但不塞整段正文） */
export const CURSOR_TITLE_FULL_MAX = 200;

export function capCursorTitleFull(full, max = CURSOR_TITLE_FULL_MAX) {
  const t = String(full || '').trim();
  if (!t) return null;
  if (t.length <= max) return t;
  return `${t.slice(0, max - 1)}…`;
}

const TITLE_PREFIX_RE = /^(?:【[^】]+】\s*|(?:标题|任务|描述|范围|目标|现状|需求|要求|背景)\s*(?:[：:]\s*|\s+)|(?:执行|修|fix)\s*[：:]\s*)/iu;

function stripMarkdownLite(text) {
  return String(text || '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^>\s+/gm, '')
    .replace(/^[-*+]\s+/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 首条提示：取第一句（。 / ！ / ？ / 换行；不按冒号切） */
export function firstTitleSentence(text) {
  const normalized = String(text || '').replace(/\r\n/g, '\n').trim();
  if (!normalized) return null;
  let best = null;
  let bestIdx = normalized.length;
  for (const sep of ['\n', '。', '！', '？']) {
    const idx = normalized.indexOf(sep);
    if (idx >= 0 && idx < bestIdx) {
      bestIdx = idx;
      best = normalized.slice(0, idx).trim();
    }
  }
  return (best || normalized).trim() || null;
}

/** 去掉标签后若仍有短标签式「xxx：正文」，只保留冒号前（列表标题用） */
function takeShortColonHead(text, maxHeadLen = 14) {
  const t = String(text || '').trim();
  if (!t) return t;
  for (const colon of ['：', ':']) {
    const idx = t.indexOf(colon);
    if (idx <= 0 || idx > maxHeadLen) continue;
    const head = t.slice(0, idx).trim();
    const tail = t.slice(idx + colon.length).trim();
    if (head && tail) return head;
  }
  return t;
}

export function truncateCursorListTitle(full, max = CURSOR_LIST_TITLE_MAX) {
  const t = String(full || '').trim();
  if (!t) return null;
  if (t.length <= max) return t;
  return `${t.slice(0, max - 1)}…`;
}

/** ai-title / IDE 命名：轻量清理，不截句 */
export function cursorTitleFromNamedSource(raw) {
  if (!raw || typeof raw !== 'string') return null;
  if (isGenericCursorTitle(raw)) return null;
  let t = stripQueryTags(raw).trim();
  if (!t) return null;
  t = stripMarkdownLite(t);
  let prev;
  do {
    prev = t;
    t = t.replace(TITLE_PREFIX_RE, '').trim();
  } while (t !== prev && t);
  const line = t.split(/\r?\n/)[0].trim();
  return line || null;
}

/** 首条 user_query 压成会话名（先去标签前缀，再取第一句，不按冒号截断） */
function isImagePlaceholderTitle(t) {
  const s = String(t || '').trim();
  if (!s) return false;
  if (/^\[Image\]/i.test(s)) return true;
  if (/^\[Image\]:/i.test(s)) return true;
  if (/The following images were provided/i.test(s)) return true;
  return false;
}

export function cursorTitleFromPrompt(raw) {
  if (!raw || typeof raw !== 'string') return null;
  if (isGenericCursorTitle(raw)) return null;
  let t = stripQueryTags(raw).trim();
  if (isImagePlaceholderTitle(t)) return null;
  if (!t) return null;
  t = stripMarkdownLite(t);
  let prev;
  do {
    prev = t;
    t = t.replace(TITLE_PREFIX_RE, '').trim();
  } while (t !== prev && t);
  t = firstTitleSentence(t) || t;
  t = takeShortColonHead(t);
  return t.trim() || null;
}

/**
 * 把首条 user_query 压成短标题（列表紧凑工具，限 40 字）。
 * @param {string} text
 * @param {number} [max]
 * @returns {string|null}
 */
export function compactCursorListTitle(text, max = CURSOR_LIST_TITLE_MAX) {
  const full = cursorTitleFromPrompt(text);
  return truncateCursorListTitle(full, max);
}

/** Cursor IDE / CLI 未重命名时的占位标题，不能当作列表展示名 */
function isGenericCursorTitle(title) {
  if (!title || typeof title !== 'string') return true;
  const t = title.trim();
  if (!t) return true;
  const lower = t.toLowerCase();
  if (lower === 'new agent' || lower === 'new chat') return true;
  if (lower === 'untitled' || lower === 'untitled chat') return true;
  if (/^new\s+agent(\s*\(\d+\))?$/i.test(t)) return true;
  if (/^new\s+chat(\s*\(\d+\))?$/i.test(t)) return true;
  // IDE 未命名时常用首条消息时间戳当 title
  if (/^(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday),/i.test(t)) return true;
  if (/\(\s*UTC[+-]?\d*\s*\)/i.test(t) && /\d{1,2}:\d{2}\s*(AM|PM)/i.test(t)) return true;
  if (/^\[Image\]/i.test(t)) return true;
  if (/^\[Image\]:/i.test(t)) return true;
  if (/The following images were provided/i.test(t)) return true;
  return false;
}

/** 列表用完整标题（兼容旧调用，有 CURSOR_TITLE_FULL_MAX 上限） */
export function formatCursorDisplayTitle(raw) {
  return capCursorTitleFull(cursorTitleFromNamedSource(raw) || cursorTitleFromPrompt(raw));
}

/** @typedef {'ai-title'|'acp'|'cli-name'|'prompt'|'uuid'} CursorTitleSource */

/**
 * @param {object} rec
 * @param {object} [extras]
 * @param {string|null} [extras.ideStoreTitle]
 * @param {string|null} [extras.cliStoreTitle]
 * @returns {{ title: string, titleFull: string, titleSource: CursorTitleSource }}
 */
export function pickCursorTitle(rec, extras = {}) {
  const { ideStoreTitle = null, cliStoreTitle = null } = extras;
  const steps = [
    { raw: rec.transcript?.aiTitle, source: 'ai-title', fn: cursorTitleFromNamedSource },
    { raw: ideStoreTitle, source: 'ai-title', fn: cursorTitleFromNamedSource },
    { raw: cliStoreTitle, source: 'ai-title', fn: cursorTitleFromNamedSource },
    { raw: rec.ide?.title, source: 'acp', fn: cursorTitleFromNamedSource },
    { raw: rec.cli?.name, source: 'cli-name', fn: cursorTitleFromNamedSource },
    { raw: rec.composer?.name, source: 'cli-name', fn: cursorTitleFromNamedSource },
    { raw: rec.transcript?.title, source: 'prompt', fn: cursorTitleFromPrompt },
    { raw: rec.transcript?.lastUser, source: 'prompt', fn: cursorTitleFromPrompt },
  ];
  for (const { raw, source, fn } of steps) {
    const titleFull = capCursorTitleFull(fn(raw));
    if (titleFull) {
      const title = truncateCursorListTitle(titleFull) || titleFull;
      return { title, titleFull, titleSource: source };
    }
  }
  const fb = `会话 ${rec.uuid.slice(0, 8)}`;
  return { title: fb, titleFull: fb, titleSource: 'uuid' };
}

export function isCursorDraftSession({ title, hasConversation, messageCount } = {}) {
  const t = String(title || '').trim();
  if (t.startsWith('Draft:')) return true;
  if (hasConversation === false) return true;
  if (messageCount === 0) return true;
  return false;
}

function transcriptLineRole(o) {
  if (o?.role === 'user' || o?.role === 'assistant') return o.role;
  if (o?.type === 'user') return 'user';
  if (o?.type === 'assistant') return 'assistant';
  return null;
}

/** 从 jsonl 文件头取 ai-title / 首条 user_query（列表标题用） */
async function readTranscriptLeadingTitle(filePath) {
  try {
    const fh = await fsp.open(filePath, 'r');
    const buf = Buffer.alloc(384_000);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    await fh.close();
    if (bytesRead <= 0) return { aiTitle: null, title: null, firstUserPlain: null };
    let aiTitle = null;
    let title = null;
    let firstUserPlain = null;
    for (const line of buf.subarray(0, bytesRead).toString('utf8').split('\n')) {
      if (!line.trim()) continue;
      let o;
      try { o = JSON.parse(line); } catch { continue; }
      if (o.type === 'ai-title' && o.aiTitle) {
        aiTitle = String(o.aiTitle).trim();
        if (title) break;
        continue;
      }
      if (transcriptLineRole(o) === 'user') {
        const text = extractText(o.message?.content);
        if (text) {
          const clean = userQueryPlain(text);
          if (clean && !firstUserPlain) firstUserPlain = clean;
          if (clean && !title) title = cursorTitleFromPrompt(clean);
          if (title && aiTitle) break;
        }
      }
    }
    return { aiTitle, title, firstUserPlain };
  } catch {
    return { aiTitle: null, title: null, firstUserPlain: null };
  }
}

const jsonFileCache = new Map();

async function readJson(filePath) {
  try {
    const st = await fsp.stat(filePath);
    const hit = jsonFileCache.get(filePath);
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.value;
    const value = JSON.parse(await fsp.readFile(filePath, 'utf8'));
    jsonFileCache.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, value });
    return value;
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

let sqliteMod = null;
let sqliteOk = null;

async function loadSqlite() {
  if (sqliteOk === false) return null;
  if (sqliteMod) return sqliteMod;
  try {
    sqliteMod = await import('node:sqlite');
    sqliteOk = true;
    return sqliteMod;
  } catch {
    sqliteOk = false;
    return null;
  }
}

function decodeHexMetaValue(hex) {
  try {
    const s = Buffer.from(String(hex || ''), 'hex').toString('utf8');
    return JSON.parse(s);
  } catch {
    return null;
  }
}

const chatsNameCache = new Map();

/** chats/store.db 的 meta 表里 name（hex JSON） */
async function readChatsNameFromStore(dirPath) {
  loadDiskListCache();
  const dbPath = path.join(dirPath, 'store.db');
  if (!fs.existsSync(dbPath)) return null;
  let st;
  try { st = await fsp.stat(dbPath); } catch { return null; }
  const cacheKey = `${dbPath}:${st.mtimeMs}:${st.size}`;
  if (chatsNameCache.has(cacheKey)) return chatsNameCache.get(cacheKey);
  const mod = await loadSqlite();
  if (!mod?.DatabaseSync) return null;
  const { DatabaseSync } = mod;
  let db;
  let found = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const rows = db.prepare('SELECT key, value FROM meta').all();
    for (const row of rows) {
      const k = String(row.key || '');
      if (k === 'name' || k === 'conversationName' || k === 'title') {
        const raw = row.value;
        if (typeof raw === 'string' && /^[0-9a-f]+$/i.test(raw)) {
          const o = decodeHexMetaValue(raw);
          if (typeof o?.name === 'string' && o.name.trim()) {
            found = o.name.trim();
            break;
          }
          if (typeof o === 'string' && o.trim()) {
            found = o.trim();
            break;
          }
        }
        if (Buffer.isBuffer(raw) || raw instanceof Uint8Array) {
          try {
            const text = Buffer.from(raw).toString('utf8');
            const o = JSON.parse(text);
            if (typeof o?.name === 'string' && o.name.trim()) {
              found = o.name.trim();
              break;
            }
          } catch { /* */ }
        }
      }
    }
    if (!found) {
      for (const row of rows) {
        const raw = row.value;
        if (typeof raw === 'string' && /^[0-9a-f]{20,}$/i.test(raw)) {
          const o = decodeHexMetaValue(raw);
          if (typeof o?.name === 'string' && o.name.trim()) {
            found = o.name.trim();
            break;
          }
        }
      }
    }
  } catch { /* */ } finally {
    try { db?.close(); } catch { /* */ }
  }
  chatsNameCache.set(cacheKey, found);
  return found;
}

/** store.db blobs 内 <title> / ai-title（限量扫描，避免全盘慢扫） */
const storeAiTitleCache = new Map();

async function readStoreBlobAiTitle(dirPath) {
  loadDiskListCache();
  if (!dirPath) return null;
  const dbPath = path.join(dirPath, 'store.db');
  if (!fs.existsSync(dbPath)) return null;
  let st;
  try {
    st = await fsp.stat(dbPath);
  } catch {
    return null;
  }
  const cacheKey = `${dbPath}:${st.mtimeMs}:${st.size}`;
  if (storeAiTitleCache.has(cacheKey)) return storeAiTitleCache.get(cacheKey);

  const mod = await loadSqlite();
  if (!mod?.DatabaseSync) {
    storeAiTitleCache.set(cacheKey, null);
    return null;
  }
  const { DatabaseSync } = mod;
  let db;
  let found = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const rows = db.prepare('SELECT data FROM blobs ORDER BY rowid DESC LIMIT 72').all();
    for (const row of rows) {
      const buf = row.data;
      if (!buf) continue;
      const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
      const utf = b.toString('utf8');
      const tag = utf.match(/<title>([\s\S]*?)<\/title>/i);
      if (tag?.[1]?.trim()) {
        found = tag[1].trim();
        break;
      }
      if (!utf.trim().startsWith('{')) continue;
      try {
        const o = JSON.parse(utf);
        if (o.type === 'ai-title' && o.aiTitle) {
          found = String(o.aiTitle).trim();
          break;
        }
        if (Array.isArray(o.content)) {
          for (const c of o.content) {
            if (c?.type === 'text' && c.text) {
              const inner = String(c.text).match(/<title>([\s\S]*?)<\/title>/i);
              if (inner?.[1]?.trim()) {
                found = inner[1].trim();
                break;
              }
            }
          }
          if (found) break;
        }
      } catch { /* */ }
    }
  } catch { /* */ } finally {
    try { db?.close(); } catch { /* */ }
  }
  storeAiTitleCache.set(cacheKey, found);
  return found;
}

export const CURSOR_RUNNING_WINDOW_MS = 2 * 60 * 60 * 1000;

/** 从文本块中从后往前找第一条可解析 JSON 行 */
function parseLastJsonLineFromTailText(text) {
  const lines = text.split('\n');
  let last = null;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line.trim()) continue;
    try {
      last = JSON.parse(line);
      break;
    } catch { /* 末尾可能为不完整行 */ }
  }
  return { last, hasPartialTail: text.length > 0 && !text.endsWith('\n') };
}

/** 读文件尾部最后一条可解析事件，判断是否已 turn_ended（允许末尾有不完整行） */
export async function readCursorTranscriptLastEvent(filePath) {
  try {
    const st = await fsp.stat(filePath);
    const readLen = Math.min(16 * 1024, st.size);
    if (readLen === 0) {
      return {
        turnEnded: false,
        lastEventType: null,
        hasPartialTail: false,
        mtimeMs: st.mtimeMs,
        size: st.size,
      };
    }
    const fh = await fsp.open(filePath, 'r');
    const buf = Buffer.alloc(readLen);
    await fh.read(buf, 0, readLen, st.size - readLen);
    await fh.close();
    const text = buf.toString('utf8');
    const { last, hasPartialTail } = parseLastJsonLineFromTailText(text);
    return {
      turnEnded: last?.type === 'turn_ended',
      lastEventType: last?.type || null,
      hasPartialTail,
      mtimeMs: st.mtimeMs,
      size: st.size,
    };
  } catch {
    return null;
  }
}

/** Agents 长轮次可能迟迟不写 jsonl，但会更新同目录 compaction。 */
export async function transcriptActivityMs(filePath, jsonlMtimeMs = 0) {
  let m = Number(jsonlMtimeMs) || 0;
  try {
    const st = await fsp.stat(filePath);
    if (st.mtimeMs > m) m = st.mtimeMs;
  } catch { /* */ }
  const compactionDir = path.join(path.dirname(filePath), 'compaction');
  try {
    const names = await fsp.readdir(compactionDir);
    for (const name of names) {
      try {
        const st = await fsp.stat(path.join(compactionDir, name));
        if (st.mtimeMs > m) m = st.mtimeMs;
      } catch { /* */ }
    }
  } catch { /* */ }
  return m;
}

/** Cursor transcript 文件会话状态：最后一条 turn_ended → 'idle'；否则仅当活动时间在窗口内 → 'running'；其余 'idle' */
export async function deriveCursorTranscriptState(filePath, { windowMs = CURSOR_RUNNING_WINDOW_MS } = {}) {
  const ev = await readCursorTranscriptLastEvent(filePath);
  if (!ev) return 'idle';
  const activityMs = await transcriptActivityMs(filePath, ev.mtimeMs);
  // 上一轮已经 turn_ended，但本轮还没写入 jsonl 时，compaction 会继续更新。
  const compactionAhead = activityMs > (ev.mtimeMs || 0) + 1500;
  if (ev.turnEnded === true && !compactionAhead) return 'idle';
  if (Date.now() - activityMs < windowMs) return 'running';
  return 'idle';
}

/** @type {Map<string, { mtimeMs: number, size: number, meta: object }>} */
const transcriptScanCache = new Map();
let diskListCacheLoaded = false;
let diskListCacheTimer = null;

function diskListCachePath() {
  return path.join(tetherDataDir(), 'cursor-list-cache.json');
}

function loadDiskListCache() {
  if (diskListCacheLoaded) return;
  diskListCacheLoaded = true;
  try {
    const raw = JSON.parse(fs.readFileSync(diskListCachePath(), 'utf8'));
    for (const [key, value] of Object.entries(raw.names || {})) chatsNameCache.set(key, value);
    for (const [key, value] of Object.entries(raw.blobs || {})) storeAiTitleCache.set(key, value);
    for (const [key, value] of Object.entries(raw.transcripts || {})) {
      if (value && typeof value === 'object') transcriptScanCache.set(key, value);
    }
  } catch { /* 没有缓存文件时照常扫描 */ }
}

function saveDiskListCache() {
  try {
    const names = Object.fromEntries(chatsNameCache);
    const blobs = Object.fromEntries(storeAiTitleCache);
    const transcripts = Object.fromEntries(transcriptScanCache);
    fs.mkdirSync(tetherDataDir(), { recursive: true });
    fs.writeFileSync(diskListCachePath(), JSON.stringify({ names, blobs, transcripts }), 'utf8');
  } catch { /* */ }
}

function scheduleDiskListCacheSave() {
  if (diskListCacheTimer) return;
  diskListCacheTimer = setTimeout(() => {
    diskListCacheTimer = null;
    saveDiskListCache();
  }, 200);
}

async function scanTranscript(filePath, projectKey) {
  loadDiskListCache();
  const st = await fsp.stat(filePath);
  const uuid = path.basename(filePath, '.jsonl');
  const activityMs = await transcriptActivityMs(filePath, st.mtimeMs);
  const hit = transcriptScanCache.get(filePath);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size && hit.activityMs === activityMs) {
    return { ...hit.meta, rel: relTime(hit.meta.lastActivityMs) };
  }

  const leading = await readTranscriptLeadingTitle(filePath);

  const readFrom = Math.max(0, st.size - 1_500_000);
  const fh = await fsp.open(filePath, 'r');
  const buf = Buffer.alloc(st.size - readFrom);
  await fh.read(buf, 0, buf.length, readFrom);
  await fh.close();
  const lines = buf.toString('utf8').split('\n');
  if (readFrom > 0) lines.shift();

  let aiTitle = leading.aiTitle;
  let title = leading.title;
  let lastUser = null;
  let lastAssistant = null;
  let lastTool = null;
  let lastTs = activityMs;
  let turnEnded = false;
  let lastStatus = null;
  let sawLast = false;

  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line.trim()) continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    if (!sawLast) {
      turnEnded = o.type === 'turn_ended';
      lastStatus = o.status || null;
      sawLast = true;
    }
    if (!aiTitle && o.type === 'ai-title' && o.aiTitle) aiTitle = o.aiTitle;
    const role = transcriptLineRole(o);
    const content = o.message?.content;
    const text = extractText(content);
    if (!lastUser && role === 'user' && text) {
      const clean = userQueryPlain(text).slice(0, 120);
      if (clean) lastUser = clean;
    }
    if (role === 'assistant') {
      if (!lastAssistant && text) lastAssistant = stripQueryTags(text).slice(0, 120);
      if (!lastTool && Array.isArray(content)) {
        for (let c = content.length - 1; c >= 0; c -= 1) {
          if (content[c]?.type === 'tool_use') {
            lastTool = { name: content[c].name, input: content[c].input };
            break;
          }
        }
      }
    }
    if (sawLast && lastUser && lastAssistant && lastTool) break;
  }

  const meta = {
    kind: 'transcript',
    uuid,
    projectKey,
    filePath,
    aiTitle,
    title: cursorTitleFromNamedSource(aiTitle) || title || `会话 ${uuid.slice(0, 8)}`,
    lastActivityMs: lastTs,
    firstUser: leading.firstUserPlain || null,
    lastUser,
    lastAssistant,
    lastTool,
    model: 'Cursor Agent',
    turnEnded,
    lastStatus,
    jsonlMtimeMs: st.mtimeMs,
    compactionAhead: activityMs > st.mtimeMs + 1500,
  };
  transcriptScanCache.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, activityMs, meta });
  return { ...meta, rel: relTime(lastTs) };
}

function lastPreviewFromTranscript(meta) {
  if (meta.lastTool?.name) {
    const name = meta.lastTool.name;
    const input = meta.lastTool.input || {};
    if (name === 'Bash' || name === 'Shell') {
      const cmd = input.command || input.cmd || '';
      return { kind: 'tool', text: `正在运行 ${String(cmd).slice(0, 80)}` };
    }
    if (name === 'Read' || name === 'read_file') {
      return { kind: 'tool', text: `正在读取 ${input.path || input.file_path || ''}` };
    }
    return { kind: 'tool', text: `${name}` };
  }
  if (meta.lastAssistant) return { kind: 'text', text: meta.lastAssistant };
  if (meta.lastUser) return { kind: 'text', text: meta.lastUser };
  return { kind: 'text', text: meta.title || '' };
}

async function pickTitleWithStore(rec) {
  if (cursorTitleFromNamedSource(rec.transcript?.aiTitle)) {
    return pickCursorTitle(rec);
  }
  const ideStoreTitle = rec.ide?.dir ? await readStoreBlobAiTitle(rec.ide.dir) : null;
  const cliStoreTitle = rec.cli?.dir ? await readStoreBlobAiTitle(rec.cli.dir) : null;
  return pickCursorTitle(rec, { ideStoreTitle, cliStoreTitle });
}

function pickCwd(rec) {
  return rec.ide?.cwd || rec.cli?.cwd || null;
}

/** chats meta 里的 cwd 经常是仓库子目录。有 projectKey 时回到项目根；否则向上找到最近的 git 根。 */
function liftCursorWorkspace(cwd, projectKey) {
  const decoded = projectKey ? decodeProjectKey(projectKey) : null;
  const start = decoded || cwd;
  if (!start) return null;
  let cur = path.resolve(String(start).replace(/\//g, path.sep));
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

function pickUpdatedAt(rec) {
  let m = 0;
  if (rec.ide) m = Math.max(m, rec.ide.updatedAtMs || 0);
  if (rec.cli) m = Math.max(m, rec.cli.updatedAtMs || 0);
  if (rec.transcript) m = Math.max(m, rec.transcript.lastActivityMs || 0);
  if (rec.composer) m = Math.max(m, rec.composer.lastUpdatedAt || 0);
  return m || Date.now();
}

const DISPATCH_PROMPT_HEAD_RE = /^(?:【执行】|\[backfill\])/i;

async function isDispatchedCursorRec(rec, dispatchedSet) {
  if (dispatchedSet.has(rec.uuid)) return true;
  const dir = rec.ide?.dir || rec.cli?.dir;
  if (dir) {
    const meta = await readJson(path.join(dir, 'meta.json'));
    if (meta?.isSubagent === true) return true;
  }
  const prompt = rec.transcript?.firstUser || rec.transcript?.lastUser;
  if (prompt && DISPATCH_PROMPT_HEAD_RE.test(String(prompt).trim())) return true;
  return false;
}

function classifyOrigin(rec, dispatchedSet, extraDispatched = false) {
  if (dispatchedSet.has(rec.uuid) || extraDispatched) return 'dispatched';
  if (rec.ide && !dispatchedSet.has(rec.uuid)) return 'ide';
  // 新版 Cursor / Agents 会话写在 ~/.cursor/chats；当前窗口里的对话还经常只落 agent-transcripts。
  if (rec.cli) return 'ide';
  if (rec.transcript) return 'ide';
  if (rec.composer) return 'ide';
  return 'cli';
}

/** @type {Map<string, { filePath: string, parentUuid: string, projectKey: string }> | null} */
let subagentTranscriptIndex = null;

/** 单次遍历 agent-transcripts，供列表与 findSubagent 复用 */
function buildSubagentTranscriptIndex() {
  const index = new Map();
  const root = cursorProjectsRoot();
  if (fs.existsSync(root)) {
    for (const projectKey of fs.readdirSync(root)) {
      const transcripts = path.join(root, projectKey, 'agent-transcripts');
      if (!fs.existsSync(transcripts)) continue;
      for (const parentUuid of fs.readdirSync(transcripts)) {
        if (!CURSOR_UUID_RE.test(parentUuid)) continue;
        const subDir = path.join(transcripts, parentUuid, 'subagents');
        if (!fs.existsSync(subDir)) continue;
        let files;
        try { files = fs.readdirSync(subDir); } catch { continue; }
        for (const f of files) {
          if (!f.endsWith('.jsonl')) continue;
          const childUuid = path.basename(f, '.jsonl');
          if (!CURSOR_UUID_RE.test(childUuid)) continue;
          if (!index.has(childUuid)) {
            index.set(childUuid, {
              filePath: path.join(subDir, f),
              parentUuid,
              projectKey,
            });
          }
        }
      }
    }
  }
  subagentTranscriptIndex = index;
  return index;
}

function getSubagentTranscriptIndex() {
  if (subagentTranscriptIndex && Date.now() - subagentIndexAt < 4000) return subagentTranscriptIndex;
  const index = buildSubagentTranscriptIndex();
  subagentIndexAt = Date.now();
  return index;
}

/** subagent 目录反查得到的父 uuid，列表需保留父会话以免子 Agent 成孤儿 */
function getSubagentParentUuidSet() {
  const parents = new Set();
  for (const { parentUuid } of getSubagentTranscriptIndex().values()) {
    parents.add(parentUuid);
  }
  return parents;
}

let subagentIndexAt = 0;

export function resetSubagentTranscriptIndex() {
  subagentTranscriptIndex = null;
  subagentIndexAt = 0;
}

/** @returns {{ filePath: string, parentUuid: string, projectKey: string } | null} */
export function findSubagentTranscriptPath(uuid) {
  if (!CURSOR_UUID_RE.test(uuid)) return null;
  return getSubagentTranscriptIndex().get(uuid) || null;
}

async function readDraftHints(rec) {
  const dir = rec.ide?.dir || rec.cli?.dir || null;
  let hasConversation;
  let messageCount;
  if (dir) {
    const meta = await readJson(path.join(dir, 'meta.json'));
    if (meta && Object.prototype.hasOwnProperty.call(meta, 'hasConversation')) {
      hasConversation = meta.hasConversation;
    }
    if (meta && typeof meta.messageCount === 'number') messageCount = meta.messageCount;
  }
  if (messageCount == null && rec.transcript) {
    const hasContent = Boolean(
      rec.transcript.lastUser || rec.transcript.lastAssistant || rec.transcript.lastTool,
    );
    messageCount = hasContent ? 1 : 0;
  }
  const rawTitle = rec.ide?.title || rec.cli?.name || rec.composer?.name || rec.transcript?.title || rec.transcript?.aiTitle;
  if (rec.composer && messageCount == null) messageCount = rec.composer.name ? 1 : 0;
  return { title: rawTitle, hasConversation, messageCount };
}

async function scanSubagentRows(ctx) {
  const rows = [];
  const subagentParentUuids = getSubagentParentUuidSet();
  const { resolveCursorWorkspace } = await import('./cursor-send.js');
  for (const [childUuid, { filePath: fp, parentUuid, projectKey }] of getSubagentTranscriptIndex()) {
    if (ctx.dispatchedIds.has(childUuid)) continue;
    // 嵌套父 subagent 若在 merged 里会走主循环，避免重复一行
    if (subagentParentUuids.has(childUuid) && ctx.mergedUuids?.has(childUuid)) continue;
    try {
      const tr = await scanTranscript(fp, projectKey);
      let { title, titleFull, titleSource } = pickCursorTitle({
        uuid: childUuid,
        transcript: { aiTitle: tr.aiTitle, title: tr.title, lastUser: tr.lastUser },
      });
      if (titleSource === 'uuid') {
        titleFull = `子 Agent ${childUuid.slice(0, 8)}`;
        title = titleFull;
      }
      if (isCursorDraftSession({ title })) continue;
      const updatedAtMs = tr.lastActivityMs || (await fsp.stat(fp)).mtimeMs;
      ctx.seenScanPaths.add(fp);
      const parentId = formatCursorSessionId(parentUuid);
      // 自己也是 subagent、但另有子 agent 时须出现在顶层，否则子项 parentId 无处可挂
      const nestedParent = subagentParentUuids.has(childUuid);
      rows.push({
        id: formatCursorSessionId(childUuid),
        kind: 'cursor',
        tool: 'cursor',
        title,
        titleFull,
        titleSource,
        model: nestedParent ? (tr.model || 'Cursor CLI') : '子 Agent',
        cwd: resolveCursorWorkspace(projectKey) || '—',
        repo: null,
        gitBranch: '—',
        origin: nestedParent ? 'cli' : 'subagent',
        parentId: nestedParent ? null : parentId,
        readOnly: true,
        sources: ['subagent'],
        state: (() => {
          const liveWindowMs = CURSOR_RUNNING_WINDOW_MS;
          const ended = tr.turnEnded === true && tr.compactionAhead !== true;
          return !ended && (Date.now() - updatedAtMs < liveWindowMs) ? 'live' : 'done';
        })(),
        live: false,
        liveStatus: null,
        pendingApprovals: 0,
        last: lastPreviewFromTranscript(tr),
        rel: relTime(updatedAtMs),
        lastActivityMs: updatedAtMs,
        canSend: false,
        filePath: fp,
        rawUuid: childUuid,
      });
    } catch { /* */ }
  }
  return rows;
}

/** 只读文件前 maxBytes 字节为 utf8，避免对大 jsonl 做 readFileSync 全文。 */
export function readHeadUtf8(filePath, maxBytes) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(Math.max(0, maxBytes));
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    return buf.toString('utf8', 0, n);
  } catch {
    return '';
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* */ }
    }
  }
}

/** 按真实文件系统逐段解析：每段先原样试，不匹配再试「加下划线 / 去掉下划线」变体。
 *  Cursor 的 projectKey 会把路径里的 `_` 去掉（D:\work\My_App → d-work-My-App），逐段校正才能还原。 */
export function decodeProjectKey(projectKey) {
  const m = String(projectKey || '').match(/^([a-zA-Z])-(.+)$/);
  if (!m) return null;
  const drive = `${m[1].toUpperCase()}:`;
  const parts = m[2].split('-').filter(Boolean);
  if (parts.length < 2) return null;

  const variants = (seg) => {
    const out = [seg];
    if (!seg.startsWith('_')) out.push(`_${seg}`);
    // 全大写目录名也尝试原样；大小写不敏感在 Windows 上由 fs 处理
    return out;
  };

  let cur = `${drive}\\`;
  let matched = 0;
  let index = 0;
  while (index < parts.length) {
    let next = null;
    let used = 0;
    for (let end = parts.length; end > index; end -= 1) {
      const seg = parts.slice(index, end).join('-');
      for (const v of variants(seg)) {
        const cand = path.join(cur, v);
        try {
          if (fs.existsSync(cand) && fs.statSync(cand).isDirectory()) {
            next = cand;
            used = end - index;
            break;
          }
        } catch { /* */ }
      }
      if (next) break;
    }
    if (!next) {
      // 连字符目录名要整段拼回去。拼不出来才放弃，避免把 hash 误判成路径。
      return null;
    }
    cur = next;
    index += used;
    matched += 1;
  }
  return matched >= 2 ? cur : null;
}

/** 从 cursor 的 ~/.cursor/projects/<key>/ 里找可能的 workspace 线索 */
export function workspaceFromProjectDir(root) {
  // a) 新版：repo.json 里可能带 workspace / path 字段
  try {
    const repo = JSON.parse(fs.readFileSync(path.join(root, 'repo.json'), 'utf8'));
    for (const k of ['workspace', 'workspacePath', 'path', 'root', 'folder']) {
      if (typeof repo[k] === 'string' && fs.existsSync(repo[k])) return repo[k];
    }
  } catch { /* */ }

  // b) 旧版：terminals/*.txt 里的 cwd
  const termDir = path.join(root, 'terminals');
  try {
    const candidates = [];
    for (const f of fs.readdirSync(termDir)) {
      if (!f.endsWith('.txt')) continue;
      const head = readHeadUtf8(path.join(termDir, f), 2000);
      const m = head.match(/^cwd:\s*(.+)$/m);
      if (!m) continue;
      const cwd = m[1].trim().replace(/^"|"$/g, '');
      if (cwd && fs.existsSync(cwd)) candidates.push(cwd);
    }
    if (candidates.length) {
      const scored = candidates.map((cwd) => {
        let score = 0;
        if (fs.existsSync(path.join(cwd, '.git'))) score += 10;
        score -= cwd.split(/[/\\]/).length;
        return { cwd, score };
      });
      scored.sort((a, b) => b.score - a.score);
      return scored[0].cwd;
    }
  } catch { /* */ }

  // c) agent-transcripts 里第一条 user 消息的 cwd 字段（部分版本会写）
  try {
    const tr = path.join(root, 'agent-transcripts');
    for (const dir of fs.readdirSync(tr).slice(0, 6)) {
      const d = path.join(tr, dir);
      let st;
      try { st = fs.statSync(d); } catch { continue; }
      if (!st.isDirectory()) continue;
      for (const f of fs.readdirSync(d)) {
        if (!f.endsWith('.jsonl') || f.includes('subagent')) continue;
        const head = readHeadUtf8(path.join(d, f), 4096);
        const m = head.match(/"cwd"\s*:\s*"([^"]+)"/);
        if (m && fs.existsSync(m[1].replace(/\\\\/g, '\\'))) return m[1].replace(/\\\\/g, '\\');
      }
    }
  } catch { /* */ }

  return null;
}

/**
 * 从 acp / chats 的 meta 反查 workspace
 */
export function workspacePathMatches(cwd, workspace) {
  const norm = (p) => String(p || '').replace(/\//g, '\\').replace(/\\+/g, '\\').replace(/\\+$/, '').toLowerCase();
  const got = norm(cwd);
  const want = norm(workspace);
  if (!got || !want) return false;
  return got === want || got.startsWith(`${want}\\`) || want.startsWith(`${got}\\`);
}

export function findWorkspaceByUuid(uuid, { allowDefault = true } = {}) {
  const acpDir = path.join(acpSessionsRoot(), uuid);
  try {
    const meta = JSON.parse(fs.readFileSync(path.join(acpDir, 'meta.json'), 'utf8'));
    if (meta?.cwd && fs.existsSync(meta.cwd)) return meta.cwd;
  } catch { /* */ }

  const chatsRoot = cursorChatsRoot();
  try {
    let best = null;
    for (const hash of fs.readdirSync(chatsRoot)) {
      const dir = path.join(chatsRoot, hash, uuid);
      const metaPath = path.join(dir, 'meta.json');
      if (!fs.existsSync(metaPath)) continue;
      try {
        const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
        const cwd = meta?.cwd;
        const t = meta?.updatedAtMs || 0;
        if (cwd && fs.existsSync(cwd)) {
          if (!best || t > best.t) best = { cwd, t };
        }
      } catch { /* */ }
    }
    if (best) return best.cwd;
  } catch { /* */ }

  // transcript-only 会话（只有 agent-transcripts/<projectKey>/...）：从 projectKey 反推工作区
  try {
    const hit = findTranscriptPaths(uuid)[0];
    if (hit?.projectKey) {
      const root = path.join(cursorProjectsRoot(), hit.projectKey);
      const fromDir = workspaceFromProjectDir(root);
      if (fromDir) return fromDir;
      const decoded = decodeProjectKey(hit.projectKey);
      if (decoded) return decoded;
    }
  } catch { /* */ }
  // 最后兜底：环境变量。新建会话核对仓库时不能走这条，否则空 cwd 会被当成目标仓库。
  if (allowDefault && process.env.TETHER_DEFAULT_WORKSPACE && fs.existsSync(process.env.TETHER_DEFAULT_WORKSPACE)) {
    return process.env.TETHER_DEFAULT_WORKSPACE;
  }

  return null;
}

export function findTranscriptPaths(uuid) {
  const out = [];
  const root = cursorProjectsRoot();
  if (!fs.existsSync(root)) return out;
  for (const projectKey of fs.readdirSync(root)) {
    const transcripts = path.join(root, projectKey, 'agent-transcripts');
    if (!fs.existsSync(transcripts)) continue;
    for (const d of fs.readdirSync(transcripts)) {
      const fp = path.join(transcripts, d, `${uuid}.jsonl`);
      if (fs.existsSync(fp)) out.push({ projectKey, filePath: fp });
    }
  }
  return out;
}

/**
 * 解析存储位置：acp > chats > transcript（只读）
 */
export function resolveCursorStorage(uuid) {
  const acpDir = path.join(acpSessionsRoot(), uuid);
  if (fs.existsSync(path.join(acpDir, 'store.db')) || fs.existsSync(path.join(acpDir, 'meta.json'))) {
    return { kind: 'acp', acpDir, acpUuid: uuid };
  }
  const chatsRoot = cursorChatsRoot();
  try {
    for (const hash of fs.readdirSync(chatsRoot)) {
      const dir = path.join(chatsRoot, hash, uuid);
      if (fs.existsSync(path.join(dir, 'store.db')) || fs.existsSync(path.join(dir, 'meta.json'))) {
        return { kind: 'chats', chatsDir: dir, workspaceHash: hash };
      }
    }
  } catch { /* */ }
  const transcripts = findTranscriptPaths(uuid);
  if (transcripts.length) {
    const best = transcripts[0];
    return { kind: 'transcript', filePath: best.filePath, projectKey: best.projectKey };
  }
  if (composerUuidSet.has(uuid) || composerExistsSync(uuid)) return { kind: 'composer', uuid };
  return null;
}

export function findSessionFileForCursor(sessionId) {
  const uuid = extractCursorUuid(sessionId);
  if (!uuid) return null;

  const sub = findSubagentTranscriptPath(uuid);
  if (sub) {
    return {
      tool: 'cursor',
      filePath: sub.filePath,
      sessionId: formatCursorSessionId(uuid),
      projectKey: sub.projectKey,
      subagent: true,
      parentUuid: sub.parentUuid,
    };
  }

  const storage = resolveCursorStorage(uuid);
  if (!storage) return null;

  const canonicalId = formatCursorSessionId(uuid);
  if (storage.kind === 'acp') {
    const mirror = findTranscriptPaths(uuid)[0]?.filePath || null;
    if (mirror) {
      return {
        tool: 'cursor',
        filePath: mirror,
        sessionId: canonicalId,
        acpMirror: true,
        acpUuid: uuid,
      };
    }
    return {
      tool: 'cursor',
      filePath: null,
      sessionId: canonicalId,
      acpOnly: true,
      acpUuid: uuid,
    };
  }
  if (storage.kind === 'chats') {
    const mirror = findTranscriptPaths(uuid)[0]?.filePath || null;
    if (mirror) {
      return { tool: 'cursor', filePath: mirror, sessionId: canonicalId, projectKey: null };
    }
    return {
      tool: 'cursor',
      filePath: null,
      sessionId: canonicalId,
      chatsOnly: true,
      acpUuid: uuid,
      chatsDir: storage.chatsDir,
    };
  }
  if (storage.kind === 'composer') {
    return {
      tool: 'cursor',
      filePath: null,
      sessionId: canonicalId,
      composerOnly: true,
      acpUuid: uuid,
    };
  }
  return {
    tool: 'cursor',
    filePath: storage.filePath,
    sessionId: canonicalId,
    projectKey: storage.projectKey,
  };
}

/** 兼容旧 cursor:projectKey:uuid */
export function findSessionFileLegacy(sessionId) {
  if (!sessionId.startsWith('cursor:')) return null;
  const uuid = extractCursorUuid(sessionId);
  if (uuid) {
    const modern = findSessionFileForCursor(sessionId);
    if (modern) return modern;
  }
  const parts = sessionId.split(':');
  const projectKey = parts[1];
  const rawId = parts.slice(2).join(':');
  const root = path.join(cursorProjectsRoot(), projectKey, 'agent-transcripts');
  if (!fs.existsSync(root)) return null;
  for (const d of fs.readdirSync(root)) {
    const fp = path.join(root, d, `${rawId}.jsonl`);
    if (fs.existsSync(fp)) {
      return { tool: 'cursor', filePath: fp, sessionId };
    }
  }
  return null;
}

/**
 * 扫描三类来源并按 uuid 归并
 * @returns {Promise<Map<string, object>>}
 */
async function mapPool(items, limit, worker) {
  const out = new Array(items.length);
  let next = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) || 0 }, async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      out[index] = await worker(items[index], index);
    }
  });
  await Promise.all(runners);
  return out;
}

let mergedRecordsCache = null;
let mergedRecordsCacheAt = 0;
const composerUuidSet = new Set();

function composerExistsSync(uuid) {
  try {
    const require = createRequire(import.meta.url);
    const { DatabaseSync } = require('node:sqlite');
    const dbPath = process.env.TETHER_CURSOR_DB
      || path.join(os.homedir(), 'AppData', 'Roaming', 'Cursor', 'User', 'globalStorage', 'state.vscdb');
    if (!fs.existsSync(dbPath)) return false;
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const row = db.prepare('SELECT 1 AS ok FROM cursorDiskKV WHERE key = ?').get(`composerData:${uuid}`);
      if (row) composerUuidSet.add(uuid);
      return Boolean(row);
    } finally {
      db.close();
    }
  } catch {
    return false;
  }
}

async function scanMergedRecords() {
  loadDiskListCache();
  if (mergedRecordsCache && Date.now() - mergedRecordsCacheAt < 2500) return mergedRecordsCache;
  const byUuid = new Map();

  const ensure = (uuid) => {
    if (!byUuid.has(uuid)) {
      byUuid.set(uuid, { uuid, ide: null, cli: null, transcript: null, cliDirs: [] });
    }
    return byUuid.get(uuid);
  };

  // 1) acp-sessions
  try {
    for (const uuid of await fsp.readdir(acpSessionsRoot())) {
      if (!CURSOR_UUID_RE.test(uuid)) continue;
      const dir = path.join(acpSessionsRoot(), uuid);
      try {
        const st = await fsp.stat(dir);
        if (!st.isDirectory()) continue;
      } catch { continue; }
      const hasStore = fs.existsSync(path.join(dir, 'store.db'));
      const hasMeta = fs.existsSync(path.join(dir, 'meta.json'));
      if (!hasStore && !hasMeta) continue;
      const meta = await readJson(path.join(dir, 'meta.json'));
      let ideTitle = meta?.title || meta?.name || null;
      if (!ideTitle) {
        ideTitle = await readChatsNameFromStore(dir);
      }
      const rec = ensure(uuid);
      rec.ide = {
        title: ideTitle,
        cwd: meta?.cwd || null,
        updatedAtMs: await dirMtimeMs(dir),
        dir,
      };
    }
  } catch { /* */ }

  // 2) chats
  try {
    const chatsRoot = cursorChatsRoot();
    for (const hash of await fsp.readdir(chatsRoot)) {
      const hashDir = path.join(chatsRoot, hash);
      let st;
      try { st = await fsp.stat(hashDir); } catch { continue; }
      if (!st.isDirectory()) continue;
      await new Promise((resolve) => setImmediate(resolve));
      for (const uuid of await fsp.readdir(hashDir)) {
        if (!CURSOR_UUID_RE.test(uuid)) continue;
        const dir = path.join(hashDir, uuid);
        try {
          const dst = await fsp.stat(dir);
          if (!dst.isDirectory()) continue;
        } catch { continue; }
        const meta = await readJson(path.join(dir, 'meta.json'));
        const metaName = typeof meta?.name === 'string' && meta.name.trim()
          ? meta.name.trim()
          : (typeof meta?.title === 'string' && meta.title.trim() ? meta.title.trim() : '');
        const name = metaName || await readChatsNameFromStore(dir);
        const rec = ensure(uuid);
        const updatedAtMs = meta?.updatedAtMs || await dirMtimeMs(dir);
        const entry = {
          name,
          cwd: meta?.cwd || null,
          updatedAtMs,
          createdAtMs: meta?.createdAtMs || updatedAtMs,
          hasConversation: meta && Object.prototype.hasOwnProperty.call(meta, 'hasConversation')
            ? meta.hasConversation
            : undefined,
          dir,
          workspaceHash: hash,
        };
        rec.cliDirs.push(entry);
        if (!rec.cli || updatedAtMs >= rec.cli.updatedAtMs) {
          rec.cli = entry;
        }
      }
    }
  } catch { /* */ }

  // 3) agent-transcripts
  try {
    const root = cursorProjectsRoot();
    for (const projectKey of await fsp.readdir(root)) {
      const transcripts = path.join(root, projectKey, 'agent-transcripts');
      let dirs = [];
      try { dirs = await fsp.readdir(transcripts); } catch { continue; }
      await new Promise((resolve) => setImmediate(resolve));
      for (const d of dirs) {
        const dir = path.join(transcripts, d);
        try {
          const dst = await fsp.stat(dir);
          if (!dst.isDirectory()) continue;
        } catch { continue; }
        const files = (await fsp.readdir(dir)).filter((f) => f.endsWith('.jsonl') && !f.includes('subagent'));
        const jobs = [];
        for (const f of files) {
          const fp = path.join(dir, f);
          const uuid = path.basename(f, '.jsonl');
          if (!CURSOR_UUID_RE.test(uuid)) continue;
          jobs.push({ fp, uuid });
        }
        const scanned = await mapPool(jobs, 8, async (job) => {
          try {
            return { uuid: job.uuid, tr: await scanTranscript(job.fp, projectKey) };
          } catch {
            return null;
          }
        });
        for (const hit of scanned) {
          if (!hit) continue;
          const rec = ensure(hit.uuid);
          if (!rec.transcript || hit.tr.lastActivityMs >= rec.transcript.lastActivityMs) {
            rec.transcript = hit.tr;
          }
        }
      }
    }
  } catch { /* */ }

  try {
    const { listComposerSessionIndex } = await import('./cursor-composer.js');
    const composers = await listComposerSessionIndex();
    const recentBefore = Date.now() - 14 * 24 * 3600 * 1000;
    composerUuidSet.clear();
    for (const item of composers) composerUuidSet.add(item.uuid);
    for (const item of composers) {
      if (byUuid.has(item.uuid)) {
        byUuid.get(item.uuid).composer = item;
        continue;
      }
      if (!item.lastUpdatedAt || item.lastUpdatedAt < recentBefore) continue;
      if (!item.name) continue;
      const rec = ensure(item.uuid);
      rec.composer = item;
    }
  } catch { /* 会话库读失败时仍返回已扫到的会话 */ }

  mergedRecordsCache = byUuid;
  mergedRecordsCacheAt = Date.now();
  return byUuid;
}

/**
 * @param {object} ctx
 * @param {Set<string>} ctx.dispatchedIds
 * @param {Map<string, number>} ctx.pendingBySession
 * @param {Map<string, string|null>} ctx.workspaceBranches
 * @param {(ws: string) => Promise<string|null>} ctx.readGitBranch
 * @param {Set<string>} ctx.seenScanPaths
 */
export async function buildCursorListSessions(ctx) {
  const { resolveCursorWorkspace } = await import('./cursor-send.js');
  loadDiskListCache();
  const subagentUuids = getSubagentTranscriptIndex();
  const subagentParentUuids = getSubagentParentUuidSet();
  const merged = await scanMergedRecords();
  ctx.mergedUuids = new Set(merged.keys());
  const rows = [];

  for (const rec of merged.values()) {
    if (subagentUuids.has(rec.uuid) && !subagentParentUuids.has(rec.uuid)) continue;
    const draftHints = await readDraftHints(rec);
    const id = formatCursorSessionId(rec.uuid);
    const picked = await pickTitleWithStore(rec);
    const { title, titleFull, titleSource } = picked;
    const draftPayload = { ...draftHints, title: draftHints.title || titleFull };
    if (isCursorDraftSession(draftPayload) && !subagentParentUuids.has(rec.uuid)) continue;

    const cwd = pickCwd(rec);
    const workspace = liftCursorWorkspace(cwd, rec.transcript?.projectKey)
      || (rec.transcript?.projectKey ? resolveCursorWorkspace(rec.transcript.projectKey) : null)
      || cwd;
    const updatedAtMs = pickUpdatedAt(rec);
    const sources = [];
    if (rec.ide) sources.push('ide');
    if (rec.cli) sources.push('cli');
    if (rec.transcript) sources.push('transcript');

    const extraDispatched = await isDispatchedCursorRec(rec, ctx.dispatchedIds);
    if (rows.length > 0 && rows.length % 12 === 0) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    const origin = classifyOrigin(rec, ctx.dispatchedIds, extraDispatched);
    const readOnly = origin === 'dispatched';
    const canSend = !readOnly && Boolean(workspace);

    let gitBranch = '—';
    if (workspace) {
      if (!ctx.workspaceBranches.has(workspace)) {
        ctx.workspaceBranches.set(workspace, await ctx.readGitBranch(workspace));
      }
      gitBranch = ctx.workspaceBranches.get(workspace) || '—';
    }

    const wait = ctx.pendingBySession.get(id)
      || ctx.pendingBySession.get(rec.uuid)
      || ctx.pendingBySession.get(`${LEGACY_ACP_PREFIX}${rec.uuid}`)
      || 0;
    const liveWindowMs = CURSOR_RUNNING_WINDOW_MS;
    const ended = rec.transcript?.turnEnded === true && rec.transcript?.compactionAhead !== true;
    let state = !ended && (Date.now() - updatedAtMs < liveWindowMs) ? 'live' : 'done';
    if (wait) state = 'wait';

    const last = rec.transcript
      ? lastPreviewFromTranscript(rec.transcript)
      : { kind: 'text', text: title };

    if (rec.transcript?.filePath) ctx.seenScanPaths.add(rec.transcript.filePath);

    const modelLabel = origin === 'ide'
      ? 'Cursor IDE'
      : (origin === 'dispatched' ? 'Tether' : (rec.transcript?.model || 'Cursor CLI'));

    const selfSubagent = findSubagentTranscriptPath(rec.uuid);
    const rowParentId = selfSubagent ? formatCursorSessionId(selfSubagent.parentUuid) : null;

    rows.push({
      id,
      kind: 'cursor',
      tool: 'cursor',
      title,
      titleFull,
      titleSource,
      model: modelLabel,
      cwd: workspace || '—',
      repo: null,
      gitBranch,
      origin,
      parentId: rowParentId,
      readOnly,
      sources,
      state,
      live: state === 'live',
      liveStatus: state,
      pendingApprovals: wait,
      last,
      rel: relTime(updatedAtMs),
      lastActivityMs: updatedAtMs,
      canSend,
      filePath: rec.transcript?.filePath || null,
      rawUuid: rec.uuid,
    });
  }

  rows.push(...(await scanSubagentRows(ctx)));
  scheduleDiskListCacheSave();

  rows.sort((a, b) => b.lastActivityMs - a.lastActivityMs);
  return rows;
}

async function transcriptMetaForUuid(uuid) {
  const hit = findTranscriptPaths(uuid)[0];
  if (!hit) return null;
  try {
    return await scanTranscript(hit.filePath, hit.projectKey);
  } catch {
    return null;
  }
}

export async function getAcpMetaForSession(sessionId) {
  const uuid = extractCursorUuid(sessionId);
  if (!uuid) return null;
  const transcript = await transcriptMetaForUuid(uuid);
  const acpDir = path.join(acpSessionsRoot(), uuid);
  const acpMeta = await readJson(path.join(acpDir, 'meta.json'));
  const hasAcp = acpMeta || fs.existsSync(path.join(acpDir, 'store.db'));
  if (hasAcp) {
    let storeName = null;
    if (!acpMeta?.title && !acpMeta?.name) {
      storeName = await readChatsNameFromStore(acpDir);
    }
    const picked = await pickTitleWithStore({
      uuid,
      ide: { title: acpMeta?.title || acpMeta?.name || storeName, dir: acpDir },
      cli: null,
      transcript,
    });
    return {
      uuid,
      title: picked.title,
      titleFull: picked.titleFull,
      titleSource: picked.titleSource,
      cwd: acpMeta?.cwd || findWorkspaceByUuid(uuid),
      lastActivityMs: await dirMtimeMs(acpDir),
    };
  }
  const storage = resolveCursorStorage(uuid);
  if (storage?.kind === 'chats') {
    const meta = await readJson(path.join(storage.chatsDir, 'meta.json'));
    const name = await readChatsNameFromStore(storage.chatsDir);
    const picked = await pickTitleWithStore({
      uuid,
      ide: null,
      cli: { name, dir: storage.chatsDir },
      transcript,
    });
    return {
      uuid,
      title: picked.title,
      titleFull: picked.titleFull,
      titleSource: picked.titleSource,
      cwd: meta?.cwd || null,
      lastActivityMs: meta?.updatedAtMs || await dirMtimeMs(storage.chatsDir),
    };
  }
  if (transcript) {
    const picked = pickCursorTitle({ uuid, ide: null, cli: null, transcript });
    return {
      uuid,
      title: picked.title,
      titleFull: picked.titleFull,
      titleSource: picked.titleSource,
      cwd: null,
      lastActivityMs: transcript.lastActivityMs || 0,
    };
  }
  return null;
}

/** 列出某时刻之后新建的 Cursor chats 会话，供手机新建会话回填 id。 */
export async function listCursorChatsCreatedAfter(sinceMs) {
  const out = [];
  const root = cursorChatsRoot();
  let hashes = [];
  try { hashes = await fsp.readdir(root); } catch { return out; }
  for (const hash of hashes) {
    const hashDir = path.join(root, hash);
    let inner = [];
    try { inner = await fsp.readdir(hashDir); } catch { continue; }
    for (const uuid of inner) {
      if (!CURSOR_UUID_RE.test(uuid)) continue;
      const dir = path.join(hashDir, uuid);
      const meta = await readJson(path.join(dir, 'meta.json'));
      let createdAtMs = Number(meta?.createdAtMs || 0);
      if (!createdAtMs) {
        try { createdAtMs = (await fsp.stat(dir)).birthtimeMs || (await fsp.stat(dir)).ctimeMs; } catch { createdAtMs = 0; }
      }
      if (createdAtMs + 2000 < sinceMs) continue;
      out.push({
        uuid,
        id: formatCursorSessionId(uuid),
        cwd: meta?.cwd || findWorkspaceByUuid(uuid, { allowDefault: false }),
        createdAtMs,
        hasConversation: meta?.hasConversation,
        title: meta?.name || meta?.title || null,
      });
    }
  }
  try {
    const projectsRoot = cursorProjectsRoot();
    for (const projectKey of await fsp.readdir(projectsRoot)) {
      const transcripts = path.join(projectsRoot, projectKey, 'agent-transcripts');
      let dirs = [];
      try { dirs = await fsp.readdir(transcripts); } catch { continue; }
      for (const uuid of dirs) {
        if (!CURSOR_UUID_RE.test(uuid)) continue;
        if (out.some((row) => row.uuid === uuid)) continue;
        const dir = path.join(transcripts, uuid);
        let createdAtMs = 0;
        try {
          const st = await fsp.stat(dir);
          createdAtMs = st.birthtimeMs || st.ctimeMs || st.mtimeMs;
        } catch { continue; }
        if (createdAtMs + 2000 < sinceMs) continue;
        const projectRoot = path.join(projectsRoot, projectKey);
        out.push({
          uuid,
          id: formatCursorSessionId(uuid),
          cwd: decodeProjectKey(projectKey) || workspaceFromProjectDir(projectRoot) || null,
          createdAtMs,
          hasConversation: true,
          title: null,
        });
      }
    }
  } catch { /* */ }

  out.sort((a, b) => b.createdAtMs - a.createdAtMs);
  return out;
}

export function clearCursorStoreCaches() {
  transcriptScanCache.clear();
  storeAiTitleCache.clear();
  jsonFileCache.clear();
  chatsNameCache.clear();
  mergedRecordsCache = null;
  mergedRecordsCacheAt = 0;
  diskListCacheLoaded = true;
  resetSubagentTranscriptIndex();
}