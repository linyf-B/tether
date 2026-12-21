/**
 * 对比归并前后 Cursor 会话数量（只读扫描）
 */
import { buildCursorListSessions } from '../lib/cursor-store.js';
import { loadDispatched } from '../lib/dispatch-registry.js';

const dispatchedIds = new Set(loadDispatched().map((x) => x.sessionId));
const rows = await buildCursorListSessions({
  dispatchedIds,
  pendingBySession: new Map(),
  workspaceBranches: new Map(),
  readGitBranch: async () => null,
  seenScanPaths: new Set(),
});

const byOrigin = { ide: 0, cli: 0, dispatched: 0, subagent: 0 };
let multiSource = 0;
for (const r of rows) {
  byOrigin[r.origin] = (byOrigin[r.origin] || 0) + 1;
  if (r.sources?.length > 1) multiSource += 1;
}

console.log(JSON.stringify({
  mergedTotal: rows.length,
  byOrigin,
  multiSourceMerged: multiSource,
  note: '旧逻辑可能把同一 uuid 在 transcripts + acp + 多 hash 下重复列出；现按 uuid 一条',
}, null, 2));