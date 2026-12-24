const { DatabaseSync } = await import('node:sqlite');
const path = await import('node:path');
const os = await import('node:os');
const ids = ['1f7dd4c5-7fc8-44e2-8df2-97d8ff09ad4c', '7cd45939-8dc5-4b7c-8475-889291da8917'];
const db = new DatabaseSync(path.join(os.homedir(), 'AppData', 'Roaming', 'Cursor', 'User', 'globalStorage', 'state.vscdb'), { readOnly: true });
const out = [];
for (const uuid of ids) {
  const row = db.prepare('SELECT value FROM cursorDiskKV WHERE key = ?').get(`composerData:${uuid}`);
  const text = row?.value == null ? '' : (Buffer.isBuffer(row.value) ? row.value.toString('utf8') : String(row.value));
  let model = null;
  let name = '';
  try {
    const meta = JSON.parse(text);
    model = meta?.modelConfig?.selectedModels?.[0]?.modelId || meta?.modelConfig?.modelName || null;
    name = String(meta?.name || '').slice(0, 40);
  } catch { /* */ }
  out.push({ tail: uuid.slice(-8), model, name });
}
db.close();
console.log(JSON.stringify(out));
