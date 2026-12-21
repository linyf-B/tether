/**
 * 轮询会话并推送到本机微信报告人。
 *   node scripts/wechat-watch.mjs
 *   node scripts/wechat-watch.mjs --once
 *   node scripts/wechat-watch.mjs --test
 */
import {
  loadBridgeConfig,
  saveBridgeConfig,
  tickWatch,
  sendWechatText,
  formatSessionDigest,
  ensureDataDir,
} from '../lib/wechat-bridge.js';
import { listAllSessions } from '../lib/sessions.js';
import { listPending } from '../lib/approvals.js';

const once = process.argv.includes('--once');
const test = process.argv.includes('--test');

async function main() {
  await ensureDataDir();
  const cfg = loadBridgeConfig();
  console.log(`[wechat-bridge] reporter=${cfg.reporter}`);

  if (test) {
    const listed = await listAllSessions();
    const pending = listPending();
    const msg = formatSessionDigest(listed.sessions, pending);
    const r = await sendWechatText(msg, cfg);
    console.log(JSON.stringify(r, null, 2));
    process.exit(r.ok ? 0 : 1);
  }

  if (once) {
    const r = await tickWatch({ force: true, push: true });
    console.log(JSON.stringify({
      sessions: r.sessions.length,
      pending: r.pending.length,
      pushed: r.pushed,
    }, null, 2));
    process.exit(r.pushed?.ok === false ? 1 : 0);
  }

  saveBridgeConfig({ watch: true });
  console.log(`[wechat-bridge] watching every ${cfg.intervalSec}s — Ctrl+C 停止`);

  const loop = async () => {
    try {
      const r = await tickWatch({ push: true });
      const mark = r.pushed?.ok ? 'pushed' : (r.changes.length ? 'changed-no-push' : 'idle');
      console.log(`[${new Date().toLocaleTimeString('zh-CN')}] ${mark} sessions=${r.sessions.length} changes=${r.changes.length}`);
      if (r.pushed && !r.pushed.ok) console.warn('push failed:', r.pushed.error);
    } catch (e) {
      console.error('tick error', e.message || e);
    }
  };

  await loop();
  const timer = setInterval(loop, Math.max(15, cfg.intervalSec || 45) * 1000);
  const stop = () => {
    clearInterval(timer);
    saveBridgeConfig({ watch: false });
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
