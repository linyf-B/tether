/**
 * 从 Cursor 本机会话库读取 Agents 对话。
 * jsonl 会整段落盘，思考和进行中的工具往往先写在 composer bubble 里。
 * 只读，不改 Cursor 的数据库。
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { extractUserQuery, findTranscriptPaths } from './cursor-store.js';

const transcriptPathCache = new Map();
const jsonlCallCache = new Map();

function transcriptPathFor(uuid) {
  if (transcriptPathCache.has(uuid)) return transcriptPathCache.get(uuid);
  const hit = findTranscriptPaths(uuid)[0]?.filePath || '';
  transcriptPathCache.set(uuid, hit);
  return hit;
}

function dynamicCallsFromJsonl(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return [];
  const st = fs.statSync(filePath);
  const cached = jsonlCallCache.get(filePath);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) return cached.calls;
  const start = Math.max(0, st.size - 1_500_000);
  const fd = fs.openSync(filePath, 'r');
  const buf = Buffer.alloc(st.size - start);
  fs.readSync(fd, buf, 0, buf.length, start);
  fs.closeSync(fd);
  const lines = buf.toString('utf8').split('\n');
  if (start > 0) lines.shift();
  const calls = [];
  for (const line of lines) {
    if (!line.includes('CallDynamicTool')) continue;
    let parsed;
    try { parsed = JSON.parse(line); } catch { continue; }
    const content = parsed?.message?.content;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (part?.type === 'tool_use' && part.name === 'CallDynamicTool' && part.input?.toolName) calls.push(part.input);
    }
  }
  jsonlCallCache.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, calls });
  return calls;
}

function isAnonymousMcpItem(item) {
  if (item?.kind !== 'tool') return false;
  const name = String(item.name || '');
  const cmd = String(item.cmd || '');
  return name === 'mcp--' || name === 'mcp-' || cmd === 'MCP 调用';
}

function isDynamicToolItem(item) {
  if (item?.kind !== 'tool') return false;
  const name = String(item.name || '');
  return isAnonymousMcpItem(item) || name === 'CallDynamicTool' || name.startsWith('mcp-');
}

function enrichAnonymousMcpItems(uuid, items) {
  if (!items?.some(isAnonymousMcpItem)) return;
  const calls = dynamicCallsFromJsonl(transcriptPathFor(uuid));
  const slots = items.filter(isDynamicToolItem);
  if (!calls.length || !slots.length) return;
  const n = Math.min(calls.length, slots.length);
  const slotTail = slots.slice(-n);
  const callTail = calls.slice(-n);
  const agrees = slotTail.every((item, index) => {
    if (isAnonymousMcpItem(item)) return true;
    const toolName = String(callTail[index]?.toolName || '');
    return String(item.cmd || '').includes(toolName) || String(item.name || '').includes(toolName);
  });
  if (!agrees) return;
  slotTail.forEach((item, index) => {
    if (!isAnonymousMcpItem(item)) return;
    const call = callTail[index];
    const args = call.arguments && typeof call.arguments === 'object' ? call.arguments : {};
    item.cmd = String(call.toolName);
    item.toolKind = 'tool';
    if (!item.body) {
      try {
        const argText = Object.keys(args).length ? JSON.stringify(args, null, 2) : '';
        item.body = [call.toolName, argText].filter(Boolean).join('\n').slice(0, 4000);
      } catch { /* */ }
    }
  });
}

let sqliteMod = null;
let sqliteTried = false;
/** @type {import('node:sqlite').DatabaseSync | null} */
let db = null;
let dbPathUsed = '';

const snapCache = new Map();
const snapInflight = new Map();

function globalDbPath() {
  return path.join(os.homedir(), 'AppData', 'Roaming', 'Cursor', 'User', 'globalStorage', 'state.vscdb');
}

function resolveDbPath() {
  if (process.env.TETHER_CURSOR_DB) return process.env.TETHER_CURSOR_DB;
  const win = globalDbPath();
  if (fs.existsSync(win)) return win;
  const mac = path.join(os.homedir(), 'Library', 'Application Support', 'Cursor', 'User', 'globalStorage', 'state.vscdb');
  if (fs.existsSync(mac)) return mac;
  const linux = path.join(os.homedir(), '.config', 'Cursor', 'User', 'globalStorage', 'state.vscdb');
  if (fs.existsSync(linux)) return linux;
  return win;
}

async function loadSqlite() {
  if (sqliteTried) return sqliteMod;
  sqliteTried = true;
  try {
    sqliteMod = await import('node:sqlite');
  } catch {
    sqliteMod = null;
  }
  return sqliteMod;
}

function valueText(value) {
  if (value == null) return '';
  if (Buffer.isBuffer(value)) return value.toString('utf8');
  if (value instanceof Uint8Array) return Buffer.from(value).toString('utf8');
  return String(value);
}

function parseJson(value) {
  const text = valueText(value).trim();
  if (!text.startsWith('{') && !text.startsWith('[')) return null;
  try { return JSON.parse(text); } catch { return null; }
}

async function openDb() {
  const mod = await loadSqlite();
  if (!mod?.DatabaseSync) return null;
  const dbPath = resolveDbPath();
  if (!fs.existsSync(dbPath)) return null;
  if (db && dbPathUsed === dbPath) return db;
  try { db?.close(); } catch { /* */ }
  db = null;
  try {
    db = new mod.DatabaseSync(dbPath, { readOnly: true });
    dbPathUsed = dbPath;
    return db;
  } catch {
    db = null;
    dbPathUsed = '';
    return null;
  }
}

function rangeRows(conn, start, end) {
  return conn.prepare('SELECT key, value FROM cursorDiskKV WHERE key >= ? AND key < ? ORDER BY key ASC').all(start, end);
}

function prefixEnd(prefix) {
  return prefix.slice(0, -1) + String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1);
}

