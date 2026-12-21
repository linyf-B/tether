import os from 'node:os';

let lastCpu = os.cpus().map((c) => ({ ...c.times }));

function cpuPercent() {
  const cpus = os.cpus();
  let idle = 0;
  let total = 0;
  cpus.forEach((cpu, i) => {
    const prev = lastCpu[i] || cpu.times;
    const t = cpu.times;
    const idleDelta = t.idle - prev.idle;
    const totalDelta = Object.keys(t).reduce((s, k) => s + t[k], 0)
      - Object.keys(prev).reduce((s, k) => s + prev[k], 0);
    idle += idleDelta;
    total += totalDelta;
  });
  lastCpu = cpus.map((c) => ({ ...c.times }));
  if (total <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round((1 - idle / total) * 100)));
}

function formatMem() {
  const used = os.totalmem() - os.freemem();
  const gb = used / (1024 ** 3);
  return `${gb.toFixed(1)}G`;
}

function windowsOsLabel() {
  const release = os.release();
  const parts = release.split('.');
  const build = Number(parts[2]) || 0;
  let name = 'Windows';
  if (parts[0] === '10' && parts[1] === '0') {
    name = build >= 22000 ? 'Windows 11' : 'Windows 10';
  }
  return `${name} (${release})`;
}

export async function getMachine() {
  // 注意：本机自测 RTT 没有意义（永远是 0）。真实延迟由客户端经 /api/ping 或 WS ping 测得，
  // 这里只返回服务端时间戳供客户端计算时钟差。
  const osLabel = process.platform === 'win32'
    ? windowsOsLabel()
    : `${os.type()} ${os.release()}`;

  return {
    name: os.hostname().toUpperCase().slice(0, 24),
    os: osLabel,
    platform: process.platform,
    cpuPercent: cpuPercent(),
    memUsed: formatMem(),
    memTotalG: (os.totalmem() / (1024 ** 3)).toFixed(1),
    latencyMs: null,
    region: process.env.TETHER_REGION || '本机',
    online: true,
    serverT: Date.now(),
  };
}
