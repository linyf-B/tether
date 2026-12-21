/**
 * 读取探针 v2 结果，按实验分组展示。
 */
import fs from 'node:fs';
import os from 'node:os';

const p = `${os.homedir()}/.tether/cmd-probe2.json`;
if (!fs.existsSync(p)) {
  console.log('还没生成:', p);
  console.log('请重启 Cursor，等 10 秒后再运行本脚本。');
  process.exit(1);
}

const d = JSON.parse(fs.readFileSync(p, 'utf8'));
console.log('生成时间:', d.generatedAt);
console.log('vscode:', d.vscodeVersion || d.vscode, '| app:', d.appName);

const e = d.experiments || {};

if (e.B_focus) {
  console.log('\n=== 实验 B：聚焦输入框 ===');
  console.log(' ok:', e.B_focus.ok, '| error:', e.B_focus.error || '无');
  console.log(' tab before:', e.B_focus.tabBefore, '| after:', e.B_focus.tabAfter);
}

if (Array.isArray(e.C_newChat)) {
  console.log('\n=== 实验 C：新建 chat ===');
  e.C_newChat.forEach((x) => {
    console.log(`  ${x.cmd}: ok=${x.ok}${x.error ? ' err=' + String(x.error).slice(0, 80) : ''} tabs ${x.tabCountBefore}→${x.tabCountAfter}`);
  });
}

if (Array.isArray(e.D_insertText)) {
  console.log('\n=== 实验 D：插入文本（关键）===');
  e.D_insertText.forEach((x) => {
    const state = x.skipped ? `SKIPPED (${x.skipped})` : x.ok ? 'OK' : `FAIL: ${String(x.error || '').slice(0, 100)}`;
    console.log(`  ${x.cmd} [${x.arg || 'noarg'}]: ${state}`);
  });
}

if (e.E_readInput) {
  console.log('\n=== 实验 E：读取输入框 ===');
  console.log(JSON.stringify(e.E_readInput, null, 1).slice(0, 900));
}

if (d.conclusion) {
  console.log('\n=== 结论 ===');
  console.log(JSON.stringify(d.conclusion, null, 1));
}

if (d.error) console.log('\n=== 错误 ===\n', d.error);