const params = new URLSearchParams(location.search);
const TOKEN = params.get('token') || localStorage.getItem('phone_bridge_token') || '';
if (params.get('token')) localStorage.setItem('phone_bridge_token', params.get('token'));

const $ = (id) => document.getElementById(id);
const els = {
  menu: $('btnMenu'),
  refresh: $('btnRefresh'),
  drawer: $('drawer'),
  scrim: $('scrim'),
  projectList: $('projectList'),
  chat: $('chat'),
  title: $('sessionTitle'),
  meta: $('sessionMeta'),
  input: $('input'),
  send: $('btnSend'),
  status: $('status'),
  chipBranch: $('chipBranch'),
  chipHost: $('chipHost'),
  chipLive: $('chipLive'),
  hostLabel: $('hostLabel'),
};

let state = {
  bootstrap: null,
  sessionId: localStorage.getItem('phone_bridge_session') || null,
  sending: false,
};

function api(path, opts = {}) {
  const headers = { ...(opts.headers || {}), Authorization: `Bearer ${TOKEN}` };
  return fetch(path, { ...opts, headers }).then(async (r) => {
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.error || r.statusText);
    return data;
  });
}

function setStatus(msg, isErr = false) {
  els.status.textContent = msg || '';
  els.status.style.color = isErr ? '#e88' : '';
}

function openDrawer(open) {
  els.drawer.classList.toggle('open', open);
  els.scrim.classList.toggle('open', open);
}

function renderProjects() {
  const data = state.bootstrap;
  if (!data) return;
  els.hostLabel.textContent = data.host || '';
  els.chipHost.textContent = data.host ? `This PC · ${data.host}` : 'This PC';
  els.projectList.innerHTML = '';
  for (const p of data.projects || []) {
    const wrap = document.createElement('div');
    wrap.className = 'project';
    wrap.innerHTML = `<div class="project-name">${escapeHtml(p.label || p.id)}</div>`;
    for (const s of p.sessions || []) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'session-item' + (s.sessionId === state.sessionId ? ' active' : '');
      btn.innerHTML = `<div class="row"><span class="title">${s.live ? '<span class="dot-live"></span>' : ''}${escapeHtml(s.title)}</span><span class="muted">${escapeHtml(s.rel)}</span></div>`;
      btn.onclick = () => {
        state.sessionId = s.sessionId;
        localStorage.setItem('phone_bridge_session', s.sessionId);
        openDrawer(false);
        loadMessages();
        renderProjects();
      };
      wrap.appendChild(btn);
    }
    els.projectList.appendChild(wrap);
  }
}

function escapeHtml(s) {
  return String(s || '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

function renderMessages(payload) {
  els.title.textContent = payload.title || payload.sessionId?.slice(0, 8) || '会话';
  els.meta.textContent = payload.cwd || '';
  els.chipBranch.textContent = payload.gitBranch || '—';
  if (payload.live) {
    els.chipLive.textContent = payload.liveStatus || '在线';
    els.chipLive.classList.add('chip-on');
    els.chipLive.classList.remove('chip-dim');
  } else {
    els.chipLive.textContent = '离线';
    els.chipLive.classList.remove('chip-on');
    els.chipLive.classList.add('chip-dim');
  }

  els.chat.innerHTML = '';
  if (!payload.messages?.length) {
    els.chat.innerHTML = '<div class="empty">暂无消息</div>';
    return;
  }
  for (const m of payload.messages) {
    const div = document.createElement('div');
    div.className = `bubble ${m.role}`;
    div.innerHTML = `<div class="role">${m.role === 'user' ? '你' : 'Claude'}</div>${escapeHtml(m.text)}`;
    els.chat.appendChild(div);
  }
  els.chat.scrollTop = els.chat.scrollHeight;
}

async function loadBootstrap() {
  if (!TOKEN) {
    setStatus('URL 需带 ?token=…（看 Windows 服务启动日志）', true);
    return;
  }
  setStatus('加载会话…');
  state.bootstrap = await api('/api/bootstrap');
  renderProjects();
  setStatus('');
  if (!state.sessionId) {
    const first = state.bootstrap.projects?.[0]?.sessions?.[0];
    if (first) state.sessionId = first.sessionId;
  }
  if (state.sessionId) await loadMessages();
  else els.chat.innerHTML = '<div class="empty">左侧选择一个会话</div>';
}

async function loadMessages() {
  if (!state.sessionId) return;
  setStatus('读取消息…');
  const data = await api(`/api/sessions/${state.sessionId}/messages?limit=100`);
  renderMessages(data);
  setStatus(data.live ? '可发送（会话在线）' : '只读：会话未在 Windows 打开');
}

async function send() {
  const text = els.input.value.trim();
  if (!text || !state.sessionId || state.sending) return;
  state.sending = true;
  els.send.disabled = true;
  setStatus('发送中…');
  try {
    await api(`/api/sessions/${state.sessionId}/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text }),
    });
    els.input.value = '';
    autosize();
    setStatus('已投递到 Windows 会话');
    setTimeout(loadMessages, 800);
  } catch (e) {
    setStatus(e.message || String(e), true);
  } finally {
    state.sending = false;
    els.send.disabled = false;
  }
}

function autosize() {
  els.input.style.height = 'auto';
  els.input.style.height = Math.min(120, els.input.scrollHeight) + 'px';
}

function connectWs() {
  if (!TOKEN) return;
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const ws = new WebSocket(`${proto}://${location.host}/ws?token=${encodeURIComponent(TOKEN)}`);
  ws.onmessage = (ev) => {
    try {
      const msg = JSON.parse(ev.data);
      if (msg.type === 'sessions_changed') {
        loadBootstrap().catch(() => {});
      }
    } catch {
      /* ignore */
    }
  };
  ws.onclose = () => setTimeout(connectWs, 3000);
}

els.menu.onclick = () => openDrawer(true);
els.scrim.onclick = () => openDrawer(false);
els.refresh.onclick = () => loadBootstrap().catch((e) => setStatus(e.message, true));
els.send.onclick = send;
els.input.addEventListener('input', autosize);
els.input.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    send();
  }
});

loadBootstrap().catch((e) => setStatus(e.message, true));
connectWs();
openDrawer(true);
