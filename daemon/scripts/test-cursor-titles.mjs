/**
 * Cursor 列表标题：优先 ai-title，列表 title≤40，titleFull 完整
 */
import assert from 'node:assert/strict';
import {
  compactCursorListTitle,
  cursorTitleFromPrompt,
  formatCursorDisplayTitle,
  buildCursorListSessions,
  clearCursorStoreCaches,
  capCursorTitleFull,
  CURSOR_TITLE_FULL_MAX,
  truncateCursorListTitle,
} from '../lib/cursor-store.js';

// compactCursorListTitle 现在的语义：去前缀 + 取第一句（按 。：换行 切分）+ 截断到 40 字
const samples = [
  ['【执行】修 Cursor 会话标题：现在直接显示了完整 prompt 文本', '修 Cursor 会话标题'],
  ['短标题', '短标题'],
  ['x'.repeat(60), `${'x'.repeat(39)}…`],
  ['第一行\n第二行很长', '第一行 第二行很长'],
  ['任务：实现登录。后续随便写', '实现登录'],
];

let ok = 0;
for (const [in_, want] of samples) {
  const got = compactCursorListTitle(in_);
  assert.equal(got, want, in_);
  assert.ok(got.length <= 40, `超长: ${got}`);
  ok++;
}
console.log(`compactCursorListTitle: ${ok} 条样例通过`);

const full = formatCursorDisplayTitle('【执行】' + 'y'.repeat(80));
assert.ok(full && full.length > 40, 'titleFull 类展示可不截断');
assert.equal(capCursorTitleFull('z'.repeat(500)).length, CURSOR_TITLE_FULL_MAX);
assert.ok(!capCursorTitleFull('z'.repeat(500)).endsWith('z'.repeat(10)));

assert.equal(cursorTitleFromPrompt('描述 仅 daemon 目录。其余忽略'), '仅 daemon 目录');

clearCursorStoreCaches();
const rows = await buildCursorListSessions({
  dispatchedIds: new Set(),
  pendingBySession: new Map(),
  workspaceBranches: new Map(),
  readGitBranch: async () => null,
  seenScanPaths: new Set(),
});
const cursor = rows.filter((r) => r.tool === 'cursor');

const dist = {};
for (const s of cursor) {
  const k = s.titleSource || 'unknown';
  dist[k] = (dist[k] || 0) + 1;
}
console.log('标题来源分布:', dist);

for (const s of cursor) {
  assert.ok(s.title && s.titleFull, `缺 title/titleFull: ${s.id}`);
  assert.ok(s.title.length <= 41, `列表标题超长: ${s.title.length} ${s.title}`);
  assert.ok(s.titleFull.length >= s.title.length, 'titleFull 应不少于 title');
  assert.ok(
    s.titleFull.length <= CURSOR_TITLE_FULL_MAX,
    `titleFull 过长: ${s.titleFull.length} ${s.id}`,
  );
}

const byLen = [...cursor].sort((a, b) => b.titleFull.length - a.titleFull.length);
console.log('最长 3 条 title / titleFull 长度:');
for (const s of byLen.slice(0, 3)) {
  console.log(`  [${s.titleSource}] ${s.title.length}/${s.titleFull.length} | ${truncateCursorListTitle(s.titleFull)} | ${s.titleFull.slice(0, 60)}…`);
}

const lens = cursor.map((s) => (s.title || '').length);
const over40 = lens.filter((n) => n > 40).length;
console.log(`实扫 cursor 会话 ${cursor.length}，title 最长 ${Math.max(0, ...lens)}，超过 40 字: ${over40}`);
console.log('全部通过');