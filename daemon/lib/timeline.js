import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  findSessionFile, resolveAcpTimelineMeta, isCursorIdeInjectSession,
} from './sessions.js';
import { loadDispatched } from './dispatch-registry.js';
import { listLiveClaudeSessions } from './pipe-send.js';
import { listPending } from './approvals.js';
import { parseCursorSessionId, resolveCursorWorkspace } from './cursor-send.js';
import { readAcpMessages } from './cursor-acp-sqlite.js';
import {
  extractCursorUuid,
  findWorkspaceByUuid,
  pickCursorTitle,
  resolveCursorStorage,
  extractUserQuery,
  deriveCursorTranscriptState,
} from './cursor-store.js';

function extractText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((c) => {
    if (typeof c === 'string') return c;
    if (c?.type === 'text') return c.text || '';
    return '';
  }).join('');
}

function stripCursor(text) {
  return extractUserQuery(text);
}

/**
 * 运行中时，把**最近的**一条 thinking 标为 streaming。
 * 注意：不能只看 items 最后一条——最后一条通常是 tool 或 user，
 * thinking 往往在它前面（Claude 每轮都是 thinking → text → tool_use）。
 */
export function markLastThinkingStreaming(items, state, { onlyLastInSlice = false } = {}) {
  if (!items.length) return;
  if (!onlyLastInSlice) {
    for (const it of items) {
      if (it.kind === 'thinking' && it.status === 'streaming') {
        it.status = 'done';
        delete it.open;
      }
    }
  }
  if (state !== 'running') return;
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const it = items[i];
    if (it.kind !== 'thinking') continue;
    it.status = 'streaming';
    it.open = true;
    return;
  }
}

function effectiveToolName(name, input = {}) {
  if (input?.toolName) return String(input.toolName);
  if (input?.namespace && input?.toolName) return String(input.toolName);
  return String(name || '');
}

function toolKind(name, input = {}) {
  const eff = effectiveToolName(name, input);
  const n = eff.toLowerCase();
  if (n.includes('websearch') || n.includes('semanticsearch') || n === 'search') return 'search';
  if (n.includes('bash') || n.includes('shell') || n === 'task') return 'bash';
  if (n.includes('read') || n.includes('grep') || n.includes('glob') || n.includes('readlints')) return 'read';
  if (n.includes('edit') || n.includes('write') || n.includes('apply') || n.includes('strreplace')) return 'edit';
  if (input?.namespace) return 'tool';
  return 'tool';
}

function toolCmd(name, input = {}) {
  const eff = effectiveToolName(name, input);
  if (input.toolName) return String(input.toolName);
  if (input.namespace && !input.toolName) return `${input.namespace}:`;
  if (input.query) return String(input.query).slice(0, 120);
  if (input.command) return String(input.command);
  if (input.cmd) return String(input.cmd);
  if (input.path || input.file_path || input.filePath || input.target_file) {
    return String(input.path || input.file_path || input.filePath || input.target_file);
  }
  if (input.pattern) return String(input.pattern).slice(0, 120);
  if (eff && eff !== name) return eff;
  return eff || String(name || '');
}

function deriveStat(kind, input, resultText, isError) {
  if (isError) return 'error';
  if (kind === 'bash') {
    const m = String(resultText || '').match(/exit(?:\s*code)?\s*[:=]?\s*(\d+)/i);
    if (m) return `exit ${m[1]}`;
    if (/failed|error|✗|✖/i.test(resultText || '')) return 'failed';
    if (resultText) return 'exit 0';
    return '';
  }
  if (kind === 'read') {
    const lines = String(resultText || '').split('\n').length;
    if (resultText) return `${Math.min(lines, 9999)} 行`;
    return '';
  }
  if (kind === 'edit') {
    const plus = (String(resultText || input?.new_string || '').match(/\n/g) || []).length;
    if (input?.old_string != null || input?.new_string != null) {
      const oldL = String(input.old_string || '').split('\n').length;
      const newL = String(input.new_string || '').split('\n').length;
      return `+${Math.max(0, newL)} −${Math.max(0, oldL)}`;
    }
    if (plus) return `~${plus} 行`;
    return 'edited';
  }
  return '';
}

