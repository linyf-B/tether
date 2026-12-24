/**
 * Cursor transcript turn_ended / mtime 状态推导
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  deriveCursorTranscriptState,
  readCursorTranscriptLastEvent,
  listCursorChatsCreatedAfter,
  workspacePathMatches,
  findWorkspaceByUuid,
} from '../lib/cursor-store.js';

let failed = 0;
function pass(msg) { console.log(`PASS :: ${msg}`); }
function fail(msg) { console.log(`FAIL :: ${msg}`); failed += 1; }

function tmpJsonl(name) {
  return path.join(os.tmpdir(), `tether-cursor-state-${name}-${process.pid}.jsonl`);
}

async function writeJsonl(filePath, lines) {
  await fsp.writeFile(filePath, lines.join('\n') + (lines.length ? '\n' : ''), 'utf8');
}

const userLine = JSON.stringify({
  type: 'user',
  message: { role: 'user', content: [{ type: 'text', text: 'hi' }] },
});
const assistantLine = JSON.stringify({
  type: 'assistant',
  message: { role: 'assistant', content: [{ type: 'text', text: 'hello' }] },
});
const turnEndedLine = JSON.stringify({ type: 'turn_ended', status: 'success' });

const p1 = tmpJsonl('ended');
await writeJsonl(p1, [userLine, assistantLine, turnEndedLine]);
const s1 = await deriveCursorTranscriptState(p1);
if (s1 === 'idle') pass('turn_ended + 新 mtime → idle');
else fail(`turn_ended + 新 mtime 应为 idle，得 ${s1}`);

const p2 = tmpJsonl('running');
await writeJsonl(p2, [userLine, assistantLine]);
const s2 = await deriveCursorTranscriptState(p2);
if (s2 === 'running') pass('无 turn_ended + 新 mtime → running');
else fail(`无 turn_ended + 新 mtime 应为 running，得 ${s2}`);

const p3 = tmpJsonl('stale');
await writeJsonl(p3, [userLine, assistantLine]);
const old = new Date(Date.now() - 3 * 60 * 60 * 1000);
fs.utimesSync(p3, old, old);
const s3 = await deriveCursorTranscriptState(p3);
if (s3 === 'idle') pass('无 turn_ended + 旧 mtime → idle');
else fail(`无 turn_ended + 旧 mtime 应为 idle，得 ${s3}`);

const p3bDir = path.join(os.tmpdir(), `tether-cursor-state-compact-${process.pid}`);
const p3b = path.join(p3bDir, 'chat.jsonl');
await fsp.mkdir(path.join(p3bDir, 'compaction'), { recursive: true });
await writeJsonl(p3b, [userLine, assistantLine]);
fs.utimesSync(p3b, old, old);
await fsp.writeFile(path.join(p3bDir, 'compaction', 'INDEX.md'), 'live\n', 'utf8');
const s3b = await deriveCursorTranscriptState(p3b);
if (s3b === 'running') pass('jsonl 旧但 compaction 新 → running');
else fail(`compaction 更新后应为 running，得 ${s3b}`);

const p3cDir = path.join(os.tmpdir(), `tether-cursor-state-ended-compact-${process.pid}`);
const p3c = path.join(p3cDir, 'chat.jsonl');
await fsp.mkdir(path.join(p3cDir, 'compaction'), { recursive: true });
await writeJsonl(p3c, [userLine, assistantLine, turnEndedLine]);
const endedOld = new Date(Date.now() - 4 * 60 * 1000);
fs.utimesSync(p3c, endedOld, endedOld);
await fsp.writeFile(path.join(p3cDir, 'compaction', 'INDEX.md'), 'live\n', 'utf8');
const s3c = await deriveCursorTranscriptState(p3c);
if (s3c === 'running') pass('turn_ended 但 compaction 更新 → running');
else fail(`turn_ended 且 compaction 更新后应为 running，得 ${s3c}`);

const p4 = tmpJsonl('partial');
const partialBody = [userLine, assistantLine].join('\n') + '\n{"type":"turn_ended","status":"succ';
await fsp.writeFile(p4, partialBody, 'utf8');
const ev4 = await readCursorTranscriptLastEvent(p4);
const s4 = await deriveCursorTranscriptState(p4);
if (ev4?.hasPartialTail === true) pass('不完整尾行 hasPartialTail');
else fail('不完整尾行应 hasPartialTail === true');
if (s4 === 'running') pass('不完整尾行 + 新 mtime → running');
else fail(`不完整尾行应为 running，得 ${s4}`);

const missing = await readCursorTranscriptLastEvent(path.join(os.tmpdir(), `no-such-${process.pid}.jsonl`));
if (missing === null) pass('不存在文件 → null');
else fail('不存在文件应返回 null');

if (!workspacePathMatches('', 'D:\\_A\\MeDOCS\\Project\\tether')) pass('空 cwd 不算仓库匹配');
else fail('空 cwd 不应匹配目标仓库');
if (workspacePathMatches('D:\\_A\\MeDOCS\\Project\\tether', 'D:\\_A\\MeDOCS\\Project\\tether')) pass('同一仓库路径匹配');
else fail('同一仓库路径应匹配');
if (!workspacePathMatches('D:\\_A\\Tontech\\Project\\TongTUS\\code\\TUS', 'D:\\_A\\MeDOCS\\Project\\tether')) pass('TUS 不匹配 tether');
else fail('TUS 不应匹配 tether');

const wrongUuid = '6bec2e93-0980-4ca1-8845-b6897d36c173';
const wrongCwd = findWorkspaceByUuid(wrongUuid, { allowDefault: false });
if (wrongCwd && workspacePathMatches(wrongCwd, 'D:\\_A\\Tontech\\Project\\TongTUS\\code\\TUS')) {
  pass('复测新建会话能从 transcript 反查到 TUS');
} else {
  fail(`复测新建会话仓库反查失败: ${wrongCwd || 'null'}`);
}
const created = await listCursorChatsCreatedAfter(Date.now() - 6 * 60 * 60 * 1000);
const wrongRow = created.find((c) => c.uuid === wrongUuid);
if (wrongRow?.cwd && workspacePathMatches(wrongRow.cwd, 'D:\\_A\\Tontech\\Project\\TongTUS\\code\\TUS')) {
  pass('新建轮询结果带上 transcript 仓库');
} else {
  fail(`新建轮询 cwd 应为 TUS，得 ${wrongRow?.cwd || 'missing'}`);
}
if (wrongRow && !workspacePathMatches(wrongRow.cwd, 'D:\\_A\\MeDOCS\\Project\\tether')) {
  pass('落到 TUS 的新建不会被当成 tether 成功');
} else {
  fail('落到 TUS 的新建仍被当成 tether');
}

for (const p of [p1, p2, p3, p4]) {
  try { await fsp.unlink(p); } catch { /* */ }
}
try { await fsp.rm(p3bDir, { recursive: true, force: true }); } catch { /* */ }
try { await fsp.rm(p3cDir, { recursive: true, force: true }); } catch { /* */ }

if (failed) {
  console.log(`\n${failed} 项失败`);
  process.exitCode = 1;
} else {
  console.log('\n全部断言通过');
}