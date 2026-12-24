import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

const CLAUDE_COMMANDS = [
  { cmd: '/help', title: '帮助', hint: 'Claude Code 原生命令' },
  { cmd: '/clear', title: '清空上下文', hint: 'Claude Code 原生命令' },
  { cmd: '/compact', title: '压缩上下文', hint: 'Claude Code 原生命令' },
  { cmd: '/model', title: '切换模型', hint: 'Claude Code 原生命令' },
  { cmd: '/cost', title: '查看用量', hint: 'Claude Code 原生命令' },
  { cmd: '/status', title: '会话状态', hint: 'Claude Code 原生命令' },
  { cmd: '/resume', title: '恢复会话', hint: 'Claude Code 原生命令' },
  { cmd: '/permissions', title: '权限', hint: 'Claude Code 原生命令' },
  { cmd: '/mcp', title: 'MCP', hint: 'Claude Code 原生命令' },
  { cmd: '/memory', title: '记忆', hint: 'Claude Code 原生命令' },
  { cmd: '/doctor', title: '诊断', hint: 'Claude Code 原生命令' },
];

const CURSOR_COMMANDS = [
  { cmd: '/plan', title: 'Plan 模式', hint: '对应 Cursor Plan；也可在模式里切换' },
];

function skillNameFromDir(dir) {
  return path.basename(dir);
}

async function readSkillMeta(skillDir) {
  const skillFile = path.join(skillDir, 'SKILL.md');
  try {
    const raw = await fsp.readFile(skillFile, 'utf8');
    const name = skillNameFromDir(skillDir);
    const desc = (raw.match(/^description:\s*(.+)$/m) || [])[1]
      || (raw.match(/^#\s+(.+)$/m) || [])[1]
      || name;
    return {
      cmd: `/${name}`,
      title: name,
      hint: String(desc).replace(/^["']|["']$/g, '').slice(0, 80),
      kind: 'skill',
      path: skillFile,
    };
  } catch {
    return null;
  }
}

async function listSkillsIn(root) {
  const out = [];
  let dirs = [];
  try {
    dirs = await fsp.readdir(root, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const d of dirs) {
    const full = path.join(root, d.name);
    let isDir = d.isDirectory();
    if (!isDir) {
      try { isDir = (await fsp.stat(full)).isDirectory(); } catch { isDir = false; }
    }
    if (!isDir) continue;
    const meta = await readSkillMeta(full);
    if (meta) out.push(meta);
  }
  return out;
}

async function listMarkdownCommands(root, kind) {
  const out = [];
  let files = [];
  try {
    files = await fsp.readdir(root, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const f of files) {
    if (!f.isFile() || !f.name.endsWith('.md')) continue;
    const id = f.name.replace(/\.md$/i, '');
    out.push({
      cmd: `/${id}`,
      title: id,
      hint: kind === 'cursor' ? 'Cursor 项目命令' : 'Claude 项目命令',
      kind: 'command',
      path: path.join(root, f.name),
    });
  }
  return out;
}

function uniqByCmd(items) {
  const seen = new Set();
  const out = [];
  for (const it of items) {
    const key = String(it.cmd || '').toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(it);
  }
  return out;
}

export async function listAgentCommands({ tool = 'cursor', workspace = '' } = {}) {
  const home = os.homedir();
  const ws = workspace && fs.existsSync(workspace) ? workspace : '';
  const skills = [];
  const commands = [];

  if (tool === 'claude') {
    skills.push(...await listSkillsIn(path.join(home, '.claude', 'skills')));
    commands.push(...await listMarkdownCommands(path.join(home, '.claude', 'commands'), 'claude'));
    if (ws) {
      skills.push(...await listSkillsIn(path.join(ws, '.claude', 'skills')));
      commands.push(...await listMarkdownCommands(path.join(ws, '.claude', 'commands'), 'claude'));
    }
    return {
      tool: 'claude',
      native: CLAUDE_COMMANDS.map((c) => ({ ...c, kind: 'native' })),
      skills: uniqByCmd(skills),
      commands: uniqByCmd(commands),
    };
  }

  skills.push(...await listSkillsIn(path.join(home, '.cursor', 'skills')));
  commands.push(...await listMarkdownCommands(path.join(home, '.cursor', 'commands'), 'cursor'));
  if (ws) {
    skills.push(...await listSkillsIn(path.join(ws, '.cursor', 'skills')));
    skills.push(...await listSkillsIn(path.join(ws, '.claude', 'skills')));
    commands.push(...await listMarkdownCommands(path.join(ws, '.cursor', 'commands'), 'cursor'));
  }
  return {
    tool: 'cursor',
    native: CURSOR_COMMANDS.map((c) => ({ ...c, kind: 'native' })),
    skills: uniqByCmd(skills),
    commands: uniqByCmd(commands),
  };
}