function formatToolBody(kind, input, resultText) {
  if (kind === 'bash') {
    return String(resultText || input?.description || '').slice(0, 6000);
  }
  if (kind === 'edit') {
    const oldS = input?.old_string;
    const newS = input?.new_string;
    if (oldS != null || newS != null) {
      const lines = [];
      String(oldS || '').split('\n').slice(0, 40).forEach((l) => lines.push(`- ${l}`));
      String(newS || '').split('\n').slice(0, 40).forEach((l) => lines.push(`+ ${l}`));
      return lines.join('\n').slice(0, 6000);
    }
  }
  if (kind === 'read') {
    return String(resultText || '').slice(0, 6000);
  }
  if (resultText) return String(resultText).slice(0, 6000);
  try {
    return JSON.stringify(input, null, 2).slice(0, 4000);
  } catch {
    return '';
  }
}

function logIcon(kind, isError) {
  if (isError) return { symbol: '⚠', tone: 'warn' };
  if (kind === 'bash') return { symbol: '⏺', tone: 'accent' };
  if (kind === 'edit') return { symbol: '✎', tone: 'warn' };
  if (kind === 'read') return { symbol: '◉', tone: 'dim' };
  if (kind === 'search') return { symbol: '◎', tone: 'accent' };
  return { symbol: '◇', tone: 'dim' };
}

function planFromToolUse(name, input, id, ts, timeLabel) {
  const n = String(name || '').toLowerCase();
  if (!/todowrite|todo_write|update_plan/.test(n)) return null;
  const todos = input?.todos;
  if (!Array.isArray(todos)) return null;
  return {
    kind: 'plan',
    id: id || `plan-${todos.length}`,
    todos: todos.map((t) => ({
      text: String(t.content || t.text || t),
      status: t.status || 'pending',
    })),
    ts,
    timeLabel,
  };
}

/** 思考时长展示上限；超出视为时间戳异常（跨轮/空闲间隔误算） */
const MAX_THINKING_DURATION_MS = 10 * 60 * 1000;

function acceptThinkingDurationMs(ms) {
  if (ms == null || ms <= 0 || ms > MAX_THINKING_DURATION_MS) return null;
  return ms;
}

function msBetween(startTs, endTs) {
  if (!startTs || !endTs) return null;
  const t0 = Date.parse(startTs);
  const t1 = Date.parse(endTs);
  if (Number.isNaN(t0) || Number.isNaN(t1)) return null;
  return acceptThinkingDurationMs(t1 - t0);
}

function ensureThinkingStart(thinkingStartByMsg, messageId, { lastUserTs, prevAssistantTs, fallbackTs }) {
  if (messageId) {
    if (!thinkingStartByMsg.has(messageId)) {
      const start = lastUserTs || prevAssistantTs || fallbackTs;
      if (start) thinkingStartByMsg.set(messageId, start);
    }
    return thinkingStartByMsg.get(messageId) || null;
  }
  return prevAssistantTs || lastUserTs || fallbackTs || null;
}

function finalizeThinkingDuration(items, thinkingIdxByMsg, thinkingStartByMsg, messageId, endTs) {
  if (!messageId || !endTs) return;
  const idx = thinkingIdxByMsg.get(messageId);
  if (idx == null) return;
  const startTs = thinkingStartByMsg.get(messageId);
  const ms = msBetween(startTs, endTs);
  if (ms != null) {
    items[idx].durationMs = ms;
  } else {
    items[idx].durationMs = acceptThinkingDurationMs(items[idx].durationMs);
  }
}

