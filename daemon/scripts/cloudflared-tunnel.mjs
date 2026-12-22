/**
 * Cloudflare 隧道 → 安卓 Tether App 公网收发
 *
 *   npm run tunnel:cf
 *   CLOUDFLARED_TUNNEL_TOKEN=... CLOUDFLARED_PUBLIC_URL=https://… npm run tunnel:cf
 *
 * 写入 ~/.tether/tunnel.json（server 读作公网基址，二维码优先）。
 * 可选：同一 URL 给企微自建应用当回调（不改 channel，不抢 webhook）。
 * 若 8787 已有服务则不重复启动 server。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import https from 'node:https';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { tetherDataDir } from '../lib/paths.js';
import { loadWecomConfig, saveWecomConfig } from '../lib/wecom-client.js';
import { publishAddress } from '../lib/addr-rendezvous.js';
import { getLanIpv4 } from '../lib/access-urls.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');
const BIN_DIR = path.join(ROOT, 'bin');
const CF_EXE = path.join(BIN_DIR, 'cloudflared.exe');
const PORT = Number(process.env.TETHER_PORT || process.env.PHONE_BRIDGE_PORT || 8787);

// Windows 隐藏启动时无控制台：把日志落到 ~/.tether/tunnel.log
try {
  const data = tetherDataDir();
  fs.mkdirSync(data, { recursive: true });
  const logPath = process.env.TETHER_TUNNEL_LOG || path.join(data, 'tunnel.log');
  if (!process.stdout.isTTY) {
    const out = fs.createWriteStream(logPath, { flags: 'a' });
    const write = (stream, args) => {
      try { out.write(`${args.map(String).join(' ')}\n`); } catch { /* */ }
      try { stream.write(`${args.map(String).join(' ')}\n`); } catch { /* */ }
    };
    console.log = (...a) => write(process.stdout, a);
    console.warn = (...a) => write(process.stderr, a);
    console.error = (...a) => write(process.stderr, a);
  }
} catch { /* */ }
function resolveToken() {
  const fromEnv = process.env.TETHER_TOKEN || process.env.PHONE_BRIDGE_TOKEN || '';
  if (fromEnv) return fromEnv;
  try {
    const j = JSON.parse(fs.readFileSync(path.join(tetherDataDir(), 'hook-env.json'), 'utf8'));
    if (j.TETHER_TOKEN) return j.TETHER_TOKEN;
  } catch { /* */ }
  return 'change-me';
}
const TOKEN = resolveToken();
const NAMED_TOKEN = process.env.CLOUDFLARED_TUNNEL_TOKEN || '';
const NAMED_URL = (process.env.CLOUDFLARED_PUBLIC_URL || process.env.TETHER_PUBLIC_URL || '').replace(/\/$/, '');

function tunnelStatePath() {
  return path.join(tetherDataDir(), 'tunnel.json');
}

function announcePhoneAccess(publicUrl) {
  if (!publicUrl) return;
  const pairUrl = `${publicUrl}/?token=${TOKEN}`;
  console.log('');
  console.log('========================================');
  console.log('安卓 Tether App（公网）');
  console.log(`  配对 URL: ${pairUrl}`);
  console.log('  手机 App 扫码 / 粘贴上述链接 → 收发会话');
  console.log(`  控制台:   ${publicUrl}/?token=${TOKEN}`);
  try {
    // 仅写公网基址，供指令页/二维码；不强制改 wecom channel
    saveWecomConfig({ cmdBaseUrl: publicUrl, cmdToken: TOKEN });
    const cfg = loadWecomConfig();
    if (cfg.corpId && cfg.token && cfg.encodingAESKey) {
      console.log(`  （可选）企微自建应用回调: ${publicUrl}/api/wecom/callback`);
    }
  } catch { /* */ }
  console.log('========================================');
  console.log('');
}

function announceAddress(publicUrl) {
  if (!publicUrl || !String(publicUrl).startsWith('http')) return;
  const lanIp = getLanIpv4();
  const lanUrl = lanIp ? `http://${lanIp}:${PORT}` : '';
  publishAddress(TOKEN, { publicUrl, lanUrl, port: PORT }).catch(() => {});
}

