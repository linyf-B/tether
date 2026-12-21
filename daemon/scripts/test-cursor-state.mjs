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
const old = new Date(Date.now() - 10 * 60 * 1000);
fs.utimesSync(p3, old, old);
const s3 = await deriveCursorTranscriptState(p3);
if (s3 === 'idle') pass('无 turn_ended + 旧 mtime → idle');
else fail(`无 turn_ended + 旧 mtime 应为 idle，得 ${s3}`);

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

for (const p of [p1, p2, p3, p4]) {
  try { await fsp.unlink(p); } catch { /* */ }
}

if (failed) {
  console.log(`\n${failed} 项失败`);
  process.exitCode = 1;
} else {
  console.log('\n全部断言通过');
}