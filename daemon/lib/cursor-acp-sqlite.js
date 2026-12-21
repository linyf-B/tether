import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';

let sqliteOk = null;
/** @type {typeof import('node:sqlite') | null} */
let sqliteMod = null;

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

function acpDbPath(uuid) {
  return path.join(os.homedir(), '.cursor', 'acp-sessions', uuid, 'store.db');
}

function extractUserQuery(text) {
  const t = String(text || '');
  const m = t.match(/<user_query>([\s\S]*?)<\/user_query>/i);
  if (m) return m[1].trim();
  return t
    .replace(/<\/?timestamp>[\s\S]*?<\/timestamp>/gi, '')
    .replace(/<\/?user_query>/gi, '')
    .trim();
}

function effectiveToolName(name, input = {}) {
  if (input?.toolName) return String(input.toolName);
  return String(name || '');
}

function toolKind(name, input = {}) {
  const eff = effectiveToolName(name, input);
  const n = eff.toLowerCase();
  if (n.includes('websearch') || n.includes('semanticsearch') || n === 'search') return 'search';
  if (n.includes('bash') || n.includes('shell') || n === 'task') return 'bash';
  if (n.includes('read') || n.includes('grep') || n.includes('glob') || n.includes('readlints')) return 'read';
  if (n.includes('edit') || n.includes('write') || n.includes('apply') || n.includes('strreplace')) return 'edit';
  if (input?.namespace) return 'tool';
  return 'tool';
}

function toolCmd(name, input = {}) {
  const eff = effectiveToolName(name, input);
  if (input.toolName) return String(input.toolName);
  if (input.query) return String(input.query).slice(0, 120);
  if (input.command) return String(input.command);
  if (input.cmd) return String(input.cmd);
  if (input.path || input.file_path || input.filePath || input.target_file) {
    return String(input.path || input.file_path || input.filePath || input.target_file);
  }
  if (input.pattern) return String(input.pattern).slice(0, 120);
  if (eff && eff !== name) return eff;
  return eff || String(name || '');
}

function itemId(prefix, rowid, idx) {
  return `${prefix}:${rowid}:${idx}`;
}

function parseContentBlock(rowid, obj, out) {
  const role = obj.role;
  const content = obj.content;
  if (!Array.isArray(content)) return;
  let bi = 0;
  for (const c of content) {
    if (role === 'user' && c?.type === 'text' && c.text) {
      const text = extractUserQuery(c.text);
      if (text) {
        out.push({
          kind: 'user',
          id: itemId('acp-u', rowid, bi++),
          text,
          ts: null,
          timeLabel: '',
        });
      }
      continue;
    }
    if (role === 'assistant') {
      if (c?.type === 'text' && c.text) {
        out.push({
          kind: 'agent',
          id: itemId('acp-a', rowid, bi++),
          text: String(c.text),
          ts: null,
          timeLabel: '',
        });
      } else if (c?.type === 'reasoning' && c.text) {
        out.push({
          kind: 'thinking',
          id: itemId('acp-t', rowid, bi++),
          text: String(c.text),
          ts: null,
          timeLabel: '',
          status: 'done',
        });
      } else if (c?.type === 'tool_use' && c.name) {
        const kind = toolKind(c.name, c.input || {});
        out.push({
          kind: 'tool',
          toolKind: kind,
          name: effectiveToolName(c.name, c.input || {}),
          cmd: toolCmd(c.name, c.input || {}),
          input: c.input || {},
          toolUseId: c.id || itemId('acp-tool', rowid, bi),
          stat: '',
          statOk: true,
          body: '',
          isError: false,
          id: itemId('acp-tool', rowid, bi++),
        });
      }
    }
  }
}

/**
 * @param {string} uuid acp session uuid（无 cursor-acp: 前缀）
 */
export async function readAcpMessages(uuid, { dbPath: dbPathOverride } = {}) {
  const mod = await loadSqlite();
  if (!mod?.DatabaseSync) {
    return {
      ok: false,
      reason: '当前 Node 版本不支持 node:sqlite，请升级到 22.5+',
      items: [],
    };
  }
  const dbPath = dbPathOverride || acpDbPath(uuid);
  if (!fs.existsSync(dbPath)) {
    return { ok: false, reason: 'store.db 不存在', items: [] };
  }
  const { DatabaseSync } = mod;
  /** @type {InstanceType<typeof DatabaseSync> | null} */
  let db = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const rows = db.prepare('SELECT rowid, data FROM blobs ORDER BY rowid ASC').all();
    const items = [];
    for (const row of rows) {
      const buf = row.data;
      if (!buf || !(buf instanceof Buffer) && !(buf instanceof Uint8Array)) continue;
      const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
      if (!b.length) continue;
      let text;
      try {
        text = b.toString('utf8');
      } catch {
        continue;
      }
      if (!text.trim().startsWith('{')) continue;
      let obj;
      try {
        obj = JSON.parse(text);
      } catch {
        continue;
      }
      parseContentBlock(row.rowid, obj, items);
    }
    return { ok: true, items, dbPath };
  } catch (e) {
    return { ok: false, reason: String(e.message || e), items: [] };
  } finally {
    try { db?.close(); } catch { /* */ }
  }
}

export async function acpStoreFingerprint(uuid, { dbPath: dbPathOverride } = {}) {
  const dbPath = dbPathOverride || acpDbPath(uuid);
  try {
    const st = await fs.promises.stat(dbPath);
    const h = crypto.createHash('md5').update(`${st.mtimeMs}:${st.size}`).digest('hex').slice(0, 8);
    return `${st.mtimeMs}:${st.size}:${h}`;
  } catch {
    return '0:0:0';
  }
}