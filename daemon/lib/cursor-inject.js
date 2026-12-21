import http from 'node:http';
import { loadHookEnv } from '../scripts/load-hook-env.mjs';

const DEFAULT_INJECT_PORT = 47824;
const INJECT_TIMEOUT_MS = 15_000;

function injectPort() {
  const fromEnv = process.env.TETHER_INJECT_PORT;
  if (fromEnv) return Number(fromEnv);
  const env = loadHookEnv();
  if (env.TETHER_INJECT_PORT) return Number(env.TETHER_INJECT_PORT);
  return DEFAULT_INJECT_PORT;
}

function injectToken() {
  const env = loadHookEnv();
  return process.env.TETHER_TOKEN || env.TETHER_TOKEN || 'mvp-local';
}

/**
 * POST text into Cursor composer via extension local HTTP (SendKeys).
 * @param {string} text
 * @param {{ submit?: boolean }} [opts]
 */
export async function injectToCursor(text, { submit = false } = {}) {
  const port = injectPort();
  const token = injectToken();
  const body = JSON.stringify({ text: String(text), submit: Boolean(submit) });
  const host = '127.0.0.1';

  return new Promise((resolve) => {
    const req = http.request(
      {
        host,
        port,
        path: '/inject',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
          Authorization: `Bearer ${token}`,
        },
        timeout: INJECT_TIMEOUT_MS,
      },
      (res) => {
        let raw = '';
        res.on('data', (d) => { raw += d.toString(); });
        res.on('end', () => {
          try {
            const parsed = JSON.parse(raw || '{}');
            if (parsed.ok) resolve(parsed);
            else {
              resolve({
                ok: false,
                reason: parsed.reason || parsed.error || `inject HTTP ${res.statusCode}`,
              });
            }
          } catch {
            resolve({
              ok: false,
              reason: raw.trim().slice(0, 200) || `inject HTTP ${res.statusCode}`,
            });
          }
        });
      },
    );
    req.on('timeout', () => {
      req.destroy();
      resolve({ ok: false, reason: 'Cursor 注入超时（扩展未响应）' });
    });
    req.on('error', (err) => {
      const code = err?.code || '';
      if (code === 'ECONNREFUSED' || code === 'ENOTFOUND') {
        resolve({ ok: false, reason: 'Cursor 扩展未运行或未启用注入端口' });
        return;
      }
      resolve({ ok: false, reason: err.message || String(err) });
    });
    req.write(body);
    req.end();
  });
}

/** GET /health on inject server (for diagnostics). */
export async function injectHealthCheck() {
  const port = injectPort();
  return new Promise((resolve) => {
    const req = http.get(
      { host: '127.0.0.1', port, path: '/health', timeout: 5000 },
      (res) => {
        let raw = '';
        res.on('data', (d) => { raw += d.toString(); });
        res.on('end', () => {
          try {
            resolve({ ok: true, status: res.statusCode, body: JSON.parse(raw || '{}') });
          } catch {
            resolve({ ok: false, status: res.statusCode, raw: raw.slice(0, 200) });
          }
        });
      },
    );
    req.on('timeout', () => {
      req.destroy();
      resolve({ ok: false, reason: 'timeout' });
    });
    req.on('error', (err) => resolve({ ok: false, reason: err.message || String(err) }));
  });
}