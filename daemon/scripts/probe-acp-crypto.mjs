/**
 * 分析 acp blob 的加密方式：用 meta.blobEncryptionKey 尝试常见算法。
 * 只读分析，不写。
 */
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'package.json'));
const { DatabaseSync } = require('node:sqlite');

const SID = process.argv[2] || '';
if (!SID) {
  console.error('用法: node scripts/probe-acp-crypto.mjs <session-uuid>');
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

const mr = con.prepare('select value from meta').get();
const meta = JSON.parse(hexMaybe(mr.value));
const keyHex = meta.blobEncryptionKey;
const blobId = meta.latestRootBlobId;
const row = con.prepare('select data from blobs where id = ?').get(blobId);
const data = Buffer.from(row.data);

console.log('key hex len:', keyHex?.length, '| blob len:', data.length);
console.log('blob 前 32 字节 hex:', data.slice(0, 32).toString('hex'));
console.log('blob 前 16 字节 ASCII:', JSON.stringify(data.slice(0, 16).toString('latin1')));

const keyBuf = Buffer.from(keyHex, 'hex');

/** 尝试所有常见算法，看能否解出 JSON */
const attempts = [];
function tryDecrypt(name, fn) {
  try {
    const out = fn();
    if (!out || !out.length) return;
    const utf = out.toString('utf8');
    const printable = utf.replace(/[^\x20-\x7e\u4e00-\u9fa5\n\r\t]/g, '').length / utf.length;
    let isJson = false;
    try { JSON.parse(utf); isJson = true; } catch { /* */ }
    attempts.push({ name, len: out.length, printable: printable.toFixed(2), isJson, head: utf.slice(0, 120) });
  } catch (e) {
    // 静默失败
  }
}

// AES-CBC / CTR / GCM，key 直接是 32 字节
tryDecrypt('aes-256-cbc(key,iv=0)', () => {
  const iv = Buffer.alloc(16, 0);
  const d = crypto.createDecipheriv('aes-256-cbc', keyBuf, iv);
  return Buffer.concat([d.update(data), d.final()]);
});
tryDecrypt('aes-256-cbc(iv=blob[0..16])', () => {
  const iv = data.slice(0, 16);
  const d = crypto.createDecipheriv('aes-256-cbc', keyBuf, iv);
  return Buffer.concat([d.update(data.slice(16)), d.final()]);
});
tryDecrypt('aes-256-ctr(iv=blob[0..16])', () => {
  const iv = data.slice(0, 16);
  const d = crypto.createDecipheriv('aes-256-ctr', keyBuf, iv);
  return Buffer.concat([d.update(data.slice(16)), d.final()]);
});
tryDecrypt('aes-256-gcm(iv=blob[0..12],tag=last16)', () => {
  const iv = data.slice(0, 12);
  const tag = data.slice(data.length - 16);
  const body = data.slice(12, data.length - 16);
  const d = crypto.createDecipheriv('aes-256-gcm', keyBuf, iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(body), d.final()]);
});

// 也许 key 是 hex 字符串本身当密码，用 scrypt/pbkdf2 派生
tryDecrypt('pbkdf2(sha256,1e5,aes-256-cbc)', () => {
  const k = crypto.pbkdf2Sync(keyHex, 'cursor', 100000, 32, 'sha256');
  const iv = Buffer.alloc(16, 0);
  const d = crypto.createDecipheriv('aes-256-cbc', k, iv);
  return Buffer.concat([d.update(data), d.final()]);
});

// 可能不是加密，只是 protobuf；尝试忽略 key 直接找可打印段
const raw = data.toString('latin1');
const printableRuns = raw.match(/[\x20-\x7e]{20,}/g) || [];
console.log('\n=== 明文可打印片段（前 5 条）===');
printableRuns.slice(0, 5).forEach((s) => console.log(' ', JSON.stringify(s.slice(0, 150))));

console.log('\n=== 解密尝试结果 ===');
if (!attempts.length) console.log('（全部失败）');
attempts.forEach((a) => console.log(JSON.stringify(a)));

con.close();