const headerParseCache = new Map();
const listHintMemo = new Map();

function headerSignature(conn, uuid) {
  const prefix = `composerConvHeaders:${uuid}:`;
  const rows = conn.prepare('SELECT key, length(value) AS n FROM cursorDiskKV WHERE key >= ? AND key < ? ORDER BY key ASC').all(prefix, prefixEnd(prefix));
  let sig = '';
  for (const row of rows) sig += `${row.key}:${row.n};`;
  return sig;
}

function readHeaders(conn, uuid) {
  const sig = headerSignature(conn, uuid);
  const hit = headerParseCache.get(uuid);
  if (hit && hit.sig === sig) return hit.headers;
  const prefix = `composerConvHeaders:${uuid}:`;
  const rows = rangeRows(conn, prefix, prefixEnd(prefix));
  const headers = [];
  for (const row of rows) {
    const chunk = parseJson(row.value);
    if (Array.isArray(chunk)) headers.push(...chunk);
  }
  headerParseCache.set(uuid, { sig, headers });
  return headers;
}

function tailBubbleSignature(conn, uuid, headers) {
  const from = Math.max(0, (headers?.length || 0) - 24);
  let sig = `${headers?.length || 0}|`;
  for (let i = from; i < (headers?.length || 0); i += 1) {
    const id = headers[i]?.bubbleId;
    if (!id) continue;
    const row = conn.prepare('SELECT length(value) AS n FROM cursorDiskKV WHERE key = ?').get(`bubbleId:${uuid}:${id}`);
    sig += `${id}:${row?.n || 0};`;
  }
  return sig;
}

function readComposerMeta(conn, uuid) {
  const row = conn.prepare('SELECT value FROM cursorDiskKV WHERE key = ?').get(`composerData:${uuid}`);
  return row ? parseJson(row.value) : null;
}

async function readBubbles(conn, uuid) {
  const prefix = `bubbleId:${uuid}:`;
  const rows = rangeRows(conn, prefix, prefixEnd(prefix));
  const map = new Map();
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    const id = String(row.key).slice(prefix.length);
    const bubble = parseJson(row.value);
    if (bubble) map.set(id, bubble);
    if (i > 0 && i % 40 === 0) await yieldLoop();
  }
  return map;
}

function readBubble(conn, uuid, bubbleId) {
  const row = conn.prepare('SELECT value FROM cursorDiskKV WHERE key = ?').get(`bubbleId:${uuid}:${bubbleId}`);
  return row ? parseJson(row.value) : null;
}

function payloadSize(value) {
  if (value == null) return 0;
  if (typeof value === 'string') return value.length;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value).length;
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) return value.length;
  if (Array.isArray(value)) return value.length;
  if (typeof value === 'object') {
    const text = value.text || value.output || value.contents || value.result;
    if (typeof text === 'string') return text.length;
    return Object.keys(value).length;
  }
  return 0;
}

function yieldLoop() {
  return new Promise((resolve) => setImmediate(resolve));
}

function fingerprintOf(headers, bubbles) {
  const tail = headers.slice(-24).map((h) => {
    const bubble = bubbles.get(h.bubbleId);
    const tool = bubble?.toolFormerData;
    return [
      h.bubbleId || '',
      String(bubble?.text || '').length,
      thinkingText(bubble).length,
      h.grouping?.toolFormerStatus || '',
      tool?.status || '',
      tool?.name || tool?.tool || '',
      h.grouping?.mcpToolName || '',
      h.grouping?.toolDisplayPath || '',
      payloadSize(tool?.params),
      payloadSize(tool?.rawArgs),
      payloadSize(tool?.result ?? tool?.rawResult ?? tool?.output),
      payloadSize(tool?.additionalData),
      h.completedAtMs || '',
    ].join(':');
  }).join('|');
  return crypto.createHash('sha1').update(`${headers.length}|${tail}`).digest('hex').slice(0, 16);
}

function unwrapThinking(value, depth = 0) {
  if (value == null || depth > 4) return '';
  if (typeof value === 'object') {
    const inner = value.text ?? value.thinking ?? '';
    return unwrapThinking(inner, depth + 1);
  }
  const raw = String(value);
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('"') && trimmed.endsWith('"'))) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === 'string') return unwrapThinking(parsed, depth + 1) || parsed;
      if (parsed && typeof parsed === 'object' && (parsed.text || parsed.thinking)) {
        return unwrapThinking(parsed, depth + 1);
      }
    } catch { /* 正文本身可能以花括号开头 */ }
  }
  return raw;
}

function thinkingText(bubble) {
  if (!bubble) return '';
  if (typeof bubble.thinking === 'string' && bubble.thinking.trim()) return unwrapThinking(bubble.thinking);
  if (bubble.thinking && typeof bubble.thinking === 'object') {
    const t = unwrapThinking(bubble.thinking);
    if (t.trim()) return t;
  }
  const blocks = bubble.allThinkingBlocks;
  if (Array.isArray(blocks) && blocks.length) {
    return blocks.map((b) => unwrapThinking(b)).filter(Boolean).join('\n');
  }
  return '';
}

function parseArgs(raw) {
  if (!raw) return {};
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw;
  const text = String(raw).trim();
  if (!text || text === '{}') return {};
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : { command: text };
  } catch {
    return { command: text.slice(0, 240) };
  }
}

function mergeToolInput(tool) {
  const fromRaw = parseArgs(tool?.rawArgs);
  const fromParams = parseArgs(tool?.params);
  const merged = { ...fromRaw, ...fromParams };
  if (merged.arguments && typeof merged.arguments === 'string') {
    merged.arguments = parseArgs(merged.arguments);
  }
  return merged;
}

