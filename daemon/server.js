import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import QRCode from 'qrcode';
import { getMachine } from './lib/machine.js';
import {
  listAllSessions, findSessionFile, cursorSendBlockedReason, cursorCliSendBlockedReason,
  isCursorIdeInjectSession,
} from './lib/sessions.js';
import { injectToCursor, createIdeSession, stopIdeSession, resolveIdeApproval, applyIdeModel, sendClaudeInIde } from './lib/cursor-inject.js';
import { listLiveClaudeSessions } from './lib/pipe-send.js';
import { cursorSessionContainsText, listWaitingCursorApprovals } from './lib/cursor-composer.js';
import { clickCursorApproval } from './lib/cursor-approval-click.js';
import { listCursorChatsCreatedAfter, formatCursorSessionId, findWorkspaceByUuid, workspacePathMatches } from './lib/cursor-store.js';
import { listAgentCommands } from './lib/agent-commands.js';
import { warmupCursorModels } from './lib/cursor-models.js';
import { getTimeline } from './lib/timeline.js';
import { readIncrement, watchSession, deriveSessionState, listWatchers } from './lib/timeline-stream.js';
import { startCursorRun, stopCursorRun, getRun, listRuns, subscribeRun, isRunning as cursorIsRunning, combineRunTimeline } from './lib/cursor-run.js';
import {
  listPending, createApproval, resolveApproval, getDecision, riskFromCommand, readAudit, syncIdeApprovals,
} from './lib/approvals.js';
import { sendToLiveClaude, sendInterrupt } from './lib/pipe-send.js';
import { sendToCursorSession } from './lib/cursor-send.js';
import { getSessionDiff, keepFile, undoFile } from './lib/diff.js';
import { listQueue, listQueuedSessionIds, enqueue, requeueFront, dequeue, promote, popNext } from './lib/queue.js';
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
import { listIdeModels } from './lib/ide-models.js';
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

function tetherVersion() {
  const candidates = [
    path.join(__dirname, '..', 'extension', 'package.json'),
    path.join(__dirname, 'package.json'),
  ];
  for (const p of candidates) {
    try {
      const v = JSON.parse(fs.readFileSync(p, 'utf8')).version;
      if (v) return String(v);
    } catch { /* next */ }
  }
  return 'dev';
}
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
    return { wifiOnly: false, e2e: true, pushApprovals: true, autoSubmitInjected: true };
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

let ideApprovalRefresh = null;

async function refreshIdeApprovals() {
  if (ideApprovalRefresh) return ideApprovalRefresh;
  ideApprovalRefresh = (async () => {
    try {
      const items = await listWaitingCursorApprovals();
      const before = listPending().length;
      const pending = syncIdeApprovals(items);
      if (pending.length !== before) broadcast({ type: 'approvals_changed' });
      return pending;
    } catch {
      return listPending();
    } finally {
      ideApprovalRefresh = null;
    }
  })();
  return ideApprovalRefresh;
}

async function waitCursorTextLanded(sessionId, text, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await cursorSessionContainsText(sessionId, text)) return true;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return cursorSessionContainsText(sessionId, text);
}

async function waitClaudeTextLanded(sessionId, text, timeoutMs = 8000) {
  const needle = String(text || '').trim();
  if (!needle) return false;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (claudeSessionContainsText(sessionId, needle)) return true;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return claudeSessionContainsText(sessionId, needle);
}

