#!/usr/bin/env node
/**
 * Cursor beforeShellExecution / beforeMCPExecution → Tether 审批队列。
 * stdin: Cursor hook payload JSON
 * stdout: { permission: "allow"|"deny", userMessage?, agentMessage? }
 *
 * 不用 permission:"ask"（Cursor 多模式不可靠）；在钩子内阻塞等待手机决议。
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { resolveTetherPort } from '../scripts/load-hook-env.mjs';

function loadHookEnv() {
  try {
    const p = path.join(os.homedir(), '.tether', 'hook-env.json');
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return {};
  }
}

const FILE_ENV = loadHookEnv();
const PORT = Number(
  resolveTetherPort(FILE_ENV)
  || process.env.PHONE_BRIDGE_PORT
  || 47823,
);
const TOKEN = process.env.TETHER_TOKEN || FILE_ENV.TETHER_TOKEN || process.env.PHONE_BRIDGE_TOKEN || '';
const TIMEOUT_MS = Number(process.env.TETHER_APPROVAL_TIMEOUT_MS || FILE_ENV.TETHER_APPROVAL_TIMEOUT_MS || 30 * 60 * 1000);
const MODE = String(process.env.TETHER_CURSOR_APPROVE_MODE || FILE_ENV.TETHER_CURSOR_APPROVE_MODE || 'risk').toLowerCase(); // risk|all|off
const DENY_IF_DOWN = process.env.TETHER_DENY_IF_DOWN === '1' || FILE_ENV.TETHER_DENY_IF_DOWN === '1';

function readStdin() {
  return new Promise((resolve) => {
    const chunks = [];
    process.stdin.on('data', (c) => chunks.push(c));
    process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}

function emit(permission, userMessage, agentMessage) {
  const out = { permission, continue: permission !== 'deny' };
  if (userMessage) out.userMessage = userMessage;
  if (agentMessage) out.agentMessage = agentMessage;
  process.stdout.write(`${JSON.stringify(out)}\n`);
}

function request(method, urlPath, body) {
  const data = body ? JSON.stringify(body) : null;
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port: PORT,
      path: urlPath,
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

function riskFromCommand(cmd) {
  const c = String(cmd || '').toLowerCase();
  if (/force|push --force|rm -rf|drop table|format |del \/s|remove-item -recurse/.test(c)) return 'high';
  if (/rm |del |push|deploy|chmod|chown|\.env|secret|password|invoke-webrequest|curl .* -x|npm publish|git reset --hard/.test(c)) return 'mid';
  return 'low';
}

function workspaceToProjectKey(ws) {
  if (!ws) return null;
  return String(ws)
    .replace(/\\/g, '/')
    .replace(/^[A-Za-z]:/, (m) => m[0].toLowerCase())
    .replace(/[:/]+/g, '-')
    .replace(/^-/, '')
    .replace(/-+/g, '-');
}

function resolveCursorSessionId(payload) {
  const conv = payload.conversation_id || payload.conversationId || '';
  const roots = payload.workspace_roots || payload.workspaceRoots || [];
  const ws = roots[0] || '';
  const projectKey = workspaceToProjectKey(ws);
  if (!conv || !projectKey) return null;
  const projects = path.join(os.homedir(), '.cursor', 'projects');
  // 精确或模糊匹配 project 目录名
  let key = projectKey;
  try {
    const dirs = fs.readdirSync(projects);
    if (!dirs.includes(key)) {
      const hit = dirs.find((d) => d === key || d.endsWith(key) || key.endsWith(d));
      if (hit) key = hit;
    }
    const fp = path.join(projects, key, `${conv}.jsonl`);
    if (fs.existsSync(fp)) return `cursor:${key}:${conv}`;
  } catch { /* */ }
  return `cursor:${key}:${conv}`;
}

function pickCommand(payload) {
  const event = payload.hook_event_name || payload.hookEventName || '';
  if (event === 'beforeMCPExecution' || payload.tool_name || payload.toolName) {
    const tool = payload.tool_name || payload.toolName || 'mcp';
    const input = payload.tool_input || payload.toolInput || '';
    const server = payload.server || '';
    const s = typeof input === 'string' ? input : JSON.stringify(input || {});
    return `${server ? `${server}/` : ''}${tool} ${s}`.slice(0, 800);
  }
  return String(payload.command || '').slice(0, 800) || 'shell';
}

function shouldGate(command, payload) {
  if (MODE === 'off') return false;
  if (MODE === 'all') return true;
  // risk（默认）
  const event = payload.hook_event_name || '';
  if (event === 'beforeMCPExecution') {
    // MCP 默认 mid：进审批，避免自动写库/发消息漏掉
    return true;
  }
  const risk = riskFromCommand(command);
  return risk === 'mid' || risk === 'high';
}

async function main() {
  const raw = await readStdin();
  let payload = {};
  try {
    payload = JSON.parse(raw || '{}');
  } catch {
    payload = {};
  }

  const command = pickCommand(payload);
  if (!shouldGate(command, payload)) {
    emit('allow');
    return;
  }

  const risk = riskFromCommand(command);
  const sessionId = resolveCursorSessionId(payload);
  const title = (payload.hook_event_name || '').includes('MCP')
    ? `允许 MCP ${payload.tool_name || '工具'}`
    : '允许 Shell 命令';

  let created;
  try {
    const res = await request('POST', '/api/internal/approvals', {
      sessionId,
      tool: 'cursor',
      title,
      command,
      risk,
      note: '来自 Cursor beforeShell/MCP hook',
      origin: `Cursor · ${sessionId || payload.conversation_id || 'session'}`,
    });
    created = res.body;
    if (res.status >= 400) throw new Error(created.error || 'create failed');
  } catch (e) {
    if (DENY_IF_DOWN) {
      emit('deny', `Tether 不可用: ${e.message}`, 'tether_offline');
      return;
    }
    emit('allow', undefined, 'tether_offline');
    return;
  }

  if (created.auto && created.decision === 'allow') {
    emit('allow', undefined, 'always_allow');
    return;
  }

  const id = created.id;
  const start = Date.now();
  while (Date.now() - start < TIMEOUT_MS) {
    try {
      const res = await request('GET', `/api/internal/approvals/${id}`);
      const st = res.body?.status;
      if (st === 'allow' || st === 'always') {
        emit('allow', '已在 Tether 批准', 'approved_from_tether');
        return;
      }
      if (st === 'deny' || st === 'missing') {
        emit('deny', '已在 Tether 拒绝', 'denied_from_tether');
        return;
      }
    } catch { /* retry */ }
    await sleep(900);
  }
  emit('deny', 'Tether 审批超时', 'timeout');
}

main().catch((e) => {
  process.stderr.write(String(e.stack || e));
  emit('allow', undefined, 'hook_error');
});
