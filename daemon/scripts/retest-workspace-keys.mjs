const sqlite = await import('node:sqlite');
const dbPath = process.argv[2];
const db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
const row = db.prepare('SELECT value FROM ItemTable WHERE key = ?').get('composer.composerData');
db.close();
const raw = row?.value;
const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw || '');
let data = {};
try { data = JSON.parse(text); } catch { data = {}; }
console.log(JSON.stringify({
  keys: Object.keys(data),
  selected: Array.isArray(data.selectedComposerIds) ? data.selectedComposerIds.length : null,
  focused: Array.isArray(data.lastFocusedComposerIds) ? data.lastFocusedComposerIds.length : null,
}));
