/**
 * Cursor composer bubble → 时间线：思考、稳定 id、增量游标。
 * 用法: node scripts/test-cursor-composer.mjs
 */
import { bubblesToItems, composerStateFrom, formatComposerCursor, parseComposerCursor } from '../lib/cursor-composer.js';
import { parseLines } from '../lib/timeline.js';

let pass = 0;
let fail = 0;
const ok = (name, cond, extra) => {
  if (cond) { pass += 1; console.log('PASS ::', name); }
  else { fail += 1; console.log('FAIL ::', name, extra ? JSON.stringify(extra).slice(0, 240) : ''); }
};

const headers = [
  { bubbleId: 'u1', type: 1, createdAt: '2026-12-22T09:00:00.000Z' },
  { bubbleId: 't1', type: 2, createdAt: '2026-12-22T09:00:01.000Z', grouping: { hasThinking: true }, completedAtMs: null },
  { bubbleId: 'a1', type: 2, createdAt: '2026-12-22T09:00:02.000Z' },
  { bubbleId: 'k1', type: 2, createdAt: '2026-12-22T09:00:03.000Z', grouping: { toolFormerTool: 'read_file', toolFormerStatus: 'completed' } },
];
const bubbles = new Map([
  ['u1', { type: 1, text: '你好', bubbleId: 'u1' }],
  ['t1', { type: 2, bubbleId: 't1', thinking: { text: '先看会话库', signature: 'sig' }, thinkingDurationMs: 1200 }],
  ['a1', { type: 2, bubbleId: 'a1', text: '同一段回复' }],
  ['k1', { type: 2, bubbleId: 'k1', toolFormerData: { name: 'read_file', status: 'completed', toolCallId: 'call-1\nfc_x', rawArgs: '{"path":"daemon/public/tether-app.js"}' } }],
]);
const parsed = bubblesToItems(headers, bubbles);
ok('用户消息', parsed.items[0]?.kind === 'user' && parsed.items[0].id === 'user:u1');
ok('思考过程', parsed.items[1]?.kind === 'thinking' && parsed.items[1].text.includes('会话库') && parsed.items[1].status === 'done');
ok('思考不含签名', !JSON.stringify(parsed.items[1]).includes('sig'));

const jsonThink = bubblesToItems(
  [{ bubbleId: 'tj', type: 2, createdAt: '2026-12-22T09:00:01.000Z', completedAtMs: Date.now() }],
  new Map([['tj', { type: 2, bubbleId: 'tj', thinking: '{"text":"先看会话库"}', thinkingDurationMs: 800 }]]),
);
ok('思考 JSON 字符串展开', jsonThink.items[0]?.kind === 'thinking' && jsonThink.items[0].text === '先看会话库', jsonThink.items[0]);
ok('回复 id 稳定', parsed.items[2]?.id === 'agent:a1');
ok('工具路径', parsed.items[3]?.kind === 'tool' && String(parsed.items[3].cmd).includes('tether-app.js'));
ok('工具 id 不含空白', parsed.items[3]?.id === 'tool:call-1_fc_x', { id: parsed.items[3]?.id });

const prunedHeaders = [
  { bubbleId: 'g1', type: 2, createdAt: '2026-12-22T09:10:00.000Z', completedAtMs: Date.now() - 60_000, grouping: { toolFormerTool: 'ripgrep_raw_search', toolFormerStatus: 'completed', toolDisplayPath: 'D:\\\\_A\\\\MeDOCS\\\\Project\\\\tether\\\\daemon\\\\lib\\\\timeline.js' } },
];
const prunedBubbles = new Map([
  ['g1', { type: 2, bubbleId: 'g1', toolFormerData: { name: 'ripgrep_raw_search', status: 'loading', toolCallId: 'call-g', rawArgs: '{}', params: '' } }],
]);
const pruned = bubblesToItems(prunedHeaders, prunedBubbles);
ok('完成后仍显示搜索路径', pruned.items[0]?.toolKind === 'search' && String(pruned.items[0].cmd).includes('timeline.js') && pruned.items[0].stat !== '进行中', pruned.items[0]);
ok('完成分组不再当成运行', composerStateFrom(prunedHeaders, prunedBubbles, Date.now() - 60_000) === 'idle');