function upsertThinking(items, thinkingIdxByMsg, messageId, {
  id, text, ts, timeLabel, durationMs,
}) {
  const key = messageId || id;
  const existingIdx = thinkingIdxByMsg.get(key);
  if (existingIdx != null) {
    const prev = items[existingIdx];
    prev.text = prev.text ? `${prev.text}\n\n${text}` : text;
    const capped = acceptThinkingDurationMs(durationMs);
    const prevCapped = acceptThinkingDurationMs(prev.durationMs);
    if (capped != null || prevCapped != null) {
      prev.durationMs = Math.max(prevCapped || 0, capped || 0);
    } else {
      prev.durationMs = null;
    }
    prev.status = 'done';
    return;
  }
  const item = {
    kind: 'thinking',
    id,
    text,
    status: 'done',
    ts,
    timeLabel,
    durationMs: acceptThinkingDurationMs(durationMs),
    messageId: messageId || null,
  };
  items.push(item);
  if (messageId) thinkingIdxByMsg.set(messageId, items.length - 1);
}

const UUID_TITLE_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function resolveClaudeTimelineTitle(sessionId, meta, headMeta, fallbackTitle) {
  const tailTitle = meta.title && meta.title !== sessionId && !UUID_TITLE_RE.test(meta.title)
    ? meta.title
    : null;
  const headAi = headMeta?.aiTitle ? String(headMeta.aiTitle).trim() : null;
  const fb = fallbackTitle && fallbackTitle !== sessionId && !UUID_TITLE_RE.test(fallbackTitle)
    ? String(fallbackTitle).trim()
    : null;
  const firstUser = headMeta?.firstUser
    ? String(headMeta.firstUser).trim().slice(0, 80)
    : null;
  return headAi || tailTitle || fb || firstUser || meta.title || sessionId;
}

export function parseHeadMeta(lines) {
  let aiTitle = null;
  let firstUser = null;
  for (const line of lines) {
    if (!line.trim()) continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    if (o.type === 'ai-title' && o.aiTitle) {
      aiTitle = String(o.aiTitle).trim();
    }
    if (o.type === 'user' && !o.isMeta && !firstUser) {
      const text = stripCursor(extractText(o.message?.content));
      if (text) firstUser = text.slice(0, 120);
    }
  }
  return { aiTitle, firstUser };
}

