import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import QRCode from 'qrcode';
import { getMachine } from './lib/machine.js';
import {
  listAllSessions, findSessionFile, cursorSendBlockedReason, cursorCliSendBlockedReason,
  isCursorIdeInjectSession,
} from './lib/sessions.js';
import { injectToCursor } from './lib/cursor-inject.js';
import { getTimeline } from './lib/timeline.js';
import { readIncrement, watchSession, deriveSessionState, listWatchers } from './lib/timeline-stream.js';
import { startCursorRun, stopCursorRun, getRun, listRuns, subscribeRun, isRunning as cursorIsRunning, combineRunTimeline } from './lib/cursor-run.js';
import {
  listPending, createApproval, resolveApproval, getDecision, riskFromCommand, readAudit,
} from './lib/approvals.js';
import { sendToLiveClaude, sendInterrupt } from './lib/pipe-send.js';
import { sendToCursorSession } from './lib/cursor-send.js';
import { getSessionDiff, keepFile, undoFile } from './lib/diff.js';
import { listQueue, enqueue, dequeue, promote, popNext } from './lib/queue.js';
import { getMeta, patchMeta, mergeSessionMeta } from './lib/session-meta.js';
import { take as takePendingAction, register as registerPendingAction } from './lib/pending-actions.js';
import { estimateUsage } from './lib/usage.js';
import { listSubagents } from './lib/subagents.js';
import { readFilePreview } from './lib/file-preview.js';
import { searchSessions } from './lib/search.js';
import { listRepos, getRepoById, listBranches } from './lib/repos.js';
import { saveUpload } from './lib/uploads.js';
import { transcribeBuffer, speechEngine } from './lib/speech.js';
import { gitRun, isGitRepo } from './lib/git-run.js';
import { listSessionRepoFiles } from './lib/session-files.js';
import { listCursorModels } from './lib/cursor-models.js';
import { resolveSessionCwd } from './lib/session-cwd.js';
import { claudeHome, tetherDataDir } from './lib/paths.js';
import { resolveAccessBases, getLanIpv4, readTunnelPublicUrl } from './lib/access-urls.js';
import { getRendezvousInfo } from './lib/addr-rendezvous.js';
import { loadWecomConfig, saveWecomConfig, wecomConfigured, wecomMode } from './lib/wecom-client.js';
import {
  verifySignature, decryptMessage, extractXmlField, buildEncryptedResponse,
} from './lib/wecom-crypto.js';
import {
  handleWecomCommand, replyWecom, cmdPageUrl, helpText,
} from './lib/wecom-bridge.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(__dirname, 'public');
const HOST = process.env.TETHER_HOST || process.env.PHONE_BRIDGE_HOST || '0.0.0.0';
const PORT = Number(process.env.TETHER_PORT || process.env.PHONE_BRIDGE_PORT || 47823);
const TOKEN = process.env.TETHER_TOKEN || process.env.PHONE_BRIDGE_TOKEN || crypto.randomBytes(24).toString('hex');
const PAIR_CODE = process.env.TETHER_PAIR_CODE || `TTH-${String(Math.floor(1000 + Math.random() * 9000))}`;
const PUBLIC_BASE = (process.env.TETHER_PUBLIC_URL || process.env.CLOUDFLARED_PUBLIC_URL || readTunnelPublicUrl() || '').replace(/\/$/, '');

const prefsPath = path.join(os.homedir(), '.tether', 'prefs.json');

// 供 daemon-ctl 在 Windows 隐藏启动后识别 PID（不依赖 spawn 子进程句柄）
try {
  const dataDir = tetherDataDir();
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'daemon.pid'), String(process.pid), 'utf8');
} catch { /* */ }

function json(res, status, body) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
  });
  res.end(JSON.stringify(body));
}

function getToken(req, url) {
  const h = req.headers.authorization || '';
  if (h.toLowerCase().startsWith('bearer ')) return h.slice(7).trim();
  return url.searchParams.get('token') || '';
}

function requireAuth(req, url, res) {
  if (getToken(req, url) !== TOKEN) {
    json(res, 401, { error: 'unauthorized' });
    return false;
  }
  return true;
}

async function readRawBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return Buffer.concat(chunks).toString('utf8');
}

async function readBody(req) {
  const raw = await readRawBody(req);
  if (!raw) return {};
  return JSON.parse(raw);
}

