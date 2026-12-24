import { listWaitingCursorApprovals } from '../lib/cursor-composer.js';

const t0 = Date.now();
const items = await listWaitingCursorApprovals();
console.log(JSON.stringify({ ms: Date.now() - t0, count: items.length }));
