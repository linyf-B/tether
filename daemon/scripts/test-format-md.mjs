/**
 * 从 tether-app.js 抽取 formatAgentHtml 相关函数做样例输出校验（不启动完整 App）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const src = fs.readFileSync(path.join(root, 'public/tether-app.js'), 'utf8');

// escapeHtml 现在依赖 sanitizeDisplayText，抽取范围要从它前面开始。
// 起点：`function sanitizeDisplayText` 或 `function escapeHtml`（谁在前用谁）
const startIdx = (() => {
  const a = src.indexOf('function sanitizeDisplayText');
  const b = src.indexOf('function escapeHtml');
  const pick = [a, b].filter((i) => i >= 0);
  return pick.length ? Math.min(...pick) : -1;
})();
const endMatch = src.match(/return restorePh\(out\.join\(''\)\);\s*\n\s*\}/);
if (startIdx < 0 || !endMatch) {
  console.error('could not extract markdown helpers from tether-app.js');
  process.exit(1);
}
const endIdx = endMatch.index + endMatch[0].length;
const blockSrc = src.slice(startIdx, endIdx);

const formatAgentHtml = new Function(`${blockSrc}; return formatAgentHtml;`)();

const samples = [
  {
    name: 'gfm-table',
    md: '| record_id | 问题 |\n| --- | --- |\n| abc | 登录失败 |\n| def | 上传 **413** |',
    expect: ['md-table-wrap', '<th>', '<td>abc</td>', '<strong><span class="hl">413</span></strong>'],
  },
  {
    name: 'code-and-link',
    md: '见 `SKILL.md` 与 [文档](https://example.com/doc)\n\n```js\n  const x = 1;\n```',
    expect: ['md-code', 'href="https://example.com/doc"', 'md-pre', 'const x = 1'],
  },
  {
    name: 'task-quote-hr',
    md: '> 注意边界\n\n- [x] 完成\n- [ ] 待办\n\n---\n\n普通段落',
    expect: ['md-quote', '☑', '☐', 'md-hr', 'md-p'],
  },
  {
    name: 'xss-link',
    md: '[click](javascript:alert(1))',
    expect: ['javascript:alert'],
    not: ['<a href="javascript'],
  },
];

let failed = 0;
for (const s of samples) {
  const html = formatAgentHtml(s.md);
  const miss = (s.expect || []).filter((x) => !html.includes(x));
  const bad = (s.not || []).filter((x) => html.includes(x));
  if (miss.length || bad.length) {
    failed += 1;
    console.error(`FAIL ${s.name}`);
    if (miss.length) console.error('  missing:', miss);
    if (bad.length) console.error('  unwanted:', bad);
    console.error(html.slice(0, 400));
  } else {
    console.log(`ok ${s.name}`);
  }
}

process.exit(failed ? 1 : 0);