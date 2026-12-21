/**
 * 找出 acp blob 里「user 消息」和「assistant 消息」的 protobuf 编码模式。
 * 通过已知消息内容反查结构。只读。
 */
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'package.json'));
const { DatabaseSync } = require('node:sqlite');

const SID = process.argv[2] || '';
if (!SID) {
  console.error('用法: node scripts/probe-acp-msg.mjs <session-uuid>');
  process.exit(1);
}
const con = new DatabaseSync(path.join(os.homedir(), '.cursor', 'acp-sessions', SID, 'store.db'), { readOnly: true });

function hexMaybe(v) {
  const s = String(v || '');
  if (/^[0-9a-f]+$/i.test(s) && s.length % 2 === 0) {
    const dec = Buffer.from(s, 'hex').toString('utf8');
    if (/^[\x20-\x7e\s{[]+$/.test(dec)) return dec;
  }
  return s;
}
const meta = JSON.parse(hexMaybe(con.prepare('select value from meta').get().value));

function readVarint(buf, pos) {
  let r = 0; let sh = 0; let p = pos;
  while (p < buf.length) { const b = buf[p++]; r |= (b & 0x7f) << sh; if (!(b & 0x80)) return { value: r >>> 0, pos: p }; sh += 7; if (sh > 63) break; }
  return { value: r >>> 0, pos: p };
}
function parseFields(buf) {
  const out = []; let pos = 0;
  while (pos < buf.length) {
    const t = readVarint(buf, pos); if (!t || t.pos === pos) break; pos = t.pos;
    const fn = t.value >>> 3; const wt = t.value & 7;
    if (wt === 0) { const v = readVarint(buf, pos); pos = v.pos; out.push({ fn, wt, value: v.value }); }
    else if (wt === 2) { const l = readVarint(buf, pos); pos = l.pos; const len = l.value; if (len > buf.length - pos) break; out.push({ fn, wt, len, bytes: buf.slice(pos, pos + len) }); pos += len; }
    else if (wt === 5) { pos += 4; } else if (wt === 1) { pos += 8; } else break;
  }
  return out;
}

// 找含 user 文本的 blob
const blobs = con.prepare('select id, data from blobs').all();
console.log('总 blob 数:', blobs.length);

let found = 0;
for (const b of blobs) {
  const buf = Buffer.from(b.data);
  const utf = buf.toString('utf8');
  if (!utf.includes('user_query') && !utf.includes('"role":"user"')) continue;
  found += 1;
  if (found > 3) break;
  console.log(`\n=== blob ${b.id.slice(0, 10)} len=${buf.length} ===`);
  const fs = parseFields(buf);
  fs.slice(0, 8).forEach((f) => {
    let p = '';
    if (f.wt === 2) {
      const s = f.bytes.toString('utf8');
      p = /^[\x20-\x7e\u4e00-\u9fa5\s]/.test(s) ? s.slice(0, 150).replace(/\n/g, ' ') : f.bytes.slice(0, 16).toString('hex');
    } else p = String(f.value);
    console.log(` fn=${f.fn} wt=${f.wt} len=${f.len || 0} : ${p}`);
  });
  // 找 user_query 在哪个 field 里
  const idx = utf.indexOf('user_query');
  if (idx >= 0) {
    const ctx = buf.slice(Math.max(0, idx - 60), idx + 120);
    console.log('  user_query 上下文 hex:', ctx.toString('hex').slice(0, 300));
    console.log('  user_query 上下文 txt:', JSON.stringify(ctx.toString('utf8').slice(0, 200)));
  }
}
if (!found) console.log('没找到含 user 文本的 blob（可能 user 消息在单独的 blob 里）');

// 打印所有 blob 的简要信息，找出 role 字段
console.log('\n=== 全部 blob 概览（前 20）===');
blobs.slice(0, 20).forEach((b) => {
  const buf = Buffer.from(b.data);
  const utf = buf.toString('utf8');
  const hasUser = utf.includes('"role":"user"') || utf.includes('user_query');
  const hasAsst = utf.includes('"role":"assistant"');
  const fs = parseFields(buf);
  console.log(` ${b.id.slice(0, 8)} len=${buf.length} user=${hasUser} asst=${hasAsst} topFields=[${[...new Set(fs.map((x) => x.fn))].join(',')}]`);
});

con.close();