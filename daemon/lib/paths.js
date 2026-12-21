import path from 'node:path';
import os from 'node:os';

export function claudeHome() {
  return process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
}

export function tetherDataDir() {
  return process.env.TETHER_DATA
    || path.join(os.homedir(), '.tether');
}

export function cursorProjectsRoot() {
  return path.join(os.homedir(), '.cursor', 'projects');
}

export function cursorChatsRoot() {
  return path.join(process.env.CURSOR_HOME || path.join(os.homedir(), '.cursor'), 'chats');
}

export function acpSessionsRoot() {
  return path.join(os.homedir(), '.cursor', 'acp-sessions');
}
