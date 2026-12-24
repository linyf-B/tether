import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const token = String(JSON.parse(fs.readFileSync(path.join(os.homedir(), '.tether', 'hook-env.json'), 'utf8')).TETHER_TOKEN || '');
async function count(query) {
  const res = await fetch(`http://127.0.0.1:47823/api/models${query}`, { headers: { Authorization: `Bearer ${token}` } });
  const data = await res.json();
  return { status: res.status, tool: data.tool || null, count: Array.isArray(data.models) ? data.models.length : null, current: data.current?.id || data.current?.label || null };
}
console.log(JSON.stringify({
  cursor: await count('?tool=cursor'),
  claude: await count('?tool=claude'),
}));