const liveHeaders = [
  { bubbleId: 's1', type: 2, createdAt: new Date().toISOString(), grouping: { toolFormerTool: 'run_terminal_command_v2', toolFormerStatus: 'loading' } },
];
const liveBubbles = new Map([
  ['s1', { type: 2, bubbleId: 's1', toolFormerData: { name: 'run_terminal_command_v2', status: 'loading', toolCallId: 'call-s', params: { command: 'node -v', commandDescription: 'version' } } }],
]);
const live = bubblesToItems(liveHeaders, liveBubbles);
ok('终端显示命令', live.items[0]?.toolKind === 'bash' && live.items[0].cmd === 'node -v' && live.items[0].stat === '进行中', live.items[0]);
ok('进行中的终端算运行', composerStateFrom(liveHeaders, liveBubbles, Date.now()) === 'running');

const globHeaders = [
  { bubbleId: 'gl1', type: 2, createdAt: '2026-12-22T09:10:00.000Z', completedAtMs: 1, grouping: { toolFormerStatus: 'completed' } },
];
const globBubbles = new Map([
  ['gl1', { type: 2, bubbleId: 'gl1', toolFormerData: { name: 'glob_file_search', status: 'completed', toolCallId: 'call-gl', params: { globPattern: '*.txt', targetDirectory: 'daemon/scripts' }, result: '{"directories":["a.txt","b.txt"]}' } }],
]);
const globbed = bubblesToItems(globHeaders, globBubbles);
ok('glob 显示模式和结果', String(globbed.items[0]?.cmd).includes('*.txt') && String(globbed.items[0]?.body).includes('a.txt'), globbed.items[0]);

const mcpHeaders = [
  { bubbleId: 'm1', type: 2, createdAt: '2026-12-22T09:12:00.000Z', completedAtMs: 1, grouping: { toolFormerTool: 'mcp-cursor-ide-browser-browser_navigate', toolFormerStatus: 'completed' } },
];
const mcpBubbles = new Map([
  ['m1', { type: 2, bubbleId: 'm1', toolFormerData: { name: 'mcp-cursor-ide-browser-browser_navigate', status: 'completed', toolCallId: 'call-m', params: { toolName: 'browser_navigate', arguments: { url: 'http://127.0.0.1:47823/#detail' } }, result: { content: [{ type: 'text', text: 'Opened detail' }] } } }],
]);
const mcp = bubblesToItems(mcpHeaders, mcpBubbles);
ok('MCP 结果展开成正文', String(mcp.items[0]?.cmd).includes('browser_navigate') && String(mcp.items[0]?.body).includes('Opened detail') && !String(mcp.items[0]?.body).includes('"content"'), mcp.items[0]);

const nestedMcpBubbles = new Map([
  ['m1', { type: 2, bubbleId: 'm1', toolFormerData: { name: 'mcp-cursor-ide-browser-browser_navigate', status: 'completed', toolCallId: 'call-m2', params: { toolName: 'browser_navigate' }, result: '{"result":"{\\"content\\":[{\\"type\\":\\"text\\",\\"text\\":\\"Opened nested\\"}]}"}' } }],
]);
const nestedMcp = bubblesToItems(mcpHeaders, nestedMcpBubbles);
ok('MCP 嵌套结果也展开', String(nestedMcp.items[0]?.body).includes('Opened nested') && !String(nestedMcp.items[0]?.body).includes('"content"'), nestedMcp.items[0]);

const editHeaders = [
  { bubbleId: 'e1', type: 2, createdAt: '2026-12-22T09:20:00.000Z', completedAtMs: 1, grouping: { toolFormerTool: 'edit_file_v2', toolFormerStatus: 'completed', toolDisplayPath: 'daemon/lib/cursor-composer.js' } },
];
const editBubbles = new Map([
  ['e1', { type: 2, bubbleId: 'e1', toolFormerData: { name: 'edit_file_v2', status: 'completed', toolCallId: 'call-e', rawArgs: '{}', result: '{"beforeContentId":"composer.content.aaa","afterContentId":"composer.content.bbb"}', additionalData: { precomputedDiff: '@@ -1 +1 @@\n-old\n+new' } } }],
]);
const edited = bubblesToItems(editHeaders, editBubbles);
ok('编辑结果只剩内容编号时改显示 diff', String(edited.items[0]?.body).includes('+new') && !String(edited.items[0]?.body).includes('beforeContentId'), edited.items[0]);