export function parseLines(lines, { tool, sessionId, headMeta = null, fallbackTitle = null }) {
  const items = [];
  const logs = [];
  const pendingTools = new Map();
  let title = sessionId;
  let titleFull = sessionId;
  let gitBranch = '—';
  let cwd = null;
  let model = tool === 'cursor' ? 'Cursor Agent' : 'Claude Code';
  const thinkingIdxByMsg = new Map();
  const thinkingStartByMsg = new Map();
  let prevAssistantTs = null;
  let lastUserTs = null;

  if (tool === 'claude') {
    for (const line of lines) {
      if (!line.trim()) continue;
      let o;
      try { o = JSON.parse(line); } catch { continue; }
      if (o.type === 'ai-title' && o.aiTitle) title = o.aiTitle;
      if (o.gitBranch) gitBranch = o.gitBranch;
      if (o.cwd) cwd = o.cwd;
      if (o.message?.model) model = o.message.model;

      const ts = o.timestamp || null;
      const timeLabel = ts
        ? new Date(ts).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit' })
        : '';

      if (o.type === 'user' && !o.isMeta) {
        const content = o.message?.content;
        if (Array.isArray(content)) {
          for (const c of content) {
            if (c?.type !== 'tool_result') continue;
            const idx = pendingTools.get(c.tool_use_id);
            if (idx == null) continue;
            const item = items[idx];
            const resultText = typeof c.content === 'string'
              ? c.content
              : extractText(c.content);
            item.isError = Boolean(c.is_error);
            item.body = formatToolBody(item.toolKind, item.input, resultText);
            item.stat = deriveStat(item.toolKind, item.input, resultText, item.isError);
            item.statOk = !item.isError && !/error|failed/i.test(item.stat || '');
            if (item.toolKind === 'bash' && item.body) item.open = true;
          }
          const onlyResults = content.every((c) => c?.type === 'tool_result' || (c?.type === 'text' && !String(c.text || '').trim()));
          if (onlyResults) continue;
        }

        const text = extractText(content);
        if (!text?.trim() || text.startsWith('<')) continue;
        items.push({ kind: 'user', id: o.uuid || `user:${ts || ''}:${text.slice(0, 24)}`, text, ts, timeLabel });
        logs.push({
          ts: timeLabel || '--:--:--',
          tag: 'you',
          msg: text.slice(0, 220),
          tone: 'dim',
        });
        prevAssistantTs = null;
        if (ts) lastUserTs = ts;
      }

      if (o.type === 'assistant') {
        const content = o.message?.content;
        const messageId = o.message?.id || null;
        const blockUuid = o.uuid || messageId;

        if (Array.isArray(content)) {
          for (const c of content) {
            if (c?.type === 'thinking') {
              const tText = c.thinking || c.text || '';
              if (!tText.trim()) continue;
              const startTs = ensureThinkingStart(thinkingStartByMsg, messageId, {
                lastUserTs, prevAssistantTs, fallbackTs: ts,
              });
              const durationMs = ts ? msBetween(startTs, ts) : null;
              upsertThinking(items, thinkingIdxByMsg, messageId, {
                id: blockUuid,
                text: tText,
                ts,
                timeLabel,
                durationMs,
              });
            }
          }
        }

        const thinkingOnly = Array.isArray(content)
          && content.length > 0
          && content.every((c) => c?.type === 'thinking');
        if (thinkingOnly) {
          prevAssistantTs = ts || prevAssistantTs;
          continue;
        }

        const text = extractText(content);
        if (text && !text.trim().startsWith('[{') && !text.includes('"signature"')) {
          finalizeThinkingDuration(items, thinkingIdxByMsg, thinkingStartByMsg, messageId, ts);
          items.push({ kind: 'agent', id: `agent:${blockUuid}`, text, ts, timeLabel });
          logs.push({
            ts: timeLabel || '--:--:--',
            tag: 'claude',
            msg: text.slice(0, 220),
            accent: true,
            tone: 'accent',
          });
        }
        if (Array.isArray(content)) {
          for (const c of content) {
            if (c?.type === 'tool_use') {
              finalizeThinkingDuration(items, thinkingIdxByMsg, thinkingStartByMsg, messageId, ts);
              const plan = planFromToolUse(c.name, c.input || {}, c.id || blockUuid, ts, timeLabel);
              if (plan) {
                items.push(plan);
                continue;
              }
              const kind = toolKind(c.name, c.input || {});
              const cmd = toolCmd(c.name, c.input || {});
              const item = {
                kind: 'tool',
                id: `tool:${c.id || blockUuid}`,
                toolKind: kind,
                name: c.name,
                cmd,
                input: c.input || {},
                toolUseId: c.id,
                stat: '',
                statOk: true,
                body: formatToolBody(kind === 'tool' ? 'read' : kind, c.input || {}, ''),
                open: kind === 'bash' || kind === 'edit',
                isError: false,
                ts,
                timeLabel,
              };
              items.push(item);
              if (c.id) pendingTools.set(c.id, items.length - 1);
              const icon = logIcon(item.toolKind, false);
              logs.push({
                ts: timeLabel || '--:--:--',
                tag: 'claude',
                msg: `${icon.symbol} ${item.toolKind.toUpperCase()} ${cmd}`.slice(0, 240),
                accent: true,
                tone: icon.tone,
              });
            }
          }
        }
        prevAssistantTs = ts || prevAssistantTs;
      }
    }
  } else {
    let cursorAiTitle = null;
    let cursorFirstUser = null;
    for (const line of lines) {
      if (!line.trim()) continue;
      let o;
      try { o = JSON.parse(line); } catch { continue; }
      if (o.type === 'ai-title' && o.aiTitle) cursorAiTitle = String(o.aiTitle).trim();
      const role = o.role ?? (o.type === 'user' ? 'user' : o.type === 'assistant' ? 'assistant' : null);
      const content = o.message?.content;
      const text = stripCursor(extractText(content));
      if (role === 'user' && text) {
        if (!cursorFirstUser) cursorFirstUser = text;
        items.push({ kind: 'user', id: `user:${items.length}:${text.slice(0, 24)}`, text, ts: null, timeLabel: '' });
        logs.push({ ts: '--:--:--', tag: 'you', msg: text.slice(0, 220), tone: 'dim' });
      }
      if (role === 'assistant') {
        if (text) {
          items.push({ kind: 'agent', id: `agent:${items.length}:${text.slice(0, 16)}`, text, ts: null, timeLabel: '' });
          logs.push({ ts: '--:--:--', tag: 'cursor', msg: text.slice(0, 220), accent: true, tone: 'accent' });
        }
        if (Array.isArray(content)) {
          for (const c of content) {
            if (c?.type !== 'tool_use') continue;
            const plan = planFromToolUse(c.name, c.input || {}, c.id, null, '');
            if (plan) {
              items.push(plan);
              continue;
            }
            const kind = toolKind(c.name, c.input || {});
            const cmd = toolCmd(c.name, c.input || {});
            const item = {
              kind: 'tool',
              id: `tool:${c.id || `${items.length}`}`,
              toolKind: kind,
              name: c.name,
              cmd,
              input: c.input || {},
              stat: deriveStat(kind, c.input || {}, '', false),
              statOk: true,
              body: formatToolBody(kind === 'tool' ? 'read' : kind, c.input || {}, ''),
              open: kind === 'bash' || kind === 'edit',
              isError: false,
            };
            items.push(item);
            const icon = logIcon(item.toolKind, false);
            logs.push({
              ts: '--:--:--',
              tag: 'cursor',
              msg: `${icon.symbol} ${item.toolKind.toUpperCase()} ${cmd}`.slice(0, 240),
              tone: icon.tone,
            });
          }
        }
      }
    }
    const uuid = extractCursorUuid(sessionId) || sessionId;
    const picked = pickCursorTitle({
      uuid: String(uuid),
      transcript: { aiTitle: cursorAiTitle, lastUser: cursorFirstUser },
    });
    title = picked.title;
    titleFull = picked.titleFull;
  }

  if (tool === 'claude') {
    const resolved = resolveClaudeTimelineTitle(
      sessionId,
      { title, titleFull },
      headMeta,
      fallbackTitle,
    );
    title = resolved;
    titleFull = resolved;
  }

  for (const it of items) {
    if (it.kind === 'thinking' && it.durationMs != null) {
      it.durationMs = acceptThinkingDurationMs(it.durationMs);
    }
  }

  return { items, logs, meta: { title, titleFull, gitBranch, cwd, model } };
}