async function handleWecomCallback(req, res, url) {
  const cfg = loadWecomConfig();
  if (!cfg.token || !cfg.encodingAESKey || !cfg.corpId) {
    res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('wecom callback not configured');
  }
  const msgSignature = url.searchParams.get('msg_signature') || '';
  const timestamp = url.searchParams.get('timestamp') || '';
  const nonce = url.searchParams.get('nonce') || '';

  if (req.method === 'GET') {
    const echostr = url.searchParams.get('echostr') || '';
    if (!verifySignature(cfg.token, timestamp, nonce, echostr, msgSignature)) {
      res.writeHead(403).end('bad signature');
      return;
    }
    try {
      const plain = decryptMessage(cfg.encodingAESKey, echostr, cfg.corpId);
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end(plain);
    } catch (e) {
      res.writeHead(400).end(String(e.message || e));
      return;
    }
  }

  if (req.method === 'POST') {
    const raw = await readRawBody(req);
    const encrypt = extractXmlField(raw, 'Encrypt');
    if (!verifySignature(cfg.token, timestamp, nonce, encrypt, msgSignature)) {
      res.writeHead(403).end('bad signature');
      return;
    }
    let xml;
    try {
      xml = decryptMessage(cfg.encodingAESKey, encrypt, cfg.corpId);
    } catch (e) {
      res.writeHead(400).end(String(e.message || e));
      return;
    }
    const msgType = extractXmlField(xml, 'MsgType');
    const fromUser = extractXmlField(xml, 'FromUserName');
    const toUser = extractXmlField(xml, 'ToUserName') || cfg.corpId;
    const content = extractXmlField(xml, 'Content');
    let replyText = 'ok';
    if (msgType === 'text' && content) {
      try {
        const result = await handleWecomCommand(content, { fromUser });
        replyText = result.reply || 'ok';
        broadcast({ type: 'wecom_command', fromUser, content, ok: result.ok });
      } catch (e) {
        replyText = `处理失败：${e.message || e}`;
      }
    } else if (msgType === 'event') {
      replyText = helpTextSafe();
    }
    // 优先被动加密回复（不依赖 message/send，可绕过 60020 可信 IP）
    // 同时异步主动推送（有 webhook 会回退；应用 API 可用则单聊更完整）
    const clipped = String(replyText || 'ok').slice(0, 1800).replace(/]]>/g, ']] >');
    const plainXml = (
      `<xml>`
      + `<ToUserName><![CDATA[${fromUser}]]></ToUserName>`
      + `<FromUserName><![CDATA[${toUser}]]></FromUserName>`
      + `<CreateTime>${Math.floor(Date.now() / 1000)}</CreateTime>`
      + `<MsgType><![CDATA[text]]></MsgType>`
      + `<Content><![CDATA[${clipped}]]></Content>`
      + `</xml>`
    );
    try {
      const encBody = buildEncryptedResponse(cfg.token, cfg.encodingAESKey, cfg.corpId, plainXml);
      replyWecom(clipped, fromUser).catch(() => {});
      res.writeHead(200, { 'Content-Type': 'application/xml; charset=utf-8' });
      return res.end(encBody);
    } catch (e) {
      replyWecom(clipped, fromUser).catch(() => {});
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('');
    }
  }

  res.writeHead(405).end('method');
}

function helpTextSafe() {
  return '[Tether] 已连接。发「帮助」查看指令。';
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.apk': 'application/vnd.android.package-archive',
};

async function serveStatic(res, urlPath) {
  let rel = urlPath === '/' ? '/index.html' : urlPath;
  rel = path.normalize(rel).replace(/^(\.\.[/\\])+/, '');
  const file = path.join(PUBLIC, rel);
  if (!file.startsWith(PUBLIC)) return void res.writeHead(403).end('forbidden');
  try {
    const data = await fsp.readFile(file);
    const ext = path.extname(file);
    const cacheControl = ext === '.html' || ext === '.js' ? 'no-store' : 'no-cache';
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': cacheControl,
    });
    res.end(data);
  } catch {
    res.writeHead(404).end('not found');
  }
}

function loadPrefs() {
  try {
    return JSON.parse(fs.readFileSync(prefsPath, 'utf8'));
  } catch {
    return { wifiOnly: false, e2e: true, pushApprovals: true, autoSubmitInjected: false };
  }
}

function savePrefs(p) {
  fs.mkdirSync(path.dirname(prefsPath), { recursive: true });
  fs.writeFileSync(prefsPath, JSON.stringify(p, null, 2));
}

function accessInfo(req) {
  const host = req.headers.host || `127.0.0.1:${PORT}`;
  const xf = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  const isLocal = String(host).includes('localhost') || String(host).startsWith('127.');
  const proto = xf || (isLocal ? 'http' : 'https');
  // 每次请求再读 tunnel.json，便于 tunnel:cf 后无需重启 server 也能出公网二维码
  const publicBase = PUBLIC_BASE || readTunnelPublicUrl() || '';
  return resolveAccessBases({
    port: PORT,
    publicBase,
    reqHost: host,
    reqProto: proto,
  });
}

function pairUrl(req) {
  const info = accessInfo(req);
  if (info.preferred?.base) return info.preferred.base;
  const host = req.headers.host || `127.0.0.1:${PORT}`;
  const proto = req.headers['x-forwarded-proto'] || 'http';
  return `${proto}://${host}`;
}

function broadcast(obj) {
  const raw = JSON.stringify(obj);
  for (const ws of sockets) {
    if (ws.readyState === 1) ws.send(raw);
  }
}

async function listSessionsMerged() {
  const listed = await listAllSessions();
  return {
    ...listed,
    sessions: mergeSessionMeta(listed.sessions),
  };
}

function parseSessionIdFromPath(urlPath, segmentIndex = 3) {
  return decodeURIComponent(urlPath.split('/')[segmentIndex] || '');
}

function findAgentBin() {
  const home = os.homedir();
  const candidates = [
    process.env.CURSOR_AGENT_BIN,
    path.join(home, 'AppData', 'Local', 'cursor-agent', 'agent.cmd'),
    path.join(home, 'AppData', 'Local', 'cursor-agent', 'cursor-agent.cmd'),
    'agent',
    'cursor-agent',
  ].filter(Boolean);
  for (const c of candidates) {
    if (c === 'agent' || c === 'cursor-agent') return c;
    if (fs.existsSync(c)) return c;
  }
  return 'agent';
}

