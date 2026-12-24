/**
 * Tether Daemon / 隧道启停（供 Cursor 插件 / 命令行）
 *
 *   node scripts/daemon-ctl.mjs start|stop|status|pair-url|tunnel-start|tunnel-stop|tunnel-status
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { getLanIpv4 } from '../lib/access-urls.js';
import { tetherPortForHookEnvFile } from './load-hook-env.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');
const DATA = process.env.TETHER_DATA || path.join(os.homedir(), '.tether');
const PID_FILE = path.join(DATA, 'daemon.pid');
const TUNNEL_PID_FILE = path.join(DATA, 'tunnel.pid');
const HOOK_ENV = path.join(DATA, 'hook-env.json');
const TUNNEL_FILE = path.join(DATA, 'tunnel.json');
const NAMED_FILE = path.join(DATA, 'tunnel-named.json');
const PORT = Number(process.env.TETHER_PORT || 47823);
const NODE25_CANDIDATES = [
  process.env.NVM_HOME ? path.join(process.env.NVM_HOME, 'v25.1.0', 'node.exe') : '',
  process.env.NVM_SYMLINK ? path.join(process.env.NVM_SYMLINK, 'node.exe') : '',
  'E:\\soft\\nvm\\v25.1.0\\node.exe',
].filter(Boolean);
const SPAWN_HIDDEN_VBS = path.join(__dirname, 'spawn-hidden.vbs');

function ensureData() {
  fs.mkdirSync(DATA, { recursive: true });
}

/**
 * Windows：用 wscript Run(0) 真正隐藏控制台；其它平台 detached + windowsHide。
 * 返回值不含可靠 child.pid（VBS 路径），调用方应等服务自写 pid / 探活。
 */
function nodeBin() {
  if (process.env.TETHER_NODE_BIN) return process.env.TETHER_NODE_BIN;
  for (const p of NODE25_CANDIDATES) {
    try {
      if (fs.existsSync(p)) return p;
    } catch { /* */ }
  }
  return process.execPath;
}

function spawnDetachedHidden(execPath, args, { cwd, env, logFile } = {}) {
  ensureData();
  const exe = execPath || nodeBin();
  if (process.platform === 'win32' && fs.existsSync(SPAWN_HIDDEN_VBS)) {
    const child = spawn(
      'wscript.exe',
      ['//nologo', SPAWN_HIDDEN_VBS, cwd || ROOT, exe, ...args],
      {
        cwd: cwd || ROOT,
        env: env || process.env,
        windowsHide: true,
        detached: true,
        stdio: 'ignore',
      },
    );
    child.unref();
    return child;
  }
  let stdio = 'ignore';
  let outFd = null;
  if (logFile) {
    outFd = fs.openSync(logFile, 'a');
    stdio = ['ignore', outFd, outFd];
  }
  const child = spawn(exe, args, {
    cwd: cwd || ROOT,
    env: env || process.env,
    detached: true,
    stdio,
    windowsHide: true,
  });
  child.unref();
  return child;
}

function loadHookEnv() {
  try {
    return JSON.parse(fs.readFileSync(HOOK_ENV, 'utf8'));
  } catch {
    return {};
  }
}

function saveHookEnv(partial) {
  ensureData();
  const next = { ...loadHookEnv(), ...partial };
  fs.writeFileSync(HOOK_ENV, JSON.stringify(next, null, 2), 'utf8');
  return next;
}

function isWeakToken(t) {
  const s = String(t || '').trim();
  return !s || s === 'mvp-local' || s.length < 32;
}

function ensureToken() {
  const env = loadHookEnv();
  let token = process.env.TETHER_TOKEN || env.TETHER_TOKEN || '';
  if (isWeakToken(token)) token = crypto.randomBytes(24).toString('hex');
  const portStr = tetherPortForHookEnvFile(process.env.TETHER_PORT || PORT);
  saveHookEnv({
    TETHER_TOKEN: token,
    TETHER_PORT: portStr,
    TETHER_CURSOR_APPROVE_MODE: env.TETHER_CURSOR_APPROVE_MODE || 'risk',
  });
  return token;
}