function binaryStrings(b64) {
  if (!b64 || typeof b64 !== 'string' || b64.length > 240000) return [];
  try {
    const text = Buffer.from(b64, 'base64').toString('utf8');
    return [...text.matchAll(/[A-Za-z]:\\[^\x00-\x1f]{4,220}|\/(?:[\w.@+-]+\/){1,16}[\w.@+-]+/g)]
      .map((m) => m[0].replace(/[^\x20-\x7e\\/._:@+-]+$/g, ''))
      .filter((s) => s.length > 4);
  } catch {
    return [];
  }
}

function shortPath(value) {
  const text = String(value || '').replace(/\\/g, '/');
  if (!text) return '';
  const marker = '/tether/';
  const idx = text.toLowerCase().lastIndexOf(marker);
  if (idx >= 0) return text.slice(idx + marker.length);
  const parts = text.split('/').filter(Boolean);
  return parts.slice(-3).join('/') || text;
}

function toolKindOf(name, input = {}) {
  const eff = input?.toolName ? String(input.toolName) : String(name || '');
  const n = `${eff} ${name || ''}`.toLowerCase();
  if (n.includes('websearch') || n.includes('semanticsearch') || n === 'search') return 'search';
  if (n.includes('ripgrep') || n.includes('grep') || n.includes('glob')) return 'search';
  if (n.includes('bash') || n.includes('shell') || n.includes('terminal') || n === 'task') return 'bash';
  if (n.includes('read') || n.includes('readlints')) return 'read';
  if (
    n.includes('write') || n.includes('edit') || n.includes('delete') || n.includes('multiedit')
    || n.includes('strreplace') || n.includes('editnotebook') || n.includes('notebookedit')
    || n.includes('applypatch') || n.includes('apply_patch')
  ) return 'edit';
  return 'tool';
}

function toolCmdOf(name, input = {}, displayPath = '') {
  const nested = input.arguments && typeof input.arguments === 'object' ? input.arguments : {};
  const toolName = input.toolName || nested.toolName || '';
  const pathValue = input.path || input.file_path || input.filePath || input.target_file || input.targetFile
    || input.relativeWorkspacePath || input.targetDirectory || nested.path || nested.file_path || nested.target_file
    || nested.targetDirectory || displayPath || '';
  const pattern = input.pattern || input.query || input.globPattern || input.glob || nested.pattern || nested.query
    || nested.globPattern || '';
  if (toolName) {
    const bits = [toolName, pattern, pathValue].filter(Boolean).map((s) => shortPath(s) === s ? s : shortPath(s));
    return bits.join(' · ').slice(0, 180) || String(toolName);
  }
  if (input.command) return String(input.command);
  if (input.cmd) return String(input.cmd);
  if (pattern && pathValue) return `${pattern}  ·  ${shortPath(pathValue)}`.slice(0, 180);
  if (pattern) return String(pattern).slice(0, 160);
  if (pathValue) {
    const start = input.offset ?? input.startLine ?? input.start;
    const limit = input.limit ?? input.lineCount;
    const end = input.endLine ?? (start != null && limit != null ? Number(start) + Number(limit) : null);
    const range = start != null ? `  L${start}${end != null ? `-${end}` : ''}` : '';
    return `${shortPath(pathValue)}${range}`;
  }
  if (displayPath) return shortPath(displayPath);
  return String(name || '');
}

function liveToolStatus(header, tool) {
  const grouped = String(header?.grouping?.toolFormerStatus || '');
  if (grouped) return grouped;
  return String(tool?.status || '');
}

function formatAdditional(tool, input) {
  const add = tool?.additionalData;
  if (!add || typeof add !== 'object') return '';
  const lines = [];
  if (add.pattern || input?.pattern) lines.push(`pattern: ${add.pattern || input.pattern}`);
  if (add.path || input?.path) lines.push(`path: ${add.path || input.path}`);
  if (add.totalMatches != null) lines.push(`matches: ${add.totalMatches}`);
  if (add.totalFiles != null) lines.push(`files: ${add.totalFiles}`);
  if (Array.isArray(add.topFiles) && add.topFiles.length) {
    lines.push('files:');
    for (const file of add.topFiles.slice(0, 12)) {
      if (typeof file === 'string') lines.push(`  ${file}`);
      else if (file && typeof file === 'object') {
        const name = file.path || file.file || file.uri || '';
        const count = file.count ?? file.matches ?? file.totalMatches;
        lines.push(`  ${name}${count != null ? ` (${count})` : ''}`);
      }
    }
  }
  if (add.precomputedDiff) {
    const diff = typeof add.precomputedDiff === 'string' ? add.precomputedDiff : JSON.stringify(add.precomputedDiff);
    if (diff && diff !== '{}' && diff !== 'null') lines.push(diff.slice(0, 4000));
  }
  return lines.join('\n').slice(0, 6000);
}

function previewFile(filePath, input = {}) {
  const target = String(filePath || '');
  if (!target || target.length > 400) return '';
  try {
    if (!fs.existsSync(target) || !fs.statSync(target).isFile()) return '';
    const st = fs.statSync(target);
    if (st.size > 512 * 1024) return '';
    const lines = fs.readFileSync(target, 'utf8').split(/\r?\n/);
    const startRaw = input.offset ?? input.startLine ?? input.start;
    const start = Number.isFinite(Number(startRaw)) ? Math.max(1, Number(startRaw)) : 1;
    const limitRaw = input.limit ?? input.lineCount;
    const endRaw = input.endLine;
    const end = Number.isFinite(Number(endRaw))
      ? Number(endRaw)
      : (Number.isFinite(Number(limitRaw)) ? start + Number(limitRaw) - 1 : start + 79);
    const shown = lines.slice(start - 1, Math.min(lines.length, end));
    const more = end < lines.length ? `\n… 还有 ${lines.length - end} 行` : '';
    return `${shown.join('\n')}${more}`.slice(0, 6000);
  } catch {
    return '';
  }
}

