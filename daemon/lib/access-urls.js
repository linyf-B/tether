import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function tryExec(file, args) {
  try {
    return execFileSync(file, args, {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 4000,
    }).trim();
  } catch {
    return '';
  }
}

function findTailscaleExe() {
  const candidates = [
    process.env.TAILSCALE_EXE,
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Tailscale', 'tailscale.exe'),
    path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Tailscale', 'tailscale.exe'),
    'tailscale',
  ].filter(Boolean);
  for (const c of candidates) {
    if (c === 'tailscale' || fs.existsSync(c)) return c;
  }
  return null;
}

/** @returns {string|null} Tailscale IPv4 like 100.x.x.x */
export function getTailscaleIp() {
  const exe = findTailscaleExe();
  if (!exe) return null;
  const out = tryExec(exe, ['ip', '-4']);
  const m = out.match(/\b100\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/);
  return m ? m[0] : null;
}

export function getTailscaleStatusBrief() {
  const exe = findTailscaleExe();
  if (!exe) return { installed: false, online: false, ip: null };
  const ip = getTailscaleIp();
  const st = tryExec(exe, ['status', '--self', '--json']);
  let online = Boolean(ip);
  let hostname = null;
  if (st) {
    try {
      const j = JSON.parse(st);
      online = Boolean(j?.Self?.Online ?? j?.BackendState === 'Running' ?? ip);
      hostname = j?.Self?.HostName || j?.Self?.DNSName || null;
    } catch { /* */ }
  }
  return { installed: true, online: Boolean(online && ip), ip, hostname };
}

/** Prefer real NIC over VMware/Hyper-V virtual adapters */
export function getLanIpv4() {
  const ifaces = os.networkInterfaces();
  const scored = [];
  for (const [name, list] of Object.entries(ifaces)) {
    for (const a of list || []) {
      if (a.family !== 'IPv4' && a.family !== 4) continue;
      if (a.internal) continue;
      const ip = a.address;
      if (!ip || ip.startsWith('127.')) continue;
      let score = 10;
      if (/vmware|virtualbox|hyper-v|vethernet|loopback|docker|wsl|vbox|virtual/i.test(name)) score -= 30;
      // VirtualBox / VMware host-only / NAT 常见段，手机同网连不上
      if (/^192\.168\.(56|57|58|59|23|24)\./.test(ip)) score -= 25;
      if (/^192\.168\.22\./.test(ip)) score += 15; // 本机常见有线网段优先
      if (ip.startsWith('192.168.')) score += 5;
      if (ip.startsWith('10.') && !ip.startsWith('10.0.75.')) score += 3;
      if (ip.startsWith('172.1') || ip.startsWith('172.2') || ip.startsWith('172.3')) score += 1;
      if (/以太网|ethernet|wi-?fi|wlan|无线/i.test(name) && score > 0) score += 4;
      scored.push({ ip, name, score });
    }
  }
  scored.sort((a, b) => b.score - a.score);
  return scored[0]?.ip || null;
}

/** 读 cloudflared 写入的 ~/.tether/tunnel.json */
export function readTunnelPublicUrl() {
  try {
    const p = path.join(os.homedir(), '.tether', 'tunnel.json');
    const j = JSON.parse(fs.readFileSync(p, 'utf8'));
    const u = String(j.publicUrl || '').replace(/\/$/, '');
    return u.startsWith('http') ? u : null;
  } catch {
    return null;
  }
}

/**
 * Build reachable URL candidates for Android App / QR.
 * Priority: env/tunnel 公网 → Tailscale → LAN → request host
 */
export function resolveAccessBases({ port, publicBase, reqHost, reqProto } = {}) {
  const p = Number(port) || 8787;
  const outs = [];
  const pub = (publicBase && String(publicBase).replace(/\/$/, '')) || readTunnelPublicUrl();
  if (pub) {
    outs.push({ kind: 'public', base: pub, label: pub.includes('trycloudflare') ? 'Cloudflare 临时' : '公网隧道' });
  }
  const ts = getTailscaleStatusBrief();
  if (ts.ip) {
    outs.push({
      kind: 'tailscale',
      base: `http://${ts.ip}:${p}`,
      label: 'Tailscale',
      ip: ts.ip,
      hostname: ts.hostname,
      online: ts.online,
    });
  }
  const lan = getLanIpv4();
  if (lan) {
    outs.push({ kind: 'lan', base: `http://${lan}:${p}`, label: '局域网', ip: lan });
  }
  if (reqHost) {
    const proto = reqProto || 'http';
    const base = `${proto}://${reqHost}`.replace(/\/$/, '');
    if (!outs.some((o) => o.base === base)) {
      outs.push({ kind: 'request', base, label: '当前入口' });
    }
  }
  // 安卓出门优先公网隧道；同网 Tailscale / LAN 次之
  const preferred = outs.find((o) => o.kind === 'public')
    || outs.find((o) => o.kind === 'tailscale' && o.online)
    || outs.find((o) => o.kind === 'tailscale')
    || outs.find((o) => o.kind === 'lan')
    || outs[0]
    || null;
  return {
    preferred,
    candidates: outs,
    tailscale: ts,
    lanIp: lan,
    publicUrl: pub,
  };
}