function readPid() {
  try {
    const n = Number(fs.readFileSync(PID_FILE, 'utf8').trim());
    return Number.isFinite(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

function isPidAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function portOpen() {
  return new Promise((resolve) => {
    const req = http.get(`http://127.0.0.1:${PORT}/`, () => resolve(true));
    req.on('error', () => resolve(false));
    req.setTimeout(600, () => { req.destroy(); resolve(false); });
  });
}

async function status() {
  const pid = readPid();
  const alive = isPidAlive(pid);
  const up = await portOpen();
  const token = loadHookEnv().TETHER_TOKEN || '';
  return {
    ok: true,
    port: PORT,
    pid: alive ? pid : null,
    listening: up,
    tokenSet: Boolean(token),
    root: ROOT,
  };
}

async function start() {
  ensureData();
  const token = ensureToken();
  if (await portOpen()) {
    const st = await status();
    return { ok: true, already: true, ...st, token };
  }
  const old = readPid();
  if (old && isPidAlive(old)) {
    try { process.kill(old); } catch { /* */ }
  }

  const outLog = path.join(DATA, 'daemon.log');
  try { fs.writeFileSync(outLog, `\n--- start ${new Date().toISOString()} ---\n`, { flag: 'a' }); } catch { /* */ }
  spawnDetachedHidden(nodeBin(), ['server.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      TETHER_NODE_BIN: nodeBin(),
      TETHER_TOKEN: token,
      PHONE_BRIDGE_TOKEN: token,
      TETHER_PORT: String(PORT),
      PHONE_BRIDGE_PORT: String(PORT),
    },
    logFile: outLog,
  });

  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 250));
    if (await portOpen()) {
      const pid = readPid();
      return {
        ok: true,
        already: false,
        pid,
        port: PORT,
        listening: true,
        token,
        log: outLog,
      };
    }
  }
  return { ok: false, error: 'daemon started but port not open', pid: readPid(), log: outLog };
}

async function stop() {
  const pid = readPid();
  let killed = false;
  if (pid && isPidAlive(pid)) {
    try {
      if (process.platform === 'win32') {
        spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      } else {
        process.kill(pid, 'SIGTERM');
      }
      killed = true;
    } catch { /* */ }
  }
  // 若 PID 丢失但仍占端口，尽力用端口查杀（仅本机开发）
  if (await portOpen() && process.platform === 'win32') {
    try {
      spawnSync('powershell', [
        '-NoProfile', '-Command',
        `Get-NetTCPConnection -LocalPort ${PORT} -State Listen -EA SilentlyContinue | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force -EA SilentlyContinue }`,
      ], { windowsHide: true, stdio: 'ignore', timeout: 8000 });
    } catch { /* */ }
  }
  try { await fsp.unlink(PID_FILE); } catch { /* */ }
  await new Promise((r) => setTimeout(r, 500));
  return { ok: true, killed, listening: await portOpen() };
}

