#!/usr/bin/env node
/**
 * Claude Code PermissionRequest hook → Tether 审批队列，等手机决议。
 * stdin: hook payload JSON
 * stdout: Claude hook decision JSON
 */
import http from 'node:http';

const PORT = Number(process.env.TETHER_PORT || process.env.PHONE_BRIDGE_PORT || 8787);
const TOKEN = process.env.TETHER_TOKEN || process.env.PHONE_BRIDGE_TOKEN || '';
const TIMEOUT_MS = Number(process.env.TETHER_APPROVAL_TIMEOUT_MS || 30 * 60 * 1000);

function readStdin() {
  return new Promise((resolve) => {
    const chunks = [];
    process.stdin.on('data', (c) => chunks.push(c));
    process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}

function request(method, path, body) {
  const data = body ? JSON.stringify(body) : null;
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port: PORT,
      path,
      method,
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        'Content-Type': 'application/json',
        ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {}),
      },
      timeout: 10000,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        try {
          resolve({ status: res.statusCode, body: JSON.parse(raw || '{}') });
        } catch {
          resolve({ status: res.statusCode, body: { raw } });
        }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy();
      reject(new Error('timeout'));
    });
    if (data) req.write(data);
    req.end();
  });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function emitDecision(behavior, message) {
  const decision = { behavior };
  if (message) decision.message = message;
  process.stdout.write(`${JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PermissionRequest',
      decision,
    },
  })}\n`);
}

function pickCommand(payload) {
  const tool = payload?.tool_name || payload?.toolName || payload?.tool || '';

  const topCmd = payload?.command;
  if (typeof topCmd === 'string' && topCmd.trim()) return topCmd;

  for (const src of [payload?.tool_input, payload?.input, payload?.toolInput]) {
    if (src && typeof src === 'object' && src.command != null) {
      const s = String(src.command).trim();
      if (s) return String(src.command);
    }
  }

  for (const src of [payload?.tool_input, payload?.input, payload?.toolInput]) {
    if (typeof src === 'string' && src.trim()) return src;
  }

  if (Array.isArray(topCmd) && topCmd.length) return topCmd.map(String).join(' ');

  const input = payload?.tool_input ?? payload?.input ?? payload?.toolInput ?? {};
  try {
    return `${tool} ${JSON.stringify(input)}`.slice(0, 500);
  } catch {
    return tool || 'permission';
  }
}

async function main() {
  const raw = await readStdin();
  let payload = {};
  try {
    payload = JSON.parse(raw || '{}');
  } catch {
    payload = {};
  }

  // If Tether 没开，默认放行以免卡死本机会话（可改 env TETHER_DENY_IF_DOWN=1）
  let created;
  try {
    const command = pickCommand(payload);
    const sessionId = payload.session_id || payload.sessionId || null;
    const res = await request('POST', '/api/internal/approvals', {
      sessionId,
      tool: 'claude',
      title: payload.message || payload.title || `允许 ${payload.tool_name || '工具'}`,
      command,
      risk: undefined,
      note: '来自 Claude Code PermissionRequest',
      origin: `Claude · ${sessionId || 'session'}`,
    });
    created = res.body;
    if (res.status >= 400) throw new Error(created.error || 'create failed');
  } catch (e) {
    if (process.env.TETHER_DENY_IF_DOWN === '1') {
      emitDecision('deny', String(e.message));
      return;
    }
    emitDecision('allow', 'tether_offline');
    return;
  }

  if (created.auto && created.decision === 'allow') {
    emitDecision('allow', 'always_allow');
    return;
  }

  const id = created.id;
  const start = Date.now();
  while (Date.now() - start < TIMEOUT_MS) {
    try {
      const res = await request('GET', `/api/internal/approvals/${id}`);
      const st = res.body?.status;
      if (st === 'allow' || st === 'always') {
        emitDecision('allow');
        return;
      }
      if (st === 'deny' || st === 'missing') {
        emitDecision('deny', 'denied_from_phone');
        return;
      }
    } catch {
      /* retry */
    }
    await sleep(900);
  }
  emitDecision('deny', 'timeout');
}

main().catch((e) => {
  process.stderr.write(String(e.stack || e));
  emitDecision('allow', 'hook_error');
});
