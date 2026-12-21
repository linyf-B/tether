/**
 * combineRunTimeline：文件历史 + 内存 run 条目合并顺序
 */
import { combineRunTimeline } from '../lib/cursor-run.js';

let failed = 0;
function pass(msg) { console.log(`PASS :: ${msg}`); }
function fail(msg) { console.log(`FAIL :: ${msg}`); failed += 1; }

function user(text) { return { kind: 'user', id: `user:${text}`, text }; }
function agent(id) { return { kind: 'agent', id: `agent:${id}` }; }
function tool(id) { return { kind: 'tool', id }; }
function thinking(id) { return { kind: 'thinking', id: `thinking:${id}` }; }

function ids(items) {
  return items.map((x) => `${x.kind}:${x.id}`).join(', ');
}

// 1) 匹配 user q2 后接 run 条目；历史 tool:old 保留，run 用 tool:new
{
  const fileItems = [user('q1'), agent('a1'), tool('tool:old'), user('q2')];
  const runItems = [thinking('th1'), tool('tool:new'), agent('a2')];
  const out = combineRunTimeline(fileItems, runItems, 'q2');
  const expect = [
  user('q1'), agent('a1'), tool('tool:old'), user('q2'), thinking('th1'), tool('tool:new'), agent('a2'),
  ];
  const ok =
    out.length === expect.length
    && ids(out) === ids(expect)
    && out.filter((x) => x.kind === 'user' && x.text === 'q2').length === 1;
  if (ok) pass('prompt 边界 + 不同 tool id：历史在前，run 在后，q2 一次');
  else fail(`case1 得 [${ids(out)}] 期望 [${ids(expect)}]`);
}

// 2) 文件尚未写入本轮 user
{
  const fileItems = [user('q1'), agent('a1')];
  const runItems = [thinking('th1'), agent('a2')];
  const out = combineRunTimeline(fileItems, runItems, 'q2');
  const expect = [user('q1'), agent('a1'), thinking('th1'), agent('a2')];
  if (ids(out) === ids(expect)) pass('无匹配 user：历史全保留 + run 追加');
  else fail(`case2 得 [${ids(out)}] 期望 [${ids(expect)}]`);
}

// 3) 同 kind+id 去重：历史 tool:same 去掉，只保留 run 位置
{
  const fileItems = [user('q1'), tool('tool:same'), user('q2'), tool('tool:same')];
  const runItems = [thinking('th1'), tool('tool:same'), agent('a2')];
  const out = combineRunTimeline(fileItems, runItems, 'q2');
  const sameCount = out.filter((x) => x.id === 'tool:same').length;
  const lastIdx = out.map((x) => x.id).lastIndexOf('tool:same');
  const runTool = runItems.find((x) => x.id === 'tool:same');
  if (sameCount === 1 && lastIdx === out.length - 2 && out[lastIdx] === runTool) {
    pass('同 id 去重：仅 run 版本一次且在 run 位置');
  } else fail(`case3 sameCount=${sameCount} lastIdx=${lastIdx}`);
}

// 4) runItems 为空
{
  const fileItems = [user('q1'), agent('a1')];
  const out = combineRunTimeline(fileItems, [], 'q2');
  if (ids(out) === ids(fileItems)) pass('run 空 → 原 fileItems');
  else fail('case4 应返回原 fileItems');
}

// 5) 无 prompt
{
  const fileItems = [user('q1'), agent('a1'), user('q2')];
  const runItems = [thinking('th1')];
  const out = combineRunTimeline(fileItems, runItems, '');
  const expect = [...fileItems, ...runItems];
  if (ids(out) === ids(expect)) pass('空 prompt：全历史 + run');
  else fail(`case5 得 [${ids(out)}] 期望 [${ids(expect)}]`);
}

if (failed) {
  console.log(`\n${failed} failed`);
  process.exitCode = 1;
} else {
  console.log('\nAll PASS');
}