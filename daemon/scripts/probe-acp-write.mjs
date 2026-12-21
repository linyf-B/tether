/**
 * 在 **复制出来的** acp store.db 上试探插入 user blob，不触碰用户真实库。
 * 用法: node scripts/probe-acp-write.mjs [uuid]
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';

const uuid = process.argv[2];
const acpRoot = path.join(os.homedir(), '.cursor', 'acp-sessions');

async function pickUuid() {
  if (uuid) return uuid;
  for (const name of fs.readdirSync(acpRoot)) {
    const db = path.join(acpRoot, name, 'store.db');
    if (fs.existsSync(db)) return name;
  }
  throw new Error('未找到带 store.db 的 acp 会话，请传 uuid 参数');
}

let sqliteMod;
try {
  sqliteMod = await import('node:sqlite');
} catch {
  console.log('结论: 当前 Node 无 node:sqlite，无法在本地复现实验。请使用 Node 22.5+。');
  process.exit(0);
}

const targetUuid = await pickUuid();
const srcDb = path.join(acpRoot, targetUuid, 'store.db');
const tmpDir = path.join(os.tmpdir(), `tether-acp-probe-${Date.now()}`);
await fsp.mkdir(tmpDir, { recursive: true });
const copyDb = path.join(tmpDir, 'store.db');
await fsp.copyFile(srcDb, copyDb);

console.log('源（只读参考）:', srcDb);
console.log('副本（实验）    :', copyDb);

const { DatabaseSync } = sqliteMod;
const db = new DatabaseSync(copyDb);
const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all();
console.log('表:', tables.map((r) => r.name).join(', '));

const metaRows = db.prepare('SELECT key, length(value) len FROM meta').all();
console.log('meta 行数:', metaRows.length, metaRows.slice(0, 6));

const blobCount = db.prepare('SELECT COUNT(*) n FROM blobs').get().n;
console.log('blobs 行数:', blobCount);

const sample = db.prepare('SELECT id, length(data) len FROM blobs ORDER BY rowid DESC LIMIT 3').all();
console.log('最近 blob id 样例:', sample);

const testBlob = {
  role: 'user',
  content: [{ type: 'text', text: '<user_query>Tether probe message (副本库)</user_query>' }],
};
const blobId = crypto.randomUUID();
const payload = Buffer.from(JSON.stringify(testBlob), 'utf8');

let insertOk = false;
let insertErr = '';
try {
  db.prepare('INSERT INTO blobs(id, data) VALUES (?, ?)').run(blobId, payload);
  insertOk = true;
} catch (e) {
  insertErr = String(e.message || e);
}

let metaUpdateOk = false;
let metaUpdateErr = '';
if (insertOk) {
  try {
    const latestKey = metaRows.find((r) => String(r.key).toLowerCase().includes('latest'));
    if (latestKey) {
      db.prepare('UPDATE meta SET value = ? WHERE key = ?').run(blobId, latestKey.key);
      metaUpdateOk = true;
    }
  } catch (e) {
    metaUpdateErr = String(e.message || e);
  }
}

db.close();

console.log('\n=== 实验结论（副本库）===');
console.log('INSERT blobs:', insertOk ? '成功' : `失败 — ${insertErr}`);
console.log('UPDATE meta.latest*:', metaUpdateOk ? '成功' : (metaUpdateErr || '未找到 latest 键或未尝试'));
console.log('风险: 即使 INSERT 成功，IDE 是否识别取决于 meta 引用链与 blob 格式；未在真实 IDE 会话上验证。');
console.log('建议: 问题 C 暂维持 CLI 注入 + IDE 会话发送前拦截；待 Cursor 官方 ACP 写入 API 或实机验证后再实现写 acp。');
console.log(`临时副本保留于 ${tmpDir}（可手动删除）`);