function saveTunnel(info) {
  fs.mkdirSync(path.dirname(tunnelStatePath()), { recursive: true });
  fs.writeFileSync(tunnelStatePath(), JSON.stringify({ ...info, at: new Date().toISOString() }, null, 2));
  try {
    if (info.publicUrl) announcePhoneAccess(info.publicUrl);
  } catch (e) {
    console.warn('announce phone access failed:', e.message || e);
  }
  if (info.publicUrl && String(info.publicUrl).startsWith('http')) {
    announceAddress(info.publicUrl);
  }
}

function getCurrentPublicUrl() {
  try {
    return JSON.parse(fs.readFileSync(tunnelStatePath(), 'utf8')).publicUrl || '';
  } catch {
    return '';
  }
}

function startTunnelMonitors(getPublicUrl, onUnhealthy) {
  const startedAt = Date.now();
  let fails = 0;
  const healthTimer = setInterval(async () => {
    const url = getPublicUrl();
    if (!url) return;
    if (Date.now() - startedAt < 20000) return;
    try {
      const r = await fetch(`${url}/api/ping`, {
        headers: { Authorization: `Bearer ${TOKEN}` },
        signal: AbortSignal.timeout(8000),
      });
      if (r.ok) fails = 0;
      else fails += 1;
    } catch {
      fails += 1;
    }
    if (fails >= 2) {
      fails = 0;
      console.warn('公网地址连续不可达，重启隧道以更换地址…');
      onUnhealthy();
    }
  }, 15000);

  const heartbeatTimer = setInterval(() => {
    const url = getPublicUrl();
    if (url) announceAddress(url);
  }, 120000);

  return function stop() {
    clearInterval(healthTimer);
    clearInterval(heartbeatTimer);
  };
}

function download(url, dest) {
  return new Promise((resolve, reject) => {
    const file = fs.createWriteStream(dest);
    const get = (u, n = 0) => {
      https.get(u, (res) => {
        if ([301, 302, 307, 308].includes(res.statusCode) && res.headers.location) {
          if (n > 8) return reject(new Error('too many redirects'));
          res.resume();
          return get(res.headers.location, n + 1);
        }
        if (res.statusCode !== 200) {
          reject(new Error(`download ${res.statusCode}`));
          res.resume();
          return;
        }
        res.pipe(file);
        file.on('finish', () => file.close(() => resolve()));
      }).on('error', reject);
    };
    get(url);
  });
}

async function ensureCloudflared() {
  if (fs.existsSync(CF_EXE)) return CF_EXE;
  await fsp.mkdir(BIN_DIR, { recursive: true });
  const mirrors = [
    'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe',
    'https://ghproxy.net/https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe',
  ];
  let lastErr;
  for (const url of mirrors) {
    try {
      console.log('Downloading cloudflared…', url.slice(0, 60));
      const tmp = `${CF_EXE}.tmp`;
      await download(url, tmp);
      await fsp.rename(tmp, CF_EXE);
      console.log('cloudflared ready:', CF_EXE);
      return CF_EXE;
    } catch (e) {
      lastErr = e;
      console.warn('download failed:', e.message);
    }
  }
  throw lastErr || new Error('cloudflared download failed');
}

function portOpen(port) {
  return new Promise((resolve) => {
    const req = http.get(`http://127.0.0.1:${port}/`, () => resolve(true));
    req.on('error', () => resolve(false));
    req.setTimeout(800, () => { req.destroy(); resolve(false); });
  });
}

async function ensureServer() {
  if (await portOpen(PORT)) {
    console.log(`Local ${PORT} already up`);
    return null;
  }
  console.log(`Starting tether server on ${PORT}…`);
  const nodeExe = process.env.TETHER_NODE_BIN || process.execPath;
  const child = spawn(nodeExe, ['server.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      TETHER_NODE_BIN: nodeExe,
      TETHER_TOKEN: TOKEN,
      PHONE_BRIDGE_TOKEN: TOKEN,
      TETHER_PORT: String(PORT),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  child.stdout.on('data', (d) => process.stdout.write(d));
  child.stderr.on('data', (d) => process.stderr.write(d));
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 250));
    if (await portOpen(PORT)) return child;
  }
  throw new Error('server failed to start');
}

function resolveSshExe() {
  const candidates = [
    process.env.TETHER_SSH_EXE,
    'C:/Program Files/Git/usr/bin/ssh.exe',
    path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'OpenSSH', 'ssh.exe'),
    'ssh',
  ];
  for (const c of candidates) {
    if (!c) continue;
    if (c === 'ssh') return 'ssh';
    if (fs.existsSync(c)) return c;
  }
  return 'ssh';
}

