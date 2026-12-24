import { stopIdeSession } from '../lib/cursor-inject.js';

const t0 = Date.now();
const result = await stopIdeSession('', 'D:\\_A\\MeDOCS\\Project\\tether-safe-retest');
console.log(JSON.stringify({
  ms: Date.now() - t0,
  ok: Boolean(result.ok),
  reason: result.reason || null,
}));
