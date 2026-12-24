/**
 * Tether v2 UI · live API + streaming timeline
 */
(function () {
  'use strict';

  const params = new URLSearchParams(location.search);
  const TOKEN = params.get('token') || localStorage.getItem('tether_token') || '';
  if (params.get('token')) localStorage.setItem('tether_token', params.get('token'));
  const urlSession = params.get('session');
  if (urlSession) {
    try { localStorage.setItem('tether_session', urlSession); } catch { /* */ }
  }

  // 支持挂在任意路径前缀下，如 /tether/<slug>/
  const APP_BASE = (() => {
    const p = location.pathname || '/';
    if (p === '/' || !p) return '';
    return p.endsWith('/') ? p.replace(/\/+$/, '') : p.replace(/\/[^/]*$/, '');
  })();

  const IMMERSIVE = { detail: 1, diff: 1, subagents: 1, repo: 1, terminal: 1, new: 1 };
  const TAB_MAP = {
    sessions: 'sessions', detail: 'sessions', diff: 'sessions', subagents: 'sessions',
    new: 'sessions', inbox: 'inbox', machine: 'machine', repo: 'machine',
    settings: 'settings', terminal: 'sessions',
  };

  const state = {
    bootstrap: null,
    sessionId: urlSession || localStorage.getItem('tether_session') || null,
    timeline: null,
    timelineMeta: { state: 'idle', live: false, canSend: false, tool: 'claude', title: '', model: '', sessionId: '', gitBranch: null },
    nextCursor: '',
    itemsByKey: new Map(),
    ws: null,
    wsReady: false,
    wsConnects: 0,
    wsRetry: 0,
    lastWsMsgAt: 0,
    bootInFlight: null,
    bootPending: false,
    bootTimer: null,
    offlineDelayTimer: null,
    catchUpTimer: null,
    usageAt: 0,
    usageSid: null,
    watchedSession: null,
    filters: { state: 'all', repo: 'all', q: '', sort: 'recent' },
    diffMode: 'unified',
    diffData: null,
    queue: [],
    subagents: [],
    usage: null,
    repos: [],
    repoDetail: null,
    termFollow: true,
    detailNearBottom: true,
    detailFabHasNew: false,
    highRiskTimers: new Map(),
    sheetReturnFocus: null,
    sessMenuId: null,
    undoPath: null,
    attachChips: [],
    voice: { stage: 'idle', timer: null, sec: 0 },
    newDraft: { workspace: '', mode: 'agent', model: '', text: '' },
    cursorModels: [],
    refreshTimer: null,
    longPressBound: false,
    rttMs: null,
    nextSeq: 0,
    pingTimer: null,
    currentScreen: 'sessions',
    expandedChildGroups: new Set(),
    userScrolledUp: false,
    pendingUser: new Map(),
    composerBlockReason: '',
    queueThreadIds: [],
    repoChipsExpanded: false,
    slashSheetFromInput: false,
    expandedDone: false,
    expandedIdle: false,
    lastPendingNotify: 0,
    rttSamples: [],
    repoReturn: 'sessions',
    pendingModel: '',
    sessionOpenGen: 0,
    thinkingTimer: null,
    collapsedThinking: new Set(),
    expandedToolBodies: new Set(),
    addrFollowerStarted: false,
    addrFollowedOrigin: '',
    addrPollBusy: false,
  };

  function sessionUuidTail(id) {
    const raw = String(id || '');
    const tail = raw.replace(/^cursor:/, '').split(':').pop();
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(tail) ? tail.toLowerCase() : '';
  }

  function sameSid(a, b) {
    if (!a || !b) return false;
    if (String(a) === String(b)) return true;
    const ua = sessionUuidTail(a);
    const ub = sessionUuidTail(b);
    return Boolean(ua && ub && ua === ub);
  }

  function sessionLoadStale(id, gen) {
    return state.sessionOpenGen !== gen || !sameSid(state.sessionId, id);
  }

  function isSessionIdTitle(title, sessionId) {
    const text = String(title || '').trim();
    if (!text) return true;
    const sid = String(sessionId || '');
    if (text === sid) return true;
    const uuid = sessionUuidTail(sid) || sessionUuidTail(text);
    return Boolean(uuid && (text === uuid || text === `cursor:${uuid}` || text === sid.replace(/^cursor:/, '')));
  }

  function preferSessionTitle(incoming, sessionId, previous) {
    const boot = bootstrapSession(sessionId);
    if (boot?.title && !isSessionIdTitle(boot.title, sessionId)) return boot.title;
    if (!isSessionIdTitle(incoming, sessionId)) return String(incoming).trim();
    if (!isSessionIdTitle(previous, sessionId)) return String(previous).trim();
    return String(incoming || previous || '').trim();
  }

  window.__tetherState = state;

  function pendingList() {
    return state.bootstrap?.pendingApprovals || [];
  }

  function pendingCount() {
    return pendingList().length;
  }

  function liveCount() {
    return (state.bootstrap?.sessions || []).filter((s) => s.state === 'live').length;
  }

  function waitInputCount() {
    return (state.bootstrap?.sessions || []).filter((s) => s.state === 'wait' || s.state === 'failed').length;
  }

  function setOffline(visible) {
    const el = document.getElementById('offlineBanner');
    if (el) el.classList.toggle('show', !!visible);
  }

  function api(path, opts = {}) {
    const headers = { ...(opts.headers || {}), Authorization: `Bearer ${TOKEN}` };
    let url = path;
    const s = String(path);
    if (s.startsWith('/') && !s.startsWith(`${APP_BASE}/`)) url = `${APP_BASE}${path}`;
    return fetch(url, { ...opts, headers })
      .then(async (r) => {
        const data = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(data.error || r.statusText);
        return data;
      })
      .catch((err) => {
        if (err instanceof TypeError || /fetch|network|Failed/i.test(String(err.message || err))) {
          setOffline(true);
        }
        throw err;
      });
  }

  function toast(msg) {
    const el = document.getElementById('toast');
    if (!el) return alert(msg);
    el.textContent = msg;
    el.classList.add('on');
    clearTimeout(toast._t);
    toast._t = setTimeout(() => el.classList.remove('on'), 2800);
  }

  function sanitizeDisplayText(s) {
    return String(s || '').replace(/[\uD800-\uDFFF]/g, '');
  }

  function escapeHtml(s) {
    const str = sanitizeDisplayText(s);
    let out = '';
    for (const ch of str) {
      if (ch === '&') out += '&amp;';
      else if (ch === '<') out += '&lt;';
      else if (ch === '>') out += '&gt;';
      else if (ch === '"') out += '&quot;';
      else if (ch === "'") out += '&#39;';
      else out += ch;
    }
    return out;
  }

  function highlightAgentInline(s) {
    return s.replace(
      /(\d+(?:\.\d+)?\s*MB(?:\s*边界)?|\b(?:413|502|404|500)\b|exit\s+\d+)/gi,
      '<span class="hl">$1</span>'
    );
  }

  function formatInline(raw) {
    let t = escapeHtml(String(raw ?? ''));
    t = t.replace(/`([^`\n]+)`/g, '<code class="md-code">$1</code>');
    t = t.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
    t = t.replace(/~~(.+?)~~/g, '<del>$1</del>');
    t = t.replace(/\*([^*\n]+)\*/g, '<em>$1</em>');
    t = t.replace(/_([^_\n]+)_/g, '<em>$1</em>');
    t = t.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (full, label, href) => {
      const url = String(href || '').trim();
      if (/^https?:\/\//i.test(url)) {
        return `<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${label}</a>`;
      }
      return full;
    });
    t = t.replace(/(^|[\s(])((https?:\/\/)[^\s<>"')\]]+)/gi, (m, pre, url) => (
      `${pre}<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${url}</a>`
    ));
    return highlightAgentInline(t);
  }

  function splitTableCells(line) {
    let s = String(line || '').trim().replace(/\\\|/g, '\x01');
    if (s.startsWith('|')) s = s.slice(1);
    if (s.endsWith('|')) s = s.slice(0, -1);
    return s.split('|').map((c) => c.replace(/\x01/g, '|').trim());
  }

  function isTableRowLine(line) {
    const t = String(line || '').trim();
    return t.includes('|') && /^\|?.+\|.*/.test(t);
  }

  function isTableSepLine(line) {
    if (!isTableRowLine(line)) return false;
    return splitTableCells(line).every((c) => /^:?-{3,}:?$/.test(c));
  }

  function tableColAlign(sepCell) {
    const c = sepCell.trim();
    const left = c.startsWith(':');
    const right = c.endsWith(':');
    if (left && right) return 'center';
    if (right) return 'right';
    return 'left';
  }

  function formatAgentHtml(text) {
    const codeSlots = [];
    const PH = (i) => `\x00TMD_CODE_${i}\x00`;
    let src = String(text || '');
    src = src.replace(/```(\w*)\r?\n([\s\S]*?)```/g, (_, lang, code) => {
      const idx = codeSlots.length;
      const langAttr = lang ? ` class="language-${escapeHtml(lang)}"` : '';
      const body = escapeHtml(code.replace(/\r?\n$/, ''));
      codeSlots.push(`<pre class="md-pre"><code${langAttr}>${body}</code></pre>`);
      return PH(idx);
    });
    src = src.replace(/```([\s\S]*?)```/g, (_, code) => {
      const idx = codeSlots.length;
      codeSlots.push(`<pre class="md-pre"><code>${escapeHtml(code.trim())}</code></pre>`);
      return PH(idx);
    });

    const restorePh = (html) => html.replace(/\x00TMD_CODE_(\d+)\x00/g, (_, n) => codeSlots[+n] || '');

    const lines = src.split('\n');
    const out = [];
    let i = 0;

    const isCodePh = (ln) => /^\x00TMD_CODE_\d+\x00$/.test(String(ln).trim());
    const isHr = (ln) => /^(\*{3,}|-{3,}|_{3,})\s*$/.test(String(ln || '').trim());
    const isHeading = (ln) => /^(#{1,4})\s+\S/.test(ln);
    const isQuote = (ln) => /^>\s?/.test(ln);
    const isTask = (ln) => /^[-*+]\s+\[[ xX]\]\s+/.test(ln);
    const isUlTop = (ln) => /^[-*+]\s+/.test(ln) && !/^[-*+]\s+\[[ xX]\]\s+/.test(ln);
    const isUlNest = (ln) => /^  [-*+]\s+/.test(ln);
    const isOl = (ln) => /^\d+\.\s+/.test(ln);

    const isBlockStart = (ln) => (
      isCodePh(ln) || isHr(ln) || isHeading(ln) || isQuote(ln) || isTask(ln)
      || isUlTop(ln) || isUlNest(ln) || isOl(ln)
      || (isTableRowLine(ln) && i + 1 < lines.length && isTableSepLine(lines[i + 1]))
    );

    while (i < lines.length) {
      let line = lines[i];
      if (!String(line).trim()) { i += 1; continue; }

      if (isCodePh(line)) {
        out.push(restorePh(String(line).trim()));
        i += 1;
        continue;
      }

      if (isTableRowLine(line) && i + 1 < lines.length && isTableSepLine(lines[i + 1])) {
        const headerCells = splitTableCells(line);
        const aligns = splitTableCells(lines[i + 1]).map(tableColAlign);
        i += 2;
        const head = headerCells.map((c, j) => {
          const al = aligns[j] || 'left';
          const st = al !== 'left' ? ` style="text-align:${al}"` : '';
          return `<th${st}>${formatInline(c)}</th>`;
        }).join('');
        const bodyRows = [];
        while (i < lines.length && isTableRowLine(lines[i]) && !isTableSepLine(lines[i])) {
          const cells = splitTableCells(lines[i]);
          const tds = headerCells.map((_, j) => {
            const al = aligns[j] || 'left';
            const st = al !== 'left' ? ` style="text-align:${al}"` : '';
            return `<td${st}>${formatInline(cells[j] ?? '')}</td>`;
          }).join('');
          bodyRows.push(`<tr>${tds}</tr>`);
          i += 1;
        }
        out.push(
          `<div class="md-table-wrap"><table class="md-table"><thead><tr>${head}</tr></thead>`
          + `<tbody>${bodyRows.join('')}</tbody></table></div>`
        );
        continue;
      }

      const hm = line.match(/^(#{1,4})\s+(.+)$/);
      if (hm) {
        const level = hm[1].length;
        out.push(`<div class="md-h md-h${level}">${formatInline(hm[2])}</div>`);
        i += 1;
        continue;
      }

      if (isQuote(line)) {
        const ql = [];
        while (i < lines.length && /^>\s?/.test(lines[i])) {
          ql.push(lines[i].replace(/^>\s?/, ''));
          i += 1;
        }
        const inner = ql.map((q) => `<p class="md-p">${formatInline(q)}</p>`).join('');
        out.push(`<blockquote class="md-quote">${inner}</blockquote>`);
        continue;
      }

      if (isTask(line)) {
        const items = [];
        while (i < lines.length && /^[-*+]\s+\[[ xX]\]\s+/.test(lines[i])) {
          const m = lines[i].match(/^[-*+]\s+\[([ xX])\]\s+(.+)$/);
          const done = m && m[1].toLowerCase() === 'x';
          const mark = done ? '☑' : '☐';
          items.push(
            `<li class="md-task"><span class="md-check">${mark}</span>${formatInline(m ? m[2] : '')}</li>`
          );
          i += 1;
        }
        out.push(`<ul class="md-ul md-tasks">${items.join('')}</ul>`);
        continue;
      }

      if (isUlTop(line) || isUlNest(line)) {
        const renderUl = (depth) => {
          const items = [];
          while (i < lines.length) {
            const ln = lines[i];
            if (depth === 0 && (isUlTop(ln) || isUlNest(ln))) {
              const content = isUlNest(ln)
                ? ln.replace(/^  [-*+]\s+/, '')
                : ln.replace(/^[-*+]\s+/, '');
              i += 1;
              let nested = '';
              if (i < lines.length && isUlNest(lines[i]) && !isUlTop(lines[i])) {
                nested = renderUl(1);
              }
              items.push(`<li>${formatInline(content)}${nested}</li>`);
              continue;
            }
            if (depth === 1 && isUlNest(ln)) {
              const content = ln.replace(/^  [-*+]\s+/, '');
              i += 1;
              items.push(`<li>${formatInline(content)}</li>`);
              continue;
            }
            break;
          }
          return `<ul class="md-ul${depth ? ' md-ul-nest' : ''}">${items.join('')}</ul>`;
        };
        out.push(renderUl(0));
        continue;
      }

      if (isOl(line)) {
        const items = [];
        while (i < lines.length && /^\d+\.\s+/.test(lines[i])) {
          items.push(`<li>${formatInline(lines[i].replace(/^\d+\.\s+/, ''))}</li>`);
          i += 1;
        }
        out.push(`<ol class="md-ol">${items.join('')}</ol>`);
        continue;
      }

      if (isHr(line)) {
        out.push('<hr class="md-hr">');
        i += 1;
        continue;
      }

      const para = [];
      while (i < lines.length && String(lines[i]).trim() && !isBlockStart(lines[i])) {
        para.push(formatInline(lines[i]));
        i += 1;
      }
      if (para.length) out.push(`<p class="md-p">${para.join('<br>')}</p>`);
    }
    return restorePh(out.join(''));
  }

  window.__tetherFormatMd = formatAgentHtml;

  function stripToolCmdPrefix(cmd) {
    let s = String(cmd || '');
    s = s.replace(/^(?:cd\s+(?:"[^"]*"|'[^']*'|[^\s&]+)\s*&&\s*)+/gi, '');
    return s.trim() || String(cmd || '').trim();
  }

  function toolStatClass(it) {
    if (it.isError || /error|failed/i.test(it.stat || '')) return ' bad';
    const st = String(it.stat || '');
    if (/exit\s+0/i.test(st)) return ' ok';
    if (it.statOk && (/exit\s+\d+/i.test(st) || /[+\u2212−-]\d+/.test(st))) return ' ok';
    return '';
  }

  function formatToolBodyHtml(body, opts) {
    const lines = String(body || '').split('\n');
    const maxLines = opts?.full ? 0 : (opts?.maxLines ?? 0);
    let slice = lines;
    let more = 0;
    if (maxLines > 0 && lines.length > maxLines) {
      slice = lines.slice(0, maxLines);
      more = lines.length - maxLines;
    }
    const html = slice.map((line) => {
      const esc = escapeHtml(line);
      if (/^[✓✔√]/.test(line) || (/passed/i.test(line) && !/failed/i.test(line))) return `<span class="ok">${esc}</span>`;
      if (/^[✗✖×]/.test(line) || /^X\s/.test(line) || /failed|error|expected .+ received/i.test(line)) return `<span class="bad">${esc}</span>`;
      if (/^[+＋]\s|^diff --git|\+\+\+ /.test(line)) return `<span class="ok">${esc}</span>`;
      if (/^[-−]\s|^--- /.test(line)) return `<span class="dim">${esc}</span>`;
      if (/Test Files|RUN |FAIL |PASS /i.test(line)) {
        return esc.replace(/(failed)/gi, '<span class="bad">$1</span>').replace(/(passed)/gi, '<span class="ok">$1</span>');
      }
      if (/warn|warning|approval required/i.test(line)) return `<span class="warn">${esc}</span>`;
      return esc;
    }).join('\n');
    if (more > 0) {
      return `${html}\n<span class="dim tool-body-more">… 还有 ${more} 行（点击展开）</span>`;
    }
    return html;
  }

  function formatLogMsgHtml(line) {
    let msg = escapeHtml(line.msg || '');
    msg = msg.replace(/^✓/, '<span class="ok">✓</span>').replace(/^✗|^✖/, '<span class="bad">✗</span>')
      .replace(/^⚠/, '<span class="warn">⚠</span>').replace(/^✎/, '<span class="warn">✎</span>');
    msg = msg.replace(/(\+\d+)/g, '<span class="ok">$1</span>').replace(/([−-]\d+)/g, '<span class="bad">$1</span>');
    return msg;
  }

  function riskLabel(risk) {
    if (risk === 'high') return '高风险';
    if (risk === 'low') return '低风险';
    return '需确认';
  }

  function riskClass(risk) {
    if (risk === 'high') return 'high';
    if (risk === 'low') return 'low';
    return 'mid';
  }

  function toolColor(tool) {
    return tool === 'cursor' ? 'var(--steel)' : 'var(--clay)';
  }

  function originChipHtml(s) {
    if (s?.tool !== 'cursor') return '';
    if (s.origin === 'subagent') return '<span class="origin-chip">子 Agent</span>';
    if (s.origin === 'tether' || s.origin === 'dispatched') return '<span class="origin-chip">Tether</span>';
    return '';
  }

  function cursorModelLabel(s) {
    if (s?.tool !== 'cursor') return s?.model || '';
    if (s.origin === 'ide' || String(s.id || '').startsWith('cursor-acp:')) return 'Cursor IDE';
    if (s.origin === 'subagent') return '子 Agent · 只读';
    if (s.origin === 'tether' || s.origin === 'dispatched') return 'Tether';
    if (s.origin === 'cli') return 'Cursor CLI';
    return s.model || 'Cursor Agent';
  }

  function bootstrapSession(sessionId) {
    const sessions = state.bootstrap?.sessions || [];
    for (const s of sessions) {
      if (s.id === sessionId) return s;
      for (const c of s.children || []) {
        if (c.id === sessionId) return c;
      }
    }
    return null;
  }

  const READONLY_CHILD_REASON = '这是只读的派发/子 Agent 会话，不能直接发送。请在父会话里下达指令。';

  function sessionSearchHay(s) {
    return [s.title, s.model, s.gitBranch, s.workspace, s.cwd, s.last?.text].join(' ').toLowerCase();
  }

  function isDraftSessionTitle(s) {
    const t = String(s?.title || '').trim();
    if (t.startsWith('Draft:')) return true;
    if (s?.hasConversation === false) return true;
    return false;
  }

  function childOriginBadge(c) {
    if (c.origin === 'subagent') return '子 Agent · 只读';
    if (c.origin === 'dispatched') return '派发';
    return '只读';
  }

  function hasGitBranch(branch) {
    const b = String(branch || '').trim();
    return b.length > 0 && b !== '—';
  }

  function resolveDisplayBranch(timelineBranch, sessionId) {
    if (hasGitBranch(timelineBranch)) return timelineBranch;
    const boot = bootstrapSession(sessionId);
    return hasGitBranch(boot?.gitBranch) ? boot.gitBranch : null;
  }

  function sessionBarHtml(t) {
    const branch = resolveDisplayBranch(t.gitBranch, t.sessionId);
    const parts = [];
    if (branch) parts.push(`<span class="branch">${escapeHtml(branch)}</span>`);
    if (parts.length) parts.push('<span class="dot-sep"></span>');
    parts.push(`<span class="live-text${t.live ? '' : ' offline'}"><i></i>${t.live ? '运行中' : '离线'}</span>`);
    parts.push(`<span class="sync">${t.canSend ? '已连接 · 可发送' : '只读 · 桌面未在线'}</span>`);
    return parts.join('');
  }

  function toolIcon(tool) {
    if (tool === 'cursor') {
      return '<svg width="16" height="16" viewBox="0 0 24 24" fill="none"><path d="M5 3l14 8-7 1.6L9.5 20z" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/></svg>';
    }
    return '<svg width="17" height="17" viewBox="0 0 24 24" fill="none"><path d="M12 2.5v19M2.5 12h19M4.9 4.9l14.2 14.2M19.1 4.9 4.9 19.1" stroke="currentColor" stroke-width="1.35" stroke-linecap="round"/></svg>';
  }

  function approvalActionsHtml(ap) {
    const id = escapeHtml(ap.id);
    if (ap.risk === 'high') {
      return `<div class="ap-actions wrap" data-approval-actions="${id}">
          <button type="button" class="btn primary" data-approve-id="${id}" data-approve="deny">拒绝</button>
          <button type="button" class="btn ghost" data-approve-id="${id}" data-approve="allow" data-high-allow="1" data-hold="800">允许执行</button>
          <button type="button" class="btn link" data-approve-id="${id}" data-approve="always" data-high-always="1" data-hold="800">始终允许</button>
        </div>`;
    }
    return `<div class="ap-actions wrap" data-approval-actions="${id}">
        <button type="button" class="btn ghost" data-approve-id="${id}" data-approve="deny">拒绝</button>
        <button type="button" class="btn primary" data-approve-id="${id}" data-approve="allow">允许一次</button>
        <button type="button" class="btn link" data-approve-id="${id}" data-approve="always">始终允许</button>
      </div>`;
  }

  function resetHighRiskActions(card, apId) {
    const timer = state.highRiskTimers.get(apId);
    if (timer) { clearInterval(timer); state.highRiskTimers.delete(apId); }
    const ap = pendingList().find((a) => a.id === apId)
      || (state.timeline?.approvals || []).find((a) => a.id === apId);
    if (!ap || !card) return;
    const box = card.querySelector('[data-approval-actions]');
    if (box) box.outerHTML = approvalActionsHtml(ap);
  }

  function lookupApproval(id) {
    return pendingList().find((a) => a.id === id)
      || (state.timeline?.approvals || []).find((a) => a.id === id)
      || null;
  }

  function approvalRiskOf(id, card) {
    return card?.dataset?.risk || lookupApproval(id)?.risk || '';
  }

  function enterHighRiskConfirm(card, apId, decision = 'allow') {
    const box = card?.querySelector('[data-approval-actions]');
    if (!box) return;
    const prev = state.highRiskTimers.get(apId);
    if (prev) { clearInterval(prev); state.highRiskTimers.delete(apId); }
    const resolved = decision === 'always' ? 'always' : 'allow';
    const label = resolved === 'always' ? '确认始终允许' : '确认执行';
    let left = 3;
    box.innerHTML = `
      <button type="button" class="btn primary" data-approve-id="${escapeHtml(apId)}" data-approve="${resolved}" data-high-confirm="1">${label}（${left}s）</button>
      <button type="button" class="btn ghost" data-high-cancel="${escapeHtml(apId)}">取消</button>`;
    const confirmBtn = box.querySelector('[data-high-confirm]');
    const started = Date.now();
    const tick = setInterval(() => {
      left = Math.max(0, 3 - Math.floor((Date.now() - started) / 1000));
      if (left <= 0) {
        clearInterval(tick);
        state.highRiskTimers.delete(apId);
        resetHighRiskActions(card, apId);
        return;
      }
      if (confirmBtn) confirmBtn.textContent = `${label}（${left}s）`;
    }, 250);
    state.highRiskTimers.set(apId, tick);
  }

  function stateLabel(s) {
    if (s.state === 'live') return '<span class="s-state run"><i></i>运行中</span>';
    if (s.state === 'wait') return '<span class="s-state wait"><i></i>待审批</span>';
    if (s.state === 'failed') return '<span class="s-state fail"><i></i>失败</span>';
    if (s.state === 'done') return '<span class="s-state done"><i></i>已完成</span>';
    return '<span class="s-state idle"><i></i>空闲</span>';
  }

  function sessionGroup(stateKey) {
    if (stateKey === 'live' || stateKey === 'running') return 'live';
    if (stateKey === 'wait') return 'wait';
    if (stateKey === 'failed') return 'fail';
    if (stateKey === 'done') return 'done';
    return 'idle';
  }

  /** 会话所属仓库名：后端 repo 字段（git 根目录 basename）优先 */
  function repoOf(s) {
    if (s?.repo) return String(s.repo);
    const p = String(s?.workspace || s?.cwd || '');
    const seg = p.split(/[\\/]/).filter(Boolean).pop();
    return seg || 'other';
  }

  /** DOM / itemsByKey 主键：禁止用列表 index，避免增量推送时键漂移导致详情串台 */
  function itemKey(it) {
    if (it?.id) return String(it.id);
    if (it?.messageId) return `msg:${it.messageId}`;
    if (it?._i != null) return `local:${it._i}`;
    const text = String(it.text || it.body || it.cmd || '').slice(0, 200);
    return `${it.kind || 'x'}:${hashId(text)}`;
  }

  function cssAttr(value) {
    const raw = String(value || '');
    if (window.CSS && typeof CSS.escape === 'function') return CSS.escape(raw);
    return raw.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  }

  function findPrevItem(it) {
    if (!it) return null;
    if (it.id) {
      for (const v of state.itemsByKey.values()) {
        if (v.id === it.id && v.kind === it.kind) return v;
      }
    }
    if (it.kind === 'agent' && it.text) {
      const text = String(it.text);
      const ordered = sortedThreadItems();
      const last = ordered.length ? ordered[ordered.length - 1] : null;
      if (last && last.kind === 'agent' && String(last.text || '') === text) return last;
    }
    if (it.messageId) {
      const mk = `msg:${it.messageId}`;
      const hit = state.itemsByKey.get(mk);
      if (hit) return hit;
      for (const v of state.itemsByKey.values()) {
        if (v.messageId === it.messageId && v.kind === it.kind) return v;
      }
    }
    if (it._i != null) {
      const lk = `local:${it._i}`;
      const hit = state.itemsByKey.get(lk);
      if (hit && hit.kind === it.kind) return hit;
    }
    if (it.kind === 'thinking' && it.status === 'streaming') {
      for (const v of state.itemsByKey.values()) {
        if (v.kind === 'thinking' && v.status === 'streaming') return v;
      }
    }
    return null;
  }

  let cacheDbPromise = null;

  function cacheDb() {
    if (cacheDbPromise) return cacheDbPromise;
    cacheDbPromise = new Promise((resolve, reject) => {
      if (!window.indexedDB) {
        reject(new Error('no idb'));
        return;
      }
      const req = indexedDB.open('tether-cache', 1);
      const timer = setTimeout(() => reject(new Error('idb timeout')), 300);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
      };
      req.onsuccess = () => {
        clearTimeout(timer);
        resolve(req.result);
      };
      req.onerror = () => {
        clearTimeout(timer);
        reject(req.error);
      };
      req.onblocked = () => {
        clearTimeout(timer);
        reject(new Error('idb blocked'));
      };
    }).catch((err) => {
      cacheDbPromise = null;
      throw err;
    });
    return cacheDbPromise;
  }

  async function cacheGet(key) {
    try {
      const db = await cacheDb();
      return await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('idb timeout')), 300);
        const tx = db.transaction('kv', 'readonly');
        const req = tx.objectStore('kv').get(key);
        req.onsuccess = () => {
          clearTimeout(timer);
          resolve(req.result || null);
        };
        req.onerror = () => {
          clearTimeout(timer);
          reject(req.error);
        };
      });
    } catch {
      return null;
    }
  }

  async function cachePut(key, value) {
    try {
      const db = await cacheDb();
      await new Promise((resolve, reject) => {
        const tx = db.transaction('kv', 'readwrite');
        tx.objectStore('kv').put(value, key);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    } catch { /* 缓存失败不影响打开会话 */ }
  }

  function rememberTimelineCache() {
    if (!state.sessionId || !state.itemsByKey.size) return;
    const items = sortedThreadItems().slice(-160).map((it) => {
      const copy = { ...it };
      delete copy._sid;
      return copy;
    });
    cachePut(`tl:${state.sessionId}`, {
      sessionId: state.sessionId,
      title: state.timelineMeta.title,
      model: state.timelineMeta.model,
      tool: state.timelineMeta.tool,
      state: state.timelineMeta.state,
      live: state.timelineMeta.live,
      canSend: state.timelineMeta.canSend,
      items,
      savedAt: Date.now(),
    });
  }

  function hashId(s) {
    let h = 0;
    const x = String(s);
    for (let i = 0; i < x.length; i += 1) h = ((h << 5) - h) + x.charCodeAt(i);
    return `h${Math.abs(h)}`;
  }

  function rememberTitles() {
    document.querySelectorAll('.swipe[data-group] .s-name').forEach((el) => {
      if (!el.dataset.raw) el.dataset.raw = el.textContent;
    });
  }

  function highlightTitle(el, q) {
    const raw = el.dataset.raw || el.textContent;
    if (!q) { el.textContent = raw; return; }
    const idx = raw.toLowerCase().indexOf(q.toLowerCase());
    if (idx < 0) { el.textContent = raw; return; }
    el.innerHTML = '';
    el.appendChild(document.createTextNode(raw.slice(0, idx)));
    const mark = document.createElement('mark');
    mark.textContent = raw.slice(idx, idx + q.length);
    el.appendChild(mark);
    el.appendChild(document.createTextNode(raw.slice(idx + q.length)));
  }

  function formatSessionLastHtml(s) {
    let raw = (s.last?.text || '').trim() || (s.title || '').trim();
    if (s.state !== 'live' && s.state !== 'running') {
      raw = raw.replace(/^正在运行 /, '上次运行 ').replace(/^正在读取 /, '上次读取 ');
    }
    const esc = escapeHtml(raw);
    if (s.last?.kind === 'tool' && esc) {
      return `<div class="s-last"><span class="mono">${esc}</span></div>`;
    }
    return `<div class="s-last">${esc}</div>`;
  }

  function closeSheets(opts = {}) {
    const had = document.querySelector('.sheet.on');
    document.querySelectorAll('.sheet').forEach((s) => s.classList.remove('on'));
    if (had && !opts.skipHistory && history.state?.sheet) {
      try { history.back(); } catch { /* */ }
    }
  }

  function openSheet(name) {
    document.querySelectorAll('.sheet').forEach((s) => s.classList.remove('on'));
    const el = document.getElementById(`sheet-${name}`);
    if (el) el.classList.add('on');
    try {
      history.pushState({ screen: state.currentScreen, sheet: name }, '', `#${state.currentScreen}`);
    } catch { /* */ }
    // 打开时按需加载真实数据
    if (name === 'usage') loadUsage().catch(() => {});
    if (name === 'more') loadMoreSheet().catch(() => {});
    if (name === 'search') loadSearchSheet().catch(() => {});
    if (name === 'searchsession') loadSessionSearch().catch(() => {});
    if (name === 'audit') loadAuditSheet().catch(() => {});
    if (name === 'pair') loadPairSheet().catch(() => {});
    if (name === 'slash') loadSlashSheet().catch(() => {});
    if (name === 'rename') {
      const inp = document.getElementById('renameInput');
      if (inp) inp.value = state.timelineMeta.title || '';
    }
    if (name === 'commit') loadCommitSheet().catch(() => {});
    if (name === 'newbranch') loadNewBranchSheet().catch(() => {});
    if (name === 'model') loadModelSheetOptions().catch(() => {});
    if (name === 'repo-files') loadRepoFiles('').catch(() => {});
  }

  let repoFileSearchTimer = null;
  async function loadRepoFiles(q) {
    const list = document.getElementById('repoFileList');
    if (!list || !state.sessionId) return;
    list.replaceChildren();
    const loading = document.createElement('div');
    loading.className = 'sheet-sub';
    loading.textContent = '加载中…';
    list.appendChild(loading);
    try {
      const d = await api(`/api/sessions/${encodeURIComponent(state.sessionId)}/files?q=${encodeURIComponent(q || '')}`);
      list.replaceChildren();
      if (d.ok === false) {
        list.textContent = d.reason || '无法列出文件';
        return;
      }
      (d.files || []).forEach((f) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'opt';
        btn.dataset.pickRepoFile = f.path;
        btn.innerHTML = `<span class="om"><b>${escapeHtml(f.path)}</b><span>仓库文件</span></span>`;
        list.appendChild(btn);
      });
      if (!d.files?.length) list.textContent = '无匹配文件';
    } catch (e) {
      list.textContent = e.message || String(e);
    }
  }

  function openRepoFileSheet() {
    if (!state.sessionId) { toast('先选择会话'); return; }
    const si = document.getElementById('repoFileSearch');
    if (si) si.value = '';
    openSheet('repo-files');
  }

  function copyText(text) {
    const s = String(text || '');
    if (navigator.clipboard?.writeText) {
      return navigator.clipboard.writeText(s).catch(() => fallbackCopy(s));
    }
    return Promise.resolve(fallbackCopy(s));
  }

  function fallbackCopy(s) {
    try {
      const ta = document.createElement('textarea');
      ta.value = s;
      ta.style.cssText = 'position:fixed;opacity:0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    } catch { /* */ }
  }

  let confirmFn = null;
  function setConfirm(title, text, fn) {
    const t = document.getElementById('confirmTitle');
    const d = document.getElementById('confirmText');
    if (t) t.textContent = title;
    if (d) d.textContent = text;
    confirmFn = fn;
  }

  function pingOnce() {
    const el = document.getElementById('pingText');
    if (el) el.textContent = '…';
    const t0 = performance.now();
    fetch(`${APP_BASE}/api/ping?_=${Date.now()}`, { headers: { Authorization: `Bearer ${TOKEN}` }, cache: 'no-store' })
      .then((r) => r.json())
      .then(() => {
        const rtt = Math.round(performance.now() - t0);
        state.rttMs = rtt;
        if (el) el.textContent = `${rtt}ms`;
        toast(`延迟 ${rtt}ms`);
      })
      .catch(() => { if (el) el.textContent = '失败'; });
  }

  function go(id, opts = {}) {
    const screenEl = document.getElementById('screen');
    const panels = document.querySelectorAll('.panel');
    let found = false;
    panels.forEach((p) => {
      const on = p.getAttribute('data-screen') === id;
      p.classList.toggle('active', on);
      if (on) found = true;
    });
    if (!found) return;
    if (!opts.skipPush && id !== state.currentScreen) {
      try {
        const hist = { screen: id };
        const url = `#${id}`;
        if (opts.replace) history.replaceState(hist, '', url);
        else history.pushState(hist, '', url);
      } catch { /* */ }
    }
    if (id === 'repo' && state.currentScreen !== 'repo') {
      state.repoReturn = ['detail', 'diff', 'subagents', 'terminal'].includes(state.currentScreen)
        ? state.currentScreen
        : 'sessions';
    }
    state.currentScreen = id;
    screenEl?.classList.toggle('immersive', !!IMMERSIVE[id]);
    const tab = TAB_MAP[id] || 'sessions';
    document.querySelectorAll('.tab[data-go]').forEach((t) => {
      t.classList.toggle('on', t.getAttribute('data-go') === tab);
    });
    const panel = document.querySelector(`.panel[data-screen="${id}"]`);
    const sc = panel?.querySelector('.scroll');
    if (sc) sc.scrollTop = 0;
    closeSheets({ skipHistory: true });
    if (SESSION_SCREENS.has(id)) {
      if (state.sessionId) watchSession(state.sessionId);
    } else {
      unwatchSession();
    }
    if (id === 'detail') ensureSessionDetail();
    if (id === 'diff') loadDiff().catch((e) => toast(e.message));
    if (id === 'subagents') loadSubagents().catch((e) => toast(e.message));
    if (id === 'repo') {
      const back = document.getElementById('repoBack');
      if (back) back.setAttribute('data-go', state.repoReturn || 'sessions');
      loadRepos().catch((e) => toast(e.message));
    }
    if (id === 'terminal') renderTerminalFromTimeline();
    if (id === 'new') loadNewForm().catch((e) => toast(e.message));
    if (id === 'inbox') renderInbox();
    if (id === 'machine') renderMachinePage();
    if (id === 'settings') {
      loadAuditSnippet().catch(() => {});
      loadSettingsConnect().catch(() => {});
    }
  }

  window.tetherGo = go;

  window.__tetherOnBack = function () {
    const open = document.querySelector('.sheet.on');
    if (open) {
      closeSheets({ skipHistory: true });
      if (history.state?.sheet) {
        try { history.back(); } catch { /* */ }
      }
      return true;
    }

    const active = document.querySelector('.panel.active');
    const cur = active && active.getAttribute('data-screen');
    const PARENT = {
      detail: 'sessions', diff: 'detail', subagents: 'detail', terminal: 'detail',
      repo: state.repoReturn || 'sessions', new: 'sessions',
      inbox: 'sessions', machine: 'sessions', settings: 'sessions',
    };
    if (cur && cur !== 'sessions') {
      if (history.state && history.state.screen === cur && !history.state.sheet) {
        try { history.back(); return true; } catch { /* */ }
      }
      go(PARENT[cur] || 'sessions', { replace: true });
      return true;
    }
    return false;
  };

  function detailScrollEl() {
    return document.getElementById('detailScroll') || document.querySelector('.panel[data-screen="detail"] .scroll');
  }

  function detailNearBottom() {
    const el = detailScrollEl();
    if (!el) return true;
    return el.scrollHeight - el.scrollTop - el.clientHeight < 80;
  }

  function updateDetailFab() {
    const fab = document.getElementById('detailFab') || document.getElementById('detailScrollFab');
    if (!fab) return;
    const near = detailNearBottom();
    state.detailNearBottom = near;
    const immersive = document.getElementById('screen')?.classList.contains('immersive');
    if (!immersive || near) {
      fab.classList.remove('show', 'has-new');
      fab.hidden = true;
      if (near) state.detailFabHasNew = false;
      return;
    }
    fab.classList.add('show');
    fab.hidden = false;
    fab.classList.toggle('has-new', state.detailFabHasNew);
  }

  function scrollDetailBottom(smooth) {
    const el = detailScrollEl();
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
    state.detailNearBottom = true;
    state.detailFabHasNew = false;
    updateDetailFab();
  }

  function updateInboxBadge() {
    const n = pendingCount() + waitInputCount();
    const badge = document.getElementById('inboxBadge');
    if (badge) {
      badge.textContent = String(n);
      badge.style.display = n > 0 ? '' : 'none';
    }
  }

  function renderMstrip() {
    const m = state.bootstrap?.machine;
    const elName = document.getElementById('mstripName');
    const elSub = document.getElementById('mstripSub');
    const elStats = document.getElementById('mstripStats');
    if (!m) return;
    if (elName) elName.textContent = m.name || '本机';
    if (elSub) elSub.textContent = m.sub || `${m.platform || ''} · ${m.latencyMs || 0}ms`;
    if (elStats) {
      elStats.innerHTML = `<span><b>${liveCount()}</b>运行</span><span><b>${pendingCount()}</b>待审批</span>`;
    }
  }

  function renderStateChips() {
    const host = document.getElementById('stateChips');
    if (!host) return;
    const sessions = (state.bootstrap?.sessions || []).filter((s) => !s.archived);
    const counts = { all: sessions.length, live: 0, wait: 0, idle: 0, done: 0, failed: 0 };
    sessions.forEach((s) => {
      if (counts[s.state] != null) counts[s.state] += 1;
      else counts.idle += 1;
    });
    const items = [
      ['all', '全部', counts.all],
      ['live', '运行中', counts.live],
      ['wait', '待审批', counts.wait],
      ['idle', '空闲', counts.idle],
      ['done', '已完成', counts.done],
      ['failed', '失败', counts.failed],
    ];
    host.replaceChildren();
    items.forEach(([id, label, n]) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'chip' + (state.filters.state === id ? ' on' : '') + (id === 'wait' && n ? ' warn' : '');
      b.dataset.filter = id;
      b.innerHTML = `${label} <span>${n}</span>`;
      host.appendChild(b);
    });
  }

  function renderRepoChips() {
    const host = document.getElementById('repoChips');
    if (!host) return;
    const sessions = (state.bootstrap?.sessions || []).filter((s) => !s.archived);
    const repos = new Map();
    sessions.forEach((s) => {
      const r = repoOf(s);
      if (!r || r === '—' || r === 'other') return;
      repos.set(r, (repos.get(r) || 0) + 1);
    });
    const entries = [...repos.entries()].sort((a, b) => b[1] - a[1]);
    const VISIBLE = 6;
    const showAll = state.repoChipsExpanded || entries.length <= VISIBLE;
    host.replaceChildren();
    const allBtn = document.createElement('button');
    allBtn.type = 'button';
    allBtn.className = 'chip' + (state.filters.repo === 'all' ? ' on' : '');
    allBtn.dataset.repo = 'all';
    allBtn.textContent = '全部仓库';
    host.appendChild(allBtn);
    const list = showAll ? entries : entries.slice(0, VISIBLE);
    list.forEach(([name, n]) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'chip' + (state.filters.repo === name ? ' on' : '');
      b.dataset.repo = name;
      b.innerHTML = `${escapeHtml(name)} <span>${n}</span>`;
      host.appendChild(b);
    });
    if (!showAll && entries.length > VISIBLE) {
      const more = document.createElement('button');
      more.type = 'button';
      more.className = 'chip';
      more.dataset.repoMore = '1';
      more.textContent = `更多仓库 +${entries.length - VISIBLE}`;
      host.appendChild(more);
    }
  }

  function filteredSessions() {
    const q = state.filters.q.trim().toLowerCase();
    return (state.bootstrap?.sessions || []).filter((s) => {
      if (s.archived || isDraftSessionTitle(s)) return false;
      const childHay = (s.children || [])
        .filter((c) => !isDraftSessionTitle(c))
        .map((c) => sessionSearchHay(c))
        .join(' ');
      if (state.filters.state !== 'all' && s.tool !== 'group') {
        const selfOk = s.state === state.filters.state;
        const childOk = (s.children || []).some((c) => c.state === state.filters.state);
        if (!selfOk && !childOk) return false;
      }
      if (state.filters.repo !== 'all' && s.tool !== 'group' && repoOf(s) !== state.filters.repo) {
        const childRepo = (s.children || []).some((c) => repoOf(c) === state.filters.repo);
        if (!childRepo) return false;
      }
      if (!q) return true;
      const hay = `${sessionSearchHay(s)} ${childHay}`;
      return hay.includes(q);
    }).sort((a, b) => {
      const ta = Number(a.lastActivityMs || a.updatedAt || 0);
      const tb = Number(b.lastActivityMs || b.updatedAt || 0);
      if (ta !== tb) return tb - ta;
      return String(a.title || '').localeCompare(String(b.title || ''));
    });
  }

  function bindSwipeActions(swipe, s) {
    if (swipe.dataset.bound) return;
    swipe.dataset.bound = '1';
    let startX = 0;
    let open = false;
    const card = swipe.querySelector('.session');
    swipe.addEventListener('pointerdown', (e) => { startX = e.clientX; });
    swipe.addEventListener('pointerup', (e) => {
      const dx = e.clientX - startX;
      if (dx < -40) { swipe.classList.add('open'); open = true; }
      else if (dx > 40) swipe.classList.remove('open');
    });
    card?.addEventListener('click', (e) => {
      if (swipe.classList.contains('open')) {
        swipe.classList.remove('open');
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      openSession(s.id);
    });
    bindLongPress(card, 550, () => {
      state.sessMenuId = s.id;
      const sub = document.querySelector('#sheet-sessmenu .sheet-sub');
      if (sub) sub.textContent = s.title || s.id;
      const muteBtn = document.querySelector('#sessmenuMute b');
      if (muteBtn) muteBtn.textContent = s.muted ? '取消静音' : '静音通知';
      openSheet('sessmenu');
    });
  }

  function bindLongPress(el, ms, cb) {
    if (!el) return;
    let timer = null;
    const start = () => { timer = setTimeout(() => cb(el), ms); };
    const cancel = () => clearTimeout(timer);
    el.addEventListener('pointerdown', start);
    el.addEventListener('pointerup', cancel);
    el.addEventListener('pointerleave', cancel);
    el.addEventListener('pointercancel', cancel);
  }

  function renderSessions() {
    const host = document.getElementById('sessionList');
    if (!host) return;
    rememberTitles();
    host.replaceChildren();
    const list = filteredSessions();
    const groups = { live: [], wait: [], idle: [], done: [], fail: [] };
    list.forEach((s) => groups[sessionGroup(s.state)].push(s));

    const labels = { live: '运行中', wait: '待审批', idle: '空闲', done: '已完成', fail: '失败' };
    const FOLD = 8;
    let any = false;
    ['live', 'wait', 'idle', 'done', 'fail'].forEach((g) => {
      const arr = groups[g];
      if (!arr.length) return;
      any = true;
      const lab = document.createElement('div');
      lab.className = 'section-label';
      lab.innerHTML = `<span>${labels[g]}</span><span>${arr.length}</span>`;
      host.appendChild(lab);
      const foldable = (g === 'done' || g === 'idle') && arr.length > FOLD;
      const expanded = g === 'done' ? state.expandedDone : state.expandedIdle;
      const visible = foldable && !expanded ? arr.slice(0, FOLD) : arr;
      visible.forEach((s) => {
        const children = (s.children || []).filter((c) => !isDraftSessionTitle(c));
        const swipe = document.createElement('div');
        swipe.className = 'swipe' + (s.tool === 'group' ? ' group-fold' : '');
        swipe.dataset.group = g;
        swipe.dataset.sessionId = s.id;
        const branchFoot = hasGitBranch(s.gitBranch) ? `<span class="branch">${escapeHtml(s.gitBranch)}</span>` : '';
        const isGroup = s.tool === 'group';
        const toolLine = isGroup
          ? 'Tether · 派发归档'
          : `${s.tool === 'cursor' ? 'Cursor' : 'Claude'} · ${escapeHtml(cursorModelLabel(s))}${originChipHtml(s)}`;
        const kidsHtml = children.length
          ? `<button type="button" class="session-children-toggle" data-toggle-children="${escapeHtml(s.id)}">${children.length} 个子项 ${state.expandedChildGroups.has(s.id) ? '▴' : '▾'}</button>
            <div class="session-children" ${state.expandedChildGroups.has(s.id) ? '' : 'hidden'}>
              ${children.map((c) => `<button type="button" class="session-child" data-session-child="${escapeHtml(c.id)}">
                <span class="child-badge">${escapeHtml(childOriginBadge(c))}</span>
                <span class="child-title">${escapeHtml(c.title)}</span>
                <span class="child-badge" style="margin-top:4px">${escapeHtml(c.rel || '')}</span>
              </button>`).join('')}
            </div>`
          : '';
        swipe.innerHTML = `
          <div class="swipe-acts">
            <button type="button" class="sw-act a" data-swipe-act="archive" aria-label="归档">归档</button>
            <button type="button" class="sw-act m" data-swipe-act="mute" aria-label="${s.muted ? '取消静音' : '静音'}">${s.muted ? '取消静音' : '静音'}</button>
            <button type="button" class="sw-act d" data-swipe-act="delete" aria-label="删除">删除</button>
          </div>
          <div class="session-wrap">
          <button type="button" class="session" style="--st:${toolColor(isGroup ? 'cursor' : s.tool)}">
            <div class="s-head">
              <span class="avatar">${toolIcon(isGroup ? 'cursor' : s.tool)}</span>
              <span class="s-title">
                <span class="s-name">${escapeHtml(s.title)}${s.muted ? '<span class="s-mute">已静音</span>' : ''}</span>
                <span class="s-meta">${toolLine}</span>
              </span>
              ${isGroup ? '' : stateLabel(s)}
            </div>
            ${isGroup ? '' : formatSessionLastHtml(s)}
            <div class="s-foot">${branchFoot}<span class="s-badges"><span class="s-time">${escapeHtml(s.rel || '')}</span></span></div>
          </button>
          ${kidsHtml}
          </div>`;
        const nameEl = swipe.querySelector('.s-name');
        if (nameEl) {
          const full = s.titleFull || s.title || '';
          nameEl.dataset.raw = s.title || '';
          if (full) nameEl.title = full;
        }
        if (nameEl && state.filters.q) highlightTitle(nameEl, state.filters.q);
        swipe.querySelectorAll('[data-session-child]').forEach((btn) => {
          btn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            openSession(btn.getAttribute('data-session-child'));
          });
        });
        swipe.querySelector('[data-toggle-children]')?.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          const id = e.currentTarget.getAttribute('data-toggle-children');
          if (state.expandedChildGroups.has(id)) state.expandedChildGroups.delete(id);
          else state.expandedChildGroups.add(id);
          renderSessions();
        });
        if (!isGroup) bindSwipeActions(swipe, s);
        else {
          const card = swipe.querySelector('.session');
          card?.addEventListener('click', (e) => {
            if (e.target.closest('[data-session-child],[data-toggle-children]')) return;
            const id = s.id;
            if (state.expandedChildGroups.has(id)) state.expandedChildGroups.delete(id);
            else state.expandedChildGroups.add(id);
            renderSessions();
          });
        }
        host.appendChild(swipe);
      });
      if (foldable) {
        const more = document.createElement('button');
        more.type = 'button';
        more.className = 'show-more-btn';
        more.dataset.foldGroup = g;
        more.textContent = expanded ? '收起' : `显示更多 ${arr.length - FOLD} 条`;
        host.appendChild(more);
      }
    });

    const empty = document.getElementById('listEmpty');
    if (empty) empty.style.display = any ? 'none' : '';
    updateInboxBadge();
  }

  async function patchSession(id, body) {
    return api(`/api/sessions/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  function renderDetailHead(t) {
    if (t?.sessionId && state.sessionId && !sameSid(t.sessionId, state.sessionId)) return;
    const name = document.getElementById('dhName')
      || document.querySelector('.panel[data-screen="detail"] .dh-name');
    const meta = document.getElementById('dhMeta')
      || document.querySelector('.panel[data-screen="detail"] .dh-meta');
    if (name) name.textContent = preferSessionTitle(t.title, t.sessionId || state.sessionId, state.timelineMeta.title) || '—';
    if (meta) {
      const boot = bootstrapSession(t.sessionId);
      meta.innerHTML = `<span class="tool-chip ${t.tool === 'cursor' ? 'cursor' : 'claude'}">${t.tool === 'cursor' ? 'Cursor' : 'Claude'}</span> ${escapeHtml(t.model || '')}${originChipHtml(boot || {})}`;
    }
    const ctxRepo = document.getElementById('ctxRepo');
    const ctxBranch = document.getElementById('ctxBranch');
    const ctxLive = document.getElementById('ctxLive');
    const ctxSync = document.getElementById('ctxSync');
    const boot = bootstrapSession(t.sessionId);
    if (ctxRepo) ctxRepo.textContent = repoOf(boot || { cwd: t.cwd }) || '—';
    if (ctxBranch) ctxBranch.textContent = resolveDisplayBranch(t.gitBranch, t.sessionId) || '—';
    if (ctxLive) {
      const running = t.state === 'running' || t.live;
      ctxLive.innerHTML = `<i></i>${running ? '运行中' : '空闲'}`;
      ctxLive.classList.toggle('live', !!running);
    }
    if (ctxSync) {
      if (state.rttMs != null) {
        ctxSync.textContent = `延迟 ${state.rttMs}ms`;
        ctxSync.classList.toggle('bad', state.rttMs > 600);
      } else {
        ctxSync.textContent = '测量中…';
        ctxSync.classList.remove('bad');
      }
    }
  }

  function renderInlineDiff(body) {
    const lines = String(body || '').split('\n');
    if (!lines.some((l) => /^[-+]/.test(l.trim()))) return '';
    return `<div class="idiff">${lines.map((line) => {
      const esc = escapeHtml(line);
      if (/^\+/.test(line)) return `<div class="add">${esc}</div>`;
      if (/^-/.test(line)) return `<div class="del">${esc}</div>`;
      return `<div class="ctx">${esc}</div>`;
    }).join('')}</div>`;
  }

  function displayThinking(text) {
    const raw = String(text || '');
    const trimmed = raw.trim();
    if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('"') && trimmed.endsWith('"'))) {
      try {
        const parsed = JSON.parse(trimmed);
        if (typeof parsed === 'string') return displayThinking(parsed);
        if (parsed && typeof parsed === 'object' && (parsed.text || parsed.thinking)) {
          return displayThinking(parsed.text || parsed.thinking);
        }
      } catch { /* */ }
    }
    return raw;
  }

  function thinkingHeadHtml(it) {
    if (it.status === 'streaming') {
      return '思考中 · 1s';
    }
    if (Number.isFinite(it.durationMs) && it.durationMs > 0) {
      const secs = Math.max(1, Math.round(it.durationMs / 1000));
      return `思考 · ${secs}s`;
    }
    return '思考';
  }

  function thinkingIsOpen(it) {
    const key = itemKey(it);
    if (it.status === 'streaming') return true;
    return !state.collapsedThinking.has(key);
  }

  function ensureThinkingHeadStart(headSpan) {
    if (!headSpan) return;
    if (!headSpan.dataset.start) headSpan.dataset.start = String(Date.now());
  }

  function stopThinkingTimer() {
    if (state.thinkingTimer) {
      clearInterval(state.thinkingTimer);
      state.thinkingTimer = null;
    }
  }

  function startThinkingTimer() {
    if (state.thinkingTimer) return;
    const thread = document.getElementById('thread');
    const streaming = thread?.querySelector('.thinking.streaming:not(.placeholder)');
    if (!streaming && state.timelineMeta.state !== 'running') return;
    state.thinkingTimer = setInterval(() => {
      if (state.timelineMeta.state !== 'running') {
        stopThinkingTimer();
        updateRunningPlaceholder();
        return;
      }
      const heads = thread?.querySelectorAll('.thinking.streaming:not(.placeholder) .thinking-head span:first-child') || [];
      heads.forEach((headSpan) => {
        ensureThinkingHeadStart(headSpan);
        const start = Number(headSpan.dataset.start) || Date.now();
        const s = Math.max(1, Math.floor((Date.now() - start) / 1000));
        headSpan.textContent = `思考中 · ${s}s`;
      });
      updateRunningPlaceholder();
    }, 1000);
  }

  function sortedThreadItems() {
    return [...state.itemsByKey.values()]
      .filter((it) => !it._sid || !state.sessionId || it._sid === state.sessionId)
      .sort((a, b) => (a._i ?? 0) - (b._i ?? 0));
  }

  function updateRunningPlaceholder() {
    const thread = document.getElementById('thread');
    if (!thread) return;
    thread.querySelector('.agent-running-placeholder')?.remove();
    const running = state.timelineMeta.state === 'running' || state.timelineMeta.state === 'wait';
    let el = thread.querySelector('.thinking.placeholder');
    if (!running) {
      el?.remove();
      return;
    }
    const items = sortedThreadItems();
    const last = items.length ? items[items.length - 1] : null;
    const lastKind = last?.kind || null;
    if (lastKind === 'thinking' && last.status === 'streaming') {
      el?.remove();
      return;
    }
    const label = currentActivityLabel(items);
    if (!el) {
      el = document.createElement('div');
      el.className = 'thinking streaming placeholder live-run';
      el.innerHTML = `<div class="thinking-head"><span class="run-spin" aria-hidden="true"></span><span>${escapeHtml(label)}</span><span class="run-dots" aria-hidden="true"><i></i><i></i><i></i></span></div>`;
    } else {
      el.classList.add('live-run');
      const span = el.querySelector('.thinking-head span:nth-child(2)') || el.querySelector('.thinking-head span:last-child');
      if (span) span.textContent = label;
    }
    const typing = thread.querySelector('.typing');
    if (typing) thread.insertBefore(el, typing);
    else thread.appendChild(el);
  }

  function currentActivityLabel(items) {
    const runningTool = [...items].reverse().find((it) => it.kind === 'tool' && it.stat === '进行中');
    const last = runningTool || (items.length ? items[items.length - 1] : null);
    if (!last) return 'Agent 正在处理…';
    if (last.kind === 'user') return '已收到消息，等待输出…';
    if (last.kind === 'thinking') return '正在思考…';
    if (last.kind === 'agent') return '正在输出回复…';
    if (last.kind === 'tool' && last.stat === '进行中') {
      const kind = String(last.toolKind || last.name || '工具').toUpperCase();
      const cmd = String(last.cmd || last.name || '').replace(/\s+/g, ' ').trim();
      return cmd ? `正在执行 ${kind} ${cmd}`.slice(0, 72) : `正在执行 ${kind}`;
    }
    return 'Agent 正在处理…';
  }

  function buildItemElement(it, tool) {
    if (it.kind === 'queue') {
      const el = document.createElement('div');
      el.className = 'msg user';
      el.style.opacity = '0.55';
      el.dataset.itemKey = itemKey(it);
      el.innerHTML = `<div class="msg-label">排队中</div><div class="bubble">${escapeHtml(it.text)}</div>`;
      return el;
    }
    if (it.kind === 'user') {
      const el = document.createElement('div');
      el.className = 'msg user' + (it._pending ? ' pending' : '');
      el.dataset.itemKey = itemKey(it);
      el.innerHTML = `<div class="msg-label">你${it.timeLabel ? ` · ${escapeHtml(it.timeLabel)}` : ''}</div><div class="bubble">${escapeHtml(it.text)}</div>`;
      return el;
    }
    if (it.kind === 'agent') {
      const el = document.createElement('div');
      el.className = 'msg agent';
      el.dataset.itemKey = itemKey(it);
      el.innerHTML = `<div class="msg-label">${tool === 'cursor' ? 'Cursor' : 'Claude'}</div><div class="agent-text">${formatAgentHtml(it.text)}</div>`;
      return el;
    }
    if (it.kind === 'thinking') {
      const open = thinkingIsOpen(it);
      const streaming = it.status === 'streaming';
      const el = document.createElement('div');
      el.className = 'thinking' + (open ? ' open' : '') + (streaming ? ' streaming' : '');
      el.dataset.itemKey = itemKey(it);
      const head = thinkingHeadHtml(it);
      const startAttr = streaming ? ` data-start="${Date.now()}"` : '';
      el.innerHTML = `
        <button type="button" class="thinking-head" data-thinking>
          <span${startAttr}>${head}</span><span class="thinking-toggle">${open ? '收起' : '展开'}</span>
        </button>
        <div class="thinking-body">${escapeHtml(displayThinking(it.text)).replace(/\n/g, '<br>')}</div>`;
      if (streaming) startThinkingTimer();
      return el;
    }
    if (it.kind === 'plan') {
      const el = document.createElement('div');
      el.className = 'plan';
      el.dataset.itemKey = itemKey(it);
      const todos = (it.todos || []).map((td) => {
        const cls = td.status === 'completed' ? 'done' : td.status === 'in_progress' ? 'now' : '';
        const mark = td.status === 'completed' ? '✓' : '';
        return `<div class="todo ${cls}"><span class="box">${mark}</span><span>${escapeHtml(td.text)}</span></div>`;
      }).join('');
      const done = (it.todos || []).filter((x) => x.status === 'completed').length;
      const total = (it.todos || []).length || 1;
      el.innerHTML = `<div class="plan-top"><b>计划</b><span class="plan-pct">${Math.round((done / total) * 100)}%</span></div>${todos}`;
      return el;
    }
    if (it.kind === 'tool') {
      const kind = (it.toolKind || 'tool').toLowerCase();
      const openDefault = it.open === true || it.isError || kind === 'bash' || kind === 'edit' || kind === 'search' || kind === 'read' || kind === 'tool' || it.stat === '进行中' || Boolean(it.body);
      const tk = itemKey(it);
      const fullBody = state.expandedToolBodies.has(tk);
      const el = document.createElement('div');
      el.className = 'tool' + (openDefault ? ' open' : '') + (it.isError ? ' err' : '') + (it.stat === '进行中' ? ' running' : '');
      el.dataset.itemKey = tk;
      const cmdDisplay = stripToolCmdPrefix(it.cmd);
      const statClass = toolStatClass(it);
      const statHtml = it.stat ? `<span class="t-stat${statClass}">${escapeHtml(it.stat)}</span>` : '';
      const inline = kind === 'edit' ? renderInlineDiff(it.body) : '';
      el.innerHTML = `
        <button type="button" class="tool-head" data-tool aria-expanded="${openDefault ? 'true' : 'false'}">
          <span class="t-kind ${escapeHtml(kind)}">${escapeHtml(kind.toUpperCase())}</span>
          <span class="t-cmd">${escapeHtml(cmdDisplay)}</span>${statHtml}<span class="t-chev">›</span>
        </button>
        <div class="tool-body"><pre>${formatToolBodyHtml(it.body || '', { maxLines: 30, full: fullBody })}</pre>${inline}</div>`;
      return el;
    }
    return null;
  }

  function patchItemElement(el, it, tool) {
    if (!el) return false;
    if (it.kind === 'user') {
      const b = el.querySelector('.bubble');
      if (b) b.textContent = it.text || '';
      el.classList.toggle('pending', !!it._pending);
      return true;
    }
    if (it.kind === 'agent') {
      const t = el.querySelector('.agent-text');
      if (t) t.innerHTML = formatAgentHtml(it.text);
      return true;
    }
    if (it.kind === 'thinking') {
      const open = thinkingIsOpen(it);
      const streaming = it.status === 'streaming';
      el.classList.toggle('open', open);
      el.classList.toggle('streaming', streaming);
      const body = el.querySelector('.thinking-body');
      if (body) body.innerHTML = escapeHtml(displayThinking(it.text)).replace(/\n/g, '<br>');
      const headSpan = el.querySelector('.thinking-head span:first-child');
      if (headSpan) {
        if (streaming) ensureThinkingHeadStart(headSpan);
        else delete headSpan.dataset.start;
        headSpan.textContent = thinkingHeadHtml(it);
      }
      const toggle = el.querySelector('.thinking-toggle');
      if (toggle) toggle.textContent = open ? '收起' : '展开';
      if (streaming) startThinkingTimer();
      return true;
    }
    if (it.kind === 'tool') {
      const tk = itemKey(it);
      const fullBody = state.expandedToolBodies.has(tk);
      const pre = el.querySelector('.tool-body pre');
      if (pre) pre.innerHTML = formatToolBodyHtml(it.body || '', { maxLines: 30, full: fullBody });
      const cmd = el.querySelector('.t-cmd');
      if (cmd) cmd.textContent = stripToolCmdPrefix(it.cmd);
      const stat = el.querySelector('.t-stat');
      if (stat && it.stat != null) {
        stat.textContent = it.stat;
        stat.className = 't-stat' + toolStatClass(it);
      }
      if (it.body && !el.classList.contains('open') && (it.open || it.stat === '进行中')) {
        el.classList.add('open');
        const head = el.querySelector('.tool-head');
        if (head) head.setAttribute('aria-expanded', 'true');
      }
      el.classList.toggle('running', it.stat === '进行中');
      return true;
    }
    return false;
  }

  function upsertItem(it, index) {
    if (it.kind === 'user') absorbPendingUserOnUpsert(it);
    if (it._i == null && index != null) it._i = index;
    if (it._i == null) it._i = state.nextSeq++;
    const key = itemKey(it);
    for (const [k, v] of [...state.itemsByKey.entries()]) {
      if (k === key) continue;
      if (v === it || (v.kind === it.kind && v._i === it._i)) state.itemsByKey.delete(k);
    }
    state.itemsByKey.set(key, it);
    const thread = document.getElementById('thread') || document.querySelector('.panel[data-screen="detail"] .thread');
    if (!thread) return;
    const tool = state.timelineMeta.tool || state.timeline?.tool || 'claude';
    let el = thread.querySelector(`[data-item-key="${cssAttr(key)}"]`);
    if (el && patchItemElement(el, it, tool)) return;
    const fresh = buildItemElement(it, tool);
    if (!fresh) return;
    fresh.dataset.itemKey = key;
    if (el) {
      el.replaceWith(fresh);
    } else {
      const typing = thread.querySelector('.typing');
      if (typing) thread.insertBefore(fresh, typing);
      else thread.appendChild(fresh);
    }
  }

  function dropRepeatedBubbles() {
    const items = sortedThreadItems();
    let prev = null;
    for (const it of items) {
      const same = prev
        && it.kind === 'agent'
        && prev.kind === 'agent'
        && String(it.text || '')
        && String(prev.text || '') === String(it.text || '');
      if (same) {
        state.itemsByKey.delete(itemKey(it));
        continue;
      }
      prev = it;
    }
  }

  function syncThreadFromMap() {
    const thread = document.getElementById('thread') || document.querySelector('.panel[data-screen="detail"] .thread');
    if (!thread) return;
    dropRepeatedBubbles();
    const items = [...state.itemsByKey.entries()].sort((a, b) => {
      const ia = a[1]._i ?? 0; const ib = b[1]._i ?? 0;
      return ia - ib;
    }).map((x) => x[1]);
    const seen = new Set();
    const tool = state.timelineMeta.tool || 'claude';
    items.forEach((it) => {
      if (it._sid && state.sessionId && it._sid !== state.sessionId) return;
      const idx = it._i ?? 0;
      seen.add(itemKey(it));
      upsertItem(it, idx);
    });
    thread.querySelectorAll('[data-item-key]').forEach((n) => {
      if (!seen.has(n.dataset.itemKey)) n.remove();
    });
    updateRunningPlaceholder();
  }

  function expandLastThinkingIfRunning() {
    const items = sortedThreadItems();
    for (const it of items) {
      if (it.kind === 'thinking' && it.status === 'streaming') {
        it.status = 'done';
        delete it.open;
        upsertItem(it, it._i ?? 0);
      }
    }
    if (state.timelineMeta.state !== 'running') return;
    const last = items.length ? items[items.length - 1] : null;
    if (!last || last.kind !== 'thinking') return;
    last.status = 'streaming';
    last.open = true;
    upsertItem(last, last._i ?? 0);
  }

  function syncComposerSegsFromMeta() {
    const boot = bootstrapSession(state.sessionId);
    const cfg = boot?.config || {};
    const modeSeg = document.getElementById('modeSeg');
    if (modeSeg) {
      if (boot?.tool === 'claude') {
        modeSeg.innerHTML = '<span class="dot"></span>Agent（本机决定） ▾';
        modeSeg.title = 'Claude 会话模式由本机 Claude Code 决定；此处仅记录偏好';
      } else if (boot?.tool === 'cursor') {
        const mode = String(cfg.mode || 'agent').toLowerCase();
        const m = mode.charAt(0).toUpperCase() + mode.slice(1);
        modeSeg.innerHTML = `<span class="dot"></span>${escapeHtml(m)} ▾`;
        modeSeg.title = '下轮 Cursor CLI 发送时作为 --mode 生效';
      } else {
        modeSeg.removeAttribute('title');
      }
    }
    const modelSeg = document.getElementById('modelSeg');
    if (!modelSeg) return;
    if ((boot?.tool === 'cursor' || boot?.tool === 'claude') && !state.cursorModelsLoading) {
      const modelKey = `${boot.tool}:${state.sessionId || ''}`;
      if (state.modelCatalogKey !== modelKey) {
        state.cursorModelsLoading = true;
        api(`/api/models?tool=${encodeURIComponent(boot.tool)}&sessionId=${encodeURIComponent(state.sessionId || '')}`).then((m) => {
          state.ideModels = m;
          state.cursorModels = m.models || [];
          state.modelCatalogKey = modelKey;
          state.cursorModelsLoading = false;
          syncComposerSegsFromMeta();
        }).catch(() => { state.cursorModelsLoading = false; });
      }
    }
    const raw = cfg.model || boot?.model || state.pendingModel || '';
    const generic = !raw || raw === 'Cursor IDE' || raw === 'Cursor Agent' || raw === 'Cursor CLI' || raw === 'Tether';
    if (state.ideModels?.current?.label && state.modelCatalogKey === `${boot?.tool}:${state.sessionId || ''}`) {
      modelSeg.textContent = `${state.ideModels.current.label} ▾`;
    } else if (boot?.tool === 'claude') {
      modelSeg.textContent = `${boot.model || 'Claude'} ▾`;
    } else if (!generic) {
      modelSeg.textContent = `${raw} ▾`;
    } else if (boot?.tool === 'cursor') {
      const ide = (state.cursorModels || []).find((m) => /\(current\)|（当前）/i.test(String(m.label || m)));
      modelSeg.textContent = ide ? `${String(ide.label || ide.id).replace(/\s*\(current\)\s*/i, '')} ▾` : '跟随 IDE ▾';
    } else {
      modelSeg.textContent = '模型 ▾';
    }
  }

  async function loadModelSheetOptions() {
    const panel = document.querySelector('#sheet-model .sheet-panel');
    const list = document.getElementById('modelOptList');
    if (!panel || !list) return;
    const sub = panel.querySelector('.sheet-sub');
    const boot = bootstrapSession(state.sessionId);
    if (sub) {
      sub.textContent = boot?.tool === 'claude'
        ? '与本机 Claude Code 选择器一致'
        : '与本机 Cursor 模型选择器一致';
    }
    try {
      const tool = boot?.tool === 'claude' ? 'claude' : 'cursor';
      const m = await api(`/api/models?tool=${encodeURIComponent(tool)}&sessionId=${encodeURIComponent(state.sessionId || '')}`);
      state.ideModels = m;
      state.cursorModels = m.models || [];
      state.modelCatalogKey = `${tool}:${state.sessionId || ''}`;
    } catch {
      state.cursorModels = state.cursorModels || [];
    }
    const models = (state.cursorModels || []).map((m) => (typeof m === 'string' ? { id: m, label: m } : m));
    const selected = state.ideModels?.current?.id || models.find((m) => m.current)?.id || state.pendingModel || '';
    state.pendingModel = selected;
    state.pendingModelParams = Object.fromEntries((state.ideModels?.current?.parameters || []).map((p) => [p.id, p.value]));
    if (state.ideModels?.current?.effort) state.pendingEffort = state.ideModels.current.effort;
    const note = document.getElementById('modelPickNote');
    if (note) {
      const label = state.ideModels?.current?.label || selected;
      note.textContent = label ? `当前选中 ${label}` : '还没有读到 IDE 当前模型';
    }
    if (!models.length) {
      list.innerHTML = '<div class="note">未能读取本机模型列表。</div>';
      return;
    }
    list.replaceChildren();
    models.forEach((m) => {
      const id = m.id || m;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'opt' + (id === selected ? ' on' : '');
      btn.setAttribute('data-set-model', id);
      btn.innerHTML = `<span class="om"><b>${escapeHtml(m.label || id)}</b><span>${escapeHtml(m.description || m.group || id)}</span></span><span class="oc">${id === selected ? '当前' : ''}</span>`;
      list.appendChild(btn);
    });
    const paramHost = document.getElementById('modelParamList');
    if (paramHost) {
      const params = state.ideModels?.parameters || [];
      paramHost.replaceChildren();
      params.forEach((param) => {
        const row = document.createElement('div');
        row.className = 'note';
        const currentValue = param.id === 'effort' && state.pendingEffort ? state.pendingEffort : (state.pendingModelParams?.[param.id] || param.value || '');
        row.innerHTML = `<b>${escapeHtml(param.name || param.id)}</b> ${escapeHtml(currentValue || '未设置')}`;
        paramHost.appendChild(row);
        (param.options || []).forEach((opt) => {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'opt' + (String(opt.value) === String(currentValue) ? ' on' : '');
          btn.setAttribute('data-set-param', param.id);
          btn.setAttribute('data-param-value', opt.value);
          btn.innerHTML = `<span class="om"><b>${escapeHtml(opt.label || opt.value)}</b><span>${escapeHtml(param.name || param.id)}</span></span><span class="oc">${String(opt.value) === String(currentValue) ? '当前' : ''}</span>`;
          paramHost.appendChild(btn);
        });
      });
    }
    filterSheetList('modelOptList', document.getElementById('modelSearch')?.value || '');
    syncComposerSegsFromMeta();
  }

  function applyTimelinePayload(data, { reset } = {}) {
    if (!data) return;
    const sid = data.sessionId;
    if (sid && state.sessionId && !sameSid(sid, state.sessionId)) return;
    state.timeline = data;
    Object.assign(state.timelineMeta, {
      state: data.state || state.timelineMeta.state,
      live: data.live,
      canSend: data.canSend,
      ideInject: data.ideInject,
      tool: data.tool,
      title: preferSessionTitle(data.title, data.sessionId || state.sessionId, state.timelineMeta.title),
      model: data.model,
      sessionId: data.sessionId || sid || state.sessionId,
      gitBranch: data.gitBranch,
    });
    if (data.nextCursor) state.nextCursor = data.nextCursor;
    if (reset) {
      state.itemsByKey.clear();
      state.nextSeq = 0;
      const thread = document.getElementById('thread') || document.querySelector('.panel[data-screen="detail"] .thread');
      thread?.querySelectorAll('[data-item-key], .thread-loading').forEach((n) => n.remove());
    }
    const itemSid = sid || state.sessionId;
    (data.items || []).forEach((it) => {
      const seq = state.nextSeq++;
      const copy = { ...it, _i: seq, _sid: itemSid };
      state.itemsByKey.set(itemKey(copy), copy);
    });
    const stickBottom = reset || (!state.userScrolledUp && detailNearBottom());
    syncThreadFromMap();
    renderQueueInThread();
    renderApprovalsInThread();
    state.nextSeq = state.itemsByKey.size;
    renderDetailHead(state.timelineMeta);
    syncComposerSegsFromMeta();
    renderComposer();
    expandLastThinkingIfRunning();
    startThinkingTimer();
    updateRunningPlaceholder();
    loadChangedBar().catch(() => {});
    loadQueue().catch(() => {});
    requestAnimationFrame(() => {
      if (stickBottom) {
        state.userScrolledUp = false;
        scrollDetailBottom(false);
      } else {
        state.detailFabHasNew = true;
        updateDetailFab();
      }
    });
    rememberTimelineCache();
  }

  function renderApprovalsInThread() {
    const thread = document.getElementById('thread');
    if (!thread) return;
    thread.querySelectorAll('[data-approval-card]').forEach((n) => n.remove());
    const pending = (state.timeline?.approvals || []).filter((a) => a && a.id);
    pending.forEach((ap) => {
      const card = document.createElement('div');
      card.className = 'approval' + (ap.risk === 'high' ? ' high' : '');
      card.dataset.approvalCard = '1';
      card.dataset.id = ap.id;
      card.dataset.risk = ap.risk || 'mid';
      card.innerHTML = `
        <div class="ii-title">${escapeHtml(ap.title || '审批')}</div>
        <pre class="ap-cmd">${escapeHtml(ap.command || '')}</pre>
        ${approvalActionsHtml(ap)}`;
      const typing = thread.querySelector('.typing');
      if (typing) thread.insertBefore(card, typing);
      else thread.appendChild(card);
    });
  }

  function renderQueueInThread() {
    const thread = document.getElementById('thread');
    if (!thread) return;
    thread.querySelectorAll('[data-queue-bubble]').forEach((n) => n.remove());
    state.queueThreadIds = [];
    (state.queue || []).forEach((q, qi) => {
      const it = { kind: 'queue', id: `queue:${q.id}`, text: q.text || '', _i: 900000 + qi };
      const el = buildItemElement(it, state.timelineMeta.tool || 'claude');
      if (!el) return;
      el.dataset.queueBubble = '1';
      el.dataset.itemKey = itemKey(it);
      const typing = thread.querySelector('.typing');
      if (typing) thread.insertBefore(el, typing);
      else thread.appendChild(el);
      state.queueThreadIds.push(q.id);
    });
  }

  function removePendingUserBubble(lid, text) {
    state.pendingUser.delete(lid);
    const thread = document.getElementById('thread');
    const esc = (k) => cssAttr(k);
    for (const [key, v] of [...state.itemsByKey.entries()]) {
      const sameText = String(v.text || '').trim() === String(text || '').trim();
      if (v.kind === 'user' && (v.id === lid || v._pending) && sameText) {
        state.itemsByKey.delete(key);
        thread?.querySelector(`[data-item-key="${esc(key)}"]`)?.remove();
      }
    }
  }

  function clearPendingUserIfMatched(items) {
    if (!state.pendingUser.size || !items?.length) return;
    for (const it of items) {
      if (it.kind !== 'user' || !it.text) continue;
      for (const [lid, text] of [...state.pendingUser.entries()]) {
        if (String(it.text).trim() === String(text).trim()) {
          removePendingUserBubble(lid, text);
        }
      }
    }
  }

  function absorbPendingUserOnUpsert(it) {
    if (it.kind !== 'user' || !it.text || state.pendingUser.size === 0) return;
    for (const [lid, text] of [...state.pendingUser.entries()]) {
      if (String(it.text).trim() === String(text).trim()) {
        removePendingUserBubble(lid, text);
      }
    }
  }

  function ensureSessionDetail() {
    if (!state.sessionId) return;
    if (sameSid(state.timelineMeta.sessionId, state.sessionId)) {
      const thread = document.getElementById('thread');
      if (thread && (thread.children.length > 0 || thread.querySelector('.thread-loading'))) return;
    }
    openSession(state.sessionId, { skipNav: true });
  }

  async function openSession(id, opts = {}) {
    const gen = ++state.sessionOpenGen;
    const openingId = id;
    const switching = !sameSid(state.timelineMeta.sessionId, openingId);
    state.sessionId = openingId;
    state.timelineMeta = {
      ...state.timelineMeta,
      sessionId: openingId,
      title: switching ? '' : state.timelineMeta.title,
      ideInject: switching ? false : state.timelineMeta.ideInject,
      canSend: switching ? false : state.timelineMeta.canSend,
    };
    if (switching && state.watchedSession && state.watchedSession !== openingId && state.ws && state.ws.readyState === WebSocket.OPEN) {
      state.ws.send(JSON.stringify({ type: 'unwatch', sessionId: state.watchedSession }));
      state.watchedSession = '';
    }
    localStorage.setItem('tether_session', openingId);
    stopThinkingTimer();
    state.itemsByKey.clear();
    state.nextSeq = 0;
    state.nextCursor = '';
    state.userScrolledUp = false;
    state.composerBlockReason = '';
    state.pendingUser.clear();
    const bootNow = bootstrapSession(openingId);
    if (bootNow?.title) {
      const bootRunning = bootNow.state === 'live' || bootNow.state === 'running';
      state.timelineMeta = {
        ...state.timelineMeta,
        sessionId: openingId,
        title: bootNow.title,
        tool: bootNow.tool,
        model: bootNow.model,
        state: bootRunning ? 'running' : 'idle',
        live: bootRunning,
        canSend: Boolean(bootNow.canSend),
      };
      renderDetailHead(state.timelineMeta);
      renderComposer();
    }
    const changedBar = document.getElementById('changedBar');
    if (changedBar) {
      changedBar.hidden = true;
      changedBar.style.display = 'none';
    }
    if (!opts.skipNav) go('detail');
    const threadNow = document.getElementById('thread');
    if (threadNow) {
      threadNow.replaceChildren();
      const loading = document.createElement('div');
      loading.className = 'thread-loading';
      loading.textContent = '正在加载会话…';
      threadNow.appendChild(loading);
    }
    const timelineReq = api(`/api/sessions/${encodeURIComponent(openingId)}/timeline?limit=100`);
    const cached = await Promise.race([
      cacheGet(`tl:${openingId}`),
      new Promise((resolve) => setTimeout(() => resolve(null), 250)),
    ]);
    if (sessionLoadStale(openingId, gen)) return;
    if (cached?.items?.length) {
      applyTimelinePayload({ ...cached, sessionId: openingId }, { reset: true });
    }
    try {
      const tl = await timelineReq;
      if (sessionLoadStale(openingId, gen)) return;
      if (!tl.sessionId) tl.sessionId = openingId;
      applyTimelinePayload(tl, { reset: true });
      syncComposerSegsFromMeta();
      const stream = await api(`/api/sessions/${encodeURIComponent(openingId)}/stream?limit=200`);
      if (sessionLoadStale(openingId, gen)) return;
      if (stream.nextCursor) state.nextCursor = stream.nextCursor;
      if (stream.state) state.timelineMeta.state = stream.state;
      if (typeof stream.live === 'boolean') state.timelineMeta.live = stream.live;
      if (Array.isArray(stream.items) && stream.items.length) {
        const thread = document.getElementById('thread') || document.querySelector('.panel[data-screen="detail"] .thread');
        thread?.querySelectorAll('[data-item-key], .thinking.placeholder, .thread-loading').forEach((n) => n.remove());
        state.itemsByKey.clear();
        state.nextSeq = 0;
        stream.items.forEach((it) => {
          const copy = { ...it, _i: state.nextSeq++, _sid: openingId };
          state.itemsByKey.set(itemKey(copy), copy);
        });
        syncThreadFromMap();
        renderQueueInThread();
        renderApprovalsInThread();
      }
      expandLastThinkingIfRunning();
      startThinkingTimer();
      updateRunningPlaceholder();
      renderComposer();
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          if (!sessionLoadStale(openingId, gen)) scrollDetailBottom(false);
        });
      });
      if (!sessionLoadStale(openingId, gen)) watchSession(openingId);
      await loadQueue();
      if (sessionLoadStale(openingId, gen)) return;
      await loadChangedBar();
      if (!sessionLoadStale(openingId, gen)) loadUsage().catch(() => {});
    } catch (e) {
      if (sessionLoadStale(openingId, gen)) return;
      toast(e.message);
    }
  }

  function renderComposer() {
    const t = state.timelineMeta;
    const boot = bootstrapSession(state.sessionId);
    const running = t.state === 'running' || t.state === 'wait';
    let canSend = (t.canSend || boot?.canSend) || running;
    let blockReason = state.composerBlockReason;
    if (!blockReason && boot?.readOnly) {
      blockReason = READONLY_CHILD_REASON;
      canSend = false;
    }
    const ideInject = (t.ideInject || (boot?.tool === 'cursor' && boot?.origin === 'ide')) && !blockReason;
    if (ideInject && !running) canSend = true;
    if (blockReason && !running) canSend = false;
    const input = document.getElementById('msgInput');
    const btn = document.getElementById('sendBtn');
    const hint = document.getElementById('composerHint');
    const blockEl = document.getElementById('composerBlock');
    if (input) {
      input.disabled = !canSend;
      if (blockReason && !running) {
        input.placeholder = blockReason.slice(0, 80);
      } else if (ideInject && !running) {
        input.placeholder = '发送到 Cursor 输入框…';
      } else {
        input.placeholder = running
          ? 'Agent 运行中 · 发送将排队'
          : canSend ? '给本机会话发消息…' : '当前无法发送（只读）';
      }
    }
    const cliCursor = boot?.tool === 'cursor' && boot?.origin === 'cli' && !ideInject;
    if (blockEl) {
      if (blockReason && !running) {
        blockEl.style.display = '';
        blockEl.textContent = blockReason;
      } else if (cliCursor && !running) {
        blockEl.style.display = '';
        blockEl.textContent = '这是 Tether 的 CLI 会话，消息不会出现在 Cursor IDE 里';
      } else {
        blockEl.style.display = 'none';
        blockEl.textContent = '';
      }
    }
    if (btn) {
      btn.classList.toggle('stop', running);
      btn.dataset.sendState = running ? 'running' : 'idle';
      btn.setAttribute('aria-label', running ? '停止' : '发送');
    }
    if (hint) {
      const rtt = state.rttMs != null ? ` · 延迟 ${state.rttMs}ms` : '';
      const ready = running
        ? '运行中 · 正在流式接收… · 发送进队列'
        : ideInject && canSend
          ? '就绪 · 写入 IDE 输入框（默认需本机回车）'
          : canSend ? '就绪 · 发送到本机会话' : '只读';
      hint.textContent = ready + rtt;
      hint.classList.toggle('streaming-hint', running);
    }
    if (!input?.matches(':focus')) autoGrowTextarea(input);
    if (running) {
      startThinkingTimer();
      updateRunningPlaceholder();
    } else {
      stopThinkingTimer();
      updateRunningPlaceholder();
    }
  }

  function autoGrowTextarea(ta) {
    if (!ta) return;
    const stick = !state.userScrolledUp && detailNearBottom();
    ta.style.height = 'auto';
    const lh = 22;
    const max = lh * 5;
    ta.style.height = `${Math.min(ta.scrollHeight, max)}px`;
    if (stick) {
      state.userScrolledUp = false;
      requestAnimationFrame(() => scrollDetailBottom(false));
    }
  }

  async function sendOrStop() {
    if (!state.sessionId) return toast('先选择会话');
    const input = document.getElementById('msgInput');
    const text = (input?.value || '').trim();
    const running = state.timelineMeta.state === 'running' || state.timelineMeta.state === 'wait';

    // 运行中：有输入 → 入队；无输入 → 停止本轮
    if (running) {
      if (!text) {
        try {
          const r = await api(`/api/sessions/${encodeURIComponent(state.sessionId)}/stop`, { method: 'POST' });
          if (r.ok === false) toast(r.reason || '无法停止');
          else toast('已停止本轮');
        } catch (e) { toast(e.message); }
        return;
      }
      try {
        await api(`/api/sessions/${encodeURIComponent(state.sessionId)}/queue`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text }),
        });
        if (input) { input.value = ''; autoGrowTextarea(input); }
        toast('已加入队列 · 本轮结束后自动发送');
        await loadQueue();
      } catch (e) { toast(e.message); }
      return;
    }

    if (!text) return toast('请输入内容');
    const localId = `local-user:${Date.now()}`;
    state.pendingUser.set(localId, text);
    const seq = state.nextSeq++;
    const optimistic = { kind: 'user', id: localId, text, timeLabel: '', _i: seq, _pending: true };
    state.itemsByKey.set(itemKey(optimistic), optimistic);
    upsertItem(optimistic, seq);
    state.userScrolledUp = false;
    scrollDetailBottom(false);
    if (input) { input.value = ''; autoGrowTextarea(input); }
    try {
      const r = await api(`/api/sessions/${encodeURIComponent(state.sessionId)}/send`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text }),
      });
      if (r.ok === false && r.reason) {
        state.composerBlockReason = r.reason;
        state.pendingUser.delete(localId);
        const k = itemKey(optimistic);
        state.itemsByKey.delete(k);
        document.getElementById('thread')?.querySelector(`[data-item-key="${cssAttr(k)}"]`)?.remove();
        toast(r.reason);
        renderComposer();
        return;
      }
      if (r.injected) {
        state.pendingUser.delete(localId);
        const k = itemKey(optimistic);
        state.itemsByKey.delete(k);
        document.getElementById('thread')?.querySelector(`[data-item-key="${cssAttr(k)}"]`)?.remove();
        toast(r.submitted
          ? '已写入 Cursor 并已尝试自动提交'
          : '已写入 Cursor 输入框，请切到 IDE 回车确认');
        renderComposer();
      } else if (r.streaming) {
        // Cursor：已在后台流式跑，立刻把状态切到 running，增量由 WS 推送
        state.timelineMeta.state = 'running';
        state.timelineMeta.live = true;
        renderComposer();
        toast('已发送 · 正在流式接收');
        // 重新订阅，拿到刚启动的 run
        watchSession(state.sessionId);
      } else {
        toast('已发送');
      }
      await loadQueue();
    } catch (e) {
      state.pendingUser.delete(localId);
      toast(e.message);
    }
  }

  async function loadQueue() {
    const sid = state.sessionId;
    if (!sid) return;
    try {
      const { queue } = await api(`/api/sessions/${encodeURIComponent(sid)}/queue`);
      if (state.sessionId !== sid) return;
      state.queue = queue || [];
      const bar = document.getElementById('queueBar');
      const n = document.getElementById('queueN');
      const preview = document.getElementById('queuePreview');
      if (bar) {
        bar.hidden = !state.queue.length;
        bar.style.display = state.queue.length ? '' : 'none';
      }
      if (n) n.textContent = String(state.queue.length);
      if (preview) preview.textContent = state.queue[0]?.text || '—';
      renderQueueSheet();
      renderQueueInThread();
      requestAnimationFrame(() => { if (!state.userScrolledUp) scrollDetailBottom(false); });
    } catch (e) { toast(e.message); }
  }

  function renderQueueSheet() {
    const host = document.getElementById('queueSheetList');
    if (!host) return;
    host.replaceChildren();
    state.queue.forEach((item, idx) => {
      const row = document.createElement('div');
      row.className = 'opt' + (idx === 0 ? ' on' : '');
      row.style.alignItems = 'flex-start';
      row.innerHTML = `
        <span class="oc">${idx + 1}</span>
        <span class="om"><b>${escapeHtml((item.text || '').slice(0, 60))}</b><span>${escapeHtml(item.rel || '等待')}</span></span>
        <button type="button" class="btn link" data-queue-del="${escapeHtml(item.id)}">删除</button>
        ${idx > 0 ? `<button type="button" class="btn link" data-queue-promote="${escapeHtml(item.id)}">插队</button>` : ''}`;
      host.appendChild(row);
    });
  }

  async function loadChangedBar() {
    const sid = state.sessionId;
    if (!sid) return;
    try {
      const d = await api(`/api/sessions/${encodeURIComponent(sid)}/diff`);
      if (state.sessionId !== sid) return;
      const bar = document.getElementById('changedBar');
      const txt = document.getElementById('changedBarText');
      const plus = document.getElementById('changedPlus');
      const minus = document.getElementById('changedMinus');
      const files = d.totals?.files ?? (d.files || []).length;
      if (bar) {
        bar.hidden = !files;
        bar.style.display = files ? '' : 'none';
      }
      if (txt) txt.innerHTML = `改动了 <b>${files}</b> 个文件`;
      if (plus) plus.textContent = d.totals?.add ? `+${d.totals.add}` : '';
      if (minus) minus.textContent = d.totals?.del ? `−${d.totals.del}` : '';
    } catch { /* optional */ }
  }

  function readDiffRows(body) {
    const rows = [];
    [...body.children].forEach((el) => {
      if (el.classList.contains('df-acts')) return;
      if (el.classList.contains('df-fold')) { rows.push({ kind: 'fold', el }); return; }
      if (!el.classList.contains('dline')) return;
      const kind = el.classList.contains('add') ? 'add' : el.classList.contains('del') ? 'del' : 'ctx';
      rows.push({
        kind,
        l: el.querySelector('.g1')?.textContent || '',
        r: el.querySelector('.g2')?.textContent || '',
        text: el.querySelector('.code')?.textContent || '',
      });
    });
    return rows;
  }

  function pairRows(rows) {
    const out = [];
    let i = 0;
    while (i < rows.length) {
      const row = rows[i];
      if (row.kind === 'fold') { out.push({ kind: 'fold', el: row.el }); i += 1; continue; }
      if (row.kind === 'ctx') { out.push({ kind: 'ctx', left: row, right: row }); i += 1; continue; }
      const dels = []; const adds = [];
      while (i < rows.length && rows[i].kind === 'del') { dels.push(rows[i]); i += 1; }
      while (i < rows.length && rows[i].kind === 'add') { adds.push(rows[i]); i += 1; }
      const n = Math.max(dels.length, adds.length);
      for (let k = 0; k < n; k += 1) out.push({ kind: 'pair', left: dels[k] || null, right: adds[k] || null });
    }
    return out;
  }

  function renderSplit(body) {
    if (body.querySelector('.dsplit')) return;
    const rows = pairRows(readDiffRows(body));
    const wrap = document.createElement('div');
    wrap.className = 'dsplit';
    let html = '';
    rows.forEach((r) => {
      if (r.kind === 'fold') {
        html += '<button type="button" class="df-fold" data-fold>⋯ 未改动行</button>';
        return;
      }
      const cell = (side) => {
        if (!side) return '<div class="dcell empty"><span class="g"></span><span class="code"></span></div>';
        const cls = side.kind;
        const no = side.kind === 'add' ? side.r : side.l;
        return `<div class="dcell ${cls}"><span class="g">${escapeHtml(no || '')}</span><span class="code">${escapeHtml(side.text)}</span></div>`;
      };
      html += `<div class="drow">${cell(r.left)}${cell(r.right)}</div>`;
    });
    wrap.innerHTML = html;
    [...body.children].forEach((el) => {
      if (el.classList.contains('dline') || el.classList.contains('df-fold')) el.style.display = 'none';
    });
    body.insertBefore(wrap, body.firstChild);
  }

  function unrenderSplit(body) {
    body.querySelector('.dsplit')?.remove();
    [...body.children].forEach((el) => {
      if (el.classList.contains('dline') || el.classList.contains('df-fold')) el.style.display = '';
    });
  }

  function setDiffView(mode) {
    state.diffMode = mode;
    document.querySelectorAll('[data-diffview]').forEach((b) => {
      b.classList.toggle('on', b.getAttribute('data-diffview') === mode);
    });
    document.querySelectorAll('.df-body').forEach((body) => {
      if (mode === 'split') renderSplit(body);
      else unrenderSplit(body);
    });
  }

  async function loadDiff() {
    if (!state.sessionId) return;
    try {
      const d = await api(`/api/sessions/${encodeURIComponent(state.sessionId)}/diff`);
      state.diffData = d;
      const list = document.getElementById('diffList');
      const meta = document.getElementById('diffMeta');
      if (!list) return;
      list.replaceChildren();
      if (d.ok === false || d.git === false) {
        list.innerHTML = `<div class="note">${escapeHtml(d.reason || '无法读取改动')}</div>`;
        if (meta) meta.innerHTML = `<span>${escapeHtml(d.reason || '')}</span>`;
        return;
      }
      if (meta) meta.innerHTML = `<span>${(d.files || []).length} 个文件 · +${d.totals?.add || 0} −${d.totals?.del || 0}</span>`;
      (d.files || []).forEach((f) => {
        const file = document.createElement('div');
        file.className = 'diff-file';
        file.dataset.path = f.path;
        let bodyHtml = '';
        (f.hunks || []).forEach((h) => {
          bodyHtml += `<div class="df-fold" data-fold>⋯ ${escapeHtml(h.header || '')}</div>`;
          (h.rows || []).forEach((row) => {
            bodyHtml += `<div class="dline ${row.kind}"><span class="g1">${escapeHtml(row.l || '')}</span><span class="g2">${escapeHtml(row.r || '')}</span><span class="code">${escapeHtml(row.text || '')}</span></div>`;
          });
        });
        file.innerHTML = `
          <button type="button" class="df-head" data-difffile>
            <span class="df-name">${escapeHtml(f.path)}</span>
            <span class="df-stat"><span class="p">+${f.add || 0}</span> <span class="m">−${f.del || 0}</span></span>
            <span class="t-chev">›</span>
          </button>
          <div class="df-body">${bodyHtml}
            <div class="df-acts">
              <button type="button" class="btn ghost sm" data-diff-keep="${escapeHtml(f.path)}">Keep</button>
              <button type="button" class="btn danger-ghost sm" data-diff-undo="${escapeHtml(f.path)}">Undo</button>
            </div>
          </div>`;
        list.appendChild(file);
      });
      setDiffView(state.diffMode);
    } catch (e) { toast(e.message); }
  }

  async function loadSubagents() {
    if (!state.sessionId) return;
    try {
      const data = await api(`/api/sessions/${encodeURIComponent(state.sessionId)}/subagents`);
      state.subagents = data.subagents || [];
      const host = document.getElementById('subagentList');
      if (!host) return;
      host.replaceChildren();
      const meta = document.getElementById('subMeta');
      if (meta) meta.textContent = `${state.subagents.length} 个`;
      if (!state.subagents.length) {
        host.innerHTML = '<div class="note">当前没有子 Agent。</div>';
        return;
      }
      state.subagents.forEach((sa) => {
        const card = document.createElement('div');
        card.className = 'sub-card';
        const running = sa.status === 'running';
        card.innerHTML = `
          <div class="sub-top">
            <b>${escapeHtml(sa.label || sa.id)}</b>
            <span class="s-state ${running ? 'run' : 'done'}">${running ? '运行中' : sa.status}</span>
          </div>
          <div class="sub-meta">${escapeHtml(sa.lastLine || '')} · ${escapeHtml(sa.rel || '')}</div>
          <div class="ap-actions">
            <button type="button" class="btn danger-ghost sm" data-sub-stop="${escapeHtml(sa.id)}" ${running ? '' : 'disabled'}>停止</button>
          </div>`;
        host.appendChild(card);
      });
    } catch (e) { toast(e.message); }
  }

  function renderInbox() {
    const host = document.getElementById('inboxList');
    if (!host) return;
    host.replaceChildren();
    const pending = pendingList();
    const sessions = (state.bootstrap?.sessions || []).filter((s) => s.state === 'wait' || s.state === 'failed');
    if (!pending.length && !sessions.length) {
      host.innerHTML = '<div class="note">当前没有需要关注的事项。</div>';
      return;
    }
    pending.forEach((ap) => {
      const card = document.createElement('div');
      card.className = 'approval inbox-item' + (ap.risk === 'high' ? ' high' : '');
      card.dataset.id = ap.id;
      card.dataset.risk = ap.risk || 'mid';
      card.innerHTML = `
        <div class="ii">⚠</div>
        <div class="ii-main">
          <div class="ii-title">${escapeHtml(ap.title || '审批')}</div>
          <pre class="ap-cmd">${escapeHtml(ap.command || '')}</pre>
          ${approvalActionsHtml(ap)}
        </div>`;
      host.appendChild(card);
    });
    sessions.forEach((s) => {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = `inbox-item ${s.state === 'failed' ? 'fail-item' : ''}`;
      row.innerHTML = `
        <div class="ii">${s.state === 'failed' ? '✗' : '?'}</div>
        <div class="ii-main">
          <div class="ii-title">${escapeHtml(s.title)}</div>
          <div class="ii-sub">${s.state === 'failed' ? '会话失败' : '等待输入'} · ${escapeHtml(s.tool)}</div>
        </div>
        <span class="ii-time">${escapeHtml(s.rel || '')}</span>`;
      row.addEventListener('click', () => openSession(s.id));
      host.appendChild(row);
    });
  }

  function renderMachinePage() {
    const host = document.getElementById('machineBody');
    const m = state.bootstrap?.machine;
    const pair = state.bootstrap?.pair;
    if (!host || !m) return;
    const rtt = state.rttMs != null ? `${state.rttMs}ms` : '测量中…';
    const urls = (pair?.urls || []).map((u) => `
      <div class="row"><span class="row-main"><span class="row-title">${escapeHtml(u.label)}</span><span class="row-sub" style="word-break:break-all">${escapeHtml(u.url)}</span></span></div>`).join('');
    host.innerHTML = `
      <div class="list" style="margin-bottom:10px">
        <div class="row"><span class="row-main"><span class="row-title">${escapeHtml(m.name)}</span><span class="row-sub">${escapeHtml(m.sub || m.platform || '')}</span></span>
          <span class="row-end ok" id="machineRtt">${rtt}</span></div>
        <div class="row"><span class="row-main"><span class="row-title">CPU</span></span><span class="row-end">${m.cpuPercent ?? 0}%</span></div>
        <div class="row"><span class="row-main"><span class="row-title">内存</span></span><span class="row-end">${escapeHtml(m.memUsed || '—')}</span></div>
        <div class="row"><span class="row-main"><span class="row-title">上下文</span><span class="row-sub">当前会话占用（估算）</span></span><span class="row-end" id="machineCtx">${(state.usage && state.usage.sessionId === state.sessionId) ? `${state.usage.contextPct}% · ${state.usage.contextUsed}/${state.usage.contextTotal}` : '—'}</span></div>
      </div>
      <div class="group-label">通道</div>
      <div class="list">${urls || '<div class="row"><span class="row-main"><span class="row-sub">暂无</span></span></div>'}
      </div>
      <div class="note" style="margin-top:10px">Tailscale: ${pair?.tailscale?.online ? escapeHtml(pair.tailscale.ip || '在线') : '未启用'} · LAN: ${escapeHtml(pair?.lanIp || '—')}</div>`;
  }

  async function loadRepos() {
    try {
      const data = await api('/api/repos');
      state.repos = data.repos || [];
      const host = document.getElementById('repoBody');
      if (!host) return;
      host.replaceChildren();
      state.repos.forEach((r) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'row';
        btn.innerHTML = `<span class="row-main"><span class="row-title">${escapeHtml(r.name)}</span><span class="row-sub">⎇ ${escapeHtml(r.branch || '—')}</span></span><span class="row-end">${r.sessions || 0} 会话</span>`;
        btn.addEventListener('click', () => openRepo(r));
        host.appendChild(btn);
      });
    } catch (e) { toast(e.message); }
  }

  async function openRepo(r) {
    state.repoDetail = r;
    const title = document.getElementById('repoTitle');
    const meta = document.getElementById('repoMeta');
    if (title) title.textContent = r.name;
    if (meta) meta.textContent = r.path || '';
    try {
      const br = await api(`/api/repos/${encodeURIComponent(r.id)}/branches`);
      const host = document.getElementById('repoBody');
      if (!host) return;
      host.replaceChildren();
      (br.branches || []).forEach((b) => {
        const row = document.createElement('button');
        row.type = 'button';
        row.className = 'row';
        row.innerHTML = `<span class="row-main"><span class="row-title" style="font-family:var(--mono);font-size:12px">${escapeHtml(b.name)}</span></span>
          <span class="row-end">${b.current ? '当前' : '切换'}</span>`;
        if (!b.current) {
          row.addEventListener('click', async () => {
            try {
              const res = await api(`/api/repos/${encodeURIComponent(r.id)}/checkout`, {
                method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ branch: b.name }),
              });
              toast(res.pending ? '已发起审批' : '已切换分支');
            } catch (e) { toast(e.message); }
          });
        }
        host.appendChild(row);
      });
    } catch (e) { toast(e.message); }
  }

  async function loadAuditSnippet() {
    try {
      const data = await api('/api/audit?limit=5');
      const host = document.getElementById('auditList');
      if (!host) return;
      host.style.display = '';
      host.replaceChildren();
      (data.entries || []).forEach((e) => {
        const row = document.createElement('div');
        row.className = 'row';
        row.innerHTML = `<span class="row-main"><span class="row-title">${escapeHtml(e.type)} · ${escapeHtml(e.command || '')}</span><span class="row-sub">${escapeHtml(e.at || '')}</span></span>
          <span class="row-end">${escapeHtml(e.decision || '')}</span>`;
        host.appendChild(row);
      });
    } catch { /* */ }
  }

  function renderTerminalFromTimeline() {
    const term = document.getElementById('termLog');
    const logs = state.timeline?.logs || [];
    if (!term) return;
    term.replaceChildren();
    logs.slice(-200).forEach((line) => {
      const row = document.createElement('div');
      row.innerHTML = `<span class="ts">${escapeHtml(line.ts || '')}</span><span class="msg">${formatLogMsgHtml(line)}</span>`;
      term.appendChild(row);
    });
    if (state.termFollow) {
      const host = term.closest('.scroll');
      if (host) host.scrollTop = host.scrollHeight;
    }
  }

  function normWorkspacePath(p) {
    return String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  }

  async function reposForNewForm() {
    if (!state.repos.length) await loadRepos().catch(() => {});
    if (state.repos.length) return state.repos;
    if (!state.bootstrap?.sessions?.length) {
      try { state.bootstrap = await api('/api/bootstrap'); } catch { /* */ }
    }
    const map = new Map();
    const addRow = (row) => {
      const p = row?.cwd || row?.workspace;
      if (!p || p === '—') return;
      if (!map.has(p)) map.set(p, { name: repoOf(row), path: p });
    };
    (state.bootstrap?.sessions || []).forEach((s) => {
      addRow(s);
      (s.children || []).forEach(addRow);
    });
    return [...map.values()];
  }

  function findNewestCursorForWorkspace(workspace) {
    const want = normWorkspacePath(workspace);
    let best = null;
    const walk = (rows) => {
      for (const s of rows || []) {
        if (s.tool === 'cursor' && normWorkspacePath(s.cwd) === want) {
          if (!best || (s.lastActivityMs || 0) > (best.lastActivityMs || 0)) best = s;
        }
        walk(s.children);
      }
    };
    walk(state.bootstrap?.sessions || []);
    return best;
  }

  function syncNewFormHighlights(host) {
    if (!host) return;
    let selectedName = '';
    let selectedPath = '';
    host.querySelectorAll('#newRepoList .row').forEach((el) => {
      const on = el.dataset.path === state.newDraft.workspace;
      el.classList.toggle('on', on);
      el.setAttribute('aria-pressed', on ? 'true' : 'false');
      if (on) {
        selectedName = el.querySelector('.row-title')?.textContent || '';
        selectedPath = el.dataset.path || '';
      }
    });
    const nameEl = host.querySelector('#newSelectedName');
    if (nameEl) nameEl.textContent = selectedName || '未选择项目';
    const pathEl = host.querySelector('#newSelectedPath');
    if (pathEl) pathEl.textContent = selectedPath || '请点击下方仓库选择';
    const startBtn = host.querySelector('#newStartBtn');
    if (startBtn) startBtn.textContent = selectedName ? `在「${selectedName}」开始对话` : '请先选择项目';
    host.querySelectorAll('[data-new-mode]').forEach((el) => {
      el.classList.toggle('on', el.getAttribute('data-new-mode') === state.newDraft.mode);
    });
    host.querySelectorAll('[data-new-model]').forEach((el) => {
      el.classList.toggle('on', el.getAttribute('data-new-model') === state.newDraft.model);
    });
  }

  async function loadNewForm() {
    const host = document.getElementById('newForm');
    if (!host) return;
    const repos = await reposForNewForm();
    if (!state.newDraft.workspace) {
      const opened = bootstrapSession(state.sessionId);
      const openedPath = opened?.cwd || opened?.workspace || '';
      const match = repos.find((r) => normWorkspacePath(r.path) === normWorkspacePath(openedPath));
      state.newDraft.workspace = match?.path || '';
    }
    if (!state.cursorModels?.length) {
      try {
        const m = await api('/api/cursor/models');
        state.cursorModels = m.models || [];
      } catch { state.cursorModels = []; }
    }
    const defaultModelId = () => {
      const models = state.cursorModels || [];
      const auto = models.find((m) => (typeof m === 'string' ? m : m.id) === 'auto');
      const pick = auto || models[0];
      return typeof pick === 'string' ? pick : (pick?.id || 'composer-2.5');
    };
    if (state.cursorModels?.length) {
      const ids = state.cursorModels.map((m) => (typeof m === 'string' ? m : m.id));
      if (!state.newDraft.model || !ids.includes(state.newDraft.model)) {
        state.newDraft.model = defaultModelId();
      }
    }
    const modelRowHtml = (m) => {
      const id = typeof m === 'string' ? m : m.id;
      const label = typeof m === 'string' ? m : (m.label || m.id);
      const sub = label !== id ? id : 'cursor-agent';
      return `<span class="row-main"><span class="row-title">${escapeHtml(label)}</span><span class="row-sub" style="font-family:var(--mono);font-size:11px">${escapeHtml(sub)}</span></span>`;
    };
    const addNewRepoRow = (list, r) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'row';
      b.dataset.path = r.path;
      b.setAttribute('aria-pressed', 'false');
      b.innerHTML = `<span class="row-main"><span class="row-title">${escapeHtml(r.name)}</span><span class="row-sub">${escapeHtml(r.path)}</span></span><span class="new-ws-check">✓ 已选</span>`;
      b.addEventListener('click', () => {
        state.newDraft.workspace = r.path;
        syncNewFormHighlights(host);
      });
      list.appendChild(b);
    };
    const firstBuild = !host.dataset.built;
    if (firstBuild) {
      host.dataset.built = '1';
      host.innerHTML = `
      <div class="new-selected" id="newSelectedWs">
        <span class="ns-icon" aria-hidden="true">▣</span>
        <span class="ns-main">
          <span class="ns-label">当前选择的项目</span>
          <span class="ns-name" id="newSelectedName">未选择</span>
          <span class="ns-path" id="newSelectedPath"></span>
        </span>
      </div>
      <div class="group-label">仓库</div>
      <div class="list" id="newRepoList"></div>
      <div class="group-label">模式</div>
      <div class="chips" id="newModeChips">
        <button type="button" class="chip" data-new-mode="agent">Agent</button>
        <button type="button" class="chip" data-new-mode="plan">Plan</button>
        <button type="button" class="chip" data-new-mode="ask">Ask</button>
      </div>
      <div class="group-label">模型</div>
      <div class="list" id="newModelList"></div>
      <div class="group-label">首条消息</div>
      <textarea class="ask-input" id="newText" rows="3" placeholder="描述你想让 Agent 做的事…"></textarea>
      <button type="button" class="btn primary block" id="newStartBtn">开始对话</button>`;
      const list = host.querySelector('#newRepoList');
      repos.forEach((r) => addNewRepoRow(list, r));
      host.querySelectorAll('[data-new-mode]').forEach((btn) => {
        btn.addEventListener('click', () => {
          state.newDraft.mode = btn.getAttribute('data-new-mode') || 'agent';
          syncNewFormHighlights(host);
        });
      });
      const modelList = host.querySelector('#newModelList');
      (state.cursorModels || [{ id: 'composer-2.5', label: 'composer-2.5' }]).forEach((mid) => {
        const id = typeof mid === 'string' ? mid : mid.id;
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'row';
        b.dataset.newModel = id;
        b.innerHTML = modelRowHtml(mid);
        b.addEventListener('click', () => {
          state.newDraft.model = id;
          syncNewFormHighlights(host);
        });
        modelList.appendChild(b);
      });
      host.querySelector('#newStartBtn')?.addEventListener('click', async () => {
        const text = host.querySelector('#newText')?.value?.trim() || '';
        if (!state.newDraft.workspace) return toast('请选择仓库');
        if (!text) return toast('请输入第一条消息');
        try {
          const r = await api('/api/sessions', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              workspace: state.newDraft.workspace,
              mode: state.newDraft.mode,
              model: state.newDraft.model,
              text,
            }),
          });
          if (r.ok === false) {
            toast(r.reason || r.error || '无法在 Cursor IDE 新建会话');
            return;
          }
          await refreshBootstrap();
          const sid = r.sessionId;
          if (sid) {
            toast('已在 IDE 创建并打开会话');
            await openSession(sid);
            go('detail');
          } else {
            toast(r.note || '已在 Cursor IDE 新建会话，请稍后在列表查看');
            go('sessions');
          }
        } catch (e) { toast(e.message); }
      });
    } else {
      const list = host.querySelector('#newRepoList');
      if (list) {
        const currentPaths = [...list.querySelectorAll('.row')].map((el) => el.dataset.path).sort().join('\0');
        const repoPaths = repos.map((r) => r.path).sort().join('\0');
        if (!list.children.length || currentPaths !== repoPaths) {
          list.innerHTML = '';
          repos.forEach((r) => addNewRepoRow(list, r));
        }
      }
    }
    syncNewFormHighlights(host);
    if (firstBuild) host.querySelector('#newRepoList .row.on')?.scrollIntoView({ block: 'nearest' });
    const ta = host.querySelector('#newText');
    if (ta && state.newDraft.text && !ta.value) ta.value = state.newDraft.text;
  }

  async function resolveApproval(id, decision) {
    document.querySelectorAll(`[data-approval-card][data-id="${CSS.escape(id)}"]`).forEach((n) => n.remove());
    if (state.timeline?.approvals) {
      state.timeline.approvals = state.timeline.approvals.filter((a) => a.id !== id);
    }
    await api(`/api/approvals/${encodeURIComponent(id)}/resolve`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ decision }),
    });
    if (state.bootstrap?.pendingApprovals) {
      state.bootstrap.pendingApprovals = state.bootstrap.pendingApprovals.filter((p) => p.id !== id);
    }
    updateInboxBadge();
    renderInbox();
    toast(decision === 'deny' ? '已拒绝' : '已允许');
    refreshBootstrap().then(() => renderInbox()).catch(() => {});
    if (state.sessionId && document.querySelector('.panel[data-screen="detail"].active')) {
      api(`/api/sessions/${encodeURIComponent(state.sessionId)}/timeline`).then((data) => {
        if (!data) return;
        state.timeline = { ...(state.timeline || {}), approvals: data.approvals || [] };
        renderApprovalsInThread();
      }).catch(() => {});
    }
  }

  const SESSION_SCREENS = new Set(['detail', 'diff', 'subagents', 'terminal']);

  function unwatchSession() {
    if (state.watchedSession && state.ws && state.ws.readyState === WebSocket.OPEN) {
      try { state.ws.send(JSON.stringify({ type: 'unwatch', sessionId: state.watchedSession })); } catch { /* */ }
    }
    state.watchedSession = '';
  }

  function watchSession(id) {
    if (!state.ws || state.ws.readyState !== WebSocket.OPEN) return;
    if (!SESSION_SCREENS.has(state.currentScreen)) return;
    if (state.watchedSession && state.watchedSession !== id) {
      state.ws.send(JSON.stringify({ type: 'unwatch', sessionId: state.watchedSession }));
    }
    state.watchedSession = id;
    state.ws.send(JSON.stringify({ type: 'watch', sessionId: id }));
  }

  async function loadUsage() {
    if (!state.sessionId) return;
    const now = Date.now();
    const renderUsage = (u) => {
      const mctx = document.getElementById('machineCtx');
      if (mctx) mctx.textContent = `${u.contextPct}% · ${u.contextUsed}/${u.contextTotal}`;
      const pct = Math.max(0, Math.min(100, Number(u.contextPct) || 0));
      const ringPct = document.getElementById('ringPct');
      const ringArc = document.getElementById('ringArc');
      if (ringPct) ringPct.textContent = pct > 0 && pct < 1 ? pct.toFixed(1) : String(Math.round(pct));
      if (ringArc) ringArc.setAttribute('stroke-dashoffset', String(75.4 * (1 - pct / 100)));
      const box = document.getElementById('usageBody');
      if (!box) return;
      const shownPct = pct > 0 && pct < 1 ? pct.toFixed(1) : String(Math.round(pct));
      box.innerHTML = `
        <div style="display:flex;align-items:center;gap:14px;margin:6px 0 12px">
          <div class="ring" style="width:64px;height:64px">
            <svg width="64" height="64" viewBox="0 0 64 64"><circle cx="32" cy="32" r="26" fill="none" stroke="var(--ring-track)" stroke-width="5"/><circle cx="32" cy="32" r="26" fill="none" stroke="var(--ring-fill)" stroke-width="5" stroke-dasharray="163.4" stroke-dashoffset="${(163.4 * (1 - pct / 100)).toFixed(1)}" stroke-linecap="round"/></svg>
            <span style="font-size:14px">${shownPct}%</span>
          </div>
          <div style="flex:1">
            <div class="kv"><span class="k">已用上下文</span><span class="v">${escapeHtml(String(u.contextUsed))} / ${escapeHtml(String(u.contextTotal))}（${escapeHtml(String(u.contextPct))}%）</span></div>
            <div class="kv"><span class="k">输入 token</span><span class="v">${escapeHtml(String(u.inputTokens ?? '—'))}</span></div>
            <div class="kv"><span class="k">输出 token</span><span class="v">${escapeHtml(String(u.outputTokens ?? '—'))}</span></div>
            <div class="kv"><span class="k">轮次</span><span class="v">${escapeHtml(String(u.turns ?? '—'))}</span></div>
            <div class="kv"><span class="k">模型</span><span class="v">${escapeHtml(u.model || '—')}</span></div>
          </div>
        </div>
        <div class="note" style="margin-top:8px">数值为估算（字符数 ÷ 3.2），仅用于判断上下文是否接近上限。</div>`;
    };
    if (state.usageSid === state.sessionId && state.usageAt && now - state.usageAt < 5000 && state.usage) {
      renderUsage(state.usage);
      return;
    }
    try {
      const u = await api(`/api/sessions/${encodeURIComponent(state.sessionId)}/usage`);
      u.sessionId = state.sessionId;
      state.usage = u;
      state.usageAt = now;
      state.usageSid = state.sessionId;
      renderUsage(u);
    } catch (e) {
      const box = document.getElementById('usageBody');
      if (box) box.innerHTML = `<div class="note">${escapeHtml(e.message || '用量读取失败')}</div>`;
    }
  }

  async function loadMoreSheet() {
    const sub = document.getElementById('moreSub');
    if (sub) sub.textContent = state.timelineMeta.title || '—';
    try {
      const d = await api(`/api/sessions/${encodeURIComponent(state.sessionId)}/diff`);
      const n = d.totals?.files ?? (d.files || []).length;
      const el = document.getElementById('moreDiffCount');
      if (el) el.textContent = `${n} 个 · +${d.totals?.add || 0} −${d.totals?.del || 0}`;
    } catch { /* */ }
    try {
      const sa = await api(`/api/sessions/${encodeURIComponent(state.sessionId)}/subagents`);
      const el = document.getElementById('moreSubCount');
      const list = sa.subagents || [];
      const running = list.filter((x) => x.status === 'running').length;
      if (el) el.textContent = `${list.length} 个 · ${running} 运行中`;
    } catch {
      const el = document.getElementById('moreSubCount');
      if (el) el.textContent = '暂无法读取';
    }
  }

  function sessionSummaryText(sessionId = state.sessionId) {
    const boot = bootstrapSession(sessionId) || {};
    const title = boot.title || state.timelineMeta.title || sessionId || '';
    const repo = repoOf(boot) || '';
    const branch = boot.gitBranch && boot.gitBranch !== '—' ? boot.gitBranch : '';
    const last = boot.last?.text || '';
    return [title, repo, branch, last].filter(Boolean).join(' · ');
  }

  function copySessionSummary(sessionId = state.sessionId) {
    const text = sessionSummaryText(sessionId);
    if (!text) return toast('没有可复制的摘要');
    return copyText(text).then(() => toast('已复制摘要'));
  }

  function currentPrefs() {
    return state.bootstrap?.pair?.prefs || {};
  }

  function wifiBlocked() {
    if (!currentPrefs().wifiOnly) return false;
    const c = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
    const type = String(c?.type || '');
    if (!type) return false;
    return type !== 'wifi' && type !== 'ethernet';
  }

  function applyRuntimePrefs() {
    const blocked = wifiBlocked();
    setOffline(blocked);
    const banner = document.getElementById('offlineBanner');
    if (blocked && banner) banner.textContent = '仅 Wi-Fi 已开启，当前不是 Wi-Fi，已暂停同步';
    const e2e = document.getElementById('prefE2eSub');
    if (e2e) e2e.textContent = location.protocol === 'https:' ? '当前通道 HTTPS' : '当前通道 HTTP（局域网）';
  }

  function maybeNotifyApprovals() {
    const n = pendingCount();
    const prefs = currentPrefs();
    if (prefs.pushApprovals === false) {
      state.lastPendingNotify = n;
      return;
    }
    if (n > (state.lastPendingNotify || 0) && typeof Notification !== 'undefined') {
      const fire = () => {
        try { new Notification('Tether 待审批', { body: `${n} 条待处理`, tag: 'tether-approval' }); } catch { /* */ }
      };
      if (Notification.permission === 'granted') fire();
      else if (Notification.permission !== 'denied') Notification.requestPermission().then((p) => { if (p === 'granted') fire(); });
    }
    state.lastPendingNotify = n;
  }

  function filterSheetList(listId, query) {
    const host = document.getElementById(listId);
    if (!host) return;
    const q = String(query || '').trim().toLowerCase();
    let shown = 0;
    host.querySelectorAll('.opt').forEach((el) => {
      const hit = !q || (el.innerText || '').toLowerCase().includes(q);
      el.hidden = !hit;
      if (hit) shown += 1;
    });
    let empty = host.querySelector('.sheet-empty');
    if (!shown) {
      if (!empty) {
        empty = document.createElement('div');
        empty.className = 'note sheet-empty';
        empty.textContent = '没有匹配项';
        host.appendChild(empty);
      }
      empty.hidden = false;
    } else if (empty) {
      empty.hidden = true;
    }
  }

  async function loadSlashSheet() {
    const host = document.getElementById('slashSheetList');
    const sub = document.getElementById('slashSheetSub');
    if (!host) return;
    const boot = bootstrapSession(state.sessionId) || {};
    const tool = (boot.tool || state.timelineMeta.tool) === 'claude' ? 'claude' : 'cursor';
    const workspace = boot.cwd || '';
    if (sub) sub.textContent = tool === 'claude' ? 'Claude Code 原生命令与 skill' : 'Cursor skill 与项目命令';
    host.innerHTML = '<div class="note">正在读取本机命令…</div>';
    try {
      const d = await api(`/api/commands?tool=${encodeURIComponent(tool)}&workspace=${encodeURIComponent(workspace)}`);
      const rows = [...(d.native || []), ...(d.commands || []), ...(d.skills || [])];
      host.replaceChildren();
      if (!rows.length) {
        host.innerHTML = '<div class="note">本机没有发现可用命令或 skill。</div>';
        return;
      }
      const picked = (document.getElementById('msgInput')?.value || '').trim();
      rows.forEach((it) => {
        const b = document.createElement('button');
        b.type = 'button';
        const on = picked === it.cmd || picked.startsWith(`${it.cmd} `);
        b.className = 'opt' + (on ? ' on' : '');
        b.dataset.cmd = it.cmd || '';
        b.innerHTML = `<span class="om"><b>${escapeHtml(it.cmd)}</b><span>${escapeHtml(it.hint || it.title || '')}</span></span><span class="oc">${on ? '当前' : ''}</span>`;
        host.appendChild(b);
      });
      filterSheetList('slashSheetList', document.getElementById('slashSearch')?.value || '');
    } catch (e) {
      host.innerHTML = `<div class="note">${escapeHtml(e.message)}</div>`;
    }
  }

  async function loadSearchSheet() {
    const host = document.getElementById('searchSheetList');
    const input = document.querySelector('#sheet-search input[type="search"]');
    if (!host) return;
    const q = (input?.value || '').trim();
    if (!q) {
      host.innerHTML = '<div class="note">输入关键词搜索会话标题与消息内容。</div>';
      return;
    }
    host.innerHTML = '<div class="note">搜索中…</div>';
    try {
      const d = await api(`/api/search?q=${encodeURIComponent(q)}&limit=20`);
      const hits = d.hits || [];
      host.replaceChildren();
      if (!hits.length) {
        host.innerHTML = '<div class="note">没有匹配结果。</div>';
        return;
      }
      hits.forEach((h) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'opt';
        b.innerHTML = `<span class="om"><b>${escapeHtml(h.title || h.sessionId)}</b><span>${escapeHtml(h.field)} · ${escapeHtml(h.snippet || '')}</span></span>`;
        b.addEventListener('click', () => { closeSheets(); openSession(h.sessionId); });
        host.appendChild(b);
      });
    } catch (e) { host.innerHTML = `<div class="note">${escapeHtml(e.message)}</div>`; }
  }

  function loadSessionSearch() {
    const host = document.getElementById('sessionSearchList');
    const input = document.querySelector('#sheet-searchsession input[type="search"]');
    if (!host) return;
    const q = (input?.value || '').trim().toLowerCase();
    if (!q) { host.innerHTML = '<div class="note">在当前会话的消息与工具输出中查找。</div>'; return; }
    host.replaceChildren();
    let n = 0;
    for (const it of state.itemsByKey.values()) {
      const hay = `${it.text || ''} ${it.cmd || ''} ${it.body || ''}`.toLowerCase();
      if (!hay.includes(q)) continue;
      n += 1;
      const div = document.createElement('div');
      div.className = 'opt';
      const snippet = String(it.text || it.cmd || it.body || '').slice(0, 120);
      div.innerHTML = `<span class="om"><b>${escapeHtml(it.kind)}</b><span>${escapeHtml(snippet)}</span></span>`;
      host.appendChild(div);
    }
    if (!n) host.innerHTML = '<div class="note">本会话没有匹配项。</div>';
  }

  async function loadAuditSheet() {
    const host = document.getElementById('auditSheetList');
    if (!host) return;
    try {
      const d = await api('/api/audit?limit=50');
      host.replaceChildren();
      const entries = d.entries || [];
      if (!entries.length) { host.innerHTML = '<div class="note">暂无审计记录。</div>'; return; }
      entries.forEach((e) => {
        const row = document.createElement('div');
        row.className = 'kv';
        const time = e.at ? new Date(e.at).toLocaleString('zh-CN', { hour12: false }) : '';
        row.innerHTML = `<span class="k">${escapeHtml(e.type || '')}</span><span class="v">${escapeHtml(e.decision || '')} · ${escapeHtml(String(e.command || '').slice(0, 80))}</span>`;
        host.appendChild(row);
      });
    } catch (e) { host.innerHTML = `<div class="note">${escapeHtml(e.message)}</div>`; }
  }

  function fillPairUi({ qrId, codeId, channelId, devicesId, lastId, urlHostId, rttId }) {
    const pair = state.bootstrap?.pair;
    if (!pair) return null;
    const qr = document.getElementById(qrId);
    if (qr && pair.qrSvg) {
      qr.innerHTML = pair.qrSvg;
      const svg = qr.querySelector('svg');
      if (svg) { svg.style.width = '100%'; svg.style.height = '100%'; }
    }
    const code = document.getElementById(codeId);
    if (code) code.textContent = `PAIR · ${pair.code || '—'} · token …${String(pair.token || '').slice(-4)}`;
    const ch = channelId ? document.getElementById(channelId) : null;
    if (ch) ch.textContent = pair.preferredKind || pair.url || 'request';
    const dev = document.getElementById(devicesId);
    if (dev) dev.textContent = (pair.devices || []).map((x) => x.name).join('、') || '—';
    if (lastId) {
      const last = document.getElementById(lastId);
      if (last) last.textContent = state.rttMs != null ? `延迟 ${state.rttMs}ms` : '刚刚';
    }
    if (urlHostId) {
      const hostEl = document.getElementById(urlHostId);
      let host = '—';
      try {
        if (pair.url) host = new URL(pair.url).host;
        else host = location.host;
      } catch { host = String(pair.url || location.host); }
      if (hostEl) hostEl.textContent = host;
    }
    if (rttId) {
      const rttEl = document.getElementById(rttId);
      if (rttEl) rttEl.textContent = state.rttMs != null ? `${state.rttMs}ms` : '测量中…';
    }
    return pair;
  }

  async function loadPairSheet() {
    fillPairUi({
      qrId: 'pairQr',
      codeId: 'pairCodeLine',
      channelId: 'pairChannel',
      devicesId: 'pairDevices',
      lastId: 'pairLastSeen',
    });
    const pair = state.bootstrap?.pair;
    if (!pair) return;
  }

  async function loadSettingsConnect() {
    fillPairUi({
      qrId: 'settingsPairQr',
      codeId: 'settingsPairCode',
      devicesId: 'settingsPairDevices',
      urlHostId: 'settingsPairHost',
      rttId: 'settingsPairRtt',
    });
  }

  async function loadCommitSheet() {
    const branch = document.getElementById('commitBranch');
    const files = document.getElementById('commitFiles');
    if (branch) branch.textContent = resolveDisplayBranch(state.timelineMeta.gitBranch, state.sessionId) || '—';
    try {
      const d = await api(`/api/sessions/${encodeURIComponent(state.sessionId)}/diff`);
      if (files) files.textContent = `${d.totals?.files ?? (d.files || []).length} 个 · +${d.totals?.add || 0} −${d.totals?.del || 0}`;
    } catch { /* */ }
  }

  async function loadNewBranchSheet() {
    const base = document.getElementById('newBranchBase');
    if (base) base.textContent = resolveDisplayBranch(state.timelineMeta.gitBranch, state.sessionId) || '—';
  }

  function renderAttachments() {
    const row = document.getElementById('attachRow');
    if (!row) return;
    if (!state.attachChips.length) {
      row.hidden = true;
      row.replaceChildren();
      return;
    }
    row.hidden = false;
    row.replaceChildren();
    state.attachChips.forEach((a, i) => {
      const chip = document.createElement('span');
      chip.className = 'attach-chip';
      chip.innerHTML = `
        <span class="an">${escapeHtml(a.name)}</span>
        <span class="as">${escapeHtml(a.sizeLabel || '')}</span>
        <button type="button" class="ax" data-attach-remove="${i}" aria-label="移除">×</button>`;
      row.appendChild(chip);
    });
  }

  function addAttachment(kind) {
    if (kind === 'file') {
      openRepoFileSheet();
      return;
    }
    // 用真实文件选择器；用户取消就不生成任何占位
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = kind === 'image' ? 'image/*' : '';
    input.style.display = 'none';
    document.body.appendChild(input);
    input.addEventListener('change', async () => {
      const file = input.files?.[0];
      input.remove();
      if (!file) return;
      const chip = {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        name: file.name,
        size: file.size,
        sizeLabel: file.size > 1024 * 1024
          ? `${(file.size / 1024 / 1024).toFixed(1)}MB`
          : `${Math.max(1, Math.round(file.size / 1024))}KB`,
        uploading: true,
        file,
      };
      state.attachChips.push(chip);
      renderAttachments();
      try {
        const b64 = await new Promise((resolve, reject) => {
          const fr = new FileReader();
          fr.onload = () => resolve(String(fr.result || '').split(',').pop() || '');
          fr.onerror = () => reject(new Error('读取文件失败'));
          fr.readAsDataURL(file);
        });
        const res = await api('/api/uploads', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: file.name, dataBase64: b64 }),
        });
        if (res.ok === false) {
          toast(res.reason || '上传失败');
          state.attachChips = state.attachChips.filter((x) => x.id !== chip.id);
          renderAttachments();
          return;
        }
        chip.uploaded = true;
        chip.uploadPath = res.path;
        chip.uploading = false;
        // 把附件引用追加到输入框
        const inp = document.getElementById('msgInput');
        if (inp) {
          const ref = `[附件 ${file.name}]`;
          inp.value = inp.value ? `${inp.value} ${ref}` : ref;
          autoGrowTextarea(inp);
        }
        renderAttachments();
        toast('附件已上传');
      } catch (e) {
        toast(e.message || String(e));
        state.attachChips = state.attachChips.filter((x) => x.id !== chip.id);
        renderAttachments();
      }
    });
    input.click();
  }

  function appendTimelineItems(items, { state: tlState, nextCursor, reset, live } = {}) {
    const prevRun = state.timelineMeta.state;
    if (tlState !== undefined) state.timelineMeta.state = tlState;
    if (live !== undefined) state.timelineMeta.live = live;
    if (nextCursor) state.nextCursor = nextCursor;
    clearPendingUserIfMatched(items);
    const doReset = reset === true;
    const wasNear = doReset || (!state.userScrolledUp && detailNearBottom());
    if (doReset) {
      state.itemsByKey.clear();
      state.nextSeq = 0;
    }
    (items || []).forEach((it) => {
      const prev = findPrevItem(it);
      const merged = {
        ...prev,
        ...it,
        _i: prev?._i ?? state.nextSeq++,
        _sid: state.sessionId,
      };
      upsertItem(merged, merged._i);
    });
    dropRepeatedBubbles();
    syncThreadFromMap();
    expandLastThinkingIfRunning();
    startThinkingTimer();
    updateRunningPlaceholder();
    if (state.timelineMeta.state !== 'running') stopThinkingTimer();
    if (tlState !== undefined && tlState !== prevRun) renderComposer();
    rememberTimelineCache();
    requestAnimationFrame(() => {
      if (wasNear) {
        state.userScrolledUp = false;
        scrollDetailBottom(false);
      } else {
        state.detailFabHasNew = true;
        updateDetailFab();
      }
    });
  }

  async function catchUpSession() {
    if (!SESSION_SCREENS.has(state.currentScreen)) return;
    if (!state.sessionId || !state.nextCursor) return;
    const sid = state.sessionId;
    const gen = state.sessionOpenGen;
    let cursor = state.nextCursor;
    for (let round = 0; round < 3; round += 1) {
      let r;
      try {
        r = await api(`/api/sessions/${encodeURIComponent(sid)}/stream?after=${encodeURIComponent(cursor)}&limit=200`);
      } catch {
        return;
      }
      if (sid !== state.sessionId || gen !== state.sessionOpenGen) return;
      if (r.reset === true) {
        await openSession(sid);
        return;
      }
      const batch = r.items || [];
      const stateDiffers = r.state && r.state !== state.timelineMeta.state;
      const liveDiffers = typeof r.live === 'boolean' && r.live !== state.timelineMeta.live;
      if (batch.length || stateDiffers || liveDiffers) {
        appendTimelineItems(batch, {
          state: r.state,
          nextCursor: r.nextCursor,
          live: r.live,
        });
      } else if (r.nextCursor) {
        state.nextCursor = r.nextCursor;
      }
      if (!r.nextCursor) break;
      cursor = r.nextCursor;
      if (batch.length < 200) break;
    }
  }

  function refreshBootstrapSoon(delay = 600) {
    clearTimeout(state.bootTimer);
    state.bootTimer = setTimeout(() => refreshBootstrap().catch(() => {}), delay);
  }

  function connectWs() {
    if (!TOKEN) return;
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(`${proto}://${location.host}${APP_BASE}/ws?token=${encodeURIComponent(TOKEN)}`);
    state.ws = ws;
    ws.onopen = () => {
      state.wsReady = true;
      state.lastWsMsgAt = Date.now();
      clearTimeout(state.offlineDelayTimer);
      state.offlineDelayTimer = null;
      setOffline(false);
      state.wsRetry = 0;
      const isReconnect = state.wsConnects > 0;
      if (state.sessionId && SESSION_SCREENS.has(state.currentScreen)) watchSession(state.sessionId);
      if (isReconnect) {
        refreshBootstrapSoon();
        if (state.sessionId) catchUpSession().catch(() => {});
      }
      state.wsConnects += 1;
    };
    ws.onmessage = (ev) => {
      state.lastWsMsgAt = Date.now();
      let m;
      try { m = JSON.parse(ev.data); } catch { return; }
      if (m.type === 'pong' && m.t) {
        const sample = Math.max(0, Date.now() - m.t);
        state.rttSamples.push(sample);
        if (state.rttSamples.length > 5) state.rttSamples.shift();
        const sorted = [...state.rttSamples].sort((a, b) => a - b);
        const rtt = sorted[Math.floor(sorted.length / 2)];
        state.rttMs = rtt;
        const sync = document.getElementById('ctxSync');
        if (sync && state.sessionId) {
          sync.textContent = `延迟 ${rtt}ms`;
          sync.classList.toggle('bad', rtt > 600);
        }
        const pingText = document.getElementById('pingText');
        if (pingText) pingText.textContent = `${rtt}ms`;
        const mrtt = document.getElementById('machineRtt');
        if (mrtt) mrtt.textContent = `${rtt}ms`;
        const spr = document.getElementById('settingsPairRtt');
        if (spr) spr.textContent = `${rtt}ms`;
        return;
      }
      if (m.type === 'timeline_append' && m.sessionId === state.sessionId) {
        appendTimelineItems(m.items || [], {
          state: m.state,
          nextCursor: m.nextCursor,
          reset: m.reset,
          live: m.live,
        });
      }
      if (m.type === 'timeline_done' && m.sessionId === state.sessionId) {
        state.timelineMeta.state = m.state === 'failed' ? 'failed' : 'idle';
        state.timelineMeta.live = false;
        renderComposer();
        if (m.error) toast('本轮失败：' + String(m.error).slice(0, 120));
        refreshBootstrapSoon();
        loadUsage().catch(() => {});
      }
      if (m.type === 'queue_changed' && m.sessionId === state.sessionId) loadQueue().catch(() => {});
      if (m.type === 'diff_changed' && m.sessionId === state.sessionId) {
        loadChangedBar().catch(() => {});
        if (document.querySelector('.panel[data-screen="diff"].active')) loadDiff().catch(() => {});
      }
      if (m.type === 'sessions_changed') refreshBootstrapSoon();
      if (m.type === 'session_state' || m.type === 'bootstrap_tick') refreshBootstrapSoon();
      if (m.type === 'approvals_changed') {
        refreshBootstrapSoon();
        if (state.sessionId && document.querySelector('.panel[data-screen="detail"].active')) {
          api(`/api/sessions/${encodeURIComponent(state.sessionId)}/timeline`).then((data) => {
            if (data?.approvals) {
              state.timeline = { ...(state.timeline || {}), approvals: data.approvals };
              renderApprovalsInThread();
            }
          }).catch(() => {});
          catchUpSession().catch(() => {});
        }
      }
    };
    ws.onclose = () => {
      if (state.ws && state.ws !== ws) return;
      state.wsReady = false;
      clearTimeout(state.offlineDelayTimer);
      state.offlineDelayTimer = setTimeout(() => {
        if (!state.wsReady) setOffline(true);
      }, 2500);
      const retry = state.wsRetry = (state.wsRetry || 0) + 1;
      setTimeout(connectWs, Math.min(5000, 1500 * retry));
    };
    ws.onerror = () => { /* offline delayed in onclose */ };
  }

  function isPublicConsoleHost() {
    const h = location.hostname || '';
    if (!h || h === 'localhost' || h === '127.0.0.1' || h === '::1') return false;
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h)) return false;
    return h.includes('.');
  }

  function publicBaseOf(rawUrl) {
    try {
      const u = new URL(rawUrl);
      return u.origin + u.pathname.replace(/\/+$/, '');
    } catch { return ''; }
  }
  function currentPageBase() {
    return location.origin + location.pathname.replace(/\/+$/, '');
  }
  function followPublicBase(rawPublicUrl) {
    const nextBase = publicBaseOf(rawPublicUrl);
    if (!nextBase || nextBase === currentPageBase()) return;
    if (state.addrFollowedOrigin === nextBase) return;
    state.addrFollowedOrigin = nextBase;
    toast('隧道地址已更新，正在切换…');
    const url = `${nextBase}/?token=${encodeURIComponent(TOKEN)}${state.sessionId ? `&session=${encodeURIComponent(state.sessionId)}` : ''}`;
    setTimeout(() => { location.replace(url); }, 400);
  }

  function startAddressFollower() {
    if (!isPublicConsoleHost() || typeof EventSource === 'undefined') return;
    if (state.addrFollowerStarted) return;
    const rz = state.bootstrap?.pair?.rendezvous;
    if (!rz?.base || !rz?.topic) return;
    state.addrFollowerStarted = true;
    const es = new EventSource(`${rz.base}/${rz.topic}/sse`);
    es.onmessage = (ev) => {
      try {
        const outer = JSON.parse(ev.data);
        const raw = outer.message || outer.message_raw || '';
        let msg;
        try {
          msg = JSON.parse(raw);
        } catch {
          return;
        }
        if (!msg || !/^https?:\/\//.test(msg.publicUrl || '')) return;
        followPublicBase(msg.publicUrl);
      } catch { /* */ }
    };
    es.onerror = () => {};

    async function fetchLatest() {
      if (state.addrPollBusy) return;
      state.addrPollBusy = true;
      try {
        const signal = typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(8000) : undefined;
        const r = await fetch(`${rz.base}/${rz.topic}/json?poll=1&since=all`, { signal });
        const text = await r.text();
        let lastPublicUrl = '';
        for (const line of text.split('\n')) {
          const t = line.trim();
          if (!t) continue;
          try {
            const row = JSON.parse(t);
            if (row.event !== 'message') continue;
            const raw = row.message || row.message_raw || '';
            let msg;
            try {
              msg = JSON.parse(raw);
            } catch {
              continue;
            }
            if (msg && /^https?:\/\//.test(msg.publicUrl || '')) {
              lastPublicUrl = msg.publicUrl;
            }
          } catch { /* */ }
        }
        if (lastPublicUrl) followPublicBase(lastPublicUrl);
      } catch { /* */ }
      finally {
        state.addrPollBusy = false;
      }
    }

    setInterval(fetchLatest, 60000);
    setTimeout(fetchLatest, 1200);
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) fetchLatest();
    });
  }

  async function refreshBootstrap() {
    if (!TOKEN) {
      toast('请带上 ?token= 打开');
      return;
    }
    if (state.bootInFlight) {
      state.bootPending = true;
      return state.bootInFlight;
    }
    state.bootInFlight = (async () => {
    try {
      state.bootstrap = await api('/api/bootstrap');
      cachePut('bootstrap', {
        sessions: state.bootstrap?.sessions || [],
        version: state.bootstrap?.version || '',
        savedAt: Date.now(),
      });
      const prefs = state.bootstrap?.pair?.prefs || {};
      [
        ['prefPush', 'pushApprovals', true],
        ['prefWifi', 'wifiOnly', false],
        ['prefE2e', 'e2e', true],
        ['prefAutoSubmit', 'autoSubmitInjected', true],
      ].forEach(([id, key, def]) => {
        const el = document.getElementById(id);
        if (!el) return;
        el.checked = prefs[key] !== undefined ? Boolean(prefs[key]) : def;
      });
      setOffline(false);
      const ver = document.getElementById('verText');
      if (ver) ver.textContent = state.bootstrap?.version || '—';
      renderMstrip();
      renderStateChips();
      startAddressFollower();
      renderRepoChips();
      renderSessions();
      renderMachinePage();
      updateInboxBadge();
      renderInbox();
      applyRuntimePrefs();
      maybeNotifyApprovals();
      const pendingNow = pendingCount();
      if (pendingNow > (state.lastPendingToast || 0)) toast(`有 ${pendingNow} 条待审批`);
      state.lastPendingToast = pendingNow;
      if (state.sessionId && document.querySelector('.panel[data-screen="detail"].active')) {
        renderApprovalsInThread();
        const boot = bootstrapSession(state.sessionId);
        if (boot && boot.id === state.sessionId) {
          state.timelineMeta.canSend = boot.canSend;
          if (boot.title) state.timelineMeta.title = boot.title;
        }
        loadSettingsConnect().catch(() => {});
        renderComposer();
        renderDetailHead(state.timelineMeta);
      }
    } catch (e) {
      toast(e.message);
      throw e;
    } finally {
      state.bootInFlight = null;
      if (state.bootPending) {
        state.bootPending = false;
        refreshBootstrap().catch(() => {});
      }
    }
    })();
    return state.bootInFlight;
  }

  function applyTheme(pref) {
    const root = document.documentElement;
    const mql = window.matchMedia?.('(prefers-color-scheme: light)');
    let resolved = pref;
    if (pref === 'auto') resolved = mql?.matches ? 'day' : 'night';
    root.setAttribute('data-theme', resolved);
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', resolved === 'day' ? '#F3F0EA' : '#0B0D10');
    document.querySelectorAll('[data-theme-set]').forEach((b) => {
      b.classList.toggle('on', b.getAttribute('data-theme-set') === pref);
    });
  }

  function setTheme(pref) {
    try { localStorage.setItem('tether-theme', pref); } catch { /* */ }
    applyTheme(pref);
  }

  function setSize(sz) {
    document.documentElement.setAttribute('data-size', sz);
    try { localStorage.setItem('tether-size', sz); } catch { /* */ }
    document.querySelectorAll('[data-size-set]').forEach((b) => {
      b.classList.toggle('on', b.getAttribute('data-size-set') === sz);
    });
  }

  function voiceShow(stage) {
    state.voice.stage = stage;
    document.querySelectorAll('#sheet-voice [data-vstage]').forEach((el) => {
      el.hidden = el.getAttribute('data-vstage') !== stage;
    });
  }

  function voiceReset() {
    clearInterval(state.voice.timer);
    state.voice.sec = 0;
    stopVoiceRecorder(true);
    voiceShow('idle');
  }

  /** 把 MediaRecorder 的 blob 解成 16k 单声道 WAV（daemon 侧 SAPI / 远端 ASR 都吃 WAV） */
  async function encodeWav16k(blob) {
    const arr = await blob.arrayBuffer();
    const AC = window.AudioContext || window.webkitAudioContext;
    const ctx = new AC();
    const decoded = await ctx.decodeAudioData(arr);
    const targetRate = 16000;
    const ratio = decoded.sampleRate / targetRate;
    const outLen = Math.floor(decoded.length / ratio);
    const mono = new Float32Array(outLen);
    const ch = decoded.numberOfChannels;
    for (let c = 0; c < ch; c += 1) {
      const data = decoded.getChannelData(c);
      for (let i = 0; i < outLen; i += 1) {
        const src = Math.min(data.length - 1, Math.floor(i * ratio));
        mono[i] += data[src] / ch;
      }
    }
    await ctx.close().catch(() => {});
    // 16-bit PCM WAV
    const buf = new ArrayBuffer(44 + outLen * 2);
    const view = new DataView(buf);
    const writeStr = (off, s) => { for (let i = 0; i < s.length; i += 1) view.setUint8(off + i, s.charCodeAt(i)); };
    writeStr(0, 'RIFF'); view.setUint32(4, 36 + outLen * 2, true); writeStr(8, 'WAVE');
    writeStr(12, 'fmt '); view.setUint32(16, 16, true); view.setUint16(20, 1, true);
    view.setUint16(22, 1, true); view.setUint32(24, targetRate, true);
    view.setUint32(28, targetRate * 2, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
    writeStr(36, 'data'); view.setUint32(40, outLen * 2, true);
    let off = 44;
    for (let i = 0; i < outLen; i += 1) {
      const s = Math.max(-1, Math.min(1, mono[i]));
      view.setInt16(off, s < 0 ? s * 0x8000 : s * 0x7fff, true);
      off += 2;
    }
    return buf;
  }

  function stopVoiceRecorder(discard) {
    const rec = state.voice.recorder;
    if (!rec) return;
    state.voice.recorder = null;
    try {
      if (discard) rec._discard = true;
      rec.stop();
    } catch { /* */ }
    state.voice.chunks = [];
  }

  /** Android 原生识别结果回调（由 MainActivity 注入 window.__tetherSpeech） */
  window.__tetherSpeech = function (payload) {
    if (!payload || !payload.type) return;
    const result = document.getElementById('voiceResult');
    if (payload.type === 'partial') {
      if (result) result.textContent = payload.text;
      if (state.voice.stage !== 'recording') voiceShow('recording');
      return;
    }
    if (payload.type === 'result') {
      if (result) result.textContent = payload.text;
      voiceShow('result');
      return;
    }
    if (payload.type === 'error') {
      if (result) result.textContent = payload.message || '识别失败';
      voiceShow('result');
    }
  };

  function nativeSpeechAvailable() {
    return Boolean(window.TetherSpeech && window.TetherSpeech.available && window.TetherSpeech.available());
  }

  async function voiceStart() {
    // ① Android 原生识别优先：质量高、无需上传音频
    if (nativeSpeechAvailable()) {
      state.voice.engine = { engine: 'android', quality: 'high' };
      voiceShow('recording');
      state.voice.sec = 0;
      const timerEl = document.getElementById('voiceTimer');
      if (timerEl) timerEl.textContent = '00:00';
      clearInterval(state.voice.timer);
      state.voice.timer = setInterval(() => {
        state.voice.sec += 1;
        const m = String(Math.floor(state.voice.sec / 60)).padStart(2, '0');
        const s = String(state.voice.sec % 60).padStart(2, '0');
        const tEl = document.getElementById('voiceTimer');
        if (tEl) tEl.textContent = `${m}:${s}`;
      }, 1000);
      try { window.TetherSpeech.start(); } catch (e) { toast(`语音启动失败：${e.message || e}`); }
      return;
    }

    // ② 走到这里说明不是 Android 原生环境：问 daemon 有没有识别引擎
    try {
      const cfg = await api('/api/speech');
      state.voice.engine = cfg;
      if (cfg.engine === 'none') {
        voiceShow('result');
        const result = document.getElementById('voiceResult');
        if (result) result.textContent = '本机未配置语音识别（设置 TETHER_ASR_URL）。可在输入框直接打字。';
        return;
      }
    } catch { /* 忽略，继续尝试录音 */ }

    const sub = document.getElementById('voiceSub');
    if (sub && state.voice.engine?.quality === 'low') {
      sub.textContent = '本机引擎（Windows 听写）识别质量较低；配置 TETHER_ASR_URL 可用 Whisper';
    }

    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      voiceShow('result');
      const result = document.getElementById('voiceResult');
      if (result) result.textContent = '当前环境不支持浏览器录音（需 HTTPS 或 localhost）。可在输入框直接打字。';
      return;
    }

    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (e) {
      voiceShow('result');
      const result = document.getElementById('voiceResult');
      if (result) result.textContent = `无法访问麦克风：${e.message || e}`;
      return;
    }

    state.voice.chunks = [];
    let rec;
    try {
      rec = new MediaRecorder(stream);
    } catch (e) {
      stream.getTracks().forEach((t) => t.stop());
      voiceShow('result');
      const result = document.getElementById('voiceResult');
      if (result) result.textContent = `录音初始化失败：${e.message || e}`;
      return;
    }
    state.voice.recorder = rec;
    state.voice.stream = stream;
    rec.ondataavailable = (ev) => { if (ev.data?.size) state.voice.chunks.push(ev.data); };
    rec.onstop = () => {
      stream.getTracks().forEach((t) => t.stop());
      if (rec._discard) return;
      const blob = new Blob(state.voice.chunks || [], { type: rec.mimeType || 'audio/webm' });
      state.voice.chunks = [];
      if (!blob.size) {
        voiceShow('result');
        const result = document.getElementById('voiceResult');
        if (result) result.textContent = '没有录到音频。';
        return;
      }
      transcribeVoice(blob).catch((e) => {
        voiceShow('result');
        const result = document.getElementById('voiceResult');
        if (result) result.textContent = `转写失败：${e.message || e}`;
      });
    };
    rec.start();

    voiceShow('recording');
    state.voice.sec = 0;
    const timerEl = document.getElementById('voiceTimer');
    if (timerEl) timerEl.textContent = '00:00';
    state.voice.timer = setInterval(() => {
      state.voice.sec += 1;
      const m = String(Math.floor(state.voice.sec / 60)).padStart(2, '0');
      const s = String(state.voice.sec % 60).padStart(2, '0');
      if (timerEl) timerEl.textContent = `${m}:${s}`;
    }, 1000);
  }

  async function transcribeVoice(blob) {
    voiceShow('transcribing');
    const wavBuf = await encodeWav16k(blob);
    const b64 = btoa(String.fromCharCode(...new Uint8Array(wavBuf)));
    const res = await api('/api/speech', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dataBase64: b64 }),
    });
    const result = document.getElementById('voiceResult');
    if (res.ok) {
      if (result) result.textContent = res.text;
      voiceShow('result');
    } else {
      if (result) result.textContent = res.reason || '转写失败';
      voiceShow('result');
    }
  }

  function voiceStop() {
    clearInterval(state.voice.timer);
    // Android 原生：停止后结果由 __tetherSpeech 回调回填
    if (state.voice.engine?.engine === 'android' && window.TetherSpeech?.stop) {
      try { window.TetherSpeech.stop(); } catch { /* */ }
      if (state.voice.stage === 'recording') voiceShow('transcribing');
      // 兜底：2s 内没有回调就保持当前状态
      setTimeout(() => {
        if (state.voice.stage === 'transcribing' && !document.getElementById('voiceResult')?.textContent) {
          voiceShow('idle');
        }
      }, 2000);
      return;
    }
    const rec = state.voice.recorder;
    if (rec) {
      stopVoiceRecorder(false);
    } else {
      voiceShow('transcribing');
    }
  }

  // 长按高风险允许：用事件委托，避免「渲染后未绑定」导致的首次点击无效
  let holdTimer = null;
  let holdTarget = null;
  document.addEventListener('pointerdown', (e) => {
    const btn = e.target.closest?.('[data-hold]');
    if (!btn) return;
    holdTarget = btn;
    clearTimeout(holdTimer);
    holdTimer = setTimeout(() => {
      const card = btn.closest('.approval, .ap-card, .inbox-item');
      const apId = btn.getAttribute('data-approve-id');
      if (btn.hasAttribute('data-high-allow') || btn.hasAttribute('data-high-always')) {
        enterHighRiskConfirm(card, apId, btn.getAttribute('data-approve') || 'allow');
      }
      holdTarget = null;
    }, Number(btn.getAttribute('data-hold') || 800));
  }, true);
  const cancelHold = () => { clearTimeout(holdTimer); holdTimer = null; holdTarget = null; };
  document.addEventListener('pointerup', cancelHold, true);
  document.addEventListener('pointercancel', cancelHold, true);
  document.addEventListener('pointerleave', cancelHold, true);

  document.addEventListener('click', (e) => {
    const t = e.target?.closest?.('button') || e.target;

    const backBtn = t.closest('[data-back]');
    if (backBtn) {
      e.preventDefault();
      if (!window.__tetherOnBack()) go('sessions', { replace: true });
      return;
    }
    const foldBtn = t.closest('[data-fold-group]');
    if (foldBtn) {
      const g = foldBtn.getAttribute('data-fold-group');
      if (g === 'done') state.expandedDone = !state.expandedDone;
      if (g === 'idle') state.expandedIdle = !state.expandedIdle;
      renderSessions();
      return;
    }
    const goBtn = t.closest('[data-go]');
    if (goBtn) {
      e.preventDefault();
      go(goBtn.getAttribute('data-go'));
      return;
    }
    const sheetBtn = t.closest('[data-sheet]');
    if (sheetBtn) {
      e.preventDefault();
      openSheet(sheetBtn.getAttribute('data-sheet'));
      return;
    }

    // 斜杠命令：填入输入框（必须先于 data-close-sheet，否则会被提前关掉且不填入）
    const slash = t.closest('#sheet-slash .opt');
    if (slash) {
      const cmd = (slash.querySelector('b')?.textContent || '').trim();
      const input = document.getElementById('msgInput');
      if (input && cmd) {
        input.value = cmd.startsWith('/') ? `${cmd} ` : cmd;
        autoGrowTextarea(input);
        input.focus();
        toast('已填入，可补充说明后发送');
      }
      closeSheets();
      return;
    }
    if (t.closest('[data-close-sheet]')) { closeSheets(); return; }

    const pickRepoFile = t.closest('[data-pick-repo-file]');
    if (pickRepoFile) {
      const fp = pickRepoFile.getAttribute('data-pick-repo-file') || '';
      if (fp) {
        state.attachChips.push({
          id: `${Date.now()}-rf`,
          name: fp,
          sizeLabel: '文件',
          fileRef: true,
        });
        const inp = document.getElementById('msgInput');
        if (inp) {
          const ref = `[文件 ${fp}]`;
          inp.value = inp.value ? `${inp.value} ${ref}` : ref;
          autoGrowTextarea(inp);
        }
        renderAttachments();
        toast('已添加文件引用');
      }
      closeSheets();
      return;
    }

    // 附件 sheet
    const attachOpt = t.closest('[data-add-attach]');
    if (attachOpt) {
      const kind = attachOpt.getAttribute('data-add-attach');
      addAttachment(kind);
      if (kind !== 'file') closeSheets();
      return;
    }
    const attachRm = t.closest('[data-attach-remove]');
    if (attachRm) {
      const i = Number(attachRm.getAttribute('data-attach-remove'));
      if (!Number.isNaN(i)) {
        state.attachChips.splice(i, 1);
        renderAttachments();
      }
      return;
    }

    // 通用 toast（data-toast）
    const toastEl = t.closest('[data-toast]');
    if (toastEl) {
      toast(toastEl.getAttribute('data-toast'));
      return;
    }
    // 通用二次确认（data-confirm）
    const confirmEl = t.closest('[data-confirm]');
    if (confirmEl) {
      const msg = confirmEl.getAttribute('data-confirm');
      setConfirm('确认操作', msg, () => toast('已确认'));
      openSheet('confirm');
      return;
    }
    if (t.id === 'pairUnbind') {
      setConfirm('解绑', '手机端解绑请在设置里退出并清除 token。电脑端配对码不会因此失效。', () => {
        try { localStorage.removeItem('tether_token'); } catch { /* */ }
        toast('已清除本机 token');
      });
      openSheet('confirm');
      return;
    }

    const themeSet = t.closest('[data-theme-set]');
    if (themeSet) { setTheme(themeSet.getAttribute('data-theme-set')); return; }
    const sizeSet = t.closest('[data-size-set]');
    if (sizeSet) { setSize(sizeSet.getAttribute('data-size-set')); return; }

    if (t.closest('[data-toggle-search]')) {
      const sb = document.getElementById('searchInline');
      sb?.classList.toggle('on');
      if (sb?.classList.contains('on')) document.getElementById('searchInput')?.focus();
      return;
    }
    if (t.closest('[data-clear-search]')) {
      const sb = document.getElementById('searchInline');
      sb?.classList.remove('on');
      const si = document.getElementById('searchInput');
      if (si) si.value = '';
      state.filters.q = '';
      renderSessions();
      return;
    }
    if (t.closest('[data-sort-toggle]')) {
      state.filters.sort = state.filters.sort === 'recent' ? 'created' : 'recent';
      const btn = document.getElementById('sortBtn');
      if (btn) btn.textContent = state.filters.sort === 'recent' ? '最近活动 ↓' : '创建时间 ↓';
      renderSessions();
      return;
    }

    const stateChip = t.closest('#stateChips .chip');
    if (stateChip) {
      state.filters.state = stateChip.getAttribute('data-filter') || 'all';
      renderStateChips();
      renderSessions();
      return;
    }
    const repoMore = t.closest('[data-repo-more]');
    if (repoMore) {
      state.repoChipsExpanded = true;
      renderRepoChips();
      return;
    }
    const repoChip = t.closest('#repoChips .chip');
    if (repoChip) {
      state.filters.repo = repoChip.getAttribute('data-repo') || 'all';
      renderRepoChips();
      renderSessions();
      return;
    }

    const swipeAct = t.closest('[data-swipe-act]');
    if (swipeAct) {
      const sw = swipeAct.closest('.swipe');
      const sid = sw?.dataset.sessionId;
      const kind = swipeAct.getAttribute('data-swipe-act');
      sw?.classList.remove('open');
      if (!sid) return;
      if (kind === 'archive' || kind === 'delete') {
        const title = kind === 'delete' ? '归档会话' : '归档会话';
        const text = kind === 'delete'
          ? '后端暂无删除接口，确认后将改为归档并从列表隐藏。'
          : '归档后将从列表隐藏。';
        setConfirm(title, text, () => {
          patchSession(sid, { archived: true }).then(() => {
            toast(kind === 'delete' ? '后端暂无删除接口，已改为归档' : '已归档');
            return refreshBootstrap();
          }).catch((err) => toast(err.message));
        });
        openSheet('confirm');
      } else if (kind === 'mute') {
        const row = bootstrapSession(sid);
        const next = !row?.muted;
        patchSession(sid, { muted: next }).then(() => {
          toast(next ? '已静音' : '已取消静音');
          return refreshBootstrap();
        }).catch((err) => toast(err.message));
      }
      return;
    }

    const subStop = t.closest('[data-sub-stop]');
    if (subStop && state.sessionId) {
      const sid = subStop.getAttribute('data-sub-stop');
      api(`/api/sessions/${encodeURIComponent(state.sessionId)}/subagents/${encodeURIComponent(sid)}/stop`, { method: 'POST' })
        .then((r) => {
          if (r.ok === false) toast(r.reason || '无法停止子 Agent');
          else toast('已停止子 Agent');
          return loadSubagents();
        }).catch((err) => toast(err.message));
      return;
    }

    if (t.closest('[data-thinking]')) {
      const th = t.closest('.thinking');
      const key = th?.dataset.itemKey;
      const nowOpen = th?.classList.toggle('open');
      if (key) {
        if (nowOpen) state.collapsedThinking.delete(key);
        else state.collapsedThinking.add(key);
      }
      const tail = th?.querySelector('.thinking-toggle');
      if (tail) tail.textContent = nowOpen ? '收起' : '展开';
      return;
    }
    if (t.closest('[data-tool]')) {
      const toolEl = t.closest('.tool');
      const key = toolEl?.dataset.itemKey;
      const pre = toolEl?.querySelector('.tool-body pre');
      if (toolEl?.classList.contains('open') && pre?.querySelector('.tool-body-more') && key) {
        state.expandedToolBodies.add(key);
        const it = state.itemsByKey.get(key);
        if (it) pre.innerHTML = formatToolBodyHtml(it.body || '', { full: true });
        return;
      }
      const open = toolEl?.classList.toggle('open');
      const head = toolEl?.querySelector('[data-tool]');
      if (head) head.setAttribute('aria-expanded', open ? 'true' : 'false');
      return;
    }
    if (t.closest('[data-difffile]')) {
      const df = t.closest('.diff-file');
      df?.classList.toggle('open');
      return;
    }
    const dv = t.closest('[data-diffview]');
    if (dv) { setDiffView(dv.getAttribute('data-diffview')); return; }
    const fold = t.closest('[data-fold]');
    if (fold) {
      // 折叠/展开该 hunk 的所有行
      const body = fold.closest('.df-body');
      if (body) {
        const lines = [...body.querySelectorAll('.dline')];
        const hidden = lines.filter((l) => l.style.display === 'none').length;
        const showAll = hidden > 0;
        lines.forEach((l) => { l.style.display = showAll ? '' : 'none'; });
        const label = fold.textContent.replace(/^[⋯\s]+/, '');
        fold.textContent = showAll ? `⋯ 收起本段（${label.split('（')[0].trim()}）` : `⋯ 展开本段`;
      }
      return;
    }

  const undoBtn = t.closest('[data-diff-undo]');
    if (undoBtn) {
      state.undoPath = undoBtn.getAttribute('data-diff-undo');
      const undoText = document.getElementById('undoText');
      if (undoText) undoText.textContent = state.undoPath || '—';
      openSheet('confirmUndo');
      return;
    }
    if (t.id === 'undoOk' || t.closest('#undoOk')) {
      const undoPath = state.undoPath;
      closeSheets();
      if (undoPath && state.sessionId) {
        api(`/api/sessions/${encodeURIComponent(state.sessionId)}/files/undo`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: undoPath }),
        }).then((r) => {
          if (r.ok === false) toast(r.reason || 'Undo 失败');
          else toast('已 Undo');
          return loadDiff();
        }).catch((err) => toast(err.message));
      }
      return;
    }
    const keepBtn = t.closest('[data-diff-keep]');
    if (keepBtn && state.sessionId) {
      const path = keepBtn.getAttribute('data-diff-keep');
      api(`/api/sessions/${encodeURIComponent(state.sessionId)}/files/keep`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path }),
      }).then((r) => {
        if (r.ok === false) toast(r.reason || 'Keep 失败');
        else toast('已 Keep');
        return loadDiff();
      }).catch((err) => toast(err.message));
      return;
    }

    const qDel = t.closest('[data-queue-del]');
    if (qDel && state.sessionId) {
      const qid = qDel.getAttribute('data-queue-del');
      api(`/api/sessions/${encodeURIComponent(state.sessionId)}/queue/${encodeURIComponent(qid)}`, { method: 'DELETE' })
        .then(() => loadQueue()).catch((err) => toast(err.message));
      return;
    }
    const qPro = t.closest('[data-queue-promote]');
    if (qPro && state.sessionId) {
      const qid = qPro.getAttribute('data-queue-promote');
      api(`/api/sessions/${encodeURIComponent(state.sessionId)}/queue/${encodeURIComponent(qid)}/promote`, { method: 'POST' })
        .then(() => loadQueue()).catch((err) => toast(err.message));
      return;
    }

    if (t.closest('[data-voice-start]')) { voiceStart(); return; }
    if (t.closest('[data-voice-stop]')) { voiceStop(); return; }
    if (t.closest('[data-voice-cancel]')) { voiceReset(); closeSheets(); return; }
    if (t.closest('[data-voice-retry]')) { voiceReset(); return; }
    if (t.closest('[data-voice-use]')) {
      const txt = document.getElementById('voiceResult')?.textContent?.trim();
      const input = document.getElementById('msgInput');
      if (input && txt) { input.value = txt; autoGrowTextarea(input); }
      voiceReset();
      closeSheets();
      return;
    }

    // ---- 重命名 ----
    if (t.id === 'renameSave') {
      const v = document.getElementById('renameInput')?.value?.trim();
      if (!state.sessionId) return closeSheets();
      if (!v) return toast('名称不能为空');
      patchSession(state.sessionId, { title: v })
        .then(() => { closeSheets(); toast('已重命名'); return refreshBootstrap(); })
        .then(() => { if (state.sessionId) return openSession(state.sessionId); })
        .catch((err) => toast(err.message));
      return;
    }

    // ---- 静音 / 复制 ID ----
    if (t.id === 'sessmenuMute' && state.sessMenuId) {
      const row = bootstrapSession(state.sessMenuId);
      const next = !row?.muted;
      patchSession(state.sessMenuId, { muted: next })
        .then(() => { toast(next ? '已静音' : '已取消静音'); closeSheets(); return refreshBootstrap(); })
        .catch((err) => toast(err.message));
      return;
    }
    if (t.id === 'sessmenuCopyId' && state.sessMenuId) {
      copyText(state.sessMenuId).then(() => { toast('已复制会话 ID'); closeSheets(); });
      return;
    }
    if (t.id === 'sessmenuShare' || t.closest('#sessmenuShare')) {
      copySessionSummary(state.sessMenuId || state.sessionId);
      closeSheets();
      return;
    }
    if (t.id === 'moreCopySummary' || t.closest('#moreCopySummary')) {
      copySessionSummary(state.sessionId);
      closeSheets();
      return;
    }
    if (t.id === 'moreOpenDesktop' || t.closest('#moreOpenDesktop')) {
      if (!state.sessionId) return toast('先选择会话');
      copyText(state.sessionId).then(() => toast('已复制会话 ID，请在电脑 Cursor 中打开'));
      closeSheets();
      return;
    }
    if (t.id === 'moreArchive' || t.closest('#moreArchive')) {
      if (!state.sessionId) return toast('先选择会话');
      setConfirm('归档会话', '归档后将从列表隐藏。', () => {
        patchSession(state.sessionId, { archived: true })
          .then(() => { toast('已归档'); go('sessions'); return refreshBootstrap(); })
          .catch((err) => toast(err.message));
      });
      openSheet('confirm');
      return;
    }
    if (t.id === 'modelApplyBtn') {
      const boot = bootstrapSession(state.sessionId);
      const model = state.pendingModel || boot?.config?.model;
      if (!state.sessionId) return closeSheets();
      if (!model) return toast('请先选择模型');
      const parameters = Object.entries(state.pendingModelParams || {}).map(([id, value]) => ({ id, value }));
      api(`/api/sessions/${encodeURIComponent(state.sessionId)}/config`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model, parameters, effort: state.pendingEffort || '' }),
      }).then((r) => {
        closeSheets();
        state.modelCatalogKey = '';
        const seg = document.getElementById('modelSeg');
        if (seg) seg.textContent = `${model} ▾`;
        if (r?.applied && r.applied.ok === false) toast(r.applied.reason || `已记录 ${model}，IDE 还没切过去`);
        else toast(`模型已切换为 ${model}`);
        return refreshBootstrap();
      }).catch((err) => toast(err.message));
      return;
    }

    // ---- 提交 ----
    if (t.id === 'commitOk') {
      const msg = document.getElementById('commitMsg')?.value?.trim();
      if (!state.sessionId) return closeSheets();
      if (!msg) return toast('请填写提交信息');
      api(`/api/sessions/${encodeURIComponent(state.sessionId)}/commit`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ message: msg }),
      }).then((r) => {
        if (r.ok === false) toast(r.reason || '提交失败');
        else if (r.pending) toast('已发起提交审批，去「需关注」确认');
        else toast('已提交');
        closeSheets();
        refreshBootstrap().catch(() => {});
      }).catch((err) => toast(err.message));
      return;
    }

    // ---- 开 PR ----
    if (t.id === 'diffPrBtn') {
      if (!state.sessionId) return toast('先选择会话');
      openSheet('confirm');
      setConfirm('创建 Pull Request', '将走审批，由本机 gh CLI 执行', () => {
        api(`/api/sessions/${encodeURIComponent(state.sessionId)}/pr`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ title: `Tether: ${state.timelineMeta.title || '更新'}`, body: '' }),
        }).then((r) => {
          if (r.ok === false) toast(r.reason || '无法创建 PR');
          else toast(r.pending ? '已发起 PR 审批' : 'PR 已创建');
        }).catch((err) => toast(err.message));
      });
      return;
    }

    // ---- 新建分支 ----
    if (t.id === 'newBranchOk') {
      const name = document.querySelector('#sheet-newbranch input')?.value?.trim();
      if (!state.repoDetail) return closeSheets();
      if (!name) return toast('请填写分支名');
      api(`/api/repos/${encodeURIComponent(state.repoDetail.id)}/checkout`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ branch: `-b ${name}` }),
      }).then((r) => {
        toast(r.pending ? '已发起创建分支审批' : '已创建');
        closeSheets();
      }).catch((err) => toast(err.message));
      return;
    }

    // ---- 选中态（模式 / 模型 / 思考强度）----
    const setMode = t.closest('[data-set-mode]');
    if (setMode) {
      const v = setMode.getAttribute('data-set-mode');
      if (state.sessionId) {
        api(`/api/sessions/${encodeURIComponent(state.sessionId)}/config`, {
          method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mode: v.toLowerCase() }),
        }).then((r) => {
          const boot = bootstrapSession(state.sessionId);
          if (boot) boot.config = { ...(boot.config || {}), ...(r?.config || {}), mode: v.toLowerCase() };
          syncComposerSegsFromMeta();
          document.querySelectorAll('#sheet-mode .opt').forEach((el) => {
            el.classList.toggle('on', el === setMode);
            const oc = el.querySelector('.oc');
            if (oc) oc.textContent = el === setMode ? '当前' : '';
          });
          if (boot?.tool === 'claude') {
            toast(`已记录偏好 ${v}（Claude 会话模式以本机 Claude 为准）`);
          } else {
            toast(`模式已切换为 ${v} · 下轮发送生效`);
          }
        }).catch((err) => toast(err.message));
      }
      return;
    }
    const setParam = t.closest('[data-set-param]');
    if (setParam) {
      const key = setParam.getAttribute('data-set-param');
      const value = setParam.getAttribute('data-param-value');
      if (key === 'effort') state.pendingEffort = value;
      else {
        state.pendingModelParams = { ...(state.pendingModelParams || {}), [key]: value };
      }
      setParam.parentElement?.querySelectorAll(`[data-set-param="${key}"]`).forEach((el) => {
        el.classList.toggle('on', el === setParam);
        const oc = el.querySelector('.oc');
        if (oc) oc.textContent = el === setParam ? '当前' : '';
      });
      return;
    }
    const setModel = t.closest('[data-set-model]');
    if (setModel) {
      const v = setModel.getAttribute('data-set-model');
      state.pendingModel = v;
      document.querySelectorAll('#sheet-model .opt').forEach((el) => {
        el.classList.toggle('on', el === setModel);
        const oc = el.querySelector('.oc');
        if (oc) oc.textContent = el === setModel ? '当前' : '';
      });
      return;
    }
    const pick = t.closest('[data-pickgroup] button');
    if (pick) {
      const group = pick.closest('[data-pickgroup]');
      group.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b === pick));
      return;
    }

    // ---- 配对 ----
    if (t.id === 'pairCopy' || t.id === 'settingsPairCopy') {
      const url = state.bootstrap?.pair?.url;
      if (url) copyText(url).then(() => toast('已复制配对链接'));
      return;
    }
    if (t.id === 'machinePairBtn') {
      go('settings');
      setTimeout(() => document.getElementById('settingsPair')?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 80);
      loadSettingsConnect().catch(() => {});
      return;
    }
    if (t.id === 'settingsPairRescan') {
      openSheet('pair');
      loadPairSheet().catch(() => {});
      return;
    }
    if (t.id === 'btnLogout') {
      try { localStorage.removeItem('tether_token'); } catch { /* */ }
      toast('已清除本机 token');
      return;
    }
    if (t.id === 'btnPing') { pingOnce(); return; }

    const cancelHigh = t.closest('[data-high-cancel]');
    if (cancelHigh) {
      resetHighRiskActions(cancelHigh.closest('.approval, .ap-card, .inbox-item'), cancelHigh.getAttribute('data-high-cancel'));
      return;
    }
    const ap = t.closest('[data-approve-id]');
    if (ap) {
      e.preventDefault();
      const id = ap.getAttribute('data-approve-id');
      const decision = ap.getAttribute('data-approve');
      const card = ap.closest('.approval, .ap-card, .inbox-item');
      const risk = approvalRiskOf(id, card);
      if (risk === 'high' && (decision === 'allow' || decision === 'always') && !ap.hasAttribute('data-high-confirm')) {
        enterHighRiskConfirm(card, id, decision);
        return;
      }
      resolveApproval(id, decision).catch((err) => toast(err.message));
      return;
    }

    if (t.id === 'sendBtn' || t.closest('#sendBtn')) {
      e.preventDefault();
      sendOrStop();
      return;
    }
    if (t.id === 'detailFab' || t.closest('#detailFab') || t.id === 'detailScrollFab') {
      scrollDetailBottom(true);
      return;
    }
    if (t.id === 'inboxAllowAll') {
      const lows = pendingList().filter((p) => p.risk === 'low');
      Promise.all(lows.map((p) => resolveApproval(p.id, 'allow'))).then(() => toast('已允许低风险项')).catch((err) => toast(err.message));
      return;
    }
    if (t.id === 'termFollowBtn') {
      state.termFollow = !state.termFollow;
      t.classList.toggle('on', state.termFollow);
      return;
    }
    if (t.id === 'confirmOk') {
      const fn = confirmFn;
      confirmFn = null;
      closeSheets();
      if (typeof fn === 'function') fn();
      return;
    }

    document.querySelectorAll('[data-hold]').forEach((b) => { /* 已改事件委托，无需逐个绑定 */ });
  }, true);

  document.getElementById('searchInput')?.addEventListener('input', (e) => {
    state.filters.q = e.target.value || '';
    renderSessions();
  });

  document.getElementById('msgInput')?.addEventListener('input', (e) => {
    autoGrowTextarea(e.target);
    const v = e.target.value;
    if (v.startsWith('/') && !/\s/.test(v) && v.length <= 24) openSheet('slash');
  });
  document.getElementById('repoFileSearch')?.addEventListener('input', (e) => {
    clearTimeout(repoFileSearchTimer);
    const q = e.target.value || '';
    repoFileSearchTimer = setTimeout(() => loadRepoFiles(q).catch(() => {}), 220);
  });

  // 搜索 sheet 输入（防抖）
  let searchDebounce = null;
  document.querySelector('#sheet-search input[type="search"]')?.addEventListener('input', () => {
    clearTimeout(searchDebounce);
    searchDebounce = setTimeout(() => loadSearchSheet().catch(() => {}), 250);
  });
  document.querySelector('#sheet-searchsession input[type="search"]')?.addEventListener('input', () => {
    clearTimeout(searchDebounce);
    searchDebounce = setTimeout(() => loadSessionSearch(), 150);
  });
  document.getElementById('modelSearch')?.addEventListener('input', (e) => {
    filterSheetList('modelOptList', e.target.value || '');
  });
  document.getElementById('slashSearch')?.addEventListener('input', (e) => {
    filterSheetList('slashSheetList', e.target.value || '');
  });

  // 偏好开关 → /api/prefs
  [['prefPush', 'pushApprovals'], ['prefWifi', 'wifiOnly'], ['prefE2e', 'e2e'], ['prefAutoSubmit', 'autoSubmitInjected']].forEach(([id, key]) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.addEventListener('change', () => {
      const prefs = state.bootstrap?.pair?.prefs || {};
      api('/api/prefs', {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...prefs, [key]: el.checked }),
      }).catch((err) => toast(err.message));
    });
  });

  detailScrollEl()?.addEventListener('scroll', () => {
    updateDetailFab();
    const el = detailScrollEl();
    if (!el) return;
    const gap = el.scrollHeight - el.scrollTop - el.clientHeight;
    state.userScrolledUp = gap > 120;
    if (gap <= 80) state.userScrolledUp = false;
  }, { passive: true });

  function wsPing() {
    if (!state.ws || state.ws.readyState !== WebSocket.OPEN) return;
    if (state.lastWsMsgAt && Date.now() - state.lastWsMsgAt > 12000) {
      try { state.ws.close(); } catch { /* */ }
      return;
    }
    try { state.ws.send(JSON.stringify({ type: 'ping', t: Date.now() })); } catch { /* */ }
  }

  function startCatchUpTimer() {
    if (state.catchUpTimer) return;
    state.catchUpTimer = setInterval(() => {
      if (document.hidden) return;
      const running = state.timelineMeta?.state === 'running' || state.timelineMeta?.state === 'wait';
      if (!running && state.wsReady && state.ws && state.ws.readyState === WebSocket.OPEN) return;
      if (state.sessionId) catchUpSession().catch(() => {});
    }, 400);
  }

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      if (state.refreshTimer) { clearInterval(state.refreshTimer); state.refreshTimer = null; }
      if (state.pingTimer) { clearInterval(state.pingTimer); state.pingTimer = null; }
      if (state.catchUpTimer) { clearInterval(state.catchUpTimer); state.catchUpTimer = null; }
    } else {
      if (!state.refreshTimer) {
        state.refreshTimer = setInterval(() => refreshBootstrap().catch(() => {}), 15000);
      }
      if (!state.pingTimer) state.pingTimer = setInterval(wsPing, 5000);
      startCatchUpTimer();
      wsPing();
      refreshBootstrap().catch(() => {});
      if (state.sessionId) catchUpSession().catch(() => {});
    }
  });

  try {
    const th = localStorage.getItem('tether-theme');
    if (th) setTheme(th);
    else setTheme('night');
    const sz = localStorage.getItem('tether-size');
    if (sz) setSize(sz);
  } catch { /* */ }

  window.addEventListener('popstate', (e) => {
    const sheet = e.state?.sheet;
    document.querySelectorAll('.sheet').forEach((s) => s.classList.remove('on'));
    if (sheet) {
      const el = document.getElementById(`sheet-${sheet}`);
      if (el) el.classList.add('on');
    }
    const screen = e.state?.screen || location.hash.replace(/^#/, '') || 'sessions';
    if (document.querySelector(`.panel[data-screen="${screen}"]`)) go(screen, { skipPush: true });
    else go('sessions', { skipPush: true });
  });

  const initialHash = location.hash.replace(/^#/, '');
  if (initialHash && document.querySelector(`.panel[data-screen="${initialHash}"]`)) {
    state.currentScreen = initialHash;
  }

  cacheGet('bootstrap').then((cached) => {
    if (!cached?.sessions?.length || state.bootstrap) return;
    state.bootstrap = { sessions: cached.sessions, version: cached.version || '' };
    renderSessions();
  }).catch(() => {});

  refreshBootstrap()
    .then(() => {
      window.__tetherReady = true;
      if (initialHash && document.querySelector(`.panel[data-screen="${initialHash}"]`)) {
        go(initialHash, { skipPush: true });
      }
      try { history.replaceState({ screen: state.currentScreen }, '', `#${state.currentScreen}`); } catch { /* */ }
      const sessionScreens = initialHash === 'detail' || initialHash === 'diff' || initialHash === 'subagents' || initialHash === 'terminal' || state.currentScreen === 'detail';
      if (state.sessionId && sessionScreens) {
        return openSession(state.sessionId, { skipNav: true });
      }
      if (state.sessionId && !initialHash) return openSession(state.sessionId);
      return null;
    })
    .catch((e) => toast(e.message));

  connectWs();
  state.refreshTimer = setInterval(() => {
    if (!document.hidden) refreshBootstrap().catch(() => {});
  }, 15000);
  state.pingTimer = setInterval(() => { if (!document.hidden) wsPing(); }, 5000);
  startCatchUpTimer();
  setTimeout(wsPing, 800);
})();