function readComposerContent(conn, contentId) {
  const key = String(contentId || '').trim();
  if (!key) return '';
  try {
    const row = conn.prepare('SELECT value FROM cursorDiskKV WHERE key = ?').get(key);
    if (!row) return '';
    return valueText(row.value);
  } catch {
    return '';
  }
}

function shortEditDiff(before, after) {
  const a = String(before || '').split('\n');
  const b = String(after || '').split('\n');
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let endA = a.length - 1;
  let endB = b.length - 1;
  while (endA >= start && endB >= start && a[endA] === b[endB]) {
    endA -= 1;
    endB -= 1;
  }
  const lines = [];
  for (let i = start; i <= endA && lines.length < 36; i += 1) lines.push(`- ${a[i]}`);
  for (let i = start; i <= endB && lines.length < 72; i += 1) lines.push(`+ ${b[i]}`);
  return lines.join('\n').slice(0, 4000);
}

function enrichEditBodies(conn, items, bubbles) {
  if (!conn || !items?.length || !bubbles) return;
  const byCall = new Map();
  for (const bubble of bubbles.values()) {
    const tool = bubble?.toolFormerData;
    if (!tool) continue;
    const callId = String(tool.toolCallId || bubble.bubbleId || '').replace(/[^a-zA-Z0-9._:/-]+/g, '_');
    if (callId) byCall.set(callId, tool);
  }
  for (const item of items) {
    if (item?.kind !== 'tool' || item.toolKind !== 'edit') continue;
    const body = String(item.body || '');
    if (body && !body.includes('差异已不在会话库') && (body.includes('\n+ ') || body.includes('\n- ') || body.startsWith('+ ') || body.startsWith('- ') || body.includes('@@'))) continue;
    const tool = byCall.get(String(item.toolUseId || '').replace(/[^a-zA-Z0-9._:/-]+/g, '_'));
    if (!tool) continue;
    let parsed = tool.result;
    if (typeof parsed === 'string') {
      try { parsed = JSON.parse(parsed); } catch { parsed = null; }
    }
    const before = readComposerContent(conn, parsed?.beforeContentId);
    const after = readComposerContent(conn, parsed?.afterContentId);
    if (before && after) item.body = shortEditDiff(before, after) || item.body;
    else if (after) item.body = `改后内容\n${after}`.slice(0, 4000);
  }
}

