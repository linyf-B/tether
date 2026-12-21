#!/usr/bin/env node
/**
 * 验证 Cursor 扩展注入 HTTP（需 Cursor 已开且 Tether 扩展已 activate）。
 * 用法：node scripts/test-inject.mjs [--clear]
 */
import { injectHealthCheck, injectToCursor } from '../lib/cursor-inject.js';

const CLEAR = process.argv.includes('--clear');
const TEST_TEXT = 'TETHER_INJECT_TEST_' + Date.now();

function fail(msg) {
  console.error('FAIL:', msg);
  process.exit(1);
}

const health = await injectHealthCheck();
if (!health.ok || !health.body?.ok) {
  fail(health.reason || 'GET /health 不可达（扩展未监听 127.0.0.1:47824）');
}
console.log('OK   GET /health', JSON.stringify(health.body));

const inj = await injectToCursor(TEST_TEXT, { submit: false });
if (!inj.ok || !inj.injected) {
  const reason = String(inj.reason || JSON.stringify(inj));
  // 「Cursor 不在前台」是设计内的安全保护，不是产品缺陷。
  // 只有真的前台确认过 Cursor 时才算失败，否则明确标记 SKIP。
  if (/切到前台|前台/.test(reason) && health.body?.cursorForeground === false) {
    console.log('SKIP  POST /inject（Cursor 不在前台，注入按设计被拒绝）');
    console.log('PASS test-inject（health 正常；注入需 Cursor 在前台时手动验证）');
    process.exit(0);
  }
  fail(reason);
}
console.log('OK   POST /inject', { injected: inj.injected, submitted: inj.submitted });

if (CLEAR) {
  const clr = await injectToCursor('', { submit: false });
  if (!clr.ok) console.warn('WARN 清空输入框失败:', clr.reason);
  else console.log('OK   已尝试清空 composer（注入空文本）');
}

console.log('PASS test-inject（请在 Cursor composer 目视确认测试文本；未 submit）');