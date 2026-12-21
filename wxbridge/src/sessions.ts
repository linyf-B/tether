/**
 * 扫描本机 Cursor / Claude 会话，供企微切换续聊。
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

export type SessionItem = {
  id: string;
  tool: 'cursor' | 'claude';
  title: string;
  chatId?: string;
  projectKey?: string;
  workspace?: string | null;
  lastActivityMs: number;
  rel: string;
  preview?: string;
  canResume: boolean;
};

function relTime(ms: number): string {
  const sec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}分钟`;
  const hr = Math.floor(min / 60);
  if (hr < 48) return `${hr}小时`;
  return `${Math.floor(hr / 24)}天前`;
}

function extractText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((c) => {
    if (typeof c === 'string') return c;
    if (c && typeof c === 'object' && (c as { type?: string }).type === 'text') {
      return String((c as { text?: string }).text || '');
    }
    return '';
  }).join('');
}

function stripTags(text: string): string {
  return String(text || '')
    .replace(/<\/?user_query>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function cursorProjectsRoot(): string {
  return path.join(os.homedir(), '.cursor', 'projects');
}

function claudeProjectsRoot(): string {
  return path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'projects');
}

function resolveWorkspace(projectKey: string, defaultWs?: string): string | null {
  if (defaultWs && fs.existsSync(defaultWs)) return defaultWs;
  if (process.env.TETHER_DEFAULT_WORKSPACE && fs.existsSync(process.env.TETHER_DEFAULT_WORKSPACE)) {
    return process.env.TETHER_DEFAULT_WORKSPACE;
  }
  const root = path.join(cursorProjectsRoot(), projectKey);
  const termDir = path.join(root, 'terminals');
  try {
    for (const f of fs.readdirSync(termDir)) {
      if (!f.endsWith('.txt')) continue;
      const head = fs.readFileSync(path.join(termDir, f), 'utf8').slice(0, 2000);
      const m = head.match(/^cwd:\s*(.+)$/m);
      if (!m) continue;
      const cwd = m[1].trim().replace(/^"|"$/g, '');
      if (cwd && fs.existsSync(cwd)) return cwd;
    }
  } catch { /* */ }
  return null;
}

function readTailLines(filePath: string, maxBytes = 800_000): string[] {
  const st = fs.statSync(filePath);
  const start = Math.max(0, st.size - maxBytes);
  const fd = fs.openSync(filePath, 'r');
  const buf = Buffer.alloc(st.size - start);
  fs.readSync(fd, buf, 0, buf.length, start);
  fs.closeSync(fd);
  const lines = buf.toString('utf8').split('\n');
  if (start > 0) lines.shift();
  return lines;
}

function scanCursorFile(filePath: string, projectKey: string, defaultWs?: string): SessionItem | null {
  const chatId = path.basename(filePath, '.jsonl');
  if (chatId.includes('subagent')) return null;
  let title = '';
  let lastUser = '';
  let lastAsst = '';
  let lastMs = fs.statSync(filePath).mtimeMs;
  for (const line of readTailLines(filePath)) {
    if (!line.trim()) continue;
    let o: any;
    try { o = JSON.parse(line); } catch { continue; }
    const role = o.role || o.type;
    const text = stripTags(extractText(o.message?.content ?? o.content));
    if (o.timestamp) {
      const t = Date.parse(o.timestamp);
      if (!Number.isNaN(t)) lastMs = t;
    }
    if ((role === 'user' || o.type === 'user') && text) {
      lastUser = text.slice(0, 120);
      if (!title) title = text.slice(0, 40);
    }
    if ((role === 'assistant' || o.type === 'assistant') && text) {
      lastAsst = text.slice(0, 120);
    }
  }
  const workspace = resolveWorkspace(projectKey, defaultWs);
  return {
    id: `cursor:${projectKey}:${chatId}`,
    tool: 'cursor',
    title: title || chatId.slice(0, 8),
    chatId,
    projectKey,
    workspace,
    lastActivityMs: lastMs,
    rel: relTime(lastMs),
    preview: lastAsst || lastUser,
    canResume: Boolean(workspace && chatId),
  };
}