const queueInFlight = new Set();

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'Authorization, Content-Type',
      'Access-Control-Allow-Methods': 'GET,POST,PATCH,DELETE,OPTIONS',
    });
    return res.end();
  }

  try {
    if (url.pathname === '/api/wecom/callback') {
      return handleWecomCallback(req, res, url);
    }

    if (!url.pathname.startsWith('/api/')) {
      return serveStatic(res, url.pathname);
    }
    if (!requireAuth(req, url, res)) return;

    if (req.method === 'POST' && url.pathname === '/api/wecom/command') {
      const body = await readBody(req);
      const text = String(body.text || body.cmd || '').trim();
      if (!text) return json(res, 400, { error: 'text required' });
      const result = await handleWecomCommand(text, { fromUser: 'cmd.html' });
      if (body.push !== false && result.reply) {
        await replyWecom(result.reply).catch(() => {});
      }
      broadcast({ type: 'wecom_command', content: text, ok: result.ok });
      return json(res, 200, result);
    }

    if (req.method === 'GET' && url.pathname === '/api/bootstrap') {
      const [machine, listed] = await Promise.all([getMachine(), listSessionsMerged()]);
      const pending = listPending();
      const access = accessInfo(req);
      const base = access.preferred?.base || pairUrl(req);
      const link = `${base}/?token=${TOKEN}&pair=${PAIR_CODE}`;
      const urls = (access.candidates || []).map((c) => ({
        kind: c.kind,
        label: c.label,
        url: `${c.base}/?token=${TOKEN}&pair=${PAIR_CODE}`,
        ip: c.ip || null,
      }));
      let qrSvg = '';
      try {
        qrSvg = await QRCode.toString(link, { type: 'svg', margin: 1, width: 136, color: { dark: '#E3DED3', light: '#0A0C0F00' } });
      } catch { /* */ }
      return json(res, 200, {
        machine: {
          ...machine,
          latencyMs: machine.latencyMs,
          sub: `${machine.platform} · ${machine.region}`,
        },
        stats: listed.stats,
        sessions: listed.sessions,
        pendingApprovals: pending,
        pair: {
          code: PAIR_CODE,
          token: TOKEN,
          url: link,
          preferredKind: access.preferred?.kind || 'request',
          urls,
          tailscale: access.tailscale,
          lanIp: access.lanIp,
          qrSvg,
          devices: [
            {
              name: machine.name,
              sub: `${machine.platform} · ${machine.region}`,
              status: 'online',
              latencyMs: machine.latencyMs,
            },
          ],
          prefs: loadPrefs(),
          rendezvous: getRendezvousInfo(TOKEN),
        },
        claudeHome: claudeHome(),
      });
    }

    if (req.method === 'GET' && url.pathname === '/api/sessions') {
      return json(res, 200, await listSessionsMerged());
    }

    if (req.method === 'GET' && url.pathname === '/api/ping') {
      return json(res, 200, { ok: true, t: Date.now(), serverT: Date.now() });
    }

    if (req.method === 'GET' && url.pathname === '/api/debug/watchers') {
      return json(res, 200, { watchers: listWatchers() });
    }

    if (req.method === 'GET' && url.pathname === '/api/cursor/models') {
      return json(res, 200, { models: listCursorModels() });
    }

    if (req.method === 'GET' && url.pathname.match(/^\/api\/sessions\/[^/]+\/files$/)) {
      const id = parseSessionIdFromPath(url.pathname);
      const q = url.searchParams.get('q') || '';
      return json(res, 200, await listSessionRepoFiles(id, q));
    }

    if (req.method === 'POST' && url.pathname === '/api/sessions') {
      const body = await readBody(req);
      const workspace = String(body.workspace || '').trim();
      if (!workspace || !fs.existsSync(workspace)) {
        return json(res, 400, { error: 'workspace 不存在' });
      }
      const config = {
        mode: body.mode || 'agent',
        model: body.model || undefined,
      };
      const text = String(body.text || '').trim();
      if (!text) {
        patchMeta(`pending:${crypto.randomUUID()}`, { workspace, config, pending: true });
        return json(res, 200, { ok: true, pending: true, workspace, config, dispatched: false });
      }
      const bin = findAgentBin();
      const args = ['--print', '--trust', '--workspace', workspace];
      if (config.model) args.push('--model', config.model);
      if (config.mode === 'plan') args.push('--mode', 'plan');
      else if (config.mode === 'ask') args.push('--mode', 'ask');
      args.push(text);
      spawn(bin, args, { cwd: workspace, windowsHide: true, shell: true, detached: true, stdio: 'ignore' }).unref();
      return json(res, 200, { ok: true, workspace, config, dispatched: true });
    }

    if (req.method === 'GET' && url.pathname.startsWith('/api/sessions/') && url.pathname.endsWith('/stream')) {
      const id = parseSessionIdFromPath(url.pathname);
      const after = url.searchParams.get('after') || '';
      const limit = Number(url.searchParams.get('limit') || 200);
      // Cursor 会话若正在跑 run：返回 run 的实时条目（内存态），而不是文件增量
      if (id.startsWith('cursor:')) {
        const run = getRun(id);
        if (run) {
          let fileItems = [];
          try {
            const inc = await readIncrement(id, '', { limit: Math.max(limit, 200) });
            fileItems = inc.items || [];
          } catch { /* 文件暂不可读时仅展示 run 条目 */ }
          const combined = combineRunTimeline(fileItems, run.items || [], run.prompt || '');
          return json(res, 200, {
            sessionId: id,
            tool: 'cursor',
            live: run.state === 'running',
            state: run.state === 'running' ? 'running' : run.state === 'failed' ? 'failed' : 'done',
            items: combined.slice(-limit),
            nextCursor: `run:${run.id}:${run.items.length}`,
            reset: false,
            truncated: false,
            runId: run.id,
          });
        }
      }
      const data = await readIncrement(id, after, { limit });
      if (id.startsWith('cursor:') && cursorIsRunning(id)) {
        data.live = true;
        data.state = 'running';
      }
      return json(res, 200, data);
    }

    if (req.method === 'GET' && url.pathname.startsWith('/api/sessions/') && url.pathname.endsWith('/timeline')) {
      const id = parseSessionIdFromPath(url.pathname);
      const { sessions } = await listAllSessions();
      const row = sessions.find((s) => s.id === id)
        || sessions.flatMap((s) => s.children || []).find((c) => c.id === id);
      const data = await getTimeline(id, {
        limit: Number(url.searchParams.get('limit') || 80),
        fallbackTitle: row?.title || null,
      });
      if (await isCursorIdeInjectSession(id)) {
        data.canSend = true;
        data.ideInject = true;
      }
      if (id.startsWith('cursor:') && cursorIsRunning(id)) {
        data.state = 'running';
        data.live = true;
      }
      return json(res, 200, data);
    }

    if (req.method === 'GET' && url.pathname.startsWith('/api/sessions/') && url.pathname.endsWith('/diff')) {
      const id = parseSessionIdFromPath(url.pathname);
      const data = await getSessionDiff(id);
      if (data.ok === false) return json(res, 200, data);
      return json(res, 200, data);
    }

    if (req.method === 'POST' && url.pathname.match(/^\/api\/sessions\/[^/]+\/files\/keep$/)) {
      const id = parseSessionIdFromPath(url.pathname);
      const body = await readBody(req);
      const result = await keepFile(id, body.path);
      if (!result.ok) return json(res, 200, result);
      broadcast({ type: 'diff_changed', sessionId: id });
      return json(res, 200, result);
    }

    if (req.method === 'POST' && url.pathname.match(/^\/api\/sessions\/[^/]+\/files\/undo$/)) {
      const id = parseSessionIdFromPath(url.pathname);
      const body = await readBody(req);
      const result = await undoFile(id, body.path);
      if (!result.ok) return json(res, 200, result);
      broadcast({ type: 'diff_changed', sessionId: id });
      return json(res, 200, result);
    }

    if (req.method === 'POST' && url.pathname.match(/^\/api\/sessions\/[^/]+\/stop$/)) {
      const id = parseSessionIdFromPath(url.pathname);
      if (id.startsWith('cursor:')) {
        if (cursorIsRunning(id)) {
          const r = stopCursorRun(id);
          broadcast({ type: 'session_state', sessionId: id, state: 'idle' });
          return json(res, 200, { ok: true, stopped: true, run: r });
        }
        return json(res, 200, { ok: false, reason: 'Cursor 会话当前没有运行中的轮次（IDE 侧发起的无法中断）' });
      }
      return json(res, 200, await sendInterrupt(id));
    }

    if (req.method === 'PATCH' && url.pathname.match(/^\/api\/sessions\/[^/]+\/config$/)) {
      const id = parseSessionIdFromPath(url.pathname);
      const body = await readBody(req);
      const config = patchMeta(id, {
        config: {
          ...(getMeta(id).config || {}),
          ...(body.mode ? { mode: body.mode } : {}),
          ...(body.model ? { model: body.model } : {}),
        },
      }).config;
      return json(res, 200, { ok: true, config });
    }

    if (req.method === 'PATCH' && url.pathname.match(/^\/api\/sessions\/[^/]+$/) && !url.pathname.endsWith('/config')) {
      const parts = url.pathname.split('/');
      if (parts.length === 4) {
        const id = parseSessionIdFromPath(url.pathname);
        const body = await readBody(req);
        const meta = patchMeta(id, {
          ...(body.title != null ? { title: String(body.title) } : {}),
          ...(body.archived != null ? { archived: Boolean(body.archived) } : {}),
          ...(body.muted != null ? { muted: Boolean(body.muted) } : {}),
        });
        return json(res, 200, { sessionId: id, ...meta });
      }
    }

    if (req.method === 'GET' && url.pathname.match(/^\/api\/sessions\/[^/]+\/usage$/)) {
      const id = parseSessionIdFromPath(url.pathname);
      return json(res, 200, await estimateUsage(id));
    }

    if (req.method === 'GET' && url.pathname.match(/^\/api\/sessions\/[^/]+\/subagents$/)) {
      const id = parseSessionIdFromPath(url.pathname);
      return json(res, 200, await listSubagents(id));
    }

    if (req.method === 'POST' && url.pathname.match(/^\/api\/sessions\/[^/]+\/subagents\/[^/]+\/stop$/)) {
      return json(res, 200, { ok: false, reason: '子 Agent 无法单独中断，请在主会话停止' });
    }

    if (req.method === 'GET' && url.pathname.match(/^\/api\/sessions\/[^/]+\/file$/)) {
      const id = parseSessionIdFromPath(url.pathname);
      const rel = url.searchParams.get('path') || '';
      const line = Number(url.searchParams.get('line') || 1);
      const data = await readFilePreview(id, rel, line);
      if (data.ok === false) return json(res, 200, data);
      return json(res, 200, data);
    }

    if (req.method === 'GET' && url.pathname.match(/^\/api\/sessions\/[^/]+\/queue$/)) {
      const id = parseSessionIdFromPath(url.pathname);
      return json(res, 200, { queue: listQueue(id) });
    }

    if (req.method === 'POST' && url.pathname.match(/^\/api\/sessions\/[^/]+\/queue$/) && !url.pathname.includes('/promote')) {
      const id = parseSessionIdFromPath(url.pathname);
      const body = await readBody(req);
      const text = String(body.text || '').trim();
      if (!text) return json(res, 400, { error: 'text required' });
      return json(res, 200, { ok: true, item: enqueue(id, text) });
    }

    if (req.method === 'DELETE' && url.pathname.match(/^\/api\/sessions\/[^/]+\/queue\/[^/]+$/)) {
      const parts = url.pathname.split('/');
      const id = decodeURIComponent(parts[3]);
      const qid = parts[5];
      dequeue(id, qid);
      broadcast({ type: 'queue_changed', sessionId: id });
      return json(res, 200, { ok: true });
    }

    if (req.method === 'POST' && url.pathname.match(/^\/api\/sessions\/[^/]+\/queue\/[^/]+\/promote$/)) {
      const parts = url.pathname.split('/');
      const id = decodeURIComponent(parts[3]);
      const qid = parts[5];
      const queue = promote(id, qid);
      broadcast({ type: 'queue_changed', sessionId: id });
      return json(res, 200, { ok: true, queue });
    }

    if (req.method === 'POST' && url.pathname.match(/^\/api\/sessions\/[^/]+\/commit$/)) {
      const id = parseSessionIdFromPath(url.pathname);
      const body = await readBody(req);
      const message = String(body.message || '').trim();
      if (!message) return json(res, 400, { error: 'message required' });
      const cwd = await resolveSessionCwd(id);
      if (!cwd || !isGitRepo(cwd)) return json(res, 200, { ok: false, reason: '不是 git 仓库' });
      const files = body.files;
      const cmd = files?.length
        ? `git add ${files.join(' ')} && git commit -m ${JSON.stringify(message)}`
        : `git add -A && git commit -m ${JSON.stringify(message)}`;
      const item = createApproval({
        sessionId: id,
        tool: 'git',
        title: `提交：${message.slice(0, 60)}`,
        command: cmd,
        risk: 'mid',
      });
      if (item.auto) {
        if (files?.length) await gitRun(cwd, ['add', '--', ...files]);
        else await gitRun(cwd, ['add', '-A']);
        await gitRun(cwd, ['commit', '-m', message]);
        broadcast({ type: 'diff_changed', sessionId: id });
        return json(res, 200, { ok: true, auto: true });
      }
      registerPendingAction(item.id, async () => {
        if (files?.length) {
          await gitRun(cwd, ['add', '--', ...files]);
        } else {
          await gitRun(cwd, ['add', '-A']);
        }
        await gitRun(cwd, ['commit', '-m', message]);
        broadcast({ type: 'diff_changed', sessionId: id });
      });
      return json(res, 200, { ok: true, approvalId: item.id, pending: true });
    }

    if (req.method === 'POST' && url.pathname.match(/^\/api\/sessions\/[^/]+\/pr$/)) {
      const id = parseSessionIdFromPath(url.pathname);
      const body = await readBody(req);
      const title = String(body.title || '').trim();
      if (!title) return json(res, 400, { error: 'title required' });
      const cwd = await resolveSessionCwd(id);
      if (!cwd) return json(res, 200, { ok: false, reason: '无法解析工作区' });
      try {
        const { execFile } = await import('node:child_process');
        const { promisify } = await import('node:util');
        const ex = promisify(execFile);
        await ex('gh', ['--version'], { timeout: 5000, windowsHide: true, shell: false });
      } catch {
        return json(res, 200, { ok: false, reason: '本机未安装 gh CLI' });
      }
      const prBody = String(body.body || '');
      const cmd = `gh pr create --title ${JSON.stringify(title)} --body ${JSON.stringify(prBody)}`;
      const item = createApproval({
        sessionId: id,
        tool: 'git',
        title: `创建 PR：${title.slice(0, 50)}`,
        command: cmd,
        risk: 'mid',
      });
      const runPr = async () => {
        const { execFile } = await import('node:child_process');
        const { promisify } = await import('node:util');
        const ex = promisify(execFile);
        await ex('gh', ['pr', 'create', '--title', title, '--body', prBody], {
          cwd,
          timeout: 120000,
          windowsHide: true,
          shell: false,
        });
      };
      if (item.auto) {
        await runPr();
        return json(res, 200, { ok: true, auto: true });
      }
      registerPendingAction(item.id, runPr);
      return json(res, 200, { ok: true, approvalId: item.id, pending: true });
    }

    if (req.method === 'GET' && url.pathname === '/api/search') {
      const q = url.searchParams.get('q') || '';
      const limit = Number(url.searchParams.get('limit') || 30);
      return json(res, 200, await searchSessions(q, { limit }));
    }

    if (req.method === 'GET' && url.pathname === '/api/repos') {
      return json(res, 200, await listRepos());
    }

    if (req.method === 'GET' && url.pathname.match(/^\/api\/repos\/[^/]+\/branches$/)) {
      const rid = url.pathname.split('/')[3];
      return json(res, 200, await listBranches(rid));
    }

    if (req.method === 'POST' && url.pathname.match(/^\/api\/repos\/[^/]+\/checkout$/)) {
      const rid = url.pathname.split('/')[3];
      const body = await readBody(req);
      const branch = String(body.branch || '').trim();
      if (!branch) return json(res, 400, { error: 'branch required' });
      const repo = await getRepoById(rid);
      if (!repo) return json(res, 404, { error: 'repo not found' });
      const cmd = `git checkout ${branch}`;
      const item = createApproval({
        tool: 'git',
        title: `切换分支 ${branch}`,
        command: cmd,
        risk: 'mid',
      });
      if (item.auto) {
        await gitRun(repo.path, ['checkout', branch]);
        broadcast({ type: 'sessions_changed' });
        return json(res, 200, { ok: true, pending: false });
      }
      registerPendingAction(item.id, async () => {
        await gitRun(repo.path, ['checkout', branch]);
        broadcast({ type: 'sessions_changed' });
      });
      return json(res, 200, { ok: true, approvalId: item.id, pending: true });
    }

    if (req.method === 'GET' && url.pathname === '/api/audit') {
      const limit = Number(url.searchParams.get('limit') || 50);
      return json(res, 200, { entries: readAudit({ limit }) });
    }

    if (req.method === 'POST' && url.pathname === '/api/uploads') {
      const ct = String(req.headers['content-type'] || '');
      if (ct.includes('application/json')) {
        const body = await readBody(req);
        const buf = Buffer.from(String(body.dataBase64 || ''), 'base64');
        const result = saveUpload({ name: body.name, buffer: buf });
        if (!result.ok) return json(res, 200, result);
        return json(res, 200, result);
      }
      const raw = await readRawBody(req);
      const result = saveUpload({ name: url.searchParams.get('name') || 'upload.bin', buffer: Buffer.from(raw) });
      if (!result.ok) return json(res, 200, result);
      return json(res, 200, result);
    }

    if (req.method === 'GET' && url.pathname === '/api/speech') {
      return json(res, 200, { ok: true, ...speechEngine() });
    }

    if (req.method === 'POST' && url.pathname === '/api/speech') {
      // 支持 application/json { dataBase64 } 与原始 audio/wav body 两种
      const ct = String(req.headers['content-type'] || '');
      let buf;
      if (ct.includes('application/json')) {
        const body = await readBody(req);
        buf = Buffer.from(String(body.dataBase64 || ''), 'base64');
      } else {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        buf = Buffer.concat(chunks);
      }
      const lang = url.searchParams.get('lang') || 'zh';
      const result = await transcribeBuffer({ wavBuffer: buf, language: lang });
      return json(res, 200, result);
    }

    if (req.method === 'POST' && url.pathname.startsWith('/api/sessions/') && url.pathname.endsWith('/send')) {
      const id = decodeURIComponent(url.pathname.split('/')[3]);
      const body = await readBody(req);
      const text = String(body.text || '').trim();
      if (!text) return json(res, 400, { error: 'text required' });
      let result;
      const blockReason = cursorSendBlockedReason(id);
      if (blockReason) {
        return json(res, 200, { ok: false, reason: blockReason });
      }
      if (id.startsWith('cursor:')) {
        if (await isCursorIdeInjectSession(id)) {
          const submit = Boolean(loadPrefs().autoSubmitInjected);
          const inj = await injectToCursor(text, { submit });
          if (inj.ok) {
            return json(res, 200, {
              ok: true,
              injected: true,
              submitted: Boolean(inj.submitted),
              note: submit
                ? '已写入 Cursor 输入框并已尝试自动提交'
                : '已写入 Cursor 输入框，请在 IDE 里确认后回车；或在设置里开启自动提交',
            });
          }
          return json(res, 200, { ok: false, reason: inj.reason || '无法注入到 Cursor' });
        }
        const cliBlock = cursorCliSendBlockedReason(id);
        if (cliBlock) {
          return json(res, 200, { ok: false, reason: cliBlock });
        }
        // Cursor CLI 走流式 run：立刻返回，增量经 WS timeline_append 推给订阅者
        const cfg = getMeta(id).config || {};
        const mode = cfg.mode || 'agent';
        const started = startCursorRun(id, text, { mode, model: cfg.model });
        broadcast({ type: 'session_state', sessionId: id, state: 'running' });
        broadcast({ type: 'sessions_changed' });
        return json(res, 200, {
          ok: true, streaming: true, runId: started.runId, sessionId: id, cliSession: true,
        });
      }
      result = await sendToLiveClaude(id, text);
      broadcast({ type: 'sessions_changed' });
      return json(res, 200, result);
    }

    if (req.method === 'GET' && url.pathname === '/api/approvals') {
      return json(res, 200, { pending: listPending() });
    }

    if (req.method === 'POST' && /^\/api\/approvals\/[^/]+\/resolve$/.test(url.pathname)) {
      const id = url.pathname.split('/')[3];
      const body = await readBody(req);
      const decision = body.decision;
      if (!['allow', 'deny', 'always'].includes(decision)) {
        return json(res, 400, { error: 'decision must be allow|deny|always' });
      }
      const item = resolveApproval(id, decision);
      if (decision === 'allow' || decision === 'always') {
        const fn = takePendingAction(id);
        if (fn) {
          try {
            await fn();
          } catch (e) {
            return json(res, 200, { ...item, execError: e.message || String(e) });
          }
        }
      }
      broadcast({ type: 'approvals_changed' });
      return json(res, 200, item);
    }

    // Internal: hooks
    if (req.method === 'POST' && url.pathname === '/api/internal/approvals') {
      const body = await readBody(req);
      const risk = body.risk || riskFromCommand(body.command);
      const item = createApproval({ ...body, risk });
      if (!item.auto) broadcast({ type: 'approvals_changed', id: item.id });
      return json(res, 200, item);
    }

    if (req.method === 'GET' && url.pathname.startsWith('/api/internal/approvals/')) {
      const id = url.pathname.split('/').pop();
      return json(res, 200, getDecision(id));
    }

    if (req.method === 'POST' && url.pathname === '/api/demo/approval') {
      const body = await readBody(req);
      const item = createApproval({
        sessionId: body.sessionId || null,
        tool: body.tool || 'claude',
        title: body.title || '演示审批',
        command: body.command || 'echo tether-demo',
        risk: body.risk || 'mid',
        note: body.note || '由 Tether 演示创建',
        origin: body.origin || 'Tether · demo',
      });
      broadcast({ type: 'approvals_changed' });
      return json(res, 200, item);
    }

    if (req.method === 'PATCH' && url.pathname === '/api/prefs') {
      const body = await readBody(req);
      const next = { ...loadPrefs(), ...body };
      savePrefs(next);
      return json(res, 200, next);
    }

    if (req.method === 'GET' && url.pathname === '/api/pair') {
      const access = accessInfo(req);
      const base = access.preferred?.base || pairUrl(req);
      const link = `${base}/?token=${TOKEN}&pair=${PAIR_CODE}`;
      const urls = (access.candidates || []).map((c) => ({
        kind: c.kind,
        label: c.label,
        url: `${c.base}/?token=${TOKEN}&pair=${PAIR_CODE}`,
        ip: c.ip || null,
      }));
      const qrSvg = await QRCode.toString(link, { type: 'svg', margin: 1, width: 136, color: { dark: '#E3DED3', light: '#0000' } });
      return json(res, 200, {
        code: PAIR_CODE,
        url: link,
        preferredKind: access.preferred?.kind || 'request',
        urls,
        tailscale: access.tailscale,
        lanIp: access.lanIp,
        qrSvg,
        prefs: loadPrefs(),
        rendezvous: getRendezvousInfo(TOKEN),
      });
    }

    return json(res, 404, { error: 'not found' });
  } catch (err) {
    json(res, err.status || 500, { error: err.message || String(err) });
  }
});

