import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { tetherDataDir } from './paths.js';
import { listAllSessions } from './sessions.js';
import { listPending } from './approvals.js';

const DEFAULTS = {
  reporter: '文件传输助手',
  watch: false,
  intervalSec: 45,
  minPushGapMs: 20_000,
  python: process.env.TETHER_PYTHON || 'python',
  wechatSend: process.env.TETHER_WECHAT_SEND
    || path.join(os.homedir(), '.claude', 'skills', 'wechat-send', 'scripts', 'wechat_send.py'),
  lastFingerprints: {},
  lastPushAt: 0,
};

function cfgPath() {
  return path.join(tetherDataDir(), 'wechat-bridge.json');
}

export function loadBridgeConfig() {
  try {
    const raw = JSON.parse(fs.readFileSync(cfgPath(), 'utf8'));
    return { ...DEFAULTS, ...raw, lastFingerprints: raw.lastFingerprints || {} };
  } catch {
    return { ...DEFAULTS, lastFingerprints: {} };
  }
}

export function saveBridgeConfig(partial) {
  const next = { ...loadBridgeConfig(), ...partial };
  fs.mkdirSync(path.dirname(cfgPath()), { recursive: true });
  fs.writeFileSync(cfgPath(), JSON.stringify(next, null, 2), 'utf8');
  return next;
}

function runWechatSend(cfg, msg) {
  return new Promise((resolve) => {
    const jobPath = path.join(os.tmpdir(), 'tether-wechat-send-job.json');
    const job = { to: cfg.reporter || DEFAULTS.reporter, msg };
    fs.writeFileSync(jobPath, JSON.stringify(job, null, 2), 'utf8');
    const py = cfg.python || DEFAULTS.python;
    const script = cfg.wechatSend || DEFAULTS.wechatSend;
    if (!fs.existsSync(py)) {
      resolve({ ok: false, error: `python 不存在: ${py}` });
      return;
    }
    if (!fs.existsSync(script)) {
      resolve({ ok: false, error: `wechat_send 不存在: ${script}` });
      return;
    }
    const child = spawn(py, ['-I', script, '--job', jobPath], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d.toString(); });
    child.stderr.on('data', (d) => { err += d.toString(); });
    child.on('close', (code) => {
      let parsed = null;
      try { parsed = JSON.parse(out.trim().split('\n').pop() || '{}'); } catch { /* */ }
      if (code === 0 && (parsed?.ok !== false)) {
        resolve({ ok: true, to: job.to, raw: parsed || out });
        return;
      }
      resolve({
        ok: false,
        error: parsed?.error || err.trim() || out.trim() || `exit ${code}`,
        candidates: parsed?.candidates,
        code,
      });
    });
  });
}

export async function sendWechatText(message, cfg = loadBridgeConfig()) {
  const text = String(message || '').trim();
  if (!text) return { ok: false, error: 'empty message' };
  return runWechatSend(cfg, text);
}

function clip(s, n = 160) {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  if (t.length <= n) return t;
  return `${t.slice(0, n)}…`;
}

export function formatSessionDigest(sessions, pending) {
  const lines = ['[Tether] 会话快照'];
  const top = (sessions || []).slice(0, 8);
  if (!top.length) lines.push('（暂无会话）');
  top.forEach((s, i) => {
    const mark = s.state === 'live' ? '●' : s.state === 'wait' ? '!' : '○';
    lines.push(`${i + 1}. ${mark} ${s.tool} · ${clip(s.title, 36)} · ${s.rel || ''}`);
    if (s.last?.text) lines.push(`   ${clip(s.last.text, 80)}`);
  });
  if (pending?.length) {
    lines.push('');
    lines.push(`待审批 ${pending.length} 项：`);
    pending.slice(0, 3).forEach((p) => {
      lines.push(`· ${clip(p.title || p.command, 60)}`);
    });
  }
  lines.push('');
  lines.push('（MVP：仅推送；回复注入下轮做）');
  return lines.join('\n');
}

export function formatChangeDigest(changes, pending) {
  const lines = ['[Tether] 有新进展'];
  changes.slice(0, 5).forEach((c) => {
    lines.push(`· ${c.tool} · ${clip(c.title, 40)}`);
    if (c.snippet) lines.push(`  ${clip(c.snippet, 100)}`);
  });
  if (pending?.length) {
    lines.push(`待审批：${pending.length} — ${clip(pending[0].title || pending[0].command, 50)}`);
  }
  return lines.join('\n');
}

function fingerprintSession(s) {
  return `${s.lastActivityMs || 0}|${s.state}|${clip(s.last?.text || s.lastAssistant || '', 40)}`;
}

/**
 * Diff sessions vs saved fingerprints; optionally push.
 */
export async function tickWatch({ force = false, push = true } = {}) {
  const cfg = loadBridgeConfig();
  const listed = await listAllSessions();
  const pending = listPending();
  const sessions = listed.sessions || [];
  const fps = { ...(cfg.lastFingerprints || {}) };
  const changes = [];

  for (const s of sessions.slice(0, 30)) {
    const fp = fingerprintSession(s);
    if (fps[s.id] !== fp) {
      changes.push({
        id: s.id,
        tool: s.tool,
        title: s.title,
        snippet: s.last?.text || s.lastAssistant || '',
        state: s.state,
      });
      fps[s.id] = fp;
    }
  }
  const pendKey = `pending:${pending.map((p) => p.id).sort().join(',')}`;
  const prevPend = fps.__pending || '';
  const pendingChanged = pendKey !== prevPend && pending.length > 0;
  fps.__pending = pendKey;

  const now = Date.now();
  const cooled = now - (cfg.lastPushAt || 0) >= (cfg.minPushGapMs || 20_000);
  let pushed = null;

  if (push && (force || ((changes.length || pendingChanged) && cooled))) {
    const msg = force
      ? formatSessionDigest(sessions, pending)
      : formatChangeDigest(changes.length ? changes : sessions.slice(0, 3).map((s) => ({
        tool: s.tool,
        title: s.title,
        snippet: s.last?.text || '',
      })), pending);
    pushed = await sendWechatText(msg, cfg);
    if (pushed.ok) {
      saveBridgeConfig({ lastFingerprints: fps, lastPushAt: now });
    } else {
      saveBridgeConfig({ lastFingerprints: fps });
    }
  } else {
    saveBridgeConfig({ lastFingerprints: fps });
  }

  return {
    sessions: sessions.slice(0, 20),
    pending,
    changes,
    pendingChanged,
    pushed,
    reporter: cfg.reporter,
    watch: cfg.watch,
  };
}

export async function ensureDataDir() {
  await fsp.mkdir(tetherDataDir(), { recursive: true });
}