function usefulToolBody(body) {
  const text = String(body || '').trim();
  if (!text) return '';
  if (/^\{"totalLinesInFile":\d+\}$/.test(text)) return '';
  if (/^\{"beforeContentId":/.test(text) && text.length < 800 && !text.includes('\n')) return '';
  return text;
}

function safeId(raw) {
  return String(raw || '').replace(/[^a-zA-Z0-9._:/-]+/g, '_');
}

function timeLabelOf(iso) {
  const ms = Date.parse(iso || '');
  if (!ms) return '';
  return new Date(ms).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function resultTextOf(tool) {
  const result = tool?.result ?? tool?.rawResult ?? tool?.output;
  if (result == null) return '';
  if (typeof result === 'string') {
    const trimmed = result.trim();
    if (trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object') return resultTextOf({ result: parsed });
      } catch { /* 普通文本 */ }
    }
    return result;
  }
  if (typeof result === 'object') {
    if (typeof result.output === 'string' && result.output.trim()) return result.output;
    if (typeof result.contents === 'string' && result.contents.trim()) return result.contents;
    if (Array.isArray(result.directories)) {
      return result.directories.map((d) => (typeof d === 'string' ? d : d?.path || d?.name || '')).filter(Boolean).join('\n');
    }
    if (Array.isArray(result.files)) {
      return result.files.map((d) => (typeof d === 'string' ? d : d?.path || d?.name || '')).filter(Boolean).join('\n');
    }
    const mcpText = mcpResultText(result);
    if (mcpText) return mcpText;
  }
  try { return JSON.stringify(result); } catch { return ''; }
}

function mcpResultText(value, depth = 0) {
  if (value == null || depth > 8) return '';
  if (typeof value === 'string') {
    const text = value.trim();
    if (!text) return '';
    if (text.startsWith('{') || text.startsWith('[')) {
      try { return mcpResultText(JSON.parse(text), depth + 1) || text; } catch { return text; }
    }
    return text;
  }
  if (Array.isArray(value)) {
    return value.map((item) => mcpResultText(item, depth + 1)).filter(Boolean).join('\n');
  }
  if (typeof value === 'object') {
    if (typeof value.text === 'string' && value.text.trim()) return mcpResultText(value.text, depth + 1);
    if (value.content != null) return mcpResultText(value.content, depth + 1);
    if (value.result != null) return mcpResultText(value.result, depth + 1);
  }
  return '';
}

/**
 * 把 composer header + bubble 转成时间线条目。导出给单测。
 */
export function bubblesToItems(headers, bubbleById, { indexOffset = 0, total = null } = {}) {
  const items = [];
  const logs = [];
  const headerList = headers || [];
  const headerTotal = total == null ? headerList.length : total;
  for (let headerIndex = 0; headerIndex < headerList.length; headerIndex += 1) {
    const header = headerList[headerIndex];
    const bubble = bubbleById.get(header.bubbleId);
    if (!bubble) continue;
    const ts = header.createdAt || bubble.createdAt || null;
    const timeLabel = timeLabelOf(ts);
    const bubbleId = header.bubbleId || bubble.bubbleId;
    if (header.type === 1 || bubble.type === 1) {
      const text = extractUserQuery(String(bubble.text || ''));
      if (!text.trim()) continue;
      items.push({ kind: 'user', id: `user:${safeId(bubbleId)}`, text, ts, timeLabel });
      logs.push({ ts: timeLabel || '--:--:--', tag: 'you', msg: text.slice(0, 220), tone: 'dim' });
      continue;
    }

    const think = thinkingText(bubble);
    const pendingThink = Boolean(header.grouping?.hasThinking) && !header.completedAtMs && (indexOffset + headerIndex) === headerTotal - 1;
    if (think.trim() || pendingThink) {
      const durationMs = Number(bubble.thinkingDurationMs || header.grouping?.thinkingDurationMs) || null;
      items.push({
        kind: 'thinking',
        id: `thinking:${safeId(bubbleId)}`,
        text: think,
        ts,
        timeLabel,
        durationMs,
        status: pendingThink ? 'streaming' : 'done',
        open: pendingThink,
      });
    }

    const text = String(bubble.text || '').trim();
    if (text) {
      items.push({ kind: 'agent', id: `agent:${safeId(bubbleId)}`, text: String(bubble.text), ts, timeLabel });
      logs.push({ ts: timeLabel || '--:--:--', tag: 'cursor', msg: text.slice(0, 220), accent: true, tone: 'accent' });
    }

    const tool = bubble.toolFormerData;
    if (tool && (tool.name || tool.tool || header.grouping?.toolFormerTool)) {
      const input = mergeToolInput(tool);
      const groupedTool = header.grouping?.toolFormerTool;
      const groupedName = typeof groupedTool === 'string' && !/^\d+$/.test(groupedTool) ? groupedTool : '';
      const mcpName = String(header.grouping?.mcpToolName || input.toolName || input.name || '').trim();
      const rawName = tool.name || tool.tool || groupedName || 'tool';
      const name = (/^mcp--?$/i.test(String(rawName)) && mcpName) ? mcpName : rawName;
      const displayPath = header.grouping?.toolDisplayPath || binaryStrings(tool.toolCallBinary)[0] || '';
      if (!input.pattern && tool.additionalData?.pattern) input.pattern = tool.additionalData.pattern;
      if (!input.path && tool.additionalData?.path) input.path = tool.additionalData.path;
      const kind = toolKindOf(name, input);
      let cmd = toolCmdOf(name, input, displayPath);
      if ((!cmd || cmd === name) && /^mcp--?$/i.test(String(name))) {
        const hint = binaryStrings(tool.toolCallBinary).find((s) => /mcp|browser|tool/i.test(s));
        if (hint) cmd = hint;
      }
      if (/^mcp--?$/i.test(String(name)) && (!cmd || cmd === name || cmd === ' · ' || cmd === '·')) cmd = 'MCP 调用';
      else if (String(name).startsWith('mcp-') && (!cmd || cmd === name)) cmd = String(name).replace(/^mcp-/, '').replace(/-/g, ' · ');
      if ((!cmd || cmd === name) && displayPath) cmd = shortPath(displayPath);
      const status = liveToolStatus(header, tool);
      if (cmd === 'MCP 调用' && /cancel/i.test(status)) cmd = '已取消的 MCP 调用';
      const failed = /error|fail|cancel/i.test(status);
      const running = status === 'loading' || status === 'running';
      let body = usefulToolBody(resultTextOf(tool));
      if (!body) body = formatAdditional(tool, input);
      if (!body && input.streamingContent) body = String(input.streamingContent).slice(0, 4000);
      if (!body && input.commandDescription && kind === 'bash') body = String(input.commandDescription);
      if (!body && kind === 'edit') {
        const oldText = input.old_string ?? input.oldString ?? input.before ?? '';
        const newText = input.new_string ?? input.newString ?? input.after ?? input.contents ?? '';
        if (String(oldText) || String(newText)) {
          body = [`- ${String(oldText).slice(0, 1800)}`, `+ ${String(newText).slice(0, 1800)}`].join('\n');
        }
      }
      if (!body && kind === 'read' && displayPath) body = previewFile(displayPath, input);
      if (!body && kind === 'edit') {
        const shown = shortPath(displayPath || input.relativeWorkspacePath || input.path || '');
        body = shown ? `路径: ${shown}\n这次编辑的差异已不在会话库中` : '这次编辑的差异已不在会话库中';
      }
      if (!body && kind === 'search' && (input.pattern || displayPath)) {
        body = [input.pattern ? `pattern: ${input.pattern}` : '', displayPath ? `path: ${displayPath}` : ''].filter(Boolean).join('\n');
      }
      if (!body && input.toolName) {
        const args = input.arguments && typeof input.arguments === 'object' ? input.arguments : {};
        const argText = Object.keys(args).length ? JSON.stringify(args, null, 2) : '';
        body = [input.toolName, argText].filter(Boolean).join('\n');
      } else if (!body && Object.keys(input).length) {
        try { body = JSON.stringify(input, null, 2).slice(0, 4000); } catch { body = ''; }
      }
      const lineCount = body ? body.split('\n').length : 0;
      const shellOk = kind === 'bash' && /success|completed/i.test(String(header.grouping?.shellStatus || ''));
      const stat = failed && !shellOk ? (/cancel/i.test(status) ? '取消' : 'error') : (running ? '进行中' : (kind === 'read' && lineCount ? `${Math.min(lineCount, 9999)} 行` : (shellOk || status ? '完成' : '')));
      items.push({
        kind: 'tool',
        id: `tool:${safeId(tool.toolCallId || bubbleId)}`,
        toolKind: kind,
        name: String(name),
        cmd,
        input,
        toolUseId: safeId(tool.toolCallId || bubbleId),
        stat,
        statOk: !failed,
        body: String(body || '').slice(0, 6000),
        open: kind === 'bash' || kind === 'edit' || kind === 'search' || running || failed,
        isError: failed,
        ts,
        timeLabel,
      });
      logs.push({
        ts: timeLabel || '--:--:--',
        tag: 'cursor',
        msg: `${kind.toUpperCase()} ${cmd}`.slice(0, 240),
        tone: failed ? 'warn' : 'dim',
      });
    }
  }
  return { items, logs };
}

export async function bubblesToItemsYielding(headers, bubbleById) {
  const headerList = headers || [];
  if (headerList.length <= 80) return bubblesToItems(headerList, bubbleById);
  const items = [];
  const logs = [];
  for (let start = 0; start < headerList.length; start += 80) {
    const part = bubblesToItems(headerList.slice(start, start + 80), bubbleById, {
      indexOffset: start,
      total: headerList.length,
    });
    items.push(...part.items);
    logs.push(...part.logs);
    await yieldLoop();
  }
  return { items, logs };
}

const COMPOSER_QUIET_MS = 20 * 1000;

function headerActivityMs(header) {
  return Math.max(Number(header?.completedAtMs) || 0, Date.parse(header?.createdAt || '') || 0);
}

export function composerStateFrom(headers, bubbles, lastChangeAt = 0, now = Date.now()) {
  if (!headers?.length) return 'idle';
  const from = Math.max(0, headers.length - 40);
  for (let i = headers.length - 1; i >= from; i -= 1) {
    const header = headers[i];
    const status = String(header.grouping?.toolFormerStatus || '');
    if (status !== 'loading' && status !== 'running') continue;
    const created = headerActivityMs(header);
    if (!created || now - created < 2 * 60 * 60 * 1000) return 'running';
  }
  const last = headers[headers.length - 1];
  const activity = Math.max(Number(lastChangeAt) || 0, headerActivityMs(last));
  if (activity && now - activity < COMPOSER_QUIET_MS) return 'running';
  const bubble = bubbles.get(last.bubbleId);
  if (last.grouping?.hasThinking && !last.completedAtMs && thinkingText(bubble) && activity && now - activity < COMPOSER_QUIET_MS) {
    return 'running';
  }
  return 'idle';
}

function keepRicherTool(prev, next) {
  if (!prev || prev.kind !== 'tool' || next.kind !== 'tool' || prev.id !== next.id) return next;
  const cmd = next.cmd && next.cmd !== next.name ? next.cmd : (prev.cmd || next.cmd);
  const body = String(next.body || '').length >= String(prev.body || '').length ? next.body : prev.body;
  const input = next.input && Object.keys(next.input).length ? next.input : (prev.input || next.input);
  return { ...next, cmd, body, input };
}

function mergeComposerItems(prevItems, nextItems) {
  if (!Array.isArray(prevItems) || !prevItems.length) return nextItems;
  const prevById = new Map(prevItems.map((it) => [it.id, it]));
  return nextItems.map((it) => keepRicherTool(prevById.get(it.id), it));
}

function previewFromItems(items) {
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const it = items[i];
    if (it.kind === 'tool') {
      const kind = String(it.toolKind || 'tool').toUpperCase();
      const cmd = String(it.cmd && it.cmd !== it.name ? it.cmd : (it.cmd || '')).replace(/\s+/g, ' ').trim();
      return { kind: 'tool', text: (cmd ? `${kind} ${cmd}` : kind).slice(0, 90) };
    }
    if (it.kind === 'agent' && String(it.text || '').trim()) {
      return { kind: 'text', text: String(it.text).replace(/\s+/g, ' ').slice(0, 90) };
    }
    if (it.kind === 'user' && String(it.text || '').trim()) {
      return { kind: 'text', text: String(it.text).replace(/\s+/g, ' ').slice(0, 90) };
    }
  }
  return null;
}

