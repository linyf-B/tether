/**
 * Cursor 会话的实时运行通道。
 *
 * 现状：`cursor-send.js` 用 `--print` 文本模式，必须整轮结束才返回，前端完全看不到过程。
 * 本模块改用 `--output-format stream-json --stream-partial-output`，逐事件解析：
 *   thinking:delta / thinking:completed → 思考流
 *   tool_call:started / tool_call:completed → 工具卡
 *   assistant → 文本增量（末条是完整文本，做去重）
 *   result:success / result:error → 结束
 *
 * 一个 session 同时只允许一个 run；重复发送返回 409。
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { parseCursorSessionId, resolveCursorWorkspace } from './cursor-send.js';
import { findWorkspaceByUuid } from './cursor-store.js';
import { findSessionFile } from './sessions.js';

const RUN_TTL_MS = 10 * 60 * 1000;

/** sessionId -> run 状态 */
const runs = new Map();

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

function nowLabel(ms) {
  return new Date(ms).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function toolKindFromCall(call) {
  const key = Object.keys(call || {})[0] || '';
  if (/shell/i.test(key)) return 'bash';
  if (/read|grep|glob|search/i.test(key)) return 'read';
  if (/edit|write|apply|strreplace|patch/i.test(key)) return 'edit';
  return 'tool';
}

function toolCmdFromCall(call) {
  const inner = call?.[Object.keys(call || {})[0]] || {};
  const args = inner.args || {};
  if (args.command) return String(args.command);
  if (args.path) return String(args.path);
  if (args.filePath) return String(args.filePath);
  if (args.pattern) return String(args.pattern).slice(0, 120);
  if (inner.description) return String(inner.description);
  try { return JSON.stringify(args).slice(0, 160); } catch { return ''; }
}

function toolResultFromCall(call) {
  const inner = call?.[Object.keys(call || {})[0]] || {};
  const r = inner.result || inner.output || {};
  if (typeof r === 'string') return r;
  if (r.stdout) return String(r.stdout);
  if (r.output) return String(r.output);
  if (inner.error) return String(inner.error);
  try { return JSON.stringify(r).slice(0, 4000); } catch { return ''; }
}

function isCallError(call) {
  const inner = call?.[Object.keys(call || {})[0]] || {};
  if (inner.error) return true;
  const r = inner.result || {};
  if (r.exitCode != null && Number(r.exitCode) !== 0) return true;
  return false;
}

/**
 * 从一个 stream-json 事件里产出 0..n 个「时间线条目」增量。
 * 聚合规则由 run.state 维护（thinking 累积文本、assistant 累积文本）。
 */
function applyEvent(run, ev) {
  const out = [];
  const t = ev.timestamp_ms || Date.now();

  if (ev.type === 'thinking') {
    if (ev.subtype === 'delta') {
      run.currentThinking += String(ev.text || '');
      const item = {
        kind: 'thinking',
        id: run.thinkingId,
        text: run.currentThinking,
        status: 'streaming',
        ts: new Date(t).toISOString(),
        timeLabel: nowLabel(t),
        durationMs: t - run.thinkingStartedAt,
        messageId: run.thinkingId,
        _live: true,
      };
      out.push(item);
    } else if (ev.subtype === 'completed') {
      const item = {
        kind: 'thinking',
        id: run.thinkingId,
        text: run.currentThinking,
        status: 'done',
        ts: new Date(t).toISOString(),
        timeLabel: nowLabel(t),
        durationMs: t - run.thinkingStartedAt,
        messageId: run.thinkingId,
        _live: true,
      };
      out.push(item);
      run.currentThinking = '';
      run.thinkingId = crypto.randomUUID();
      run.thinkingStartedAt = t;
    }
    return out;
  }

  if (ev.type === 'tool_call') {
    const callId = String(ev.call_id || '').replace(/\n/g, '').trim() || crypto.randomUUID();
    const call = ev.tool_call || {};
    if (ev.subtype === 'started') {
      const kind = toolKindFromCall(call);
      const item = {
        kind: 'tool',
        id: `tool:${callId}`,
        toolUseId: callId,
        toolKind: kind,
        name: Object.keys(call)[0] || 'tool',
        cmd: toolCmdFromCall(call),
        input: call?.[Object.keys(call || {})[0]]?.args || {},
        body: '',
        stat: '运行中',
        statOk: true,
        isError: false,
        open: kind === 'bash' || kind === 'edit',
        ts: new Date(t).toISOString(),
        timeLabel: nowLabel(t),
        status: 'streaming',
        _live: true,
      };
      run.toolIndex.set(callId, item);
      out.push(item);
    } else if (ev.subtype === 'completed') {
      const prev = run.toolIndex.get(callId);
      const err = isCallError(call);
      const item = {
        kind: 'tool',
        id: `tool:${callId}`,
        toolUseId: callId,
        toolKind: prev?.toolKind || toolKindFromCall(call),
        name: prev?.name || Object.keys(call)[0] || 'tool',
        cmd: prev?.cmd || toolCmdFromCall(call),
        input: call?.[Object.keys(call || {})[0]]?.args || prev?.input || {},
        body: toolResultFromCall(call),
        stat: err ? 'failed' : 'exit 0',
        statOk: !err,
        isError: err,
        open: true,
        ts: prev?.ts || new Date(t).toISOString(),
        timeLabel: prev?.timeLabel || nowLabel(t),
        status: 'done',
        _live: true,
      };
      run.toolIndex.delete(callId);
      out.push(item);
    }
    return out;
  }

  if (ev.type === 'assistant') {
    const content = ev.message?.content;
    const text = Array.isArray(content)
      ? content.map((c) => (c?.type === 'text' ? c.text || '' : '')).join('')
      : '';
    if (!text) return out;
    // stream-partial-output 下：中间事件是增量片段，最后一个事件是完整文本。
    if (text.length >= run.currentText.length && text.startsWith(run.currentText)) {
      run.currentText = text; // 完整文本，替换
    } else {
      run.currentText += text; // 增量片段，追加
    }
    if (run.currentText.trim()) {
      out.push({
        kind: 'agent',
        id: run.textId,
        text: run.currentText,
        ts: new Date(t).toISOString(),
        timeLabel: nowLabel(t),
        status: 'streaming',
        _live: true,
      });
    }
    return out;
  }

  if (ev.type === 'result') {
    const ok = ev.subtype === 'success' && ev.is_error !== true;
    if (run.currentText.trim()) {
      out.push({
        kind: 'agent',
        id: run.textId,
        text: run.currentText,
        ts: new Date(t).toISOString(),
        timeLabel: nowLabel(t),
        status: 'done',
        _live: true,
      });
      run.currentText = '';
    }
    out.push({
      kind: 'result',
      id: `result:${run.id}`,
      ok,
      durationMs: ev.duration_ms || (Date.now() - run.startedAt),
      isError: !ok,
      _live: true,
      ts: new Date(t).toISOString(),
      timeLabel: nowLabel(t),
    });
    return out;
  }

  return out;
}

export function getRun(sessionId) {
  const r = runs.get(sessionId);
  if (!r) return null;
  return {
    id: r.id,
    sessionId,
    state: r.state,
    startedAt: r.startedAt,
    items: r.items.slice(-200),
    subscribers: r.subscribers.size,
    prompt: r.prompt || '',
  };
}

/**
 * 合并文件 transcript 历史与内存 run 条目：
 * - 找到 transcript 里与本轮 prompt 相同的最后一条 user（含）作为历史边界；
 * - 找不到匹配 user（文件尚未写入本轮消息）则保留全部 fileItems；
 * - 历史里与 run 相同 kind+id 的条目去掉，避免重复；
 * - 顺序：历史 + run.items。
 */
export function combineRunTimeline(fileItems, runItems, prompt) {
  const hist = Array.isArray(fileItems) ? fileItems : [];
  const run = Array.isArray(runItems) ? runItems : [];
  if (!run.length) return hist;
  const p = String(prompt || '').trim();
  let cut = hist.length;
  if (p) {
    for (let i = hist.length - 1; i >= 0; i -= 1) {
      const it = hist[i];
      if (it.kind === 'user' && String(it.text || '').trim() === p) {
        cut = i + 1;
        break;
      }
    }
  }
  const history = hist.slice(0, cut);
  const runKeys = new Set(run.map((x) => `${x.kind}:${x.id}`));
  const filtered = history.filter((x) => !runKeys.has(`${x.kind}:${x.id}`));
  return [...filtered, ...run];
}

export function listRuns() {
  return [...runs.entries()].map(([sid, r]) => ({
    sessionId: sid, id: r.id, state: r.state, startedAt: r.startedAt, items: r.items.length,
  }));
}

export function subscribeRun(sessionId, fn) {
  const r = runs.get(sessionId);
  if (!r) return () => {};
  r.subscribers.add(fn);
  return () => r.subscribers.delete(fn);
}

export function isRunning(sessionId) {
  return runs.has(sessionId) && runs.get(sessionId).state === 'running';
}

function emit(run, items, extra = {}) {
  if (!items.length && !extra.reset) return;
  for (const it of items) {
    const idx = run.items.findIndex((x) => x.id === it.id && x.kind === it.kind);
    if (idx >= 0) run.items[idx] = it;
    else run.items.push(it);
  }
  if (run.items.length > 600) run.items = run.items.slice(-600);
  const payload = { items, state: run.state, ...extra };
  for (const fn of run.subscribers) {
    try { fn(payload); } catch { /* */ }
  }
  run.onEvent?.(payload);
}

/**
 * 启动一次 Cursor run。返回 { ok, runId } 或抛错。
 * @param {string} sessionId  cursor:<projectKey>:<uuid>
 * @param {string} text
 * @param {{ mode?: 'agent'|'plan'|'ask', model?: string }} opts
 */
export function startCursorRun(sessionId, text, opts = {}) {
  const parsed = parseCursorSessionId(sessionId);
  if (!parsed) {
    const err = new Error('无效的 Cursor 会话 id');
    err.status = 400;
    throw err;
  }
  if (runs.has(sessionId)) {
    const err = new Error('该会话已有正在运行的轮次');
    err.status = 409;
    throw err;
  }
  const workspace = parsed.projectKey
    ? resolveCursorWorkspace(parsed.projectKey)
    : findWorkspaceByUuid(parsed.chatId);
  if (!workspace) {
    const err = new Error('无法解析 Cursor 工作区。可设置 TETHER_DEFAULT_WORKSPACE');
    err.status = 500;
    throw err;
  }

  const found = findSessionFile(sessionId);
  const run = {
    id: crypto.randomUUID(),
    sessionId,
    tool: 'cursor',
    workspace,
    chatId: parsed.chatId,
    prompt: String(text || ''),
    state: 'running',
    startedAt: Date.now(),
    items: [],
    subscribers: new Set(),
    currentThinking: '',
    thinkingId: crypto.randomUUID(),
    thinkingStartedAt: Date.now(),
    currentText: '',
    textId: crypto.randomUUID(),
    toolIndex: new Map(),
    child: null,
    onEvent: null,
    _filePath: found?.filePath || null,
    buffer: '',
  };
  runs.set(sessionId, run);

  const bin = findAgentBin();
  const args = [
    '--resume', parsed.chatId,
    '--print',
    '--output-format', 'stream-json',
    '--stream-partial-output',
    '--trust',
    '--force',
    '--workspace', workspace,
  ];
  if (opts.model) args.push('--model', String(opts.model));
  if (opts.mode === 'plan') args.push('--mode', 'plan');
  if (opts.mode === 'ask') args.push('--mode', 'ask');
  args.push(String(text));

  let child;
  try {
    child = spawn(bin, args, {
      cwd: workspace,
      env: { ...process.env },
      windowsHide: true,
      shell: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (e) {
    runs.delete(sessionId);
    const err = new Error(`无法启动 cursor-agent: ${e.message}`);
    err.status = 500;
    throw err;
  }
  run.child = child;

  let stderr = '';
  child.stdout.on('data', (d) => {
    run.buffer += d.toString();
    const lines = run.buffer.split('\n');
    run.buffer = lines.pop() || '';
    for (const line of lines) {
      if (!line.trim()) continue;
      let ev;
      try { ev = JSON.parse(line); } catch { continue; }
      const items = applyEvent(run, ev);
      if (items.length) emit(run, items);
    }
  });
  child.stderr.on('data', (d) => { stderr += d.toString(); });

  child.on('error', (e) => {
    run.state = 'failed';
    emit(run, [{
      kind: 'result', id: `result:${run.id}`, ok: false, isError: true,
      error: e.message || String(e), durationMs: Date.now() - run.startedAt,
      ts: new Date().toISOString(), timeLabel: nowLabel(Date.now()),
    }], { state: 'failed' });
    setTimeout(() => runs.delete(sessionId), RUN_TTL_MS);
  });

  child.on('close', (code) => {
    if (run.state === 'running') run.state = code === 0 ? 'done' : 'failed';
    if (run.currentText.trim()) {
      emit(run, [{
        kind: 'agent', id: run.textId, text: run.currentText,
        ts: new Date().toISOString(), timeLabel: nowLabel(Date.now()), status: 'done', _live: true,
      }]);
      run.currentText = '';
    }
    if (run.currentThinking.trim()) {
      emit(run, [{
        kind: 'thinking', id: run.thinkingId, text: run.currentThinking, status: 'done',
        ts: new Date().toISOString(), timeLabel: nowLabel(Date.now()),
        durationMs: Date.now() - run.thinkingStartedAt, _live: true,
      }]);
      run.currentThinking = '';
    }
    emit(run, [], {
      state: run.state,
      done: true,
      exitCode: code,
      error: code === 0 ? null : (stderr.trim().slice(0, 800) || `exit ${code}`),
    });
    setTimeout(() => runs.delete(sessionId), RUN_TTL_MS);
  });

  return { ok: true, runId: run.id, sessionId };
}

/** 停止一次 run（kill 子进程）。 */
export function stopCursorRun(sessionId) {
  const run = runs.get(sessionId);
  if (!run) return { ok: false, reason: '没有正在运行的轮次' };
  try { run.child?.kill(); } catch { /* */ }
  run.state = 'stopped';
  emit(run, [], { state: 'stopped', done: true });
  setTimeout(() => runs.delete(sessionId), 3000);
  return { ok: true, stopped: true };
}