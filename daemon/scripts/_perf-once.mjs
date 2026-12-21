import { listAllSessions } from '../lib/sessions.js';
import { getMachine } from '../lib/machine.js';

const t0 = Date.now();
await listAllSessions();
const t1 = Date.now();
const r = await listAllSessions();
const t2 = Date.now();
const m = await getMachine();
console.log(JSON.stringify({
  firstMs: t1 - t0,
  secondMs: t2 - t1,
  sessions: r.stats.total,
  machineOs: m.os,
}, null, 2));