function readPublicSshConfig() {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(tetherDataDir(), 'ssh-public.json'), 'utf8'));
    if (!j || j.enabled === false || !j.host) return null;
    return j;
  } catch {
    return null;
  }
}

function runPublicSshTunnel(cfg) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const ssh = resolveSshExe();
    const args = [
      '-i', cfg.keyPath, '-N',
      '-o', 'BatchMode=yes',
      '-o', 'StrictHostKeyChecking=no',
      '-o', `UserKnownHostsFile=${cfg.knownHosts || path.join(tetherDataDir(), 'ssh', 'known_hosts')}`,
      '-o', 'ConnectTimeout=10',
      '-o', 'ServerAliveInterval=15',
      '-o', 'ServerAliveCountMax=2',
      '-o', 'ExitOnForwardFailure=yes',
      '-R', `${cfg.remoteBind || '127.0.0.1'}:${cfg.remotePort || PORT}:127.0.0.1:${PORT}`,
      '-p', String(cfg.port || 22),
      `${cfg.user || 'root'}@${cfg.host}`,
    ];
    const child = spawn(ssh, args, { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let stderrBuf = '';
    child.stderr.on('data', (d) => { stderrBuf += d.toString(); if (stderrBuf.length > 4000) stderrBuf = stderrBuf.slice(-4000); });
    child.stdout.on('data', () => {});
    child.on('exit', (code) => {
      if (!settled) reject(new Error(`ssh-public exited ${code}: ${stderrBuf.trim().slice(-200)}`));
    });
    setTimeout(() => {
      if (settled) return;
      if (child.exitCode !== null && child.exitCode !== undefined) return;
      settled = true;
      const publicUrl = String(cfg.publicUrl || '').replace(/\/$/, '');
      saveTunnel({ kind: 'ssh-public', publicUrl, port: PORT, provider: 'ssh-reverse' });
      console.log('公网 SSH 反向隧道已建立：', publicUrl);
      resolve(child);
    }, 1800);
  });
}

function runLocalhostRunTunnel() {
  return new Promise((resolve, reject) => {
    let settled = false;
    const ssh = resolveSshExe();
    const child = spawn(ssh, [
      '-o', 'StrictHostKeyChecking=no',
      '-o', 'UserKnownHostsFile=/dev/null',
      '-o', 'ConnectTimeout=10',
      '-o', 'ServerAliveInterval=15',
      '-o', 'ServerAliveCountMax=2',
      '-o', 'ExitOnForwardFailure=yes',
      '-R', `80:127.0.0.1:${PORT}`,
      'nokey@localhost.run',
    ], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const onChunk = (buf) => {
      const text = buf.toString();
      const m = text.match(/https:\/\/[a-z0-9-]+\.app\.lhr\.life/);
      if (m && !settled) {
        settled = true;
        const publicUrl = m[0];
        saveTunnel({ kind: 'ssh', publicUrl, port: PORT, provider: 'localhost.run' });
        console.log('已切换到备用隧道（localhost.run）：', publicUrl);
        resolve(child);
      }
    };
    child.stdout.on('data', onChunk);
    child.stderr.on('data', onChunk);
    child.on('exit', (code) => {
      if (!settled) reject(new Error(`localhost.run ssh exited ${code}`));
    });
    setTimeout(() => {
      if (!settled) {
        try { child.kill(); } catch { /* */ }
        reject(new Error('localhost.run tunnel timeout'));
      }
    }, 20000);
  });
}

function runQuickTunnel(cfPath) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const child = spawn(cfPath, ['tunnel', '--url', `http://127.0.0.1:${PORT}`, '--no-autoupdate'], {
      cwd: ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const onChunk = (buf) => {
      const text = buf.toString();
      process.stderr.write(text);
      const m = text.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/);
      if (m && !settled) {
        settled = true;
        const publicUrl = m[0];
        saveTunnel({ kind: 'quick', publicUrl, port: PORT });
        console.log('注意：Quick Tunnel 域名会变；断线后请重新在安卓 App 配对。长期用命名隧道。');
        resolve(child);
      }
    };
    child.stdout.on('data', onChunk);
    child.stderr.on('data', onChunk);
    child.on('exit', (code) => {
      if (!settled) reject(new Error(`cloudflared exited ${code}`));
    });
    setTimeout(() => {
      if (!settled) {
        try { child.kill(); } catch { /* */ }
        reject(new Error('cloudflared quick tunnel timeout'));
      }
    }, 90000);
  });
}

