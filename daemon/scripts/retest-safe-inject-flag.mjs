import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isCursorIdeInjectSession } from '../lib/sessions.js';

const state = JSON.parse(fs.readFileSync(path.join(os.tmpdir(), 'tether-safe-window.json'), 'utf8'));
const t0 = Date.now();
const flag = await isCursorIdeInjectSession(state.cursorSessionId);
console.log(JSON.stringify({ ms: Date.now() - t0, flag }));