const wss = new WebSocketServer({ server, path: '/ws' });
const sockets = new Set();
wss.on('connection', (ws, req) => {
  const url = new URL(req.url || '/', `http://${req.headers.host}`);
  if (url.searchParams.get('token') !== TOKEN) {
    ws.close(1008, 'unauthorized');
    return;
  }
  sockets.add(ws);
  ws._tetherWatches = new Map();

  ws.on('message', (data) => {
    try {
      const msg = JSON.parse(String(data));
      if (msg.type === 'ping' && msg.t) {
        // 应用层 RTT 探测：原样回带时间戳
        if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'pong', t: msg.t, serverT: Date.now() }));
        return;
      }
      if (msg.type === 'watch' && msg.sessionId) {
        const sid = msg.sessionId;
        if (ws._tetherWatches.has(sid)) return;
        // ① Cursor 会话：订阅内存 run 的增量
        const runUn = subscribeRun(sid, (payload) => {
          if (ws.readyState !== 1) return;
          if (payload.items?.length) {
            ws.send(JSON.stringify({
              type: 'timeline_append',
              sessionId: sid,
              items: payload.items,
              state: payload.state,
              nextCursor: null,
              live: true,
            }));
          }
          if (payload.done) {
            ws.send(JSON.stringify({
              type: 'timeline_done',
              sessionId: sid,
              state: payload.state,
              exitCode: payload.exitCode,
              error: payload.error || null,
            }));
            broadcast({ type: 'session_state', sessionId: sid, state: payload.state === 'failed' ? 'failed' : 'idle' });
            broadcast({ type: 'sessions_changed' });
          } else if (payload.state) {
            broadcast({ type: 'session_state', sessionId: sid, state: payload.state });
          }
        });
        // ② 文件 tail（同 session 多连接共享 hub，互不踢订阅）
        const fileUn = watchSession(sid, (inc) => {
          const runActive = sid.startsWith('cursor:') && cursorIsRunning(sid);
          const st = runActive ? 'running' : inc.state;
          let items = inc.items || [];
          if (runActive) items = items.filter((it) => it && it.kind === 'user');
          if (items.length || inc.reset) {
            if (ws.readyState === 1) {
              ws.send(JSON.stringify({
                type: 'timeline_append',
                sessionId: inc.sessionId,
                items,
                state: st,
                nextCursor: inc.nextCursor,
                reset: inc.reset === true,
              }));
            }
            broadcast({ type: 'session_state', sessionId: sid, state: st });
          } else if (inc.stateChanged) {
            if (ws.readyState === 1) {
              ws.send(JSON.stringify({
                type: 'timeline_append',
                sessionId: inc.sessionId,
                items: [],
                state: st,
                nextCursor: inc.nextCursor,
                live: st === 'running' || st === 'wait',
              }));
            }
            broadcast({ type: 'session_state', sessionId: sid, state: st });
          }
        });
        ws._tetherWatches.set(sid, () => { runUn(); fileUn(); });
      }
      if (msg.type === 'unwatch' && msg.sessionId) {
        const un = ws._tetherWatches.get(msg.sessionId);
        if (un) {
          un();
          ws._tetherWatches.delete(msg.sessionId);
        }
      }
    } catch { /* */ }
  });

  ws.on('close', () => {
    sockets.delete(ws);
    for (const un of ws._tetherWatches?.values() || []) {
      try { un(); } catch { /* */ }
    }
  });
  ws.send(JSON.stringify({ type: 'hello', pairCode: PAIR_CODE }));
});

