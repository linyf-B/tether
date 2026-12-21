#!/usr/bin/env node
/**
 * 向公网 enroll 服务登记 SSH 公钥，写入 ~/.tether/ssh-public.json
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const ENROLL_URL = String(process.env.TETHER_ENROLL_URL || '').trim();
const ENROLL_KEY = String(process.env.TETHER_ENROLL_KEY || '').trim();

const DATA = path.join(os.homedir(), '.tether');
const SSH_PUBLIC_JSON = path.join(DATA, 'ssh-public.json');
const HOOK_ENV = path.join(DATA, 'hook-env.json');
const SSH_DIR = path.join(DATA, 'ssh');
const KEY_PATH = path.join(SSH_DIR, 'tether_ed25519');
const KNOWN_HOSTS = path.join(SSH_DIR, 'known_hosts');

const force = process.argv.includes('--force');

if (!ENROLL_URL || !ENROLL_KEY) {
  console.log(JSON.stringify({
    ok: false,
    skipped: true,
    error: '未配置 TETHER_ENROLL_URL / TETHER_ENROLL_KEY，跳过公共入口登记',
  }));
  process.exit(0);
}

function readToken() {
  try {
    const j = JSON.parse(fs.readFileSync(HOOK_ENV, 'utf8'));
    return j.TETHER_TOKEN || '';
  } catch {
    return '';
  }
}

function pairUrlFrom(publicUrl) {
  const base = String(publicUrl || '').replace(/\/+$/, '');
  const token = readToken();
  return token ? `${base}/?token=${token}` : base;
}

function findKeygen() {
  const candidates = [
    'C:/Program Files/Git/usr/bin/ssh-keygen.exe',
    'C:/Windows/System32/OpenSSH/ssh-keygen.exe',
    'ssh-keygen',
  ];
  for (const c of candidates) {
    if (c === 'ssh-keygen') return c;
    try {
      if (fs.existsSync(c)) return c;
    } catch { /* */ }
  }
  return 'ssh-keygen';
}

function toSlash(p) {
  return String(p).replace(/\\/g, '/');
}

function fail(error) {
  console.log(JSON.stringify({ ok: false, error: String(error) }));
  process.exit(1);
}

try {
  if (!force && fs.existsSync(SSH_PUBLIC_JSON)) {
    try {
      const existing = JSON.parse(fs.readFileSync(SSH_PUBLIC_JSON, 'utf8'));
      if (existing && existing.host && existing.publicUrl) {
        console.log(JSON.stringify({
          ok: true,
          already: true,
          publicUrl: existing.publicUrl,
          pairUrl: pairUrlFrom(existing.publicUrl),
          slug: existing.slug,
        }));
        process.exit(0);
      }
    } catch { /* re-enroll */ }
  }

  fs.mkdirSync(SSH_DIR, { recursive: true, mode: 0o700 });

  const pubPath = `${KEY_PATH}.pub`;
  if (!fs.existsSync(KEY_PATH) || !fs.existsSync(pubPath)) {
    const keygen = findKeygen();
    const r = spawnSync(keygen, [
      '-t', 'ed25519', '-N', '', '-C', 'tether', '-f', toSlash(KEY_PATH),
    ], { windowsHide: true, encoding: 'utf8' });
    if (r.status !== 0) {
      fail(r.stderr?.trim() || r.error?.message || 'ssh-keygen failed');
    }
  }

  const pubKey = fs.readFileSync(pubPath, 'utf8').trim();

  const resp = await fetch(ENROLL_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enrollKey: ENROLL_KEY, pubKey, name: os.hostname() }),
    signal: AbortSignal.timeout(20000),
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok || !data.ok) {
    fail(data.error || `enroll ${resp.status}`);
  }

  const keyPathSlash = toSlash(KEY_PATH);
  const knownHostsSlash = toSlash(KNOWN_HOSTS);
  const out = {
    enabled: true,
    host: data.host,
    user: data.user || 'tether',
    port: data.port || 22,
    keyPath: keyPathSlash,
    knownHosts: knownHostsSlash,
    remoteBind: data.remoteBind || '172.19.0.1',
    remotePort: data.remotePort,
    publicUrl: data.publicUrl,
    slug: data.slug,
  };
  fs.mkdirSync(DATA, { recursive: true });
  fs.writeFileSync(SSH_PUBLIC_JSON, JSON.stringify(out, null, 2) + '\n', 'utf8');

  console.log(JSON.stringify({
    ok: true,
    already: false,
    slug: data.slug,
    publicUrl: data.publicUrl,
    pairUrl: pairUrlFrom(data.publicUrl),
  }));
} catch (e) {
  fail(e.message || e);
}