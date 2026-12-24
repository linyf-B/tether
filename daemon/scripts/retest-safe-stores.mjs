import fs from 'node:fs';
import path from 'node:path';

const sqlite = await import('node:sqlite');
const root = 'C:/Users/tongtech/AppData/Roaming/Cursor/User/workspaceStorage';
const rows = [];
for (const name of fs.readdirSync(root)) {
  const ws = path.join(root, name, 'workspace.json');
  if (!fs.existsSync(ws)) continue;
  let folder = '';
  try { folder = JSON.parse(fs.readFileSync(ws, 'utf8')).folder || ''; } catch { continue; }
  if (!folder.toLowerCase().includes('tether-safe-retest')) continue;
  const dbPath = path.join(root, name, 'state.vscdb');
  let selected = null;
  let focused = null;
  try {
    const db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    const row = db.prepare('SELECT value FROM ItemTable WHERE key = ?').get('composer.composerData');
    db.close();
    const raw = row?.value;
    const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw || '');
    const data = JSON.parse(text || '{}');
    selected = Array.isArray(data.selectedComposerIds) ? data.selectedComposerIds.length : null;
    focused = Array.isArray(data.lastFocusedComposerIds) ? data.lastFocusedComposerIds.length : null;
  } catch (err) {
    selected = err.message;
  }
  rows.push({ id: name.slice(0, 8), selected, focused });
}
console.log(JSON.stringify(rows));
