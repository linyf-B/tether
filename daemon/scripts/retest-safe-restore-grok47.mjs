import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const token = String(JSON.parse(fs.readFileSync(path.join(os.homedir(), '.tether', 'hook-env.json'), 'utf8')).TETHER_TOKEN || '');
const uuid = '7cd45939-8dc5-4b7c-8475-889291da8917';
const { DatabaseSync } = await import('node:sqlite');

function modelOf() {
  const db = new DatabaseSync(path.join(os.homedir(), 'AppData', 'Roaming', 'Cursor', 'User', 'globalStorage', 'state.vscdb'), { readOnly: true });
  const row = db.prepare('SELECT value FROM cursorDiskKV WHERE key = ?').get(`composerData:${uuid}`);
  db.close();
  const text = row?.value == null ? '' : (Buffer.isBuffer(row.value) ? row.value.toString('utf8') : String(row.value));
  try {
    const meta = JSON.parse(text);
    return meta?.modelConfig?.selectedModels?.[0]?.modelId || meta?.modelConfig?.modelName || null;
  } catch {
    return null;
  }
}

const before = modelOf();
let restored = null;
if (before !== 'grok-4.7') {
  const res = await fetch('http://127.0.0.1:47826/model', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ sessionId: `cursor:${uuid}`, model: 'grok-4.7', parameters: [] }),
  });
  restored = await res.json();
  for (let i = 0; i < 20; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    if (modelOf() === 'grok-4.7') break;
  }
}
console.log(JSON.stringify({
  before,
  restoreOk: restored ? Boolean(restored.ok) : true,
  restoreReason: restored?.reason || null,
  after: modelOf(),
}));
