import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getTimeline } from '../lib/timeline.js';

const state = JSON.parse(fs.readFileSync(path.join(os.tmpdir(), 'tether-safe-window.json'), 'utf8'));
const t0 = Date.now();
const timer = setTimeout(() => {
  console.log(JSON.stringify({ ms: Date.now() - t0, hung: true }));
  process.exit(2);
}, 12000);
const data = await getTimeline(state.cursorSessionId, { limit: 4 });
clearTimeout(timer);
console.log(JSON.stringify({ ms: Date.now() - t0, state: data.state || null, items: data.items?.length || 0 }));