const groupedMcpHeaders = [
  { bubbleId: 'gm1', type: 2, createdAt: '2026-12-22T09:22:00.000Z', grouping: { toolFormerTool: 19, toolFormerStatus: 'loading', mcpToolName: 'browser_cdp', mcpProviderIdentifier: 'cursor-ide-browser' } },
];
const groupedMcpBubbles = new Map([
  ['gm1', { type: 2, bubbleId: 'gm1', toolFormerData: { name: 'mcp--', status: 'loading', toolCallId: 'call-gm', rawArgs: '{}' } }],
]);
const groupedMcp = bubblesToItems(groupedMcpHeaders, groupedMcpBubbles);
ok('分组里的 MCP 名立刻显示', groupedMcp.items[0]?.cmd === 'browser_cdp' && groupedMcp.items[0]?.stat === '进行中', groupedMcp.items[0]);

const argMcpHeaders = [
  { bubbleId: 'am1', type: 2, createdAt: '2026-12-22T09:23:00.000Z', grouping: { toolFormerTool: 19, toolFormerStatus: 'loading' } },
];
const argMcpBubbles = new Map([
  ['am1', { type: 2, bubbleId: 'am1', toolFormerData: { name: 'mcp--', status: 'loading', toolCallId: 'call-am', params: { toolName: 'browser_snapshot', arguments: {} } } }],
]);
const argMcp = bubblesToItems(argMcpHeaders, argMcpBubbles);
ok('参数里的 MCP 名也能显示', argMcp.items[0]?.cmd === 'browser_snapshot', argMcp.items[0]);

const editArgHeaders = [
  { bubbleId: 'e2', type: 2, createdAt: '2026-12-22T09:24:00.000Z', completedAtMs: 1, grouping: { toolFormerTool: 'edit_file_v2', toolFormerStatus: 'completed', toolDisplayPath: 'daemon/lib/timeline.js' } },
];
const editArgBubbles = new Map([
  ['e2', { type: 2, bubbleId: 'e2', toolFormerData: { name: 'edit_file_v2', status: 'completed', toolCallId: 'call-e2', params: { path: 'daemon/lib/timeline.js', old_string: '旧句子', new_string: '新句子' }, result: '{"beforeContentId":"composer.content.ccc"}' } }],
]);
const editArgs = bubblesToItems(editArgHeaders, editArgBubbles);
ok('编辑参数还在时显示改动', String(editArgs.items[0]?.body).includes('旧句子') && String(editArgs.items[0]?.body).includes('新句子') && !String(editArgs.items[0]?.body).includes('beforeContentId'), editArgs.items[0]);

const prunedEditHeaders = [
  { bubbleId: 'e3', type: 2, createdAt: '2026-12-22T09:25:00.000Z', completedAtMs: 1, grouping: { toolFormerTool: 'edit_file_v2', toolFormerStatus: 'completed', toolDisplayPath: 'daemon/lib/cursor-store.js' } },
];
const prunedEditBubbles = new Map([
  ['e3', { type: 2, bubbleId: 'e3', toolFormerData: { name: 'edit_file_v2', status: 'completed', toolCallId: 'call-e3', params: { relativeWorkspacePath: 'daemon/lib/cursor-store.js' }, result: '{"beforeContentId":"composer.content.ddd"}' } }],
]);
const prunedEdit = bubblesToItems(prunedEditHeaders, prunedEditBubbles);
ok('差异丢失时不拿当前文件冒充改动', String(prunedEdit.items[0]?.body).includes('差异已不在会话库') && !String(prunedEdit.items[0]?.body).includes('import fs'), prunedEdit.items[0]);

const cursor = formatComposerCursor(4, 'abcd');
const back = parseComposerCursor(cursor);
ok('游标可还原', back?.count === 4 && back?.fp === 'abcd');
ok('旧游标不当 composer', parseComposerCursor('179000:120') == null);

const line = JSON.stringify({
  role: 'assistant',
  message: { content: [{ type: 'text', text: '同一段回复' }] },
});
const once = parseLines([line], { tool: 'cursor', sessionId: 'cursor:00000000-0000-4000-8000-000000000001' });
const twice = parseLines(['{"role":"user","message":{"content":[{"type":"text","text":"前文"}]}}', line], { tool: 'cursor', sessionId: 'cursor:00000000-0000-4000-8000-000000000001' });
const id1 = once.items.find((it) => it.kind === 'agent')?.id;
const id2 = twice.items.find((it) => it.kind === 'agent')?.id;
ok('jsonl 回复 id 不随切片位置变化', Boolean(id1) && id1 === id2, { id1, id2 });

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
