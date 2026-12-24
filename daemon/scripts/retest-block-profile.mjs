/**
 * 找出守护进程里可能长时间占住事件循环的同步扫描。不打印 token。
 */
import { listWaitingCursorApprovals, loadComposerSnapshot, loadComposerListHint } from '../lib/cursor-composer.js';
import { listAllSessions } from '../lib/sessions.js';

function mark(label, t0) {
  console.log(JSON.stringify({ label, ms: Date.now() - t0 }));
}

let t0 = Date.now();
const approvals = await listWaitingCursorApprovals();
mark('approvals', t0);
console.log(JSON.stringify({ approvalCount: approvals.length }));

t0 = Date.now();
const safe = await loadComposerSnapshot('7cd45939-8dc5-4b7c-8475-889291da8917');
mark('safeSnapshot', t0);
console.log(JSON.stringify({ safeItems: safe?.items?.length || 0, safeState: safe?.state || null }));

t0 = Date.now();
const live = await loadComposerSnapshot('757e813f-f2d5-444b-aa11-877428ed5649');
mark('liveSnapshot', t0);
console.log(JSON.stringify({ liveItems: live?.items?.length || 0, liveState: live?.state || null }));

t0 = Date.now();
await loadComposerListHint('757e813f-f2d5-444b-aa11-877428ed5649');
mark('liveHint', t0);

t0 = Date.now();
const listed = await listAllSessions();
mark('listAll', t0);
console.log(JSON.stringify({ sessions: listed.sessions?.length || 0 }));
