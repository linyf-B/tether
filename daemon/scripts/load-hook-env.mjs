import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** 当前 daemon 默认监听端口（旧版默认 8787 不再写入 hook-env） */
export const DEFAULT_TETHER_PORT = '47823';
export const LEGACY_TETHER_PORT = '8787';

export function loadHookEnv() {
  try {
    const data = process.env.TETHER_DATA || path.join(os.homedir(), '.tether');
    const p = path.join(data, 'hook-env.json');
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return {};
  }
}

/** 读取 hook / 脚本用端口：环境变量优先；文件里残留的 8787 视为过期 */
export function resolveTetherPort(fileEnv = {}) {
  if (process.env.TETHER_PORT) return String(process.env.TETHER_PORT);
  const fromFile = String(fileEnv.TETHER_PORT || '').trim();
  if (fromFile && fromFile !== LEGACY_TETHER_PORT) return fromFile;
  return DEFAULT_TETHER_PORT;
}

/**
 * 持久化到 hook-env.json：不得再被文件内旧 TETHER_PORT「锁死」。
 * 调用方应传入 daemon 当前端口（如 process.env.TETHER_PORT || PORT）。
 */
export function tetherPortForHookEnvFile(portOverride) {
  if (portOverride !== undefined && portOverride !== null && String(portOverride).trim() !== '') {
    return String(portOverride);
  }
  if (process.env.TETHER_PORT) return String(process.env.TETHER_PORT);
  return DEFAULT_TETHER_PORT;
}

export function defaultPortToken() {
  const env = loadHookEnv();
  return {
    port: resolveTetherPort(env),
    token: process.env.TETHER_TOKEN || env.TETHER_TOKEN || 'mvp-local',
  };
}