// light poll for file changes
let lastStateSig = '';
setInterval(async () => {
  try {
    const pending = listPending();
    broadcast({ type: 'tick', pending: pending.length });
    // 会话状态指纹：变化时主动推 session_state，避免前端只能靠 15s 轮询
    const { sessions } = await listSessionsMerged();
    const sig = [
      sessions.map((s) => s.id).sort().join(','),
      sessions
        .map((s) => `${s.id}:${s.state}:${s.pendingApprovals || 0}`)
        .sort()
        .join('|'),
    ].join('::');
    if (sig !== lastStateSig) {
      const prevPart = lastStateSig.includes('::') ? lastStateSig.split('::').slice(1).join('::') : lastStateSig;
      const prev = new Map();
      for (const seg of prevPart.split('|').filter(Boolean)) {
        const last = seg.lastIndexOf(':');
        const second = seg.lastIndexOf(':', last - 1);
        if (second < 0) continue;
        prev.set(seg.slice(0, second), seg.slice(second + 1, last));
      }
      lastStateSig = sig;
      for (const s of sessions) {
        const before = prev.get(s.id);
        if (before !== s.state) {
          broadcast({ type: 'session_state', sessionId: s.id, state: s.state });
        }
      }
      broadcast({ type: 'sessions_changed' });
    }
  } catch { /* */ }
}, 3000);

