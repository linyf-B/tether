/**
 * 带上当前参数再切安全会话模型，然后切回。不打印 token。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const token = String(JSON.parse(fs.readFileSync(path.join(os.homedir(), '.tether', 'hook-env.json'), 'utf8')).TETHER_TOKEN || '');
const uuid = '7cd45939-8dc5-4b7c-8475-889291da8917';
const { DatabaseSync } = await import('node:sqlite');

function readModel() {
  const db = new DatabaseSync(path.join(os.homedir(), 'AppData', 'Roaming', 'Cursor', 'User', 'globalStorage', 'state.vscdb'), { readOnly: true });
  const row = db.prepare('SELECT value FROM cursorDiskKV WHERE key = ?').get(`composerData:${uuid}`);
  db.close();
  const text = row?.value == null ? '' : (Buffer.isBuffer(row.value) ? row.value.toString('utf8') : String(row.value));
  const meta = JSON.parse(text);
  const selected = meta?.modelConfig?.selectedModels?.[0] || {};
  return {
    id: selected.modelId || meta?.modelConfig?.modelName || '',
    params: Array.isArray(selected.parameters) ? selected.parameters.map((p) => ({ id: String(p.id), value: String(p.value ?? '') })) : [],
  };
}

async function post(model, params) {
  const res = await fetch('http://127.0.0.1:47826/model', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ sessionId: `cursor:${uuid}`, model, parameters: params }),
  });
  return res.json();
}

const before = readModel();
const target = before.id === 'grok-4.6' ? 'grok-4.7' : 'grok-4.6';
const applied = await post(target, before.params);
await new Promise((resolve) => setTimeout(resolve, 2000));
const mid = readModel();
const restored = await post(before.id, before.params);
await new Promise((resolve) => setTimeout(resolve, 2000));
const after = readModel();
console.log(JSON.stringify({
  before: before.id,
  paramCount: before.params.length,
  paramIds: before.params.map((p) => p.id),
  target,
  appliedOk: Boolean(applied.ok),
  appliedReason: applied.reason || null,
  mid: mid.id,
  switched: mid.id === target,
  after: after.id,
  restoreOk: Boolean(restored.ok) && after.id === before.id,
}));
