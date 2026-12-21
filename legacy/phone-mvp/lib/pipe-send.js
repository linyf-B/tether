import fs from 'node:fs';
import net from 'node:net';
import crypto from 'node:crypto';
import { listLiveSessions } from './sessions.js';

function msgId() {
  return `cc-msg-${crypto.randomBytes(16).toString('hex')}`;
}

/**
 * Inject a user message into a live Claude Code session via Windows named pipe.
 * Uses peerToken from ~/.claude/sessions/*.key (official cross-session messaging).
 */
export async function sendToLiveSession(sessionId, text) {
  const live = (await listLiveSessions()).find((s) => s.sessionId === sessionId && s.alive);
  if (!live) {
    const err = new Error('会话未在本机在线。请先在 Windows 上打开该 Claude 会话，再从手机发送。');
    err.status = 409;
    throw err;
  }
  if (!live.messagingSocketPath) {
    const err = new Error('在线会话没有 messagingSocketPath');
    err.status = 500;
    throw err;
  }
  if (!live.keyFile || !fs.existsSync(live.keyFile)) {
    const err = new Error('找不到 peerToken key 文件');
    err.status = 500;
    throw err;
  }

  const key = JSON.parse(fs.readFileSync(live.keyFile, 'utf8'));
  const token = key.peerToken;
  if (!token) {
    const err = new Error('key 文件缺少 peerToken');
    err.status = 500;
    throw err;
  }

  // Node accepts \\.\pipe\LOCAL\cc-msg-...
  const pipePath = live.messagingSocketPath;
  const authLine = JSON.stringify({ type: 'auth', token });
  const userLine = JSON.stringify({
    type: 'user',
    message: { role: 'user', content: String(text) },
    priority: 'next',
    msgV: 1,
    msg_id: msgId(),
    from: 'uds:phone-bridge-mvp',
  });

  await new Promise((resolve, reject) => {
    const socket = net.connect(pipePath);
    let settled = false;
    const done = (err) => {
      if (settled) return;
      settled = true;
      try {
        socket.destroy();
      } catch {
        /* ignore */
      }
      if (err) reject(err);
      else resolve();
    };

    socket.setTimeout(8000);
    socket.on('connect', () => {
      socket.write(`${authLine}\n${userLine}\n`, (err) => {
        if (err) return done(err);
        // give Claude a moment to read, then close
        setTimeout(() => done(), 150);
      });
    });
    socket.on('error', (err) => done(err));
    socket.on('timeout', () => done(new Error('命名管道连接超时')));
  });

  return {
    ok: true,
    sessionId,
    pid: live.pid,
    pipe: pipePath,
  };
}
