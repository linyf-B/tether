/**
 * 深挖 acp store.db 的引用链：meta.latestRootBlobId 指向的 blob 是什么结构？
 * 只读，不写任何东西。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'package.json'));
let DatabaseSync;
try {
  ({ DatabaseSync } = require('node:sqlite'));
} catch {
  ({ DatabaseSync } = await import('node:sqlite'));
}

const SID = process.argv[2] || '';
if (!SID) {
  console.error('用法: node scripts/probe-acp-chain.mjs <session-uuid>');
  process.exit(1);
}
const db = path.join(os.homedir(), '.cursor', 'acp-sessions', SID, 'store.db');
console.log('db:', db);

const con = new DatabaseSync(db, { readOnly: true });

// 1) meta
const metaRows = con.prepare('select key, value from meta').all();
let meta = null;
for (const r of metaRows) {
  try {
    meta = JSON.parse(bytesFromHexMaybe(r.value));
  } catch {
    try { meta = JSON.parse(String(r.value)); } catch { /* */ }
  }
}
console.log('\n=== meta ===');
console.log(JSON.stringify(meta, null, 1).slice(0, 800));

if (!meta?.latestRootBlobId) {
  console.log('没有 latestRootBlobId，无法追踪引用链');
  con.close();
  process.exit(0);
}

// 2) 追踪 latestRootBlobId
function getBlob(id) {
  const row = con.prepare('select id, data from blobs where id = ?').get(id);
  return row ? { id: row.id, data: Buffer.from(row.data) } : null;
}

function bytesFromHexMaybe(v) {
  const s = String(v || '');
  if (/^[0-9a-f]+$/i.test(s) && s.length % 2 === 0) return Buffer.from(s, 'hex').toString('utf8');
  return s;
}

function tryParse(buf) {
  const utf = buf.toString('utf8');
  try { return { kind: 'json', v: JSON.parse(utf) }; } catch { /* */ }
  return { kind: 'binary', head: buf.slice(0, 120) };
}

const chain = [];
let cur = meta.latestRootBlobId;
const seen = new Set();
for (let i = 0; i < 12 && cur; i++) {
  if (seen.has(cur)) { chain.push({ id: cur, note: 'CYCLE' }); break; }
  seen.add(cur);
  const b = getBlob(cur);
  if (!b) { chain.push({ id: cur, note: 'MISSING' }); break; }
  const p = tryParse(b.data);
  chain.push({ id: cur.slice(0, 12), len: b.data.length, kind: p.kind, preview: p.kind === 'json' ? JSON.stringify(p.v).slice(0, 300) : p.head.toString('hex').slice(0, 100) });
  // 尝试从 JSON 里找下一个引用
  if (p.kind === 'json') {
    const v = p.v;
    cur = v.parentId || v.parent || v.rootId || v.previousId || null;
  } else {
    cur = null;
  }
}

console.log('\n=== latestRootBlobId 链 ===');
chain.forEach((c, i) => console.log(`${i}.`, JSON.stringify(c)));

// 3) 看 root blob 的完整结构（它是关键）
const rootBlob = getBlob(meta.latestRootBlobId);
if (rootBlob) {
  console.log('\n=== root blob 原始（前 2000 字符）===');
  console.log(rootBlob.data.toString('utf8').slice(0, 2000));
  console.log('\n=== root blob 结构分析 ===');
  try {
    const j = JSON.parse(rootBlob.data.toString('utf8'));
    console.log('顶层 keys:', Object.keys(j));
    for (const k of Object.keys(j)) {
      const v = j[k];
      console.log(` ${k}: ${Array.isArray(v) ? `array(${v.length})` : typeof v} ${typeof v === 'object' && v ? JSON.stringify(v).slice(0, 120) : String(v).slice(0, 120)}`);
    }
  } catch (e) {
    console.log('非 JSON:', e.message);
  }
}

// 4) 统计所有 blob 的类型分布
console.log('\n=== blob 类型分布 ===');
const all = con.prepare('select id, data from blobs').all();
let json = 0; let bin = 0;
for (const r of all) {
  const buf = Buffer.from(r.data);
  const utf = buf.toString('utf8');
  try { JSON.parse(utf); json++; } catch { bin++; }
}
console.log({ total: all.length, json, binary: bin });

con.close();