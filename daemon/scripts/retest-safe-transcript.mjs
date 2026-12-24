import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = path.join(os.homedir(), '.cursor', 'projects', 'd-A-MeDOCS-Project-tether-safe-retest', 'agent-transcripts');
const dirs = fs.existsSync(root) ? fs.readdirSync(root) : [];
const rows = dirs.map((uuid) => {
  const file = path.join(root, uuid, `${uuid}.jsonl`);
  let hasText = false;
  let bytes = 0;
  if (fs.existsSync(file)) {
    const raw = fs.readFileSync(file, 'utf8');
    bytes = raw.length;
    hasText = raw.includes('安全会话');
  }
  return { bytes, hasText };
});
console.log(JSON.stringify({ count: dirs.length, rows }));
