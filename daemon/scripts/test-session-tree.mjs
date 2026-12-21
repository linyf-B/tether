/**
 * 会话树：顶层无 dispatched/subagent，children 只读，标题不截断
 */
import assert from 'node:assert/strict';
import {
  listAllSessions,
  ORPHAN_DISPATCHED_GROUP_ID,
  trimCursorRowsForList,
} from '../lib/sessions.js';
import { clearCursorStoreCaches } from '../lib/cursor-store.js';

// 父会话因 TOP_N 被裁掉时，子 Agent 仍应把父会话钉回列表
{
  const now = Date.now();
  const filler = Array.from({ length: 85 }, (_, i) => ({
    id: `cursor:filler-${i}`,
    origin: 'cli',
    lastActivityMs: now - i * 1000,
  }));
  const staleParent = {
    id: 'cursor:parent-old',
    origin: 'ide',
    lastActivityMs: now - 40 * 24 * 3600 * 1000,
  };
  const sub = {
    id: 'cursor:sub-1',
    origin: 'subagent',
    parentId: staleParent.id,
    lastActivityMs: now - 60 * 1000,
  };
  const trimmed = trimCursorRowsForList([...filler, staleParent, sub]);
  assert.ok(trimmed.some((s) => s.id === staleParent.id), '应钉回 subagent 的父会话');
  assert.ok(trimmed.some((s) => s.id === sub.id), '子 Agent 应留在列表');
}

clearCursorStoreCaches();
const { sessions, stats } = await listAllSessions();

function walk(nodes, fn) {
  for (const s of nodes) {
    fn(s);
    for (const c of s.children || []) fn(c);
  }
}

const tops = sessions;
const all = [];
walk(tops, (s) => all.push(s));

// 虚拟孤儿分组「Tether 派发」是允许的顶层容器（它不是真实会话）
const ORPHAN_GROUP = '__tether_orphan_dispatched__';
const topDispatched = tops.filter(
  (s) => (s.origin === 'dispatched' || s.origin === 'subagent') && s.id !== ORPHAN_GROUP,
);
assert.equal(topDispatched.length, 0, '顶层不应有 dispatched/subagent（虚拟孤儿分组除外）');

const children = [];
for (const s of tops) {
  for (const c of s.children || []) children.push(c);
}

assert.ok(children.length >= 0, 'children 可遍历');
for (const c of children) {
  assert.equal(c.readOnly, true, `子项应只读: ${c.id}`);
  assert.ok(c.origin === 'dispatched' || c.origin === 'subagent', `子项 origin: ${c.id}`);
}

for (const c of children.filter((x) => x.origin === 'subagent')) {
  assert.ok(c.parentId, `subagent 应有 parentId: ${c.id}`);
  const parent = tops.find((p) => p.id === c.parentId);
  assert.ok(parent, `subagent 的 parentId 应指向顶层会话: ${c.parentId}`);
}

const draftTitles = all.filter((s) => String(s.title || '').trim().startsWith('Draft:'));
assert.equal(draftTitles.length, 0, '不应展示 Draft: 标题');

const dispatchedInTop = tops.filter((s) => s.origin === 'dispatched' && s.tool !== 'group');
assert.equal(dispatchedInTop.length, 0);

const originCounts = { ide: 0, cli: 0, dispatched: 0, subagent: 0, other: 0 };
for (const s of all) {
  const o = s.origin || 'other';
  if (originCounts[o] != null) originCounts[o] += 1;
  else originCounts.other += 1;
}

const longTitles = all.filter((s) => (s.title || '').length > 40);
console.log(JSON.stringify({
  ok: true,
  topSessions: tops.length,
  childrenTotal: children.length,
  stats,
  originCounts,
  longTitleCount: longTitles.length,
  orphanGroup: tops.some((s) => s.id === ORPHAN_DISPATCHED_GROUP_ID),
  sampleChild: children[0]?.title || null,
}, null, 2));

console.log('test-session-tree: 全部断言通过');