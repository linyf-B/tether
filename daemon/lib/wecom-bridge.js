import { listAllSessions } from './sessions.js';
import { listPending, resolveApproval } from './approvals.js';
import { getTimeline } from './timeline.js';
import { sendToLiveClaude } from './pipe-send.js';
import { sendToCursorSession } from './cursor-send.js';
import {
  loadWecomConfig,
  saveWecomConfig,
  sendWecomText,
  wecomConfigured,
  wecomMode,
} from './wecom-client.js';
import { sessionShortId } from './session-card-image.js';
import { getLanIpv4 } from './access-urls.js';

function clip(s, n = 160) {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  if (t.length <= n) return t;
  return `${t.slice(0, n)}…`;
}

export function cmdPageUrl(port = Number(process.env.TETHER_PORT || 8787), token = '') {
  const cfg = loadWecomConfig();
  const base = (cfg.cmdBaseUrl || '').replace(/\/$/, '')
    || (getLanIpv4() ? `http://${getLanIpv4()}:${port}` : `http://127.0.0.1:${port}`);
  const tok = token || cfg.cmdToken || '';
  const q = tok ? `?token=${encodeURIComponent(tok)}` : '';
  return `${base}/cmd.html${q}`;
}

export function helpText(extra = {}) {
  const mode = wecomMode();
  const lines = [
    '[Tether·企微] 指令：',
    '帮助 — 本说明',
    '列表 — 会话列表',
    '数字 — 切入该会话（如 2）',
    '当前 — 当前绑定会话',
    '允许 / 拒绝 — 处理待审批',
    '其它文字 — 发给当前会话',
  ];
  if (mode === 'webhook') {
    lines.push('');
    lines.push('※ 群机器人只能「推送」，不能读群里回复。');
    lines.push('请在手机打开指令页发命令（同网即可）：');
    lines.push(extra.cmdUrl || cmdPageUrl(extra.port, extra.token));
  }
  return lines.join('\n');
}

export async function formatSessionList() {
  const { sessions } = await listAllSessions();
  const pending = listPending();
  const lines = ['[Tether] 会话列表'];
  sessions.slice(0, 12).forEach((s, i) => {
    const mark = s.state === 'live' ? '●' : s.state === 'wait' ? '!' : '○';
    lines.push(`${i + 1}. ${mark} ${s.tool} · ${clip(s.title, 30)} · #${sessionShortId(s.id)} · ${s.rel || ''}`);
  });
  if (!sessions.length) lines.push('（暂无）');
  if (pending.length) {
    lines.push(`待审批 ${pending.length}：${clip(pending[0].title || pending[0].command, 50)}`);
  }
  const cfg = loadWecomConfig();
  if (cfg.currentSessionId) {
    const cur = sessions.find((s) => s.id === cfg.currentSessionId);
    lines.push(`当前：${cur ? `${cur.tool} · ${clip(cur.title, 30)}` : cfg.currentSessionId.slice(0, 12)}`);
  } else {
    lines.push('当前：未选择（先发「列表」再回数字）');
  }
  if (wecomMode() === 'webhook') {
    lines.push('');
    lines.push(`回复请打开：${cmdPageUrl()}`);
  }
  return { text: lines.join('\n'), sessions, pending };
}

async function formatSessionBrief(sessionId) {
  try {
    const t = await getTimeline(sessionId, { limit: 20 });
    const lines = [
      `[Tether] 已切入 #${sessionShortId(sessionId)}`,
      `${t.tool} · ${clip(t.title, 44)}`,
      '— 最近对话 —',
    ];
    (t.items || []).slice(-8).forEach((it) => {
      if (it.kind === 'user') lines.push(`你：${clip(it.text, 120)}`);
      else if (it.kind === 'agent') lines.push(`AI：${clip(it.text, 120)}`);
      else if (it.kind === 'tool') lines.push(`${(it.toolKind || 'tool').toUpperCase()} ${clip(it.cmd, 72)}`);
    });
    if (t.approvals?.length) {
      lines.push(`待确认：${clip(t.approvals[0].command || t.approvals[0].title, 60)}`);
      lines.push('回「允许」或「拒绝」');
    }
    lines.push('直接打字即可发到该会话');
    return lines.join('\n');
  } catch (e) {
    return `已绑定 ${sessionId}，但读时间线失败：${e.message}`;
  }
}

export async function injectToSession(sessionId, text) {
  const { sessions } = await listAllSessions();
  const s = sessions.find((x) => x.id === sessionId);
  if (!s) throw new Error('会话不存在，请重新「列表」选择');
  if (s.tool === 'claude') {
    await sendToLiveClaude(sessionId, text);
    return { tool: 'claude' };
  }
  if (s.tool === 'cursor') {
    await sendToCursorSession(sessionId, text);
    return { tool: 'cursor' };
  }
  throw new Error(`未知 tool: ${s.tool}`);
}

