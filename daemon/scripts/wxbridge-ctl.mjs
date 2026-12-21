/**
 * 企微智能机器人（cursor-wxbridge）启停与凭据写入
 *
 *   node scripts/wxbridge-ctl.mjs status|start|stop|set-credentials
 *   set-credentials 读 stdin JSON: { botId, secret }
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TETHER_ROOT = path.join(__dirname, '..');
const WX_ROOT = path.resolve(TETHER_ROOT, '..', 'cursor-wxbridge');
const DATA = process.env.TETHER_DATA || path.join(os.homedir(), '.tether');
const PID_FILE = path.join(DATA, 'wxbridge.pid');
const LOG_FILE = path.join(DATA, 'wxbridge.log');

function credPath() {
  return path.join(WX_ROOT, 'credentials.json');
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

function readPid() {
  try {
    const n = Number(fs.readFileSync(PID_FILE, 'utf8').trim());
    return Number.isFinite(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

function hasCredentials() {
  try {
    const j = JSON.parse(fs.readFileSync(credPath(), 'utf8'));
    return Boolean(j.botId && j.secret);
  } catch {
    return false;
  }
}

async function status() {
  const pid = readPid();
  const alive = isPidAlive(pid);
  return {
    ok: true,
    root: WX_ROOT,
    exists: fs.existsSync(WX_ROOT),
    credentials: hasCredentials(),
    pid: alive ? pid : null,
    running: alive,
  };
}

async function setCredentialsFromStdin() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  let body = {};
  try {
    body = JSON.parse(raw || '{}');
  } catch {
    return { ok: false, error: 'stdin must be JSON { botId, secret }' };
  }
  const botId = String(body.botId || '').trim();
  const secret = String(body.secret || '').trim();
  if (!botId || !secret) return { ok: false, error: 'botId/secret required' };
  if (!fs.existsSync(WX_ROOT)) {
    return { ok: false, error: `找不到 ${WX_ROOT}` };
  }
  const next = { botId, secret, wsUrl: body.wsUrl || '', caPath: body.caPath || '' };
  fs.writeFileSync(credPath(), JSON.stringify(next, null, 2), 'utf8');
  return { ok: true, path: credPath() };
}

async function start() {
  fs.mkdirSync(DATA, { recursive: true });
  if (!fs.existsSync(WX_ROOT)) {
    return { ok: false, error: `找不到 cursor-wxbridge: ${WX_ROOT}` };
  }
  if (!hasCredentials()) {
    return { ok: false, error: '未配置 credentials.json，请先 set-credentials' };
  }
  const cur = await status();
  if (cur.running) return { ok: true, already: true, ...cur };

  const fd = fs.openSync(LOG_FILE, 'a');
  const child = spawn(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['start'], {
    cwd: WX_ROOT,
    detached: true,
    stdio: ['ignore', fd, fd],
    windowsHide: true,
    shell: process.platform === 'win32',
  });
  child.unref();
  fs.writeFileSync(PID_FILE, String(child.pid), 'utf8');
  await new Promise((r) => setTimeout(r, 1500));
  return {
    ok: true,
    already: false,
    pid: child.pid,
    running: isPidAlive(child.pid),
    log: LOG_FILE,
  };
}

async function stop() {
  const pid = readPid();
  let killed = false;
  if (pid && isPidAlive(pid)) {
    try {
      if (process.platform === 'win32') {
        spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      } else process.kill(pid, 'SIGTERM');
      killed = true;
    } catch { /* */ }
  }
  try { await fsp.unlink(PID_FILE); } catch { /* */ }
  await new Promise((r) => setTimeout(r, 400));
  return { ok: true, killed, ...(await status()) };
}

const cmd = process.argv[2] || 'status';
const map = {
  status,
  start,
  stop,
  'set-credentials': setCredentialsFromStdin,
};
if (!map[cmd]) {
  console.error('usage: wxbridge-ctl.mjs status|start|stop|set-credentials');
  process.exit(2);
}
map[cmd]().then((r) => {
  console.log(JSON.stringify(r));
  if (r && r.ok === false) process.exit(1);
}).catch((e) => {
  console.log(JSON.stringify({ ok: false, error: String(e.message || e) }));
  process.exit(1);
});