function scanClaudeFile(filePath: string): SessionItem | null {
  const sessionId = path.basename(filePath, '.jsonl');
  let title = '';
  let lastUser = '';
  let lastAsst = '';
  let lastMs = fs.statSync(filePath).mtimeMs;
  for (const line of readTailLines(filePath, 1_500_000)) {
    if (!line.trim()) continue;
    let o: any;
    try { o = JSON.parse(line); } catch { continue; }
    if (o.type === 'ai-title' && o.aiTitle) title = o.aiTitle;
    if (o.timestamp) {
      const t = Date.parse(o.timestamp);
      if (!Number.isNaN(t)) lastMs = t;
    }
    if (o.type === 'user' && !o.isMeta) {
      const t = extractText(o.message?.content);
      if (t && !t.startsWith('<')) lastUser = t.slice(0, 120);
    }
    if (o.type === 'assistant') {
      const t = extractText(o.message?.content);
      if (t && !t.trim().startsWith('[{')) lastAsst = t.slice(0, 120);
    }
  }
  return {
    id: sessionId,
    tool: 'claude',
    title: title || lastUser.slice(0, 40) || sessionId.slice(0, 8),
    lastActivityMs: lastMs,
    rel: relTime(lastMs),
    preview: lastAsst || lastUser,
    canResume: false,
  };
}

export function listLocalSessions(opts: { defaultWorkspace?: string; limit?: number } = {}): SessionItem[] {
  const limit = opts.limit ?? 25;
  const out: SessionItem[] = [];

  try {
    const root = cursorProjectsRoot();
    for (const projectKey of fs.readdirSync(root)) {
      const transcripts = path.join(root, projectKey, 'agent-transcripts');
      let dirs: string[] = [];
      try { dirs = fs.readdirSync(transcripts); } catch { continue; }
      for (const d of dirs) {
        const dir = path.join(transcripts, d);
        let st: fs.Stats;
        try { st = fs.statSync(dir); } catch { continue; }
        if (!st.isDirectory()) continue;
        for (const f of fs.readdirSync(dir)) {
          if (!f.endsWith('.jsonl') || f.includes('subagent')) continue;
          try {
            const item = scanCursorFile(path.join(dir, f), projectKey, opts.defaultWorkspace);
            if (item) out.push(item);
          } catch { /* */ }
        }
      }
    }
  } catch { /* */ }

  try {
    const root = claudeProjectsRoot();
    for (const dirName of fs.readdirSync(root)) {
      const dirPath = path.join(root, dirName);
      let st: fs.Stats;
      try { st = fs.statSync(dirPath); } catch { continue; }
      if (!st.isDirectory()) continue;
      for (const f of fs.readdirSync(dirPath)) {
        if (!f.endsWith('.jsonl')) continue;
        try {
          const item = scanClaudeFile(path.join(dirPath, f));
          if (item) out.push(item);
        } catch { /* */ }
      }
    }
  } catch { /* */ }

  out.sort((a, b) => b.lastActivityMs - a.lastActivityMs);
  // 优先最近 14 天
  const recent = out.filter((s) => Date.now() - s.lastActivityMs < 14 * 24 * 3600 * 1000);
  return (recent.length ? recent : out).slice(0, limit);
}

export function formatSessionListText(items: SessionItem[], boundId?: string | null): string {
  const lines = ['[会话列表] 回数字切入 Cursor 会话，例如：2'];
  if (!items.length) {
    lines.push('（暂无会话）');
    return lines.join('\n');
  }
  items.forEach((s, i) => {
    const mark = s.id === boundId ? '▶' : (s.canResume ? '●' : '○');
    const tag = s.tool === 'cursor' ? 'Cursor' : 'Claude';
    const resume = s.canResume ? '' : ' · 暂不可续';
    lines.push(`${i + 1}. ${mark} ${tag} · ${s.title.slice(0, 36)} · ${s.rel}${resume}`);
  });
  lines.push('');
  lines.push('命令：/列表  /当前  /切 n  /解绑');
  return lines.join('\n');
}
