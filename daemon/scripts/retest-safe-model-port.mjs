/**
 * 直接向安全窗口请求切换模型，并回读会话库。不打印 token。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const token = String(JSON.parse(fs.readFileSync(path.join(os.homedir(), '.tether', 'hook-env.json'), 'utf8')).TETHER_TOKEN || '');
const uuid = '7cd45939-8dc5-4b7c-8475-889291da8917';
const { DatabaseSync } = await import('node:sqlite');

function modelOf(id) {
  const db = new DatabaseSync(path.join(os.homedir(), 'AppData', 'Roaming', 'Cursor', 'User', 'globalStorage', 'state.vscdb'), { readOnly: true });
  const row = db.prepare('SELECT value FROM cursorDiskKV WHERE key = ?').get(`composerData:${id}`);
  db.close();
  const text = row?.value == null ? '' : (Buffer.isBuffer(row.value) ? row.value.toString('utf8') : String(row.value));
  try {
    const meta = JSON.parse(text);
    return meta?.modelConfig?.selectedModels?.[0]?.modelId || meta?.modelConfig?.modelName || null;
  } catch {
    return null;
  }
}

const before = modelOf(uuid);
const res = await fetch('http://127.0.0.1:47826/model', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
  body: JSON.stringify({
    sessionId: `cursor:${uuid}`,
    model: before === 'grok-4.6' ? 'grok-4.7' : 'grok-4.6',
    parameters: [],
  }),
});
const body = await res.json();
await new Promise((resolve) => setTimeout(resolve, 1500));
const mid = modelOf(uuid);
const restore = await fetch('http://127.0.0.1:47826/model', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
  body: JSON.stringify({ sessionId: `cursor:${uuid}`, model: before || 'grok-4.7', parameters: [] }),
});
const restoreBody = await restore.json();
await new Promise((resolve) => setTimeout(resolve, 1500));
console.log(JSON.stringify({
  status: res.status,
  ok: Boolean(body.ok),
  reason: body.reason || null,
  command: body.command || null,
  before,
  mid,
  switched: mid !== before,
  after: modelOf(uuid),
  restoreOk: Boolean(restoreBody.ok),
  restoreReason: restoreBody.reason || null,
}));
