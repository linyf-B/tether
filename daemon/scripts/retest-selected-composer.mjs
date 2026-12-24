import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const sqlite = await import('node:sqlite');
const dbPath = path.join(os.homedir(), 'AppData', 'Roaming', 'Cursor', 'User', 'globalStorage', 'state.vscdb');
const db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
const keys = db.prepare("SELECT key FROM ItemTable WHERE key LIKE '%composer%' OR key LIKE '%selectedComposer%'").all().map((r) => r.key);
const disk = db.prepare("SELECT key FROM cursorDiskKV WHERE key LIKE '%selectedComposer%' OR key LIKE 'composer.composerData' LIMIT 20").all().map((r) => r.key);
db.close();
console.log(JSON.stringify({ itemKeys: keys.slice(0, 40), diskKeys: disk }));
