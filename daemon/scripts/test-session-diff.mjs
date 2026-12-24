/**
 * 会话改动只统计本会话真正改过的文件，包括 CallDynamicTool 删除。
 */
import { touchedRelPathsFromJsonlText } from '../lib/diff.js';

let failed = 0;
function pass(msg) { console.log(`PASS :: ${msg}`); }
function fail(msg) { console.log(`FAIL :: ${msg}`); failed += 1; }

const cwd = 'D:\\_A\\MeDOCS\\Project\\tether';
const lines = [
  JSON.stringify({
    role: 'assistant',
    message: {
      content: [
        { type: 'tool_use', name: 'Read', input: { path: 'D:\\_A\\MeDOCS\\Project\\tether\\daemon\\scripts\\ui-check.mjs' } },
        { type: 'tool_use', name: 'StrReplace', input: { path: 'D:\\_A\\MeDOCS\\Project\\tether\\daemon\\lib\\diff.js', old_string: 'a', new_string: 'b' } },
        {
          type: 'tool_use',
          name: 'CallDynamicTool',
          input: {
            namespace: 'cursor',
            toolName: 'Delete',
            arguments: { path: 'D:\\_A\\MeDOCS\\Project\\tether\\daemon\\scripts\\_perf-once.mjs' },
          },
        },
        {
          type: 'tool_use',
          name: 'CallDynamicTool',
          input: {
            namespace: 'cursor',
            toolName: 'ReadLints',
            arguments: { path: 'D:\\_A\\MeDOCS\\Project\\tether\\daemon\\lib\\timeline.js' },
          },
        },
      ],
    },
  }),
];

const touched = touchedRelPathsFromJsonlText(lines.join('\n'), cwd);
if (touched.has('daemon/lib/diff.js')) pass('StrReplace 计入会话改动');
else fail('StrReplace 计入会话改动');
if (touched.has('daemon/scripts/_perf-once.mjs')) pass('CallDynamicTool Delete 计入会话改动');
else fail('CallDynamicTool Delete 计入会话改动');
if (!touched.has('daemon/scripts/ui-check.mjs')) pass('只读文件不计入会话改动');
else fail('只读文件不计入会话改动');
if (!touched.has('daemon/lib/timeline.js')) pass('CallDynamicTool 只读不计入会话改动');
else fail('CallDynamicTool 只读不计入会话改动');

if (failed) {
  console.log(`${4 - failed} passed, ${failed} failed`);
  process.exit(1);
}
console.log('4 passed, 0 failed');
