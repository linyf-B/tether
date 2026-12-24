import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const FALLBACK = [{ id: 'auto', label: 'Auto', hint: 'cursor-agent' }];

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

function isModelId(token) {
  if (!token || token.length < 2) return false;
  return /^[a-z0-9][a-z0-9._-]*$/i.test(token);
}

function shouldSkipLine(line) {
  const t = line.trim();
  if (!t) return true;
  if (/^tip:/i.test(t)) return true;
  if (/^active code page:/i.test(t)) return true;
  if (/^available models\b/i.test(t)) return true;
  if (!t.includes(' - ')) return true;
  return false;
}

/** @param {string} out */
function parseListModelsOutput(out) {
  const seen = new Set();
  const models = [];
  for (const line of out.split('\n')) {
    if (shouldSkipLine(line)) continue;
    const idx = line.indexOf(' - ');
    const id = line.slice(0, idx).trim();
    const label = line.slice(idx + 3).trim();
    if (!isModelId(id)) continue;
    if (seen.has(id)) continue;
    seen.add(id);
    models.push({ id, label: label || id, hint: 'cursor-agent' });
  }
  return models;
}

/** @type {{ models: object[], at: number } | null} */
let cache = null;
const CACHE_MS = 5 * 60 * 1000;
let refreshing = false;

function cacheFile() {
  return path.join(os.homedir(), '.tether', 'cursor-models.json');
}

function readDiskCache() {
  try {
    const j = JSON.parse(fs.readFileSync(cacheFile(), 'utf8'));
    if (Array.isArray(j?.models) && j.models.length) return { models: j.models, at: Number(j.at) || 0 };
  } catch { /* */ }
  return null;
}

function writeDiskCache(next) {
  try {
    fs.mkdirSync(path.dirname(cacheFile()), { recursive: true });
    fs.writeFileSync(cacheFile(), JSON.stringify(next), 'utf8');
  } catch { /* */ }
}

function fetchModelsNow() {
  const bin = findAgentBin();
  return new Promise((resolve) => {
    const child = spawn(bin, ['--list-models'], {
      windowsHide: true,
      shell: process.platform === 'win32',
    });
    let out = '';
    let settled = false;
    const finish = (models) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(models);
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* */ }
      finish(cache?.models || FALLBACK);
    }, 12000);
    child.stdout?.on('data', (chunk) => { out += chunk; });
    child.stderr?.on('data', (chunk) => { out += chunk; });
    child.on('error', () => finish(cache?.models || FALLBACK));
    child.on('close', (status) => {
      if (status) return finish(cache?.models || FALLBACK);
      const models = parseListModelsOutput(out);
      finish(models.length ? models : FALLBACK);
    });
  });
}

function refreshInBackground() {
  if (refreshing) return;
  refreshing = true;
  fetchModelsNow()
    .then((models) => {
      cache = { models, at: Date.now() };
      writeDiskCache(cache);
    })
    .catch(() => {})
    .finally(() => { refreshing = false; });
}

export function warmupCursorModels() {
  const disk = readDiskCache();
  if (disk) cache = disk;
  setTimeout(() => refreshInBackground(), 2500);
}

export function listCursorModels() {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.models;
  const disk = cache || readDiskCache();
  if (disk?.models?.length) {
    cache = disk;
    if (Date.now() - disk.at >= CACHE_MS) refreshInBackground();
    return disk.models;
  }
  refreshInBackground();
  return cache?.models || FALLBACK;
}