export async function handleWecomCommand(raw, { fromUser } = {}) {
  const text = String(raw || '').trim();
  if (!text) return { reply: '空消息', ok: true };

  const cfg = loadWecomConfig();
  const lower = text.toLowerCase();

  if (['帮助', 'help', '?', '？'].includes(lower) || text === '帮我') {
    return { reply: helpText(), ok: true };
  }

  if (['列表', 'list', '会话'].includes(lower)) {
    const { text: listText } = await formatSessionList();
    return { reply: listText, ok: true };
  }

  if (['当前', 'status', '状态'].includes(lower)) {
    if (!cfg.currentSessionId) return { reply: '尚未选择会话。先发「列表」。', ok: true };
    return { reply: await formatSessionBrief(cfg.currentSessionId), ok: true };
  }

  if (['截图', '截屏', 'screenshot', 'snap', '列表图', 'listpic'].includes(lower)) {
    return {
      reply: '当前未启用截图。请发「列表」→ 回数字切换会话，会附带该会话最近几条对话摘要。',
      ok: true,
    };
  }

  if (/^\d{1,2}$/.test(text)) {
    const idx = Number(text) - 1;
    const { sessions } = await listAllSessions();
    const s = sessions[idx];
    if (!s) return { reply: `没有第 ${text} 个会话`, ok: false };
    saveWecomConfig({ currentSessionId: s.id });
    const brief = await formatSessionBrief(s.id);
    return { reply: brief, ok: true, sessionId: s.id };
  }

  if (['允许', '同意', 'allow', 'ok'].includes(lower)) {
    const pending = listPending();
    const hit = pending.find((p) => !cfg.currentSessionId || p.sessionId === cfg.currentSessionId) || pending[0];
    if (!hit) return { reply: '当前没有待审批', ok: true };
    resolveApproval(hit.id, 'allow');
    return { reply: `已允许：${clip(hit.title || hit.command, 60)}`, ok: true };
  }

  if (['拒绝', 'deny', 'no'].includes(lower)) {
    const pending = listPending();
    const hit = pending.find((p) => !cfg.currentSessionId || p.sessionId === cfg.currentSessionId) || pending[0];
    if (!hit) return { reply: '当前没有待审批', ok: true };
    resolveApproval(hit.id, 'deny');
    return { reply: `已拒绝：${clip(hit.title || hit.command, 60)}`, ok: true };
  }

  if (!cfg.currentSessionId) {
    const { text: listText } = await formatSessionList();
    return {
      reply: `还没选会话。先回数字选择：\n${listText}`,
      ok: false,
    };
  }

  try {
    await injectToSession(cfg.currentSessionId, text);
    return {
      reply: `已发送到当前会话：${clip(text, 80)}`,
      ok: true,
      injected: true,
      fromUser,
    };
  } catch (e) {
    return { reply: `发送失败：${e.message}`, ok: false };
  }
}

function fingerprintSession(s) {
  return `${s.lastActivityMs || 0}|${s.state}|${clip(s.last?.text || '', 40)}`;
}

export async function tickWecomWatch({ force = false, push = true } = {}) {
  const cfg = loadWecomConfig();
  if (!wecomConfigured(cfg)) {
    return { skipped: true, error: '企微未配置' };
  }
  const listed = await listAllSessions();
  const pending = listPending();
  const sessions = listed.sessions || [];
  const fps = { ...(cfg.lastFingerprints || {}) };
  const changes = [];
  for (const s of sessions.slice(0, 30)) {
    const fp = fingerprintSession(s);
    if (fps[s.id] !== fp) {
      changes.push(s);
      fps[s.id] = fp;
    }
  }
  const pendKey = `pending:${pending.map((p) => p.id).sort().join(',')}`;
  const pendingChanged = pendKey !== (fps.__pending || '') && pending.length > 0;
  fps.__pending = pendKey;

  const now = Date.now();
  const cooled = now - (cfg.lastPushAt || 0) >= (cfg.minPushGapMs || 20_000);
  let pushed = null;

  if (push && (force || ((changes.length || pendingChanged) && cooled))) {
    let msg;
    if (force) {
      msg = (await formatSessionList()).text;
    } else {
      const lines = ['[Tether] 有新进展'];
      changes.slice(0, 5).forEach((s) => {
        lines.push(`· ${s.tool} · ${clip(s.title, 36)}`);
        if (s.last?.text) lines.push(`  ${clip(s.last.text, 90)}`);
      });
      if (pendingChanged) {
        lines.push(`待审批 ${pending.length}：${clip(pending[0]?.title || pending[0]?.command, 50)}`);
        lines.push('回「允许」或「拒绝」');
      }
      msg = lines.join('\n');
    }
    pushed = await sendWecomText(msg, { cfg });
    saveWecomConfig({
      lastFingerprints: fps,
      lastPushAt: pushed.ok ? now : cfg.lastPushAt,
    });
  } else {
    saveWecomConfig({ lastFingerprints: fps });
  }

  return { sessions, pending, changes, pendingChanged, pushed };
}

export async function replyWecom(text, touser) {
  return sendWecomText(text, { touser });
}
