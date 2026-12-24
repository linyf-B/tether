/**
 * 读取 Claude Code / Cursor IDE 当前真正展示的模型目录。
 * Cursor 目录来自本机 state.vscdb 的 availableDefaultModels2，
 * 当前选择来自对应 composer 的 modelConfig。
 * Claude 目录对齐 IDE 选择器：Default、内置别名、自定义模型、Effort。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { claudeHome } from './paths.js';

let sqliteMod = null;
let sqliteTried = false;

async function loadSqlite() {
  if (sqliteTried) return sqliteMod;
  sqliteTried = true;
  try {
    sqliteMod = await import('node:sqlite');
  } catch {
    sqliteMod = null;
  }
  return sqliteMod;
}

function cursorDbPath() {
  if (process.env.TETHER_CURSOR_DB) return process.env.TETHER_CURSOR_DB;
  return path.join(os.homedir(), 'AppData', 'Roaming', 'Cursor', 'User', 'globalStorage', 'state.vscdb');
}

function valueText(value) {
  if (value == null) return '';
  if (Buffer.isBuffer(value)) return value.toString('utf8');
  if (value instanceof Uint8Array) return Buffer.from(value).toString('utf8');
  return String(value);
}

function stripHtml(text) {
  return String(text || '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
}

async function openCursorDb() {
  const mod = await loadSqlite();
  if (!mod?.DatabaseSync) return null;
  const dbPath = cursorDbPath();
  if (!fs.existsSync(dbPath)) return null;
  try {
    return new mod.DatabaseSync(dbPath, { readOnly: true });
  } catch {
    return null;
  }
}

function readItem(conn, key) {
  const row = conn.prepare('SELECT value FROM ItemTable WHERE key = ?').get(key);
  if (!row) return null;
  const text = valueText(row.value).trim();
  if (!text) return null;
  try { return JSON.parse(text); } catch { return text; }
}

function paramOptions(def) {
  const kind = def?.parameterType || {};
  const values = kind.enumParameter?.values || kind.booleanParameter?.values || [];
  return values.map((v) => ({
    value: String(v.value),
    label: stripHtml(v.displayName || v.value),
  }));
}

function currentParamLabel(model, parameters) {
  const params = Array.isArray(parameters) ? parameters : [];
  const bits = [];
  for (const def of model?.parameterDefinitions || []) {
    const hit = params.find((p) => p.id === def.id);
    if (!hit) continue;
    if (def.id === 'fast') {
      if (String(hit.value) === 'true') bits.push('Fast');
      continue;
    }
    const opt = paramOptions(def).find((v) => v.value === String(hit.value));
    if (opt?.label) bits.push(opt.label);
  }
  return bits.join(' ');
}

export async function readCursorComposerModel(uuid) {
  if (!uuid) return null;
  const conn = await openCursorDb();
  if (!conn) return null;
  try {
    const row = conn.prepare('SELECT value FROM cursorDiskKV WHERE key = ?').get(`composerData:${uuid}`);
    if (!row) return null;
    const meta = JSON.parse(valueText(row.value));
    return meta?.modelConfig || null;
  } catch {
    return null;
  } finally {
    try { conn.close(); } catch { /* */ }
  }
}

export async function listCursorIdeModels({ sessionId = '' } = {}) {
  const conn = await openCursorDb();
  if (!conn) return { tool: 'cursor', models: [], current: null, parameters: [] };
  try {
    const store = readItem(conn, 'src.vs.platform.reactivestorage.browser.reactiveStorageServiceImpl.persistentStorage.applicationUser') || {};
    const catalog = Array.isArray(store.availableDefaultModels2) ? store.availableDefaultModels2 : [];
    const uuid = String(sessionId || '').replace(/^cursor:/, '').split(':').pop();
    let modelConfig = null;
    if (/^[0-9a-f-]{36}$/i.test(uuid)) {
      const row = conn.prepare('SELECT value FROM cursorDiskKV WHERE key = ?').get(`composerData:${uuid}`);
      if (row) {
        try { modelConfig = JSON.parse(valueText(row.value))?.modelConfig || null; } catch { modelConfig = null; }
      }
    }
    if (!modelConfig) {
      modelConfig = readItem(conn, 'cursor/applicationOpenModelAppliedConfig');
    }
    const selected = modelConfig?.selectedModels?.[0] || null;
    const currentId = selected?.modelId || modelConfig?.modelName || 'default';
    const currentParams = selected?.parameters || [];
    const models = catalog.map((m) => {
      const id = m.name;
      const base = m.clientDisplayName || m.inputboxShortModelName || id;
      const suffix = id === currentId ? currentParamLabel(m, currentParams) : '';
      return {
        id,
        label: suffix ? `${base} ${suffix}` : base,
        group: m.defaultOn ? 'Cursor Models' : 'Other Models',
        current: id === currentId || (currentId === 'default' && id === 'default'),
        parameters: (m.parameterDefinitions || []).map((def) => ({
          id: def.id,
          name: def.name || def.id,
          options: paramOptions(def),
        })),
      };
    });
    const currentModel = catalog.find((m) => m.name === currentId) || catalog.find((m) => m.name === 'default');
    return {
      tool: 'cursor',
      models,
      current: {
        id: currentId,
        label: currentModel
          ? `${currentModel.clientDisplayName || currentId}${currentParamLabel(currentModel, currentParams) ? ` ${currentParamLabel(currentModel, currentParams)}` : ''}`
          : currentId,
        parameters: currentParams,
      },
      parameters: (currentModel?.parameterDefinitions || []).map((def) => ({
        id: def.id,
        name: def.name || def.id,
        value: String(currentParams.find((p) => p.id === def.id)?.value || ''),
        options: paramOptions(def),
      })),
    };
  } finally {
    try { conn.close(); } catch { /* */ }
  }
}

