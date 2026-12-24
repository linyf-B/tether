/**
 * 列表 title 与 /timeline title 一致；工具 cmd 不含 MCP JSON 垃圾。
 * 用法: node scripts/test-timeline-consistency.mjs [--port 8787] [--token mvp-local]
 */
import { parseLines } from '../lib/timeline.js';
import { extractUserQuery, cursorTitleFromPrompt } from '../lib/cursor-store.js';
import { defaultPortToken } from './load-hook-env.mjs';

const argv = process.argv.slice(2);
const argOf = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
const defaults = defaultPortToken();
const PORT = argOf('--port', defaults.port);
const TOKEN = argOf('--token', defaults.token);
const BASE = `http://127.0.0.1:${PORT}`;
const H = { Authorization: `Bearer ${TOKEN}` };
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

let pass = 0; let fail = 0;
const ok = (name, cond, extra) => {
  if (cond) { pass++; console.log('PASS ::', name, extra ? JSON.stringify(extra).slice(0, 180) : ''); }
  else { fail++; console.log('FAIL ::', name, extra ? JSON.stringify(extra).slice(0, 240) : ''); }
};

const toolLine = JSON.stringify({
  type: 'assistant',
  role: 'assistant',
  message: {
    content: [{
      type: 'tool_use',
      name: 'Bash',
      id: 'tu1',
      input: { namespace: 'cursor', toolName: 'WebSearch', query: 'weather' },
    }],
  },
});
const parsed = parseLines([toolLine], { tool: 'cursor', sessionId: 'cursor:00000000-0000-4000-8000-000000000001' });
const toolItem = parsed.items.find((i) => i.kind === 'tool');
ok('MCP toolKind 为 search', toolItem?.toolKind === 'search', { toolKind: toolItem?.toolKind });
ok('MCP cmd 非 JSON', toolItem && !String(toolItem.cmd || '').includes('{"namespace"'), { cmd: toolItem?.cmd });

const t0uRaw = '<timestamp>Thursday, Dec 17, 2026, 10:21 AM (UTC+8)</timestamp>\n<message_address>t0u</message_address>\n<user_query>\n今天天气如何\n</user_query>';
ok('extractUserQuery 无 t0u', extractUserQuery(t0uRaw) === '今天天气如何', { got: extractUserQuery(t0uRaw) });
const sysRaw = '<available_subagent_types>\nAvailable subagent_types and a quick description\n</available_subagent_types>';
ok('系统说明不当用户话术', extractUserQuery(sysRaw) === '', { got: extractUserQuery(sysRaw) });
const imgTitle = '[Image] [Image] The following images were provided by the user and saved to disk';
ok('图片占位不作标题', cursorTitleFromPrompt(imgTitle) == null);

const r = await fetch(`${BASE}/api/sessions`, { headers: H });
const data = await r.json();
const claude = (data.sessions || []).filter((s) => s.tool === 'claude').slice(0, 3);
const cursor = (data.sessions || []).filter((s) => s.tool === 'cursor').slice(0, 3);
const sample = [...claude, ...cursor];

for (const s of sample) {
  const tl = await (await fetch(`${BASE}/api/sessions/${encodeURIComponent(s.id)}/timeline?limit=40`, { headers: H })).json();
  const titleOk = tl.title && tl.title !== s.id && !UUID_RE.test(String(tl.title))
    && !/\bt0u\b/i.test(String(tl.title))
    && !/^\[Image\]/i.test(String(tl.title))
    && !/The following images were provided/i.test(String(tl.title));
  ok(`timeline title 非 uuid (${s.id.slice(0, 8)})`, titleOk, {
    list: s.title,
    timeline: tl.title,
  });
  const badTool = (tl.items || []).find((it) => it.kind === 'tool' && /\{"namespace"/.test(String(it.cmd || '')));
  ok(`tool cmd 干净 (${s.id.slice(0, 8)})`, !badTool, badTool ? { cmd: badTool.cmd } : undefined);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);