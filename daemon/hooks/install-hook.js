import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { resolveTetherPort, tetherPortForHookEnvFile } from '../scripts/load-hook-env.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const claudeHook = path.join(__dirname, 'permission-bridge.js');
const cursorHook = path.join(__dirname, 'cursor-permission-bridge.js');
const hiddenVbs = path.join(__dirname, 'run-hook-hidden.vbs');
const hiddenPs1 = path.join(__dirname, 'run-hook-hidden.ps1');

const hookEnvFile = path.join(os.homedir(), '.tether', 'hook-env.json');
let hookEnv = {};
try {
  hookEnv = JSON.parse(fs.readFileSync(hookEnvFile, 'utf8'));
} catch { /* */ }
function isWeakToken(t) {
  const s = String(t || '').trim();
  return !s || s === 'mvp-local' || s.length < 32;
}
let token = process.env.TETHER_TOKEN || process.env.PHONE_BRIDGE_TOKEN || hookEnv.TETHER_TOKEN || '';
if (isWeakToken(token)) token = crypto.randomBytes(24).toString('hex');
const port = tetherPortForHookEnvFile(process.env.TETHER_PORT || resolveTetherPort(hookEnv));
fs.mkdirSync(path.dirname(hookEnvFile), { recursive: true });
fs.writeFileSync(hookEnvFile, JSON.stringify({
  TETHER_TOKEN: token,
  TETHER_PORT: port,
  TETHER_CURSOR_APPROVE_MODE: hookEnv.TETHER_CURSOR_APPROVE_MODE || process.env.TETHER_CURSOR_APPROVE_MODE || 'all',
}, null, 2), 'utf8');
const approveMode = process.env.TETHER_CURSOR_APPROVE_MODE || hookEnv.TETHER_CURSOR_APPROVE_MODE || 'all';

/** Windows：PowerShell CreateNoWindow 跑 bridge，避免 node 黑框挂在任务栏 */
function hookCommand(bridgeJs) {
  if (process.platform === 'win32' && fs.existsSync(hiddenPs1)) {
    return `powershell -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "${hiddenPs1}" "${bridgeJs}"`;
  }
  if (process.platform === 'win32' && fs.existsSync(hiddenVbs)) {
    return `wscript //nologo "${hiddenVbs}" "${bridgeJs}"`;
  }
  return `node "${bridgeJs}"`;
}

function isTetherHook(entry) {
  const s = JSON.stringify(entry);
  return s.includes('permission-bridge.js')
    || s.includes('cursor-permission-bridge.js')
    || s.includes('run-hook-hidden.vbs')
    || s.includes('run-hook-hidden.ps1');
}

function installClaude() {
  const settingsPath = path.join(os.homedir(), '.claude', 'settings.json');
  const entry = {
    matcher: '*',
    hooks: [
      {
        type: 'command',
        command: hookCommand(claudeHook),
        timeout: 3600,
        env: {
          TETHER_TOKEN: token,
          TETHER_PORT: String(port),
        },
      },
    ],
  };

  let settings = {};
  if (fs.existsSync(settingsPath)) {
    settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
  }
  settings.hooks = settings.hooks || {};
  const list = Array.isArray(settings.hooks.PermissionRequest)
    ? settings.hooks.PermissionRequest
    : [];
  const filtered = list.filter((h) => !isTetherHook(h));
  filtered.push(entry);
  settings.hooks.PermissionRequest = filtered;
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
  fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2), 'utf8');
  console.log('Claude PermissionRequest →', settingsPath);
  console.log('  command:', entry.hooks[0].command);
}

function installCursor() {
  const hooksPath = path.join(os.homedir(), '.cursor', 'hooks.json');
  const cmd = hookCommand(cursorHook);
  const envFile = path.join(os.homedir(), '.tether', 'hook-env.json');
  fs.mkdirSync(path.dirname(envFile), { recursive: true });
  fs.writeFileSync(envFile, JSON.stringify({
    TETHER_TOKEN: token,
    TETHER_PORT: String(port),
    TETHER_CURSOR_APPROVE_MODE: approveMode,
  }, null, 2), 'utf8');

  let cfg = { version: 1, hooks: {} };
  if (fs.existsSync(hooksPath)) {
    try {
      cfg = JSON.parse(fs.readFileSync(hooksPath, 'utf8'));
    } catch { /* */ }
  }
  cfg.version = cfg.version || 1;
  cfg.hooks = cfg.hooks || {};

  const filterTether = (arr) => (Array.isArray(arr) ? arr : []).filter((h) => !isTetherHook(h));
  const entry = { command: cmd };
  cfg.hooks.beforeShellExecution = [...filterTether(cfg.hooks.beforeShellExecution), entry];
  cfg.hooks.beforeMCPExecution = [...filterTether(cfg.hooks.beforeMCPExecution), entry];

  fs.mkdirSync(path.dirname(hooksPath), { recursive: true });
  fs.writeFileSync(hooksPath, JSON.stringify(cfg, null, 2), 'utf8');
  console.log('Cursor beforeShell/MCP →', hooksPath);
  console.log('  command:', cmd);
  console.log('Cursor approve mode:', approveMode, '(risk|all|off)');
  console.log('Hook env file:', envFile);
}

/** 自愈：把 hooks 配置里指向不存在文件的条目清掉（旧安装路径迁移后残留） */
function pruneStaleHooks() {
  const exists = (cmd) => {
    const m = String(cmd || '').match(/"([^"]+\.(?:js|ps1|vbs))"/g) || [];
    const paths = m.map((s) => s.replace(/"/g, ''));
    if (!paths.length) return true;
    return paths.some((p) => fs.existsSync(p));
  };
  const clean = (list) => (Array.isArray(list) ? list.filter((h) => exists(h.command)) : []);

  // Claude
  const settingsPath = path.join(os.homedir(), '.claude', 'settings.json');
  if (fs.existsSync(settingsPath)) {
    try {
      const s = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
      if (s.hooks) {
        let changed = false;
        for (const k of Object.keys(s.hooks)) {
          const before = s.hooks[k];
          const after = clean(before);
          if (after.length !== before.length) { s.hooks[k] = after; changed = true; }
        }
        if (changed) {
          fs.writeFileSync(settingsPath, JSON.stringify(s, null, 2), 'utf8');
          console.log('已清理 Claude settings 里失效的 hook 条目');
        }
      }
    } catch { /* */ }
  }

  // Cursor
  const hooksPath = path.join(os.homedir(), '.cursor', 'hooks.json');
  if (fs.existsSync(hooksPath)) {
    try {
      const c = JSON.parse(fs.readFileSync(hooksPath, 'utf8'));
      if (c.hooks) {
        let changed = false;
        for (const k of Object.keys(c.hooks)) {
          const before = c.hooks[k];
          const after = clean(before);
          if (after.length !== before.length) { c.hooks[k] = after; changed = true; }
        }
        if (changed) {
          fs.writeFileSync(hooksPath, JSON.stringify(c, null, 2), 'utf8');
          console.log('已清理 Cursor hooks.json 里失效的 hook 条目');
        }
      }
    } catch { /* */ }
  }
}

pruneStaleHooks();
installClaude();
installCursor();
console.log('Token/port:', token, port);
console.log('Done. Cursor 请 Reload Window；之后不应再闪黑框。');
console.log('提示：Claude 已装 PermissionRequest hook；Cursor 需重载窗口才生效。');
