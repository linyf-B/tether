import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const token = String(JSON.parse(fs.readFileSync(path.join(os.homedir(), '.tether', 'hook-env.json'), 'utf8')).TETHER_TOKEN || '');
const res = await fetch('http://127.0.0.1:47826/new-session', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
  body: JSON.stringify({
    text: '只回复四个字：安全会话。不要修改文件，不要运行命令。',
    submit: true,
    mode: 'agent',
    workspace: 'D:\\_A\\MeDOCS\\Project\\tether-safe-retest',
  }),
});
const body = await res.json().catch(() => ({}));
let dbMatch = null;
let dbHas = null;
try {
  const sqlite = await import('node:sqlite');
  const db = new sqlite.DatabaseSync('C:/Users/tongtech/AppData/Roaming/Cursor/User/workspaceStorage/273b287c7502ab07e828e5327e6fcda8/state.vscdb', { readOnly: true });
  const row = db.prepare('SELECT value FROM ItemTable WHERE key = ?').get('composer.composerData');
  db.close();
  const raw = row?.value;
  const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw || '');
  const data = JSON.parse(text);
  const id = String(body.composerId || '');
  dbMatch = String(data.lastFocusedComposerIds?.[0] || '') === id;
  dbHas = (data.lastFocusedComposerIds || []).includes(id) || (data.selectedComposerIds || []).includes(id);
} catch {
  dbMatch = null;
}
await new Promise((resolve) => setTimeout(resolve, 5000));
let dbHasLater = null;
try {
  const sqlite = await import('node:sqlite');
  const db = new sqlite.DatabaseSync('C:/Users/tongtech/AppData/Roaming/Cursor/User/workspaceStorage/273b287c7502ab07e828e5327e6fcda8/state.vscdb', { readOnly: true });
  const row = db.prepare('SELECT value FROM ItemTable WHERE key = ?').get('composer.composerData');
  db.close();
  const raw = row?.value;
  const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw || '');
  const data = JSON.parse(text);
  const id = String(body.composerId || '');
  dbHasLater = (data.lastFocusedComposerIds || []).includes(id) || (data.selectedComposerIds || []).includes(id);
} catch {
  dbHasLater = null;
}
console.log(JSON.stringify({
  dbMatch,
  dbHas,
  dbHasLater,
  status: res.status,
  ok: body.ok ?? null,
  reason: body.reason || null,
  keys: Object.keys(body),
  openCount: body.openCount ?? null,
  focusedMatch: body.focusedMatch ?? null,
  visible: body.visible ?? null,
  created: body.created ?? null,
  lastFocusedLen: body.lastFocusedLen ?? null,
  lastFocusedMatch: body.lastFocusedMatch ?? null,
  storageReady: body.storageReady ?? null,
  composerLen: String(body.composerId || '').length,
  composerUuid: /^[0-9a-f-]{36}$/i.test(String(body.composerId || '')),
}));
