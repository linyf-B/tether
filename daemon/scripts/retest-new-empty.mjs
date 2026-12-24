import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const token = String(JSON.parse(fs.readFileSync(path.join(os.homedir(), '.tether', 'hook-env.json'), 'utf8')).TETHER_TOKEN || '');
const res = await fetch('http://127.0.0.1:47826/new-session', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
  body: JSON.stringify({ text: '', submit: false, mode: 'agent', workspace: 'D:\\_A\\MeDOCS\\Project\\tether-safe-retest' }),
});
const body = await res.json().catch(() => ({}));
const id = String(body.composerId || '');
const sqliteEarly = await import('node:sqlite');
const beforeDb = new sqliteEarly.DatabaseSync('C:/Users/tongtech/AppData/Roaming/Cursor/User/workspaceStorage/273b287c7502ab07e828e5327e6fcda8/state.vscdb', { readOnly: true });
const beforeRow = beforeDb.prepare('SELECT value FROM ItemTable WHERE key = ?').get('composer.composerData');
beforeDb.close();
const beforeRaw = beforeRow?.value;
const beforeText = Buffer.isBuffer(beforeRaw) ? beforeRaw.toString('utf8') : String(beforeRaw || '');
const beforeFocus = String(JSON.parse(beforeText || '{}').lastFocusedComposerIds?.[0] || '');
const sqlite = await import('node:sqlite');
const dbPath = 'C:/Users/tongtech/AppData/Roaming/Cursor/User/workspaceStorage/273b287c7502ab07e828e5327e6fcda8/state.vscdb';
function snap() {
  const db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
  const row = db.prepare('SELECT value FROM ItemTable WHERE key = ?').get('composer.composerData');
  db.close();
  const raw = row?.value;
  const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw || '');
  const data = JSON.parse(text || '{}');
  return {
    selected: (data.selectedComposerIds || []).length,
    focused: String(data.lastFocusedComposerIds?.[0] || '') === id,
    has: (data.selectedComposerIds || []).includes(id),
    focusChanged: String(data.lastFocusedComposerIds?.[0] || '') !== beforeFocus,
  };
}
const samples = [];
for (let i = 0; i < 8; i += 1) {
  samples.push(snap());
  await new Promise((r) => setTimeout(r, 500));
}
console.log(JSON.stringify({ ok: body.ok ?? null, reason: body.reason || null, idLen: id.length, samples }));