setInterval(async () => {
  try {
    const { sessions } = await listAllSessions();
    for (const s of sessions) {
      const q = listQueue(s.id);
      if (!q.length) continue;
      if (queueInFlight.has(s.id)) continue;
      const state = await deriveSessionState(s.id, s.tool);
      if (state === 'running' || state === 'wait') continue;
      const qBlock = cursorSendBlockedReason(s.id);
      if (qBlock) continue;
      if (s.id.startsWith('cursor:')
        && !(await isCursorIdeInjectSession(s.id))
        && cursorCliSendBlockedReason(s.id)) {
        continue;
      }
      const item = popNext(s.id);
      if (!item) continue;
      queueInFlight.add(s.id);
      try {
        if (s.id.startsWith('cursor:')) {
          if (await isCursorIdeInjectSession(s.id)) {
            const submit = Boolean(loadPrefs().autoSubmitInjected);
            await injectToCursor(item.text, { submit });
          } else {
            await sendToCursorSession(s.id, item.text);
          }
        } else {
          await sendToLiveClaude(s.id, item.text);
        }
        broadcast({ type: 'queue_changed', sessionId: s.id });
        broadcast({ type: 'sessions_changed' });
      } catch {
        enqueue(s.id, item.text);
      } finally {
        queueInFlight.delete(s.id);
      }
    }
  } catch { /* */ }
}, 30000);

