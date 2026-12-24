const { DatabaseSync } = await import('node:sqlite');
const path = await import('node:path');
const os = await import('node:os');
const uuid = '757e813f-f2d5-444b-aa11-877428ed5649';
const db = new DatabaseSync(path.join(os.homedir(), 'AppData', 'Roaming', 'Cursor', 'User', 'globalStorage', 'state.vscdb'), { readOnly: true });
const row = db.prepare('SELECT value FROM cursorDiskKV WHERE key = ?').get(`composerData:${uuid}`);
db.close();
const text = row?.value == null ? '' : (Buffer.isBuffer(row.value) ? row.value.toString('utf8') : String(row.value));
let model = null;
try {
  const meta = JSON.parse(text);
  model = meta?.modelConfig?.selectedModels?.[0]?.modelId || meta?.modelConfig?.modelName || null;
} catch { /* */ }
console.log(JSON.stringify({ model }));
