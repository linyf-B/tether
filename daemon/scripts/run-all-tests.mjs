/**
 * 一键跑全部测试，汇总结果。
 * 用法：node scripts/run-all-tests.mjs [--skip-browser]
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const skipBrowser = process.argv.includes('--skip-browser');

const BACKEND = [
  'api-v2-check.mjs',
  'test-timeline-consistency.mjs',
  'test-thinking-stream.mjs',
  'test-session-tree.mjs',
  'test-cursor-titles.mjs',
  'test-format-md.mjs',
  'test-inject.mjs',
  'test-realtime-resilience.mjs',
  'test-cursor-state.mjs',
  'test-session-diff.mjs',
  'test-cursor-composer.mjs',
  'test-cursor-run-order.mjs',
  'test-addr-sync.mjs',
];
const BROWSER = [
  'ui-check.mjs',
  'ui-check-extra.mjs',
  'ui-check-ui2.mjs',
  'ui-check-md.mjs',
  'ui-check-race.mjs',
  'ui-check-list.mjs',
  'ui-check-new.mjs',
  'ui-check-detail-e2e.mjs',
  'ui-check-order.mjs',
  'ui-check-stable.mjs',
];

const results = [];
function run(file) {
  const t0 = Date.now();
  let out = '';
  let code = 0;
  try {
    out = execFileSync(process.execPath, [path.join(root, 'scripts', file)], {
      cwd: root, encoding: 'utf8', timeout: 300000, stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (e) {
    out = String(e.stdout || '') + String(e.stderr || '');
    code = e.status || 1;
  }
  const ms = Date.now() - t0;
  // 提取通过/失败数
  const m1 = out.match(/(\d+)\/(\d+) passed/);
  const m2 = out.match(/(\d+) passed, (\d+) failed/);
  let summary = '';
  if (m1) summary = `${m1[1]}/${m1[2]}`;
  else if (m2) summary = `${m2[1]} passed, ${m2[2]} failed`;
  else if (/全部通过|全部断言通过/.test(out)) summary = 'OK';
  else if (/SKIP/.test(out)) summary = 'SKIP';
  else summary = code === 0 ? 'OK' : 'FAIL';
  const failed = code !== 0 || /FAIL ::/.test(out);
  results.push({ file, summary, ms, failed, out });
  console.log(`${failed ? 'FAIL' : 'PASS'}  ${file.padEnd(30)} ${summary.padEnd(22)} ${ms}ms`);
  return !failed;
}

console.log('=== 后端 ===');
let ok = 0;
let total = 0;
for (const f of BACKEND) { total += 1; if (run(f)) ok += 1; }

if (!skipBrowser) {
  console.log('\n=== 浏览器 ===');
  for (const f of BROWSER) { total += 1; if (run(f)) ok += 1; }
}

console.log(`\n汇总：${ok}/${total} 套件通过`);
const failedFiles = results.filter((r) => r.failed);
if (failedFiles.length) {
  console.log('\n失败详情：');
  for (const r of failedFiles) {
    console.log(`\n--- ${r.file} ---`);
    console.log(r.out.split('\n').filter((l) => /FAIL|Error|错误/.test(l)).slice(0, 6).join('\n'));
  }
}
process.exit(ok === total ? 0 : 1);