server.listen(PORT, HOST, () => {
  console.log('');
  console.log('=== Tether · Remote Agent Console ===');
  console.log(`listening: http://${HOST}:${PORT}`);
  console.log(`token:     ${TOKEN}`);
  console.log(`pair code: ${PAIR_CODE}`);
  console.log(`claude:    ${claudeHome()}`);
  console.log('');
  console.log('本机打开:  http://127.0.0.1:' + PORT + '/?token=' + TOKEN);
  try {
    const access = resolveAccessBases({ port: PORT, publicBase: PUBLIC_BASE });
    if (access.tailscale?.ip) {
      console.log('Tailscale: http://' + access.tailscale.ip + ':' + PORT + '/?token=' + TOKEN);
    } else if (access.tailscale?.installed) {
      console.log('Tailscale: 已安装但未登录/未拿到 100.x，请打开 Tailscale 登录');
    } else {
      console.log('Tailscale: 未安装。安装后手机同账号即可稳定访问，无需 loca.lt');
    }
    if (access.lanIp) {
      console.log('局域网:   http://' + access.lanIp + ':' + PORT + '/?token=' + TOKEN);
    }
  } catch { /* */ }
  console.log('审批 hook: npm run install-hook');
  try {
    const lan = getLanIpv4();
    const cmdBase = PUBLIC_BASE || (lan ? `http://${lan}:${PORT}` : `http://127.0.0.1:${PORT}`);
    saveWecomConfig({ cmdBaseUrl: cmdBase, cmdToken: TOKEN });
    const wc = loadWecomConfig();
    if (wecomConfigured(wc)) {
      const mode = wecomMode(wc);
      if (mode === 'webhook') {
        console.log('企微:     群机器人 webhook 已配置（只推送）');
        console.log('指令页:   ' + cmdPageUrl(PORT, TOKEN));
      } else {
        console.log('企微:     已配置 agentId=' + wc.agentId + ' touser=' + wc.touser);
        console.log('企微回调: /api/wecom/callback （需公网 HTTPS）');
      }
    } else {
      console.log('企微:     未配置 — 见 WECOM.md / wecom.example.json');
    }
  } catch { /* */ }
  console.log('');
});

process.on('SIGINT', () => process.exit(0));