function readClaudeSettings() {
  try {
    return JSON.parse(fs.readFileSync(path.join(claudeHome(), 'settings.json'), 'utf8'));
  } catch {
    return {};
  }
}

function claudeSessionModel(sessionId) {
  if (!sessionId) return '';
  const root = path.join(claudeHome(), 'projects');
  let dirs = [];
  try { dirs = fs.readdirSync(root); } catch { return ''; }
  for (const dir of dirs) {
    const file = path.join(root, dir, `${sessionId}.jsonl`);
    if (!fs.existsSync(file)) continue;
    try {
      const st = fs.statSync(file);
      const start = Math.max(0, st.size - 200_000);
      const fd = fs.openSync(file, 'r');
      const buf = Buffer.alloc(st.size - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      fs.closeSync(fd);
      const lines = buf.toString('utf8').split('\n');
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        if (!lines[i].includes('"model"')) continue;
        try {
          const row = JSON.parse(lines[i]);
          const model = row?.message?.model || row?.model;
          if (model && model !== '<synthetic>' && model !== 'synthetic') return String(model);
        } catch { /* */ }
      }
    } catch { /* */ }
  }
  return '';
}

export function listClaudeIdeModels({ sessionId = '' } = {}) {
  const settings = readClaudeSettings();
  const env = settings.env || {};
  const opus = env.ANTHROPIC_DEFAULT_OPUS_MODEL || 'claude-opus-5-5';
  const sonnet = env.ANTHROPIC_DEFAULT_SONNET_MODEL || 'claude-sonnet-5-5';
  const haiku = env.ANTHROPIC_DEFAULT_HAIKU_MODEL || '';
  const fable = env.ANTHROPIC_DEFAULT_FABLE_MODEL || 'claude-fable-5-2';
  const detected = claudeSessionModel(sessionId) || settings.model || 'default';
  const current = detected === '<synthetic>' || detected === 'synthetic' ? (settings.model || 'default') : detected;
  const effort = settings.modelSettings?.[current]?.effortLevel
    || settings.modelSettings?.[settings.model]?.effortLevel
    || '';
  const opusLabel = opus.includes('5-6') ? 'Opus 5.6' : (opus.includes('5-5') ? 'Opus 5.5' : opus);
  const models = [
    {
      id: 'default',
      label: 'Default（推荐）',
      description: `使用默认模型（当前 ${opusLabel}）`,
      group: 'Claude',
    },
    { id: opus, label: opusLabel, description: `Custom Opus model (${opus})`, group: 'Claude' },
    { id: fable, label: 'Fable', description: 'Fable 5.2 · 用于最难的任务', group: 'Claude' },
    { id: sonnet, label: sonnet.includes('5-6') ? 'Sonnet 5.6' : 'Sonnet 5.5', description: `Custom Sonnet model (${sonnet})`, group: 'Claude' },
  ];
  const custom = [];
  if (haiku) {
    custom.push({
      id: haiku,
      label: haiku,
      description: env.ANTHROPIC_DEFAULT_HAIKU_MODEL_DESCRIPTION || 'Custom Haiku model',
      group: 'Custom',
    });
  }
  for (const opt of settings.modelPicker?.options || []) {
    if (!opt?.model || models.some((m) => m.id === opt.model) || custom.some((m) => m.id === opt.model)) continue;
    custom.push({
      id: opt.model,
      label: opt.label || opt.model,
      description: opt.description || opt.model,
      group: 'Custom',
    });
  }
  const all = [...models, ...custom].map((m) => ({ ...m, current: m.id === current || (current === 'default' && m.id === 'default') }));
  if (current && !all.some((m) => m.current)) {
    all.push({ id: current, label: current, description: current, group: 'Custom', current: true });
  }
  const effortOptions = [
    { value: 'low', label: 'Low' },
    { value: 'medium', label: 'Medium' },
    { value: 'high', label: 'High' },
    { value: 'xhigh', label: 'Extra high' },
    { value: 'max', label: 'Max' },
  ];
  return {
    tool: 'claude',
    models: all,
    current: {
      id: current,
      label: all.find((m) => m.current)?.label || current,
      effort,
    },
    parameters: [
      {
        id: 'effort',
        name: 'Effort',
        value: effort,
        options: effortOptions,
      },
      {
        id: 'ultracode',
        name: 'Ultracode',
        value: settings.modelSettings?.[current]?.ultracode ? 'true' : 'false',
        options: [
          { value: 'false', label: '关闭' },
          { value: 'true', label: 'Ultracode' },
        ],
      },
    ],
  };
}

export async function listIdeModels({ tool, sessionId } = {}) {
  if (tool === 'claude') return listClaudeIdeModels({ sessionId });
  return listCursorIdeModels({ sessionId });
}
