#!/usr/bin/env node
/**
 * 公网可用看门狗：本地 daemon + 隧道探活，可由计划任务每 5 分钟调用。
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const DATA = path.join(os.homedir(), '.tether');
const DAEMON_ROOT = path.resolve(scriptDir, '..');
const DAEMON_CTL = path.join(DAEMON_ROOT, 'scripts', 'daemon-ctl.mjs');
const PORT = 47823;
const TUNNEL_LOG = path.join(DATA, 'keepalive.log');
const STATE_FILE = path.join(DATA, 'keepalive-state.json');
const HOOK_ENV = path.join(DATA, 'hook-env.json');
const TUNNEL_FILE = path.join(DATA, 'tunnel.json');
const TUNNEL_PID_FILE = path.join(DATA, 'tunnel.pid');

function log(msg) {
  try {
    fs.mkdirSync(DATA, { recursive: true });
    const line = `[${new Date().toISOString()}] ${msg}\n`;
    if (fs.existsSync(TUNNEL_LOG)) {
      const st = fs.statSync(TUNNEL_LOG);
      if (st.size > 200 * 1024) {
        const buf = fs.readFileSync(TUNNEL_LOG);
        const tail = buf.subarray(Math.max(0, buf.length - 100 * 1024));
        fs.writeFileSync(TUNNEL_LOG, tail);
      }
    }
    fs.appendFileSync(TUNNEL_LOG, line, 'utf8');
  } catch { /* */ }
}

function readToken() {
  try {
    const j = JSON.parse(fs.readFileSync(HOOK_ENV, 'utf8'));
    return j.TETHER_TOKEN || '';
  } catch {
    return '';
  }
}

async function pingLocal(token) {
  try {
    const r = await fetch(`http://127.0.0.1:${PORT}/api/ping`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(5000),
    });
    return r.ok;
  } catch {
    return false;
  }
}

async function ensureDaemon(token) {
  if (await pingLocal(token)) return true;
  spawnSync(process.execPath, [DAEMON_CTL, 'stop'], {
    cwd: DAEMON_ROOT,
    timeout: 20000,
    windowsHide: true,
  });
  spawnSync(process.execPath, [DAEMON_CTL, 'start'], {
    cwd: DAEMON_ROOT,
    timeout: 60000,
    windowsHide: true,
  });
  await new Promise((r) => setTimeout(r, 2000));
  const ok = await pingLocal(token);
  if (!ok) log('ensureDaemon: 本地 daemon 仍不可达');
  return ok;
}

function pidAlive(pid) {
  if (!pid) return false;
  try {
    const r = spawnSync('tasklist', ['/FI', `PID eq ${pid}`, '/NH'], {
      encoding: 'utf8',
      windowsHide: true,
    });
    return String(r.stdout || '').includes(String(pid));
  } catch {
    return false;
  }
}

async function pingPublic(url, token) {
  try {
    const base = String(url || '').replace(/\/$/, '');
    const r = await fetch(`${base}/api/ping`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(10000),
    });
    return r.ok;
  } catch {
    return false;
  }
}

function readState() {
  try {
    if (fs.existsSync(STATE_FILE)) {
      return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    }
  } catch { /* */ }
  return {};
}

function saveState(state) {
  try {
    fs.mkdirSync(DATA, { recursive: true });
    fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), 'utf8');
  } catch { /* */ }
}

function readTunnelInfo() {
  let publicUrl = '';
  let pid = 0;
  try {
    const j = JSON.parse(fs.readFileSync(TUNNEL_FILE, 'utf8'));
    publicUrl = j.publicUrl || '';
  } catch { /* */ }
  try {
    pid = Number(fs.readFileSync(TUNNEL_PID_FILE, 'utf8').trim()) || 0;
  } catch { /* */ }
  return { publicUrl, pid };
}

async function ensureTunnel(token, state) {
  const { publicUrl, pid } = readTunnelInfo();
  const health = publicUrl ? await pingPublic(publicUrl, token) : false;

  if (health) {
    state.unhealthySince = 0;
    saveState(state);
    return;
  }

  if (!state.unhealthySince) {
    state.unhealthySince = Date.now();
    saveState(state);
    log('公网地址不可达，等待隧道自愈…');
    return;
  }

  const stale = Date.now() - state.unhealthySince > 90000;
  const launcherDead = !pid || !pidAlive(pid);
  if (!launcherDead && !stale) return;

  if (pid && pidAlive(pid)) {
    try {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true });
    } catch { /* */ }
    log(`已结束隧道进程树 PID ${pid}`);
  }

  state.unhealthySince = 0;
  saveState(state);

  try {
    spawn(process.execPath, [DAEMON_CTL, 'tunnel-start'], {
      cwd: DAEMON_ROOT,
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    }).unref();
    log('已重新拉起隧道');
  } catch (e) {
    log(`tunnel-start 失败: ${e.message || e}`);
  }
}

async function main() {
  try {
    const token = readToken();
    if (!token) {
      log('无 TETHER_TOKEN，跳过');
      return;
    }
    const state = readState();
    await ensureDaemon(token);
    await ensureTunnel(token, state);
  } catch (e) {
    log(`ensure-public 异常: ${e.message || e}`);
  } finally {
    process.exitCode = 0;
  }
}

main();