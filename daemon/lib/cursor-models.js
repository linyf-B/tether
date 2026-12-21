import { spawnSync } from 'node:child_process';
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

export function listCursorModels() {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.models;
  const bin = findAgentBin();
  const r = spawnSync(bin, ['--list-models'], {
    timeout: 12000,
    windowsHide: true,
    shell: process.platform === 'win32',
    encoding: 'utf8',
  });
  if (r.error || (r.status != null && r.status !== 0)) {
    cache = { models: FALLBACK, at: Date.now() };
    return FALLBACK;
  }
  const out = `${r.stdout || ''}\n${r.stderr || ''}`;
  const models = parseListModelsOutput(out);
  const result = models.length ? models : FALLBACK;
  cache = { models: result, at: Date.now() };
  return result;
}