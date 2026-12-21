/**
 * 当日会话简报 → 企微群 Webhook（不做双端对话）
 *
 *   npm run digest:today           # 打印全日简报
 *   npm run digest:today -- --push # 推送到 webhook
 *   npm run digest:watch           # 定时推送增量
 */
import {
  buildTodayDigest,
  commitDigestFingerprints,
} from '../lib/session-digest.js';
import { loadWecomConfig, sendWecomWebhook, wecomMode } from '../lib/wecom-client.js';

const args = process.argv.slice(2);
const doPush = args.includes('--push');
const watch = args.includes('--watch');
const full = args.includes('--full');
const intervalSec = Number(
  (args.find((a) => a.startsWith('--interval=')) || '').split('=')[1]
  || process.env.DIGEST_INTERVAL_SEC
  || 1800,
);

async function once({ incremental, push }) {
  const dig = await buildTodayDigest({ incremental });
  console.log(dig.text);
  console.log(`\n--- day=${dig.day} today=${dig.todayCount} batch=${dig.incrementalCount} ---`);

  if (!push) return dig;

  // 增量且无新进展：不刷群
  if (incremental && dig.incrementalCount === 0) {
    console.log('push: skipped (no incremental changes)');
    return dig;
  }

  const cfg = loadWecomConfig();
  if (wecomMode(cfg) !== 'webhook' && !cfg.webhookUrl) {
    console.error('未配置 webhookUrl（~/.tether/wecom.json）。简报仅支持群机器人推送。');
    process.exitCode = 2;
    return dig;
  }
  // 强制走 webhook，避免误用自建应用通道
  const r = await sendWecomWebhook(dig.text, { ...cfg, webhookUrl: cfg.webhookUrl });
  console.log('push:', r.ok ? 'ok' : r.error);
  if (r.ok) commitDigestFingerprints(dig.day, dig.fingerprints);
  else process.exitCode = 1;
  return dig;
}

async function main() {
  if (watch) {
    console.log(`[digest] watch every ${intervalSec}s (incremental push)`);
    const loop = async () => {
      try {
        await once({ incremental: true, push: true });
      } catch (e) {
        console.error('digest error', e.message || e);
      }
    };
    await once({ incremental: false, push: true }); // 启动先推全日
    setInterval(loop, Math.max(60, intervalSec) * 1000);
    return;
  }

  // 仅打印 → 全日；--push → 增量；--full --push → 全日再推
  await once({
    incremental: !full && doPush,
    push: doPush,
  });
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