function runNamedTunnel(cfPath) {
  return new Promise((resolve, reject) => {
    const child = spawn(cfPath, ['tunnel', '--no-autoupdate', 'run', '--token', NAMED_TOKEN], {
      cwd: ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    child.stdout.on('data', (d) => process.stdout.write(d));
    child.stderr.on('data', (d) => process.stderr.write(d));
    saveTunnel({ kind: 'named', publicUrl: NAMED_URL || '', port: PORT, tokenSet: true });
    if (!NAMED_URL) {
      console.warn('未设 CLOUDFLARED_PUBLIC_URL：无法写配对基址，请设为 Zero Trust 固定域名后重启。');
    }
    // 稍等连接
    setTimeout(() => resolve(child), 2000);
    child.on('exit', (code) => {
      reject(new Error(`named tunnel exited ${code}`));
    });
  });
}

function isPidAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

/** 单实例锁：同一时间只允许一个隧道启动器；并发启动时用 pid 文件二次确认。 */
async function acquireSingleInstance() {
  const data = tetherDataDir();
  fs.mkdirSync(data, { recursive: true });
  const pidFile = process.env.TETHER_TUNNEL_PID_FILE || path.join(data, 'tunnel.pid');
  let prev = 0;
  try { prev = Number(fs.readFileSync(pidFile, 'utf8').trim()) || 0; } catch { /* */ }
  if (prev && prev !== process.pid && isPidAlive(prev)) {
    console.log(`已有隧道启动器在运行（pid=${prev}），本实例退出`);
    return false;
  }
  try { fs.writeFileSync(pidFile, String(process.pid), 'utf8'); } catch { /* */ }
  await new Promise((r) => setTimeout(r, 400));
  try {
    const cur = Number(fs.readFileSync(pidFile, 'utf8').trim()) || 0;
    if (cur !== process.pid) {
      console.log(`另一隧道启动器已接管（pid=${cur}），本实例退出`);
      return false;
    }
  } catch { /* */ }
  return true;
}

async function main() {
  if (!(await acquireSingleInstance())) {
    process.exit(0);
  }
  const cf = await ensureCloudflared();
  const server = await ensureServer();

  let backoff = 2000;
  let cloudflareCooldownUntil = 0;
  for (;;) {
    const publicSshCfg = readPublicSshConfig();
    let tunnel;
    try {
      if (publicSshCfg) {
        try {
          console.log('Using public SSH reverse tunnel…');
          tunnel = await runPublicSshTunnel(publicSshCfg);
          backoff = 1000;
        } catch (e) {
          console.error('ssh-public tunnel error:', e.message);
          tunnel = await runLocalhostRunTunnel();
        }
      } else if (NAMED_TOKEN) {
        console.log('Using Cloudflare named tunnel…');
        tunnel = await runNamedTunnel(cf);
      } else if (Date.now() >= cloudflareCooldownUntil) {
        try {
          console.log('Using Cloudflare Quick Tunnel…');
          tunnel = await runQuickTunnel(cf);
        } catch (e) {
          console.error('tunnel error:', e.message);
          cloudflareCooldownUntil = Date.now() + 10 * 60 * 1000;
          tunnel = await runLocalhostRunTunnel();
        }
      } else {
        tunnel = await runLocalhostRunTunnel();
      }
      backoff = 1000;
      const stopMonitors = startTunnelMonitors(getCurrentPublicUrl, () => {
        if (!NAMED_TOKEN) cloudflareCooldownUntil = Date.now() + 10 * 60 * 1000;
        try { tunnel.kill(); } catch { /* */ }
      });
      await new Promise((resolve) => {
        tunnel.on('exit', resolve);
        if (tunnel.exitCode !== null && tunnel.exitCode !== undefined) resolve();
      });
      stopMonitors();
      console.warn('tunnel exited, restarting…');
    } catch (e) {
      console.error('tunnel error:', e.message);
    }
    await new Promise((r) => setTimeout(r, backoff));
    backoff = Math.min(backoff * 1.5, 30000);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
