import fs from 'node:fs';
import net from 'node:net';
import crypto from 'node:crypto';
import path from 'node:path';
import { claudeHome } from './paths.js';

function msgId() {
  return `cc-msg-${crypto.randomBytes(16).toString('hex')}`;
}

export async function listLiveClaudeSessions() {
  const sessionsDir = path.join(claudeHome(), 'sessions');
  const out = [];
  let names = [];
  try {
    names = fs.readdirSync(sessionsDir);
  } catch {
    return out;
  }
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    try {
      const meta = JSON.parse(fs.readFileSync(path.join(sessionsDir, name), 'utf8'));
      let alive = false;
      try {
        process.kill(meta.pid, 0);
        alive = true;
      } catch {
        alive = false;
      }
      const keyFile = names.find((n) => n.startsWith(`${meta.pid}.`) && n.endsWith('.key'));
      out.push({
        ...meta,
        alive,
        keyFile: keyFile ? path.join(sessionsDir, keyFile) : null,
      });
    } catch {
      /* skip */
    }
  }
  return out;
}

export async function sendToLiveClaude(sessionId, text) {
  const live = (await listLiveClaudeSessions()).find((s) => s.sessionId === sessionId && s.alive);
  if (!live) {
    const err = new Error('会话未在本机在线。请先在 Windows 打开该 Claude 会话。');
    err.status = 409;
    throw err;
  }
  if (!live.messagingSocketPath || !live.keyFile) {
    const err = new Error('在线会话缺少 messaging 管道或 key');
    err.status = 500;
    throw err;
  }
  const key = JSON.parse(fs.readFileSync(live.keyFile, 'utf8'));
  const authLine = JSON.stringify({ type: 'auth', token: key.peerToken });
  const userLine = JSON.stringify({
    type: 'user',
    message: { role: 'user', content: String(text) },
    priority: 'next',
    msgV: 1,
    msg_id: msgId(),
    from: 'uds:tether-phone',
  });

  await new Promise((resolve, reject) => {
    const socket = net.connect(live.messagingSocketPath);
    let settled = false;
    const done = (err) => {
      if (settled) return;
      settled = true;
      try { socket.destroy(); } catch { /* */ }
      if (err) reject(err);
      else resolve();
    };
    socket.setTimeout(8000);
    socket.on('connect', () => {
      socket.write(`${authLine}\n${userLine}\n`, (err) => {
        if (err) return done(err);
        setTimeout(() => done(), 150);
      });
    });
    socket.on('error', done);
    socket.on('timeout', () => done(new Error('命名管道超时')));
  });

  return { ok: true, sessionId, pid: live.pid };
}

export async function sendInterrupt(sessionId) {
  const live = (await listLiveClaudeSessions()).find((s) => s.sessionId === sessionId && s.alive);
  if (!live) {
    return { ok: false, stopped: false, reason: '会话未在线' };
  }
  if (!live.messagingSocketPath || !live.keyFile) {
    return { ok: false, stopped: false, reason: '在线会话缺少 messaging 管道或 key' };
  }
  const key = JSON.parse(fs.readFileSync(live.keyFile, 'utf8'));
  const authLine = JSON.stringify({ type: 'auth', token: key.peerToken });
  const lines = [
    JSON.stringify({ type: 'interrupt' }),
    JSON.stringify({ type: 'control', action: 'interrupt' }),
  ];

  try {
    await new Promise((resolve, reject) => {
      const socket = net.connect(live.messagingSocketPath);
      let settled = false;
      const done = (err) => {
        if (settled) return;
        settled = true;
        try { socket.destroy(); } catch { /* */ }
        if (err) reject(err);
        else resolve();
      };
      socket.setTimeout(8000);
      socket.on('connect', () => {
        socket.write(`${authLine}\n${lines.join('\n')}\n`, (err) => {
          if (err) return done(err);
          setTimeout(() => done(), 200);
        });
      });
      socket.on('error', done);
      socket.on('timeout', () => done(new Error('命名管道超时')));
    });
  } catch (e) {
    return { ok: false, stopped: false, reason: e.message || String(e) };
  }

  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    const again = (await listLiveClaudeSessions()).find((s) => s.sessionId === sessionId && s.alive);
    if (!again || again.status === 'idle') return { ok: true, stopped: true };
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  const latest = (await listLiveClaudeSessions()).find((s) => s.sessionId === sessionId && s.alive);
  if (latest && latest.status !== 'idle') {
    return { ok: false, stopped: false, reason: '已发出停止，但 Claude 仍在运行' };
  }
  return { ok: true, stopped: true };
}
