/**
 * 解析 acp root blob 的 protobuf 结构（最小解析器，只读）。
 */
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'package.json'));
const { DatabaseSync } = require('node:sqlite');

const SID = process.argv[2] || '';
if (!SID) {
  console.error('用法: node scripts/probe-acp-proto.mjs <session-uuid>');
  process.exit(1);
}
const db = path.join(os.homedir(), '.cursor', 'acp-sessions', SID, 'store.db');
const con = new DatabaseSync(db, { readOnly: true });

function hexMaybe(v) {
  const s = String(v || '');
  if (/^[0-9a-f]+$/i.test(s) && s.length % 2 === 0) {
    const dec = Buffer.from(s, 'hex').toString('utf8');
    if (/^[\x20-\x7e\s{[]+$/.test(dec)) return dec;
  }
  return s;
}
const meta = JSON.parse(hexMaybe(con.prepare('select value from meta').get().value));
const data = Buffer.from(con.prepare('select data from blobs where id = ?').get(meta.latestRootBlobId).data);

/** 极简 protobuf wire 解析 */
function readVarint(buf, pos) {
  let result = 0; let shift = 0; let p = pos;
  while (p < buf.length) {
    const b = buf[p++];
    result |= (b & 0x7f) << shift;
    if (!(b & 0x80)) return { value: result >>> 0, pos: p };
    shift += 7;
    if (shift > 63) break;
  }
  return { value: result >>> 0, pos: p };
}

function parseFields(buf) {
  const fields = [];
  let pos = 0;
  while (pos < buf.length) {
    const start = pos;
    let tag;
    try { tag = readVarint(buf, pos); } catch { break; }
    if (!tag || tag.pos === pos) break;
    pos = tag.pos;
    const fieldNum = tag.value >>> 3;
    const wireType = tag.value & 7;
    if (wireType === 0) {
      const v = readVarint(buf, pos); pos = v.pos;
      fields.push({ fieldNum, wireType, value: v.value, len: pos - start });
    } else if (wireType === 2) {
      const l = readVarint(buf, pos); pos = l.pos;
      const len = l.value;
      if (len > buf.length - pos) break;
      const sub = buf.slice(pos, pos + len);
      pos += len;
      fields.push({ fieldNum, wireType, len, bytes: sub });
    } else if (wireType === 5) {
      pos += 4;
      fields.push({ fieldNum, wireType, len: 4, value: 'fixed32' });
    } else if (wireType === 1) {
      pos += 8;
      fields.push({ fieldNum, wireType, len: 8, value: 'fixed64' });
    } else {
      break;
    }
  }
  return fields;
}

console.log('root blob len:', data.length);
const top = parseFields(data);
console.log('\n=== 顶层字段 ===');
top.forEach((f) => {
  let preview = '';
  if (f.wireType === 2) {
    const utf = f.bytes.toString('utf8');
    const isJson = utf.trimStart().startsWith('{');
    preview = isJson ? utf.slice(0, 120).replace(/\n/g, ' ') : f.bytes.slice(0, 24).toString('hex');
  } else {
    preview = String(f.value);
  }
  console.log(` field ${f.fieldNum} wire=${f.wireType} len=${f.len} : ${preview}`);
});

// 递归看第一个 length-delimited 子消息
console.log('\n=== 逐层展开（最多 4 层）===');
function walk(buf, depth, label) {
  if (depth > 4) return;
  const fs = parseFields(buf);
  for (const f of fs) {
    if (f.wireType !== 2) continue;
    const utf = f.bytes.toString('utf8');
    const isJson = utf.trimStart().startsWith('{');
    const printable = /^[\x20-\x7e\u4e00-\u9fa5\n\r\t]+$/.test(utf.slice(0, 200));
    console.log(`${'  '.repeat(depth)}${label}.${f.fieldNum} len=${f.len} ${isJson ? 'JSON' : printable ? 'TEXT' : 'SUBMESSAGE'}`);
    if (isJson) console.log(`${'  '.repeat(depth + 1)}${utf.slice(0, 200).replace(/\n/g, ' ')}`);
    else if (!printable) walk(f.bytes, depth + 1, `${label}.${f.fieldNum}`);
  }
}
walk(data, 1, 'root');

con.close();