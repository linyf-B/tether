/**
 * 读取安全窗口的 composer 选择和安全会话模型。不打印 token。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const { DatabaseSync } = await import('node:sqlite');
const uuid = '7cd45939-8dc5-4b7c-8475-889291da8917';
const root = path.join(os.homedir(), 'AppData', 'Roaming', 'Cursor', 'User', 'workspaceStorage');
const hits = [];
for (const name of fs.readdirSync(root)) {
  const dir = path.join(root, name);
  const marker = path.join(dir, 'workspace.json');
  if (!fs.existsSync(marker)) continue;
  let folder = '';
  try { folder = String(JSON.parse(fs.readFileSync(marker, 'utf8')).folder || ''); } catch { folder = ''; }
  if (!/tether-safe-retest/i.test(folder)) continue;
  const dbPath = path.join(dir, 'state.vscdb');
  if (!fs.existsSync(dbPath)) continue;
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const row = db.prepare('SELECT value FROM ItemTable WHERE key = ?').get('composer.composerData');
  db.close();
  const raw = row?.value;
  const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw || '');
  let data = {};
  try { data = JSON.parse(text); } catch { data = {}; }
  hits.push({
    selected: data.selectedComposerIds || [],
    lastFocused: data.lastFocusedComposerIds || [],
    selectedIsSafe: (data.selectedComposerIds || []).includes(uuid),
    focusedIsSafe: (data.lastFocusedComposerIds || [])[0] === uuid,
  });
}

const gdb = new DatabaseSync(path.join(os.homedir(), 'AppData', 'Roaming', 'Cursor', 'User', 'globalStorage', 'state.vscdb'), { readOnly: true });
const metaRow = gdb.prepare('SELECT value FROM cursorDiskKV WHERE key = ?').get(`composerData:${uuid}`);
gdb.close();
const metaText = metaRow?.value == null ? '' : (Buffer.isBuffer(metaRow.value) ? metaRow.value.toString('utf8') : String(metaRow.value));
let model = null;
try {
  const meta = JSON.parse(metaText);
  model = meta?.modelConfig?.selectedModels?.[0]?.modelId || meta?.modelConfig?.modelName || null;
} catch { model = null; }

console.log(JSON.stringify({ windows: hits.length, hits, model }));
