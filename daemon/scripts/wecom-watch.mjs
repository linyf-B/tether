/**
 * 企微推送监视 / 测试（不抢鼠标）
 *   node scripts/wecom-watch.mjs --test
 *   node scripts/wecom-watch.mjs --once
 *   node scripts/wecom-watch.mjs
 */
import {
  loadWecomConfig, wecomConfigured, sendWecomText,
} from '../lib/wecom-client.js';
import { tickWecomWatch, formatSessionList, helpText } from '../lib/wecom-bridge.js';

const test = process.argv.includes('--test');
const once = process.argv.includes('--once');

async function main() {
  const cfg = loadWecomConfig();
  if (!wecomConfigured(cfg)) {
    console.error('未配置企微。复制 wecom.example.json 到 %USERPROFILE%\\.tether\\wecom.json 并填写。');
    process.exit(2);
  }
  console.log(`[wecom] agentId=${cfg.agentId} touser=${cfg.touser}`);

  if (process.argv.includes('--screenshot')) {
    console.error('已关闭截图。请使用「列表」+ 数字切换，查看会话历史摘要。');
    process.exit(2);
  }

  if (test) {
    const { text } = await formatSessionList();
    const r = await sendWecomText(`${helpText()}\n\n${text}`);
    console.log(JSON.stringify({ text: r }, null, 2));
    process.exit(r.ok ? 0 : 1);
  }

  if (once) {
    const r = await tickWecomWatch({ force: true, push: true });
    console.log(JSON.stringify({ pushed: r.pushed, n: r.sessions?.length }, null, 2));
    process.exit(r.pushed?.ok === false ? 1 : 0);
  }

  console.log(`[wecom] watching every ${cfg.intervalSec || 45}s`);
  const loop = async () => {
    try {
      const r = await tickWecomWatch({ push: true });
      console.log(`[${new Date().toLocaleTimeString('zh-CN')}] changes=${r.changes?.length || 0} pushed=${!!r.pushed?.ok}`);
      if (r.pushed && !r.pushed.ok) console.warn(r.pushed.error);
    } catch (e) {
      console.error(e.message || e);
    }
  };
  await loop();
  setInterval(loop, Math.max(15, cfg.intervalSec || 45) * 1000);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