async function readHeadLines(filePath, maxBytes = 262_144) {
  const st = await fsp.stat(filePath);
  const n = Math.min(st.size, maxBytes);
  if (n <= 0) return [];
  const fh = await fsp.open(filePath, 'r');
  const buf = Buffer.alloc(n);
  await fh.read(buf, 0, n, 0);
  await fh.close();
  return buf.toString('utf8').split('\n');
}

async function readTailLines(filePath, maxBytes = 5_000_000) {
  const st = await fsp.stat(filePath);
  const readFrom = Math.max(0, st.size - maxBytes);
  const fh = await fsp.open(filePath, 'r');
  const buf = Buffer.alloc(st.size - readFrom);
  await fh.read(buf, 0, buf.length, readFrom);
  await fh.close();
  const lines = buf.toString('utf8').split('\n');
  if (readFrom > 0) lines.shift();
  return lines;
}

export async function getTimeline(sessionId, { limit = 80, fallbackTitle = null } = {}) {
  const found = findSessionFile(sessionId);
  if (!found) {
    const err = new Error('session not found');
    err.status = 404;
    throw err;
  }

  if (found.acpOnly || found.chatsOnly) {
    const acpMeta = await resolveAcpTimelineMeta(sessionId);
    const uuid = found.acpUuid || extractCursorUuid(sessionId);
    const dbPath = found.chatsDir
      ? path.join(found.chatsDir, 'store.db')
      : undefined;
    const acpRead = await readAcpMessages(uuid, { dbPath });
    const approvals = listPending().filter((p) => !p.sessionId || p.sessionId === sessionId);
    let items = acpRead.ok ? acpRead.items.slice(-limit) : [{
      kind: 'agent',
      id: 'acp:readonly',
      text: acpRead.reason || '无法读取 IDE 会话历史',
      ts: null,
      timeLabel: '',
    }];
    const logs = items
      .filter((it) => it.kind === 'tool')
      .slice(-40)
      .map((it) => ({
        ts: '--:--:--',
        tag: 'cursor',
        msg: `${it.toolKind || 'tool'} ${it.cmd || it.name || ''}`.slice(0, 240),
        tone: 'muted',
      }));
    let canSendAcp = Boolean(found.chatsOnly && uuid && findWorkspaceByUuid(uuid));
    let ideInject = false;
    if (found.acpOnly && await isCursorIdeInjectSession(sessionId)) {
      canSendAcp = true;
      ideInject = true;
    }
    const acpTitle = acpMeta?.titleFull || acpMeta?.title;
    const fb = fallbackTitle && fallbackTitle !== sessionId ? fallbackTitle : null;
    return {
      sessionId,
      tool: 'cursor',
      title: acpTitle && acpTitle !== sessionId ? acpTitle : (fb || acpTitle || sessionId),
      model: found.chatsOnly ? 'Cursor CLI' : 'Cursor IDE',
      cwd: acpMeta?.cwd || null,
      gitBranch: null,
      live: false,
      liveStatus: null,
      canSend: canSendAcp,
      ideInject,
      items,
      logs,
      approvals,
    };
  }

  const headLines = found.filePath ? await readHeadLines(found.filePath) : [];
  const headMeta = parseHeadMeta(headLines);
  const lines = await readTailLines(found.filePath);
  const { items, logs, meta } = parseLines(lines, {
    tool: found.tool,
    sessionId,
    headMeta,
    fallbackTitle,
  });

  const sliced = items.slice(-limit);
  const logSlice = logs.slice(-160);
  const live = found.tool === 'claude'
    ? (await listLiveClaudeSessions()).find((s) => s.sessionId === sessionId && s.alive)
    : null;
  const approvals = listPending().filter((p) => !p.sessionId || p.sessionId === sessionId);
  const wait = approvals.length > 0;
  let sessionState = 'done';
  if (wait) sessionState = 'wait';
  else if (live) sessionState = live.status === 'idle' ? 'idle' : 'running';
  else if (found.tool === 'cursor') {
    sessionState = await deriveCursorTranscriptState(found.filePath);
  }
  markLastThinkingStreaming(sliced, sessionState);

  let canSend = false;
  let ideInject = false;
  if (found.tool === 'claude') {
    canSend = Boolean(live);
  } else if (found.tool === 'cursor') {
    const rawId = extractCursorUuid(sessionId);
    const dispatched = new Set(loadDispatched().map((x) => x.sessionId));
    if (found.subagent || dispatched.has(rawId)) {
      canSend = false;
    } else if (await isCursorIdeInjectSession(sessionId)) {
      canSend = true;
      ideInject = true;
    } else if (found.acpOnly || found.acpMirror) {
      canSend = false;
    } else {
      const inIde = rawId && resolveCursorStorage(rawId)?.kind === 'acp';
      const parsed = parseCursorSessionId(sessionId);
      const ws = parsed?.projectKey
        ? resolveCursorWorkspace(parsed.projectKey)
        : (rawId ? findWorkspaceByUuid(rawId) : null);
      canSend = Boolean(ws) && !inIde;
    }
  }

  let title = meta.titleFull || meta.title;
  if (found.tool === 'claude') {
    title = resolveClaudeTimelineTitle(sessionId, meta, headMeta, fallbackTitle);
  }

  return {
    sessionId,
    tool: found.tool,
    title,
    model: meta.model,
    cwd: meta.cwd,
    gitBranch: meta.gitBranch,
    live: sessionState === 'running' || sessionState === 'wait' || (found.tool === 'claude' ? Boolean(live) : false),
    state: sessionState,
    liveStatus: live?.status || (canSend ? 'cli' : null),
    canSend,
    ideInject,
    items: sliced,
    logs: logSlice,
    approvals,
  };
}