function claudeSessionContainsText(sessionId, text) {
  const found = findSessionFile(sessionId);
  if (!found?.filePath || !fs.existsSync(found.filePath)) return false;
  try {
    const st = fs.statSync(found.filePath);
    const start = Math.max(0, st.size - 400_000);
    const fd = fs.openSync(found.filePath, 'r');
    const buf = Buffer.alloc(st.size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    fs.closeSync(fd);
    return buf.toString('utf8').includes(text);
  } catch {
    return false;
  }
}

function claudeRowText(row) {
  const content = row?.message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((part) => part?.text || '').join('');
  return '';
}

/** IDE 会藏掉 isMeta 行。只有普通用户气泡才算手机消息已经出现在 Claude Code 里。 */
function claudeSessionHasVisibleUserText(sessionId, text) {
  const needle = String(text || '').trim();
  const found = findSessionFile(sessionId);
  if (!needle || !found?.filePath || !fs.existsSync(found.filePath)) return false;
  try {
    const lines = fs.readFileSync(found.filePath, 'utf8').split('\n');
    for (let i = lines.length - 1; i >= 0 && i >= lines.length - 80; i -= 1) {
      if (!lines[i]) continue;
      let row;
      try { row = JSON.parse(lines[i]); } catch { continue; }
      if (row?.isMeta) continue;
      const role = row?.message?.role || row?.type || '';
      if (role !== 'user') continue;
      if (claudeRowText(row).includes(needle)) return true;
    }
    return false;
  } catch {
    return false;
  }
}

async function waitClaudeVisibleUserText(sessionId, text, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (claudeSessionHasVisibleUserText(sessionId, text)) return true;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return claudeSessionHasVisibleUserText(sessionId, text);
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
      await refreshIdeApprovals();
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
        qrSvg = await QRCode.toString(link, { type: 'svg', margin: 1, width: 168, color: { dark: '#111111', light: '#ffffff' } });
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
        version: tetherVersion(),
      });
    }

    if (req.method === 'GET' && url.pathname === '/api/sessions') {
      await refreshIdeApprovals();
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

    if (req.method === 'GET' && url.pathname === '/api/models') {
      const tool = url.searchParams.get('tool') === 'claude' ? 'claude' : 'cursor';
      const sessionId = url.searchParams.get('sessionId') || '';
      return json(res, 200, await listIdeModels({ tool, sessionId }));
    }

    if (req.method === 'GET' && url.pathname === '/api/commands') {
      const tool = url.searchParams.get('tool') === 'claude' ? 'claude' : 'cursor';
      const workspace = url.searchParams.get('workspace') || '';
      return json(res, 200, await listAgentCommands({ tool, workspace }));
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
        return json(res, 400, { error: '请输入第一条消息。空白会话不会写入 Cursor 列表，IDE 里也对不上。' });
      }
      const startedAt = Date.now();
      const created = await createIdeSession({
        text,
        submit: true,
        mode: config.mode,
        model: config.model,
        workspace,
      });
      if (!created.ok) {
        return json(res, 200, {
          ok: false,
          reason: created.reason || '无法在 Cursor IDE 新建会话',
          workspace,
          config,
          openCount: created.openCount ?? null,
          focusedMatch: created.focusedMatch ?? null,
          visible: created.visible ?? null,
        });
      }
      const composerUuid = String(created.composerId || '').replace(/^cursor:/, '').split(':').pop();
      let sessionId = null;
      let landedCwd = null;
      for (let i = 0; i < 75; i += 1) {
        const chats = await listCursorChatsCreatedAfter(startedAt - 1500);
        const resolved = chats.map((c) => ({
          ...c,
          cwd: c.cwd || findWorkspaceByUuid(c.uuid, { allowDefault: false }),
        }));
        const exact = composerUuid ? resolved.find((c) => c.uuid === composerUuid) : null;
        if (exact?.cwd) {
          landedCwd = exact.cwd;
          if (workspacePathMatches(exact.cwd, workspace)) {
            sessionId = exact.id;
            break;
          }
          break;
        }
        if (!composerUuid) {
          const hit = resolved.find((c) => workspacePathMatches(c.cwd, workspace));
          if (hit) {
            sessionId = hit.id;
            landedCwd = hit.cwd;
            break;
          }
        }
        await new Promise((r) => setTimeout(r, 400));
      }
      if (!sessionId) {
        broadcast({ type: 'sessions_changed' });
        const wrongRepo = landedCwd && !workspacePathMatches(landedCwd, workspace);
        return json(res, 200, {
          ok: false,
          workspace,
          config,
          dispatched: true,
          ide: true,
          sessionId: null,
          reason: wrongRepo
            ? '新建会话落到了其他仓库，没有记为成功'
            : 'Cursor 已执行新建，但目标仓库里还没有这条会话',
        });
      }
      patchMeta(sessionId, { workspace, config });
      broadcast({ type: 'sessions_changed' });
      return json(res, 200, {
        ok: true,
        workspace,
        config,
        dispatched: true,
        ide: true,
        sessionId,
        submitted: Boolean(created.submitted !== false),
        note: '已在 Cursor IDE 新建会话',
      });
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
      await refreshIdeApprovals();
      const data = await getTimeline(id, {
        limit: Number(url.searchParams.get('limit') || 80),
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
        const ws = (await resolveSessionCwd(id).catch(() => null)) || getMeta(id)?.workspace || '';
        const stopped = await stopIdeSession(id, ws);
        if (stopped.ok) {
          broadcast({ type: 'session_state', sessionId: id, state: 'idle' });
          return json(res, 200, { ok: true, stopped: true, via: 'ide' });
        }
        return json(res, 200, { ok: false, reason: stopped.reason || '没能停止 Cursor 当前任务' });
      }
      const interrupted = await sendInterrupt(id);
      if (interrupted.ok) broadcast({ type: 'session_state', sessionId: id, state: 'idle' });
      return json(res, 200, interrupted);
    }

    if (req.method === 'PATCH' && url.pathname.match(/^\/api\/sessions\/[^/]+\/config$/)) {
      const id = parseSessionIdFromPath(url.pathname);
      const body = await readBody(req);
      const config = patchMeta(id, {
        config: {
          ...(getMeta(id).config || {}),
          ...(body.mode ? { mode: body.mode } : {}),
          ...(body.model ? { model: body.model } : {}),
          ...(body.parameters ? { parameters: body.parameters } : {}),
          ...(body.effort ? { effort: body.effort } : {}),
        },
      }).config;
      let applied = null;
      if (body.model || body.parameters || body.effort) {
        const ws = (await resolveSessionCwd(id).catch(() => null)) || getMeta(id)?.workspace || '';
        if (id.startsWith('cursor:')) {
          const parameters = Array.isArray(body.parameters) ? [...body.parameters] : [];
          if (body.effort && !parameters.some((p) => p && p.id === 'effort')) {
            parameters.push({ id: 'effort', value: String(body.effort) });
          }
          applied = await applyIdeModel({
            sessionId: id,
            workspace: ws,
            model: body.model || config.model || '',
            parameters,
            effort: body.effort || config.effort || '',
          }).catch((err) => ({ ok: false, reason: err.message || String(err) }));
          if (applied?.ok && (body.model || parameters.length)) {
            const want = String(body.model || config.model || '');
            let seen = '';
            for (let i = 0; i < 20; i += 1) {
              const catalog = await listIdeModels({ tool: 'cursor', sessionId: id }).catch(() => null);
              seen = String(catalog?.current?.id || '');
              if (!want || seen === want) break;
              await new Promise((resolve) => setTimeout(resolve, 400));
            }
            if (want && seen && seen !== want) {
              applied = { ok: false, reason: `IDE 当前模型仍是 ${seen}，没有切到 ${want}`, current: seen };
            }
          }
        } else {
          const liveClaude = (await listLiveClaudeSessions()).find((s) => s.sessionId === id && s.alive);
          const lines = [];
          if (body.model) lines.push(`/model ${body.model}`);
          if (body.effort) lines.push(`/effort ${body.effort}`);
          const ultra = Array.isArray(body.parameters) ? body.parameters.find((p) => p.id === 'ultracode') : null;
          if (ultra) lines.push(String(ultra.value) === 'true' ? '/ultracode' : '/effort high');
          applied = { ok: true };
          for (const line of lines) {
            if (liveClaude && String(liveClaude.entrypoint || '').includes('vscode')) {
              const ide = await sendClaudeInIde({ sessionId: id, text: line, workspace: liveClaude.cwd || ws || '' });
              if (!ide.ok) applied = ide;
              else if (!(await waitClaudeVisibleUserText(id, line))) {
                applied = { ok: false, reason: '模型命令没有出现在 Claude Code 的用户气泡里' };
              }
            } else if (liveClaude) {
              try { await sendToLiveClaude(id, line); } catch (err) { applied = { ok: false, reason: err.message || String(err) }; }
            } else {
              applied = { ok: false, reason: 'Claude 会话未在线，模型还没切到 IDE' };
            }
          }
        }
      }
      return json(res, 200, { ok: true, config, applied });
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
          const submit = loadPrefs().autoSubmitInjected !== false;
          const ws = (await resolveSessionCwd(id).catch(() => null)) || getMeta(id)?.workspace || '';
          const inj = await injectToCursor(text, { submit, sessionId: id, workspace: ws });
          if (inj.ok) {
            const landed = await waitCursorTextLanded(id, text);
            if (!landed) {
              return json(res, 200, {
                ok: false,
                reason: '消息没有写入目标会话，已停止当作发送成功',
              });
            }
            return json(res, 200, {
              ok: true,
              injected: true,
              submitted: Boolean(inj.submitted),
              note: submit
                ? '已发送到 Cursor IDE 会话'
                : '已写入 Cursor 输入框，请在 IDE 里确认后回车',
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
      const liveClaude = (await listLiveClaudeSessions()).find((s) => s.sessionId === id && s.alive);
      if (liveClaude && String(liveClaude.entrypoint || '').includes('vscode')) {
        const ide = await sendClaudeInIde({
          sessionId: id,
          text,
          workspace: liveClaude.cwd || '',
        });
        if (!ide.ok) {
          return json(res, 200, { ok: false, reason: ide.reason || '没能把消息写进 IDE 里的 Claude Code' });
        }
        const landedVisible = await waitClaudeVisibleUserText(id, text);
        if (!landedVisible) {
          return json(res, 200, { ok: false, reason: '消息没有以用户气泡出现在 IDE 的 Claude Code 里' });
        }
        broadcast({ type: 'sessions_changed' });
        return json(res, 200, { ok: true, sessionId: id, visible: true });
      }
      result = await sendToLiveClaude(id, text);
      if (result?.ok) {
        const landed = await waitClaudeTextLanded(id, text);
        if (!landed) {
          return json(res, 200, { ok: false, reason: '消息没有写入这个 Claude 会话' });
        }
      }
      broadcast({ type: 'sessions_changed' });
      return json(res, 200, result);
    }

    if (req.method === 'GET' && url.pathname === '/api/approvals') {
      await refreshIdeApprovals();
      return json(res, 200, { pending: listPending() });
    }

    if (req.method === 'POST' && /^\/api\/approvals\/[^/]+\/resolve$/.test(url.pathname)) {
      const id = url.pathname.split('/')[3];
      const body = await readBody(req);
      const decision = body.decision;
      if (!['allow', 'deny', 'always'].includes(decision)) {
        return json(res, 400, { error: 'decision must be allow|deny|always' });
      }
      const current = listPending().find((p) => p.id === id);
      if (current?.ide || current?.origin === 'Cursor IDE') {
        const viaIde = await resolveIdeApproval({
          sessionId: current.sessionId,
          decision,
          command: current.command,
        });
        if (!viaIde.ok) {
          const clicked = await clickCursorApproval({ command: current.command, decision });
          if (!clicked.ok) {
            return json(res, 200, { ok: false, reason: viaIde.reason || clicked.reason || 'Cursor 里没有点到确认按钮' });
          }
        }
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
      const qrSvg = await QRCode.toString(link, { type: 'svg', margin: 1, width: 168, color: { dark: '#111111', light: '#ffffff' } });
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
    await refreshIdeApprovals();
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
    for (const id of listQueuedSessionIds()) {
      const s = { id, tool: id.startsWith('cursor:') ? 'cursor' : 'claude' };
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
            const submit = loadPrefs().autoSubmitInjected !== false;
            const ws = (await resolveSessionCwd(s.id).catch(() => null)) || getMeta(s.id)?.workspace || s.cwd || '';
            const inj = await injectToCursor(item.text, { submit, sessionId: s.id, workspace: ws });
            if (!inj?.ok) throw new Error(inj?.reason || 'inject failed');
            const landed = await waitCursorTextLanded(s.id, item.text);
            if (!landed) {
              // 注入回报成功但目标会话没有这段文字。可能写进了别的对话，不能再放回队列重发。
              continue;
            }
          } else {
            await sendToCursorSession(s.id, item.text);
          }
        } else {
          await sendToLiveClaude(s.id, item.text);
        }
        broadcast({ type: 'queue_changed', sessionId: s.id });
        broadcast({ type: 'sessions_changed' });
      } catch {
        requeueFront(s.id, item);
      } finally {
        queueInFlight.delete(s.id);
      }
    }
  } catch { /* */ }
}, 2000);

warmupCursorModels();
listAllSessions().catch(() => {});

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