function readTunnelPid() {
  try {
    const n = Number(fs.readFileSync(TUNNEL_PID_FILE, 'utf8').trim());
    return Number.isFinite(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

function readTunnelJson() {
  try {
    return JSON.parse(fs.readFileSync(TUNNEL_FILE, 'utf8'));
  } catch {
    return null;
  }
}

async function tunnelStatus() {
  const pid = readTunnelPid();
  const alive = isPidAlive(pid);
  const info = readTunnelJson();
  return {
    ok: true,
    pid: alive ? pid : null,
    running: alive,
    publicUrl: info?.publicUrl || null,
    kind: info?.kind || null,
    at: info?.at || null,
  };
}

function loadNamedTunnel() {
  try {
    return JSON.parse(fs.readFileSync(NAMED_FILE, 'utf8'));
  } catch {
    return {};
  }
}

function saveNamedTunnel(partial) {
  ensureData();
  const next = { ...loadNamedTunnel(), ...partial, at: new Date().toISOString() };
  fs.writeFileSync(NAMED_FILE, JSON.stringify(next, null, 2), 'utf8');
  return next;
}

/** 写入命名隧道凭据：stdin JSON 或已有文件 */
async function tunnelConfigSet() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  let body = {};
  if (raw) {
    try {
      body = JSON.parse(raw);
    } catch {
      return { ok: false, error: 'stdin must be JSON { token, publicUrl }' };
    }
  }
  const token = String(body.token || body.CLOUDFLARED_TUNNEL_TOKEN || '').trim();
  const publicUrl = String(body.publicUrl || body.CLOUDFLARED_PUBLIC_URL || '').replace(/\/$/, '').trim();
  if (!token) return { ok: false, error: 'token required（Cloudflare Tunnel token）' };
  if (!publicUrl || !publicUrl.startsWith('http')) {
    return { ok: false, error: 'publicUrl required，如 https://tether.example.com' };
  }
  const saved = saveNamedTunnel({ token, publicUrl });
  return { ok: true, publicUrl: saved.publicUrl, tokenSet: true, path: NAMED_FILE };
}

async function tunnelConfigGet() {
  const n = loadNamedTunnel();
  return {
    ok: true,
    configured: Boolean(n.token && n.publicUrl),
    publicUrl: n.publicUrl || null,
    tokenSet: Boolean(n.token),
    path: NAMED_FILE,
  };
}

async function tunnelStart() {
  ensureData();
  await start();
  const cur = await tunnelStatus();
  if (cur.running && cur.publicUrl) {
    return { ok: true, already: true, ...cur };
  }
  if (cur.pid && isPidAlive(cur.pid)) {
    try {
      if (process.platform === 'win32') {
        spawn('taskkill', ['/PID', String(cur.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      } else process.kill(cur.pid, 'SIGTERM');
    } catch { /* */ }
  }

  const tetherToken = ensureToken();
  const named = loadNamedTunnel();
  const namedToken = process.env.CLOUDFLARED_TUNNEL_TOKEN || named.token || '';
  const namedUrl = (process.env.CLOUDFLARED_PUBLIC_URL || named.publicUrl || '').replace(/\/$/, '');
  const useNamed = Boolean(namedToken);

  // 未配置命名隧道时：新机器默认自动登记 Tether 公共入口（写 ~/.tether/ssh-public.json）
  if (!useNamed) {
    const sshCfgPath = path.join(DATA, 'ssh-public.json');
    if (!fs.existsSync(sshCfgPath)) {
      try {
        spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'enroll-public.mjs')], {
          cwd: ROOT,
          encoding: 'utf8',
          timeout: 35000,
          windowsHide: true,
          env: { ...process.env, TETHER_NODE_BIN: process.env.TETHER_NODE_BIN || process.execPath },
        });
      } catch { /* 登记失败则回退到原有隧道逻辑 */ }
    }
  }

  const log = path.join(DATA, 'tunnel.log');
  try { fs.writeFileSync(log, `\n--- tunnel-start ${new Date().toISOString()} ---\n`, { flag: 'a' }); } catch { /* */ }
  spawnDetachedHidden(nodeBin(), [path.join(ROOT, 'scripts', 'cloudflared-tunnel.mjs')], {
    cwd: ROOT,
    env: {
      ...process.env,
      TETHER_NODE_BIN: nodeBin(),
      TETHER_TOKEN: tetherToken,
      PHONE_BRIDGE_TOKEN: tetherToken,
      TETHER_PORT: String(PORT),
      TETHER_TUNNEL_PID_FILE: TUNNEL_PID_FILE,
      ...(useNamed
        ? {
          CLOUDFLARED_TUNNEL_TOKEN: namedToken,
          CLOUDFLARED_PUBLIC_URL: namedUrl,
          TETHER_PUBLIC_URL: namedUrl,
        }
        : {}),
    },
    logFile: log,
  });

  let publicUrl = useNamed ? namedUrl : null;
  if (useNamed && namedUrl) {
    // 命名隧道：立刻写 tunnel.json，便于配对
    fs.writeFileSync(TUNNEL_FILE, JSON.stringify({
      kind: 'named',
      publicUrl: namedUrl,
      port: PORT,
      at: new Date().toISOString(),
    }, null, 2), 'utf8');
    await new Promise((r) => setTimeout(r, 2500));
  } else {
    for (let i = 0; i < 60; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      const info = readTunnelJson();
      if (info?.publicUrl && Date.parse(info.at || 0) > Date.now() - 120000) {
        publicUrl = info.publicUrl;
        break;
      }
      const tp = readTunnelPid();
      if (tp && !isPidAlive(tp) && i > 5) break;
    }
  }
  const tunnelPid = readTunnelPid();
  if (!publicUrl) {
    return {
      ok: false,
      error: 'tunnel started but no publicUrl yet（见 ~/.tether/tunnel.log；命名隧道请先 tunnel-config）',
      pid: tunnelPid,
      log,
      named: useNamed,
    };
  }
  return {
    ok: true,
    already: false,
    pid: tunnelPid,
    publicUrl,
    kind: useNamed ? 'named' : (readTunnelJson()?.kind || 'quick'),
    named: useNamed,
    log,
    pair: pairUrl(),
  };
}

async function tunnelStop() {
  const pid = readTunnelPid();
  let killed = false;
  if (pid && isPidAlive(pid)) {
    try {
      if (process.platform === 'win32') {
        spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      } else process.kill(pid, 'SIGTERM');
      killed = true;
    } catch { /* */ }
  }
  try { await fsp.unlink(TUNNEL_PID_FILE); } catch { /* */ }
  await new Promise((r) => setTimeout(r, 400));
  return { ok: true, killed, ...(await tunnelStatus()) };
}

function pairUrl() {
  const token = ensureToken();
  const lan = getLanIpv4();
  const localBase = `http://127.0.0.1:${PORT}`;
  const lanBase = lan ? `http://${lan}:${PORT}` : null;
  // 仅当隧道进程仍在跑时才用公网域名，避免向导给出已死的 trycloudflare 链接
  const tunnelAlive = isPidAlive(readTunnelPid());
  let publicBase = null;
  if (tunnelAlive) {
    try {
      const t = readTunnelJson();
      if (t?.publicUrl) publicBase = String(t.publicUrl).replace(/\/$/, '');
    } catch { /* */ }
  }
  if (!publicBase && tunnelAlive) {
    try {
      const w = JSON.parse(fs.readFileSync(path.join(DATA, 'wecom.json'), 'utf8'));
      if (w.cmdBaseUrl && String(w.cmdBaseUrl).startsWith('http')) {
        publicBase = String(w.cmdBaseUrl).replace(/\/$/, '');
      }
    } catch { /* */ }
  }

  const preferred = publicBase || lanBase || localBase;
  const url = `${preferred}/?token=${encodeURIComponent(token)}`;
  const deepLink = `tether://pair?u=${encodeURIComponent(preferred)}&t=${encodeURIComponent(token)}`;
  return {
    ok: true,
    base: preferred,
    url,
    deepLink,
    lanUrl: lanBase ? `${lanBase}/?token=${encodeURIComponent(token)}` : null,
    localUrl: `${localBase}/?token=${encodeURIComponent(token)}`,
    publicUrl: publicBase ? `${publicBase}/?token=${encodeURIComponent(token)}` : null,
    tunnelRunning: tunnelAlive,
    token,
    port: PORT,
  };
}

async function enrollPublic() {
  const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'enroll-public.mjs')], {
    cwd: ROOT, encoding: 'utf8', timeout: 35000, windowsHide: true,
    env: { ...process.env, TETHER_NODE_BIN: process.env.TETHER_NODE_BIN || process.execPath },
  });
  if (r.stdout) process.stdout.write(r.stdout);
  if (r.stderr) process.stderr.write(r.stderr);
  if (r.status && r.status !== 0) process.exitCode = r.status;
}

const cmd = process.argv[2] || 'status';
const map = {
  start,
  stop,
  status,
  'pair-url': async () => pairUrl(),
  'tunnel-start': tunnelStart,
  'tunnel-stop': tunnelStop,
  'tunnel-status': tunnelStatus,
  'tunnel-config': tunnelConfigSet,
  'tunnel-config-get': tunnelConfigGet,
  'enroll-public': enrollPublic,
};
if (!map[cmd]) {
  console.error('usage: daemon-ctl.mjs start|stop|status|pair-url|tunnel-start|tunnel-stop|tunnel-status|tunnel-config|tunnel-config-get|enroll-public');
  process.exit(2);
}
if (cmd === 'enroll-public') {
  map[cmd]().catch((e) => {
    console.log(JSON.stringify({ ok: false, error: String(e.message || e) }));
    process.exit(1);
  });
} else {
  map[cmd]().then((r) => {
    console.log(JSON.stringify(r));
    if (r && r.ok === false) process.exit(1);
  }).catch((e) => {
    console.log(JSON.stringify({ ok: false, error: String(e.message || e) }));
    process.exit(1);
  });
}
