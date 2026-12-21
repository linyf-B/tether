/**
 * Windows 无公网 IP 时：本机出站开隧道，手机外网访问（不必同一 WiFi）。
 * 优先 Cloudflare Quick Tunnel；失败则回退 localtunnel。
 * 长期更稳：两端装 Tailscale，手机直连 http://100.x.x.x:8787/?token=…
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import https from 'node:https';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIN_DIR = path.join(__dirname, 'bin');
const CF_EXE = path.join(BIN_DIR, 'cloudflared.exe');
const PORT = Number(process.env.PHONE_BRIDGE_PORT || 8787);
const TOKEN = process.env.TETHER_TOKEN || process.env.PHONE_BRIDGE_TOKEN || crypto.randomBytes(12).toString('hex');
const PREFER = (process.env.PHONE_BRIDGE_TUNNEL || 'auto').toLowerCase(); // auto|cloudflare|localtunnel
process.env.TETHER_TOKEN = TOKEN;
process.env.PHONE_BRIDGE_TOKEN = TOKEN;

function download(url, dest) {
  return new Promise((resolve, reject) => {
    const file = fs.createWriteStream(dest);
    const get = (u, redirects = 0) => {
      https.get(u, (res) => {
        if ([301, 302, 307, 308].includes(res.statusCode) && res.headers.location) {
          if (redirects > 5) return reject(new Error('too many redirects'));
          res.resume();
          return get(res.headers.location, redirects + 1);
        }
        if (res.statusCode !== 200) {
          reject(new Error(`download failed: ${res.statusCode}`));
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
  const url = 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe';
  console.log('Downloading cloudflared (约 20MB，一次性)…');
  const tmp = `${CF_EXE}.tmp`;
  await download(url, tmp);
  await fsp.rename(tmp, CF_EXE);
  console.log('cloudflared ready:', CF_EXE);
  return CF_EXE;
}

function waitLocal(port, ms = 15000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      const req = http.get(`http://127.0.0.1:${port}/`, () => resolve());
      req.on('error', () => {
        if (Date.now() - start > ms) reject(new Error('local server not up'));
        else setTimeout(tick, 300);
      });
    };
    tick();
  });
}

function printPhoneUrl(publicUrl) {
  console.log('');
  console.log('========================================');
  console.log('手机用外网打开（不必同一 WiFi）：');
  console.log(`  ${publicUrl}/?token=${TOKEN}`);
  console.log('========================================');
  console.log('Windows 保持此窗口运行；关窗口即断开。');
  console.log('更稳长期方案：两端装 Tailscale，用 100.x 地址访问本机 8787。');
  console.log('');
}

function spawnTracked(cmd, args, { onChunk }) {
  const child = spawn(cmd, args, { cwd: __dirname, stdio: ['ignore', 'pipe', 'pipe'], shell: false });
  child.stdout.on('data', onChunk);
  child.stderr.on('data', onChunk);
  return child;
}

function startCloudflare(cfPath) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let publicUrl = null;
    const child = spawnTracked(cfPath, ['tunnel', '--url', `http://127.0.0.1:${PORT}`, '--no-autoupdate'], {
      onChunk: (buf) => {
        const text = buf.toString();
        process.stderr.write(text);
        if (/provisioning failed|Error |error=/i.test(text) && !publicUrl && !settled) {
          settled = true;
          try { child.kill(); } catch { /* */ }
          reject(new Error(text.trim().split('\n').pop() || 'cloudflare failed'));
          return;
        }
        const m = text.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/);
        if (m && !publicUrl) {
          publicUrl = m[0];
          settled = true;
          printPhoneUrl(publicUrl);
          resolve(child);
        }
      },
    });
    child.on('exit', (code) => {
      if (!settled) {
        settled = true;
        reject(new Error(`cloudflare exited ${code}`));
      }
    });
    setTimeout(() => {
      if (!settled) {
        settled = true;
        try { child.kill(); } catch { /* */ }
        reject(new Error('cloudflare timeout'));
      }
    }, 45000);
  });
}

function startLocaltunnel() {
  return new Promise((resolve, reject) => {
    let settled = false;
    let publicUrl = null;
    const ltJs = path.join(__dirname, 'node_modules', 'localtunnel', 'bin', 'lt.js');
    const args = fs.existsSync(ltJs)
      ? [ltJs, '--port', String(PORT)]
      : ['--yes', 'localtunnel', '--port', String(PORT)];
    const cmd = fs.existsSync(ltJs) ? process.execPath : 'npx';
    const child = spawnTracked(cmd, args, {
      onChunk: (buf) => {
        const text = buf.toString();
        process.stdout.write(text);
        const m = text.match(/https:\/\/[a-z0-9-]+\.loca\.lt/i)
          || text.match(/https:\/\/[^\s]+/);
        if (m && !publicUrl && /loca\.lt|localtunnel|loca\.lt/i.test(text + m[0])) {
          publicUrl = m[0].replace(/\/$/, '');
          settled = true;
          printPhoneUrl(publicUrl);
          resolve(child);
        } else if (m && !publicUrl && m[0].startsWith('https://')) {
          publicUrl = m[0].replace(/\/$/, '');
          settled = true;
          printPhoneUrl(publicUrl);
          resolve(child);
        }
      },
    });
    child.on('exit', (code) => {
      if (!settled) {
        settled = true;
        reject(new Error(`localtunnel exited ${code}`));
      }
    });
    setTimeout(() => {
      if (!settled) {
        settled = true;
        try { child.kill(); } catch { /* */ }
        reject(new Error('localtunnel timeout'));
      }
    }, 45000);
  });
}

async function main() {
  process.env.PHONE_BRIDGE_TOKEN = TOKEN;

  console.log('');
  console.log('=== Phone Bridge + 外网隧道 ===');
  console.log(`token: ${TOKEN}`);
  console.log('');

  const server = spawn(process.execPath, ['server.js'], {
    cwd: __dirname,
    env: { ...process.env, PHONE_BRIDGE_TOKEN: TOKEN, PHONE_BRIDGE_PORT: String(PORT) },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  server.stdout.on('data', (d) => process.stdout.write(d));
  server.stderr.on('data', (d) => process.stderr.write(d));
  server.on('exit', (code) => {
    console.error('server exited', code);
    process.exit(code || 1);
  });

  await waitLocal(PORT);
  console.log('Local OK, opening outbound tunnel…');

  let tunnel;
  const tryCf = PREFER === 'cloudflare' || PREFER === 'auto';
  const tryLt = PREFER === 'localtunnel' || PREFER === 'auto';

  if (tryCf) {
    try {
      const cf = await ensureCloudflared();
      console.log('Trying Cloudflare Quick Tunnel…');
      tunnel = await startCloudflare(cf);
    } catch (e) {
      console.warn('Cloudflare failed:', e.message);
      if (!tryLt) throw e;
      console.log('Falling back to localtunnel…');
      tunnel = await startLocaltunnel();
    }
  } else {
    tunnel = await startLocaltunnel();
  }

  const stop = () => {
    try { tunnel.kill(); } catch { /* */ }
    try { server.kill(); } catch { /* */ }
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