export async function loadComposerListHint(uuid) {
  if (!uuid) return null;
  const cached = snapCache.get(uuid);
  if (cached?.items?.length) {
    const state = cached.state === 'running' ? 'running' : 'idle';
    return { state, preview: previewFromItems(cached.items), activityMs: cached.lastChangeAt || 0 };
  }
  const conn = await openDb();
  if (!conn) return null;
  const headers = readHeaders(conn, uuid);
  if (!headers.length) return null;
  const quickSig = `${headerSignature(conn, uuid)}#${tailBubbleSignature(conn, uuid, headers)}`;
  const hintHit = listHintMemo.get(uuid);
  if (hintHit && hintHit.sig === quickSig && Date.now() - hintHit.at < 4000) return hintHit.hint;
  const bubbles = new Map();
  const from = Math.max(0, headers.length - 24);
  for (let i = from; i < headers.length; i += 1) {
    const id = headers[i]?.bubbleId;
    if (!id) continue;
    const bubble = readBubble(conn, uuid, id);
    if (bubble) bubbles.set(id, bubble);
  }
  const tailHeaders = headers.slice(from);
  const { items } = bubblesToItems(tailHeaders, bubbles);
  enrichAnonymousMcpItems(uuid, items);
  const last = headers[headers.length - 1];
  const state = composerStateFrom(headers, bubbles, headerActivityMs(last));
  const hint = {
    state,
    preview: previewFromItems(items),
    activityMs: headerActivityMs(last),
  };
  listHintMemo.set(uuid, { sig: quickSig, at: Date.now(), hint });
  return hint;
}

export async function loadComposerSnapshot(uuid) {
  if (!uuid) return null;
  if (snapInflight.has(uuid)) return snapInflight.get(uuid);
  const pending = loadComposerSnapshotNow(uuid).finally(() => snapInflight.delete(uuid));
  snapInflight.set(uuid, pending);
  return pending;
}

