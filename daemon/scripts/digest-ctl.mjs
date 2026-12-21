/**
 * 当日会话简报控制（插件 / CLI）
 *
 *   node scripts/digest-ctl.mjs status|push-full|push-inc|watch-start|watch-stop|once
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');
const DATA = process.env.TETHER_DATA || path.join(os.homedir(), '.tether');
const PID_FILE = path.join(DATA, 'digest-watch.pid');
const LOG_FILE = path.join(DATA, 'digest-watch.log');
const SCRIPT = path.join(ROOT, 'scripts', 'digest-today.mjs');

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

function runOnce(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], {
      cwd: ROOT,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d.toString(); });
    child.stderr.on('data', (d) => { err += d.toString(); });
    child.on('close', (code) => {
      resolve({
        ok: code === 0,
        code,
        out: out.trim(),
        error: code === 0 ? null : (err.trim() || out.trim()),
      });
    });
    child.on('error', reject);
  });
}

async function status() {
  const pid = readPid();
  const alive = isPidAlive(pid);
  return { ok: true, watching: alive, pid: alive ? pid : null, log: LOG_FILE };
}

async function watchStart() {
  fs.mkdirSync(DATA, { recursive: true });
  const cur = await status();
  if (cur.watching) return { ok: true, already: true, ...cur };
  const fd = fs.openSync(LOG_FILE, 'a');
  const child = spawn(process.execPath, [SCRIPT, '--watch'], {
    cwd: ROOT,
    detached: true,
    stdio: ['ignore', fd, fd],
    windowsHide: true,
    env: { ...process.env },
  });
  child.unref();
  fs.writeFileSync(PID_FILE, String(child.pid), 'utf8');
  await new Promise((r) => setTimeout(r, 800));
  return { ok: true, already: false, pid: child.pid, watching: isPidAlive(child.pid), log: LOG_FILE };
}

async function watchStop() {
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
  return { ok: true, killed, ...(await status()) };
}

const cmd = process.argv[2] || 'status';
const map = {
  status,
  once: () => runOnce([]),
  'push-full': () => runOnce(['--push', '--full']),
  'push-inc': () => runOnce(['--push']),
  'watch-start': watchStart,
  'watch-stop': watchStop,
};
if (!map[cmd]) {
  console.error('usage: digest-ctl.mjs status|once|push-full|push-inc|watch-start|watch-stop');
  process.exit(2);
}
map[cmd]().then((r) => {
  console.log(JSON.stringify(r));
  if (r && r.ok === false) process.exit(1);
}).catch((e) => {
  console.log(JSON.stringify({ ok: false, error: String(e.message || e) }));
  process.exit(1);
});
