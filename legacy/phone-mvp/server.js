import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { listProjects, listMessages, watchClaude, claudePaths } from './lib/sessions.js';
import { sendToLiveSession } from './lib/pipe-send.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(__dirname, 'public');
const HOST = process.env.PHONE_BRIDGE_HOST || '0.0.0.0';
const PORT = Number(process.env.PHONE_BRIDGE_PORT || 8787);
const TOKEN = process.env.PHONE_BRIDGE_TOKEN || crypto.randomBytes(12).toString('hex');

function json(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(data);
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

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webmanifest': 'application/manifest+json',
};

async function serveStatic(req, res, urlPath) {
  let rel = urlPath === '/' ? '/index.html' : urlPath;
  rel = path.normalize(rel).replace(/^(\.\.[/\\])+/, '');
  const file = path.join(PUBLIC, rel);
  if (!file.startsWith(PUBLIC)) {
    res.writeHead(403).end('forbidden');
    return;
  }
  try {
    const data = await fsp.readFile(file);
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    res.end(data);
  } catch {
    res.writeHead(404).end('not found');
  }
}

async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw) return {};
  return JSON.parse(raw);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);

  try {
    if (url.pathname.startsWith('/api/')) {
      if (!requireAuth(req, url, res)) return;

      if (req.method === 'GET' && url.pathname === '/api/bootstrap') {
        const data = await listProjects();
        return json(res, 200, { ...data, tokenHint: true });
      }

      if (req.method === 'GET' && url.pathname.startsWith('/api/sessions/') && url.pathname.endsWith('/messages')) {
        const id = url.pathname.split('/')[3];
        const limit = Number(url.searchParams.get('limit') || 80);
        const data = await listMessages(id, { limit });
        return json(res, 200, data);
      }

      if (req.method === 'POST' && url.pathname.startsWith('/api/sessions/') && url.pathname.endsWith('/send')) {
        const id = url.pathname.split('/')[3];
        const body = await readBody(req);
        const text = (body.text || '').trim();
        if (!text) return json(res, 400, { error: 'text required' });
        const result = await sendToLiveSession(id, text);
        return json(res, 200, result);
      }

      return json(res, 404, { error: 'not found' });
    }

    return serveStatic(req, res, url.pathname);
  } catch (err) {
    const status = err.status || 500;
    json(res, status, { error: err.message || String(err) });
  }
});

const wss = new WebSocketServer({ server, path: '/ws' });
const sockets = new Set();

wss.on('connection', (ws, req) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  if (url.searchParams.get('token') !== TOKEN) {
    ws.close(1008, 'unauthorized');
    return;
  }
  sockets.add(ws);
  ws.on('close', () => sockets.delete(ws));
  ws.send(JSON.stringify({ type: 'hello', host: claudePaths().home }));
});

function broadcast(obj) {
  const raw = JSON.stringify(obj);
  for (const ws of sockets) {
    if (ws.readyState === 1) ws.send(raw);
  }
}

const stopWatch = watchClaude(() => broadcast({ type: 'sessions_changed' }));

server.listen(PORT, HOST, () => {
  const { projects, sessions } = claudePaths();
  console.log('');
  console.log('=== Local Agent Phone Bridge MVP ===');
  console.log(`listening: http://${HOST}:${PORT}`);
  console.log(`token:     ${TOKEN}`);
  console.log(`claude:    ${claudePaths().home}`);
  console.log(`projects:  ${projects}`);
  console.log(`sessions:  ${sessions}`);
  console.log('');
  console.log('手机同一 WiFi 打开（把本机 IP 换上）:');
  console.log(`  http://<本机IP>:${PORT}/?token=${TOKEN}`);
  console.log('');
});

function shutdown() {
  stopWatch();
  server.close();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