async function loadComposerSnapshotNow(uuid) {
  const conn = await openDb();
  if (!conn) return null;
  let headers;
  let bubbles;
  let meta;
  const hit = snapCache.get(uuid);
  try {
    headers = readHeaders(conn, uuid);
    if (!headers.length) return null;
    if (hit?.bubbles && hit.headerCount === headers.length) {
      const quickSig = `${headerSignature(conn, uuid)}#${tailBubbleSignature(conn, uuid, headers)}`;
      if (hit.quickSig === quickSig) {
        const state = composerStateFrom(headers, hit.bubbles, hit.lastChangeAt);
        if (state !== hit.state) hit.state = state;
        return hit;
      }
    }
    meta = readComposerMeta(conn, uuid);
    if (hit?.bubbles && hit.headerCount <= headers.length) {
      bubbles = hit.bubbles;
      const refreshFrom = Math.max(0, headers.length - 24);
      for (let i = refreshFrom; i < headers.length; i += 1) {
        const id = headers[i]?.bubbleId;
        if (!id) continue;
        const bubble = readBubble(conn, uuid, id);
        if (bubble) bubbles.set(id, bubble);
      }
      for (let i = hit.headerCount; i < headers.length; i += 1) {
        const id = headers[i]?.bubbleId;
        if (!id || bubbles.has(id)) continue;
        const bubble = readBubble(conn, uuid, id);
        if (bubble) bubbles.set(id, bubble);
      }
    } else {
      bubbles = await readBubbles(conn, uuid);
    }
  } catch {
    try { db?.close(); } catch { /* */ }
    db = null;
    snapCache.delete(uuid);
    return null;
  }
  const fp = fingerprintOf(headers, bubbles);
  const lastHeader = headers[headers.length - 1];
  if (hit && hit.fp === fp) {
    const state = composerStateFrom(headers, bubbles, hit.lastChangeAt);
    if (state !== hit.state) hit.state = state;
    enrichAnonymousMcpItems(uuid, hit.items);
    if (!hit.editsReady) {
      enrichEditBodies(conn, hit.items, hit.bubbles);
      hit.editsReady = true;
    }
    hit.quickSig = `${headerSignature(conn, uuid)}#${tailBubbleSignature(conn, uuid, headers)}`;
    hit.bubbles = bubbles;
    return hit;
  }
  await yieldLoop();
  const parsed = await bubblesToItemsYielding(headers, bubbles);
  const items = mergeComposerItems(hit?.items, parsed.items);
  enrichAnonymousMcpItems(uuid, items);
  enrichEditBodies(conn, items, bubbles);
  const logs = parsed.logs;
  if (!items.length) return null;
  const lastChangeAt = hit ? Date.now() : Math.max(headerActivityMs(lastHeader), Date.now() - COMPOSER_QUIET_MS - 1);
  const modelName = meta?.modelConfig?.modelName;
  const snap = {
    fp,
    items,
    logs,
    bubbles,
    headerCount: headers.length,
    lastChangeAt,
    title: meta?.name || null,
    model: modelName && modelName !== 'default' ? modelName : null,
    state: composerStateFrom(headers, bubbles, lastChangeAt),
    editsReady: true,
    quickSig: `${headerSignature(conn, uuid)}#${tailBubbleSignature(conn, uuid, headers)}`,
  };
  snapCache.set(uuid, snap);
  return snap;
}

export function formatComposerCursor(count, fp) {
  return `c${Number(count) || 0}:${fp || ''}`;
}

export function parseComposerCursor(cursor) {
  const m = /^c(\d+):([0-9a-f]*)$/.exec(String(cursor || ''));
  if (!m) return null;
  return { count: Number(m[1]) || 0, fp: m[2] || '' };
}

export async function readComposerIncrement(sessionId, cursor, { limit = 200 } = {}) {
  const uuid = String(sessionId || '').replace(/^cursor:/, '');
  const snap = await loadComposerSnapshot(uuid);
  if (!snap) return null;
  const parsed = parseComposerCursor(cursor);
  const nextCursor = formatComposerCursor(snap.items.length, snap.fp);
  const live = snap.state === 'running';
  if (!cursor || !parsed) {
    return {
      items: snap.items.slice(-limit),
      nextCursor,
      reset: Boolean(cursor),
      truncated: snap.items.length > limit,
      state: snap.state,
      live,
      title: snap.title,
      model: snap.model,
    };
  }
  if (parsed.fp === snap.fp) {
    return {
      items: [],
      nextCursor,
      reset: false,
      truncated: false,
      state: snap.state,
      live,
      title: snap.title,
      model: snap.model,
    };
  }
  const reset = snap.items.length < parsed.count;
  const from = reset ? Math.max(0, snap.items.length - limit) : Math.max(0, parsed.count - 8);
  const items = reset ? snap.items.slice(-limit) : snap.items.slice(from);
  return {
    items,
    nextCursor,
    reset,
    truncated: false,
    state: snap.state,
    live,
    title: snap.title,
    model: snap.model,
  };
}

function cursorTranscriptFiles(uuid) {
  const out = [];
  for (const hit of findTranscriptPaths(uuid)) {
    if (hit?.filePath) out.push(hit.filePath);
  }
  const root = path.join(os.homedir(), '.cursor', 'projects');
  try {
    for (const projectKey of fs.readdirSync(root)) {
      const dir = path.join(root, projectKey, 'agent-transcripts', uuid);
      const nested = path.join(dir, `${uuid}.jsonl`);
      if (fs.existsSync(nested)) out.push(nested);
      try {
        for (const name of fs.readdirSync(dir)) {
          if (name.endsWith('.jsonl')) out.push(path.join(dir, name));
        }
      } catch { /* */ }
    }
  } catch { /* */ }
  return [...new Set(out)];
}

