import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { tetherDataDir } from './paths.js';
import { listAllSessions, findSessionFile } from './sessions.js';

function dayBounds(now = new Date()) {
  // Asia/Shanghai 日历日
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  const day = fmt.format(now); // YYYY-MM-DD
  // 用 UTC+8 的 00:00 / 次日 00:00
  const start = new Date(`${day}T00:00:00+08:00`).getTime();
  const end = start + 24 * 3600 * 1000;
  return { day, start, end };
}

function clip(s, n = 100) {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  if (t.length <= n) return t;
  return `${t.slice(0, n)}…`;
}

function extractText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((c) => {
    if (typeof c === 'string') return c;
    if (c?.type === 'text') return c.text || '';
    return '';
  }).join('');
}

function strip(text) {
  return String(text || '')
    .replace(/<\/?user_query>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

async function readTailLines(filePath, maxBytes = 2_000_000) {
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

/**
 * 从会话文件抽出「当日」用户问 / 助手答要点。
 */
async function summarizeSessionToday(session, { start, end }) {
  const found = findSessionFile(session.id);
  if (!found?.filePath) {
    return {
      userTurns: 0,
      agentTurns: 0,
      highlights: session.last?.text ? [clip(session.last.text, 120)] : [],
      fingerprint: `${session.id}|${session.lastActivityMs}|${session.last?.text || ''}`,
    };
  }

  const lines = await readTailLines(found.filePath);
  const users = [];
  const agents = [];
  let lastTs = session.lastActivityMs;

  for (const line of lines) {
    if (!line.trim()) continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }

    let ts = null;
    if (o.timestamp) {
      const t = Date.parse(o.timestamp);
      if (!Number.isNaN(t)) ts = t;
    }
    // Cursor jsonl 常无 timestamp：用文件活动落在今日则收录尾部
    const inDay = ts == null
      ? (session.lastActivityMs >= start && session.lastActivityMs < end)
      : (ts >= start && ts < end);
    if (!inDay) continue;

    if (found.tool === 'claude') {
      if (o.type === 'user' && !o.isMeta) {
        const t = strip(extractText(o.message?.content));
        if (t && !t.startsWith('<')) users.push(t);
      }
      if (o.type === 'assistant') {
        const t = strip(extractText(o.message?.content));
        if (t && !t.trim().startsWith('[{')) agents.push(t);
      }
    } else {
      const role = o.role;
      const t = strip(extractText(o.message?.content));
      if (role === 'user' && t) users.push(t);
      if (role === 'assistant' && t) agents.push(t);
    }
    if (ts) lastTs = Math.max(lastTs, ts);
  }

  const highlights = [];
  const lastU = users[users.length - 1];
  const lastA = agents[agents.length - 1];
  if (lastU) highlights.push(`问：${clip(lastU, 90)}`);
  if (lastA) highlights.push(`答：${clip(lastA, 110)}`);
  if (!highlights.length && session.last?.text) highlights.push(clip(session.last.text, 120));

  return {
    userTurns: users.length,
    agentTurns: agents.length,
    highlights,
    fingerprint: `${session.id}|${lastTs}|${users.length}|${agents.length}|${lastA || lastU || ''}`,
  };
}

function statePath() {
  return path.join(tetherDataDir(), 'digest-state.json');
}

export function loadDigestState() {
  try {
    return JSON.parse(fs.readFileSync(statePath(), 'utf8'));
  } catch {
    return { day: null, fingerprints: {}, lastPushAt: 0 };
  }
}

export function saveDigestState(st) {
  fs.mkdirSync(path.dirname(statePath()), { recursive: true });
  fs.writeFileSync(statePath(), JSON.stringify(st, null, 2), 'utf8');
}

/**
 * @param {{ incremental?: boolean, limit?: number }} opts
 */
export async function buildTodayDigest(opts = {}) {
  const { start, end, day } = dayBounds();
  const incremental = Boolean(opts.incremental);
  const limit = opts.limit ?? 15;
  const prev = loadDigestState();
  const fps = (prev.day === day) ? { ...(prev.fingerprints || {}) } : {};

  const listed = await listAllSessions();
  const todaySessions = (listed.sessions || [])
    .filter((s) => s.lastActivityMs >= start && s.lastActivityMs < end)
    .slice(0, 40);

  const rows = [];
  for (const s of todaySessions) {
    const sum = await summarizeSessionToday(s, { start, end });
    const changed = fps[s.id] !== sum.fingerprint;
    if (incremental && !changed) continue;
    rows.push({ session: s, ...sum, changed });
    fps[s.id] = sum.fingerprint;
  }

  rows.sort((a, b) => b.session.lastActivityMs - a.session.lastActivityMs);
  const shown = rows.slice(0, limit);

  const cursorN = todaySessions.filter((s) => s.tool === 'cursor').length;
  const claudeN = todaySessions.filter((s) => s.tool === 'claude').length;

  const lines = [
    `【Tether 会话简报】${day}`,
    incremental ? '（增量：仅含有新进展的会话）' : '（全日活跃会话）',
    `今日活跃 ${todaySessions.length} · Cursor ${cursorN} · Claude ${claudeN}`
      + (incremental ? ` · 本批增量 ${shown.length}` : ''),
    '',
  ];

  if (!shown.length) {
    lines.push(incremental ? '暂无新增量。' : '今日尚无活跃会话。');
  } else {
    shown.forEach((r, i) => {
      const s = r.session;
      lines.push(`${i + 1}. ${s.tool === 'cursor' ? 'Cursor' : 'Claude'} · ${clip(s.title, 36)} · ${s.rel}`);
      lines.push(`   今日回合 问${r.userTurns}/答${r.agentTurns}`);
      (r.highlights || []).forEach((h) => lines.push(`   ${h}`));
      lines.push('');
    });
  }

  lines.push('— 对话请用企微智能机器人；本消息仅简报 —');

  const text = lines.join('\n').slice(0, 3500);
  return {
    day,
    text,
    todayCount: todaySessions.length,
    incrementalCount: shown.length,
    fingerprints: fps,
    rows: shown,
  };
}

export function commitDigestFingerprints(day, fingerprints) {
  saveDigestState({
    day,
    fingerprints,
    lastPushAt: Date.now(),
  });
}