function fileContainsNeedle(filePath, needle) {
  try {
    const st = fs.statSync(filePath);
    const max = 2_000_000;
    const start = Math.max(0, st.size - max);
    const fd = fs.openSync(filePath, 'r');
    try {
      const buf = Buffer.alloc(st.size - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      return buf.toString('utf8').includes(needle);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

export async function cursorSessionContainsText(sessionId, text) {
  const uuid = String(sessionId || '').replace(/^cursor:/, '');
  const needle = String(text || '').trim();
  if (!uuid || needle.length < 8) return false;
  for (const filePath of cursorTranscriptFiles(uuid)) {
    if (fileContainsNeedle(filePath, needle)) return true;
  }
  const conn = await openDb();
  if (!conn) return false;
  const headers = readHeaders(conn, uuid);
  const from = Math.max(0, headers.length - 80);
  for (let i = headers.length - 1; i >= from; i -= 1) {
    const id = headers[i]?.bubbleId;
    if (!id) continue;
    const bubble = readBubble(conn, uuid, id);
    if (bubble && JSON.stringify(bubble).includes(needle)) return true;
  }
  const prefix = `bubbleId:${uuid}:`;
  const hit = conn.prepare(
    'SELECT key FROM cursorDiskKV WHERE key >= ? AND key < ? AND instr(CAST(value AS TEXT), ?) > 0 LIMIT 1',
  ).get(prefix, prefixEnd(prefix), needle);
  if (hit) return true;
  const meta = readComposerMeta(conn, uuid);
  return Boolean(meta && JSON.stringify(meta).includes(needle));
}

function commandFromTool(tool, header) {
  const input = mergeToolInput(tool);
  const command = String(input.command || input.cmd || '').trim();
  if (command) return command.slice(0, 800);
  const mcp = String(header?.grouping?.mcpToolName || input.toolName || input.name || '').trim();
  if (mcp) {
    const args = input.arguments && typeof input.arguments === 'object' ? JSON.stringify(input.arguments) : '';
    return `${mcp} ${args}`.trim().slice(0, 800);
  }
  if (typeof tool?.toolCallBinary === 'string') {
    const hint = binaryStrings(tool.toolCallBinary).find((s) => s.length > 8);
    if (hint) return hint.slice(0, 800);
  }
  return '';
}

function isApprovalWait(header, bubble) {
  const tool = bubble?.toolFormerData;
  if (!tool) return false;
  const name = String(tool.name || header?.grouping?.toolFormerTool || '');
  const shell = /run_terminal|shell|bash/i.test(name) || header?.grouping?.toolCallCase === 'shellToolCall';
  const mcp = /^mcp/i.test(name) || header?.grouping?.toolCallCase === 'mcpToolCall' || Boolean(header?.grouping?.mcpToolName);
  if (!shell && !mcp) return false;
  if (header?.completedAtMs) return false;
  if (tool.result) return false;
  const status = String(tool.status || header?.grouping?.toolFormerStatus || '');
  if (status && status !== 'loading' && status !== 'running' && status !== 'pending') return false;
  const add = String(tool.additionalData?.status || '');
  const command = commandFromTool(tool, header);
  if (add === 'cancelled' || add === 'pending' || add === 'asked') return true;
  if (!command) return true;
  if (!tool.additionalData?.startedAtMs && !header?.startedAtMs) return true;
  return false;
}

let waitingApprovalCache = { at: 0, items: null };

export async function listWaitingCursorApprovals() {
  if (waitingApprovalCache.items && Date.now() - waitingApprovalCache.at < 500) {
    return waitingApprovalCache.items;
  }
  const conn = await openDb();
  if (!conn) return [];
  const keys = conn.prepare("SELECT key FROM cursorDiskKV WHERE key >= 'composerData:' AND key < 'composerData;'").all();
  const out = [];
  const staleBefore = Date.now() - 6 * 60 * 60 * 1000;
  for (const row of keys) {
    const uuid = String(row.key || '').slice('composerData:'.length);
    if (!uuid) continue;
    const metaRow = conn.prepare('SELECT value FROM cursorDiskKV WHERE key = ?').get(`composerData:${uuid}`);
    const meta = metaRow ? parseJson(metaRow.value) : null;
    const updated = Number(meta?.lastUpdatedAt || 0);
    const status = String(meta?.status || '');
    if (updated && updated < staleBefore && status !== 'generating') continue;
    const headers = readHeaders(conn, uuid);
    const from = Math.max(0, headers.length - 40);
    for (let i = headers.length - 1; i >= from; i -= 1) {
      const header = headers[i];
      const bubble = header?.bubbleId ? readBubble(conn, uuid, header.bubbleId) : null;
      if (!isApprovalWait(header, bubble)) continue;
      const tool = bubble.toolFormerData || {};
      const command = commandFromTool(tool, header) || 'Cursor 正在等待确认';
      const toolCallId = String(tool.toolCallId || header.grouping?.toolCallId || header.bubbleId || i);
      out.push({
        id: `ide-${uuid}-${toolCallId}`.replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 180),
        sessionId: `cursor:${uuid}`,
        tool: 'cursor',
        title: /^mcp/i.test(String(tool.name || '')) || header.grouping?.mcpToolName ? '允许 MCP 调用' : '允许 Shell 命令',
        command,
        risk: 'mid',
        note: '来自 Cursor 待确认操作',
        origin: 'Cursor IDE',
        ide: true,
      });
    }
  }
  waitingApprovalCache = { at: Date.now(), items: out };
  return out;
}

export async function listComposerSessionIndex() {
  const conn = await openDb();
  if (!conn) return [];
  const keys = conn.prepare("SELECT key FROM cursorDiskKV WHERE key >= 'composerData:' AND key < 'composerData;'").all();
  const out = [];
  for (const row of keys) {
    const uuid = String(row.key || '').slice('composerData:'.length);
    if (!/^[0-9a-f-]{36}$/i.test(uuid)) continue;
    const metaRow = conn.prepare('SELECT value FROM cursorDiskKV WHERE key = ?').get(`composerData:${uuid}`);
    const meta = metaRow ? parseJson(metaRow.value) : null;
    if (!meta) continue;
    out.push({
      uuid,
      name: String(meta.name || ''),
      status: String(meta.status || ''),
      lastUpdatedAt: Number(meta.lastUpdatedAt || meta.createdAt || 0),
    });
  }
  return out;
}
