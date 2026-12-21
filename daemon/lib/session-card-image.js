import crypto from 'node:crypto';

function esc(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function clip(s, n) {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  if (t.length <= n) return t;
  return `${t.slice(0, n)}…`;
}

export function sessionShortId(sessionId) {
  const id = String(sessionId || '');
  if (id.startsWith('cursor:')) {
    const parts = id.split(':');
    return parts[parts.length - 1].slice(0, 8);
  }
  return id.slice(0, 8);
}

function cwdTail(cwd) {
  if (!cwd) return '';
  const norm = String(cwd).replace(/\\/g, '/');
  const parts = norm.split('/').filter(Boolean);
  return parts.slice(-2).join('/') || norm;
}

/**
 * @param {object[]} sessions
 * @param {{ currentSessionId?: string|null, title?: string }} opts
 */
export function buildSessionListSvg(sessions, opts = {}) {
  const list = (sessions || []).slice(0, 10);
  const current = opts.currentSessionId || null;
  const lineH = 52;
  const pad = 20;
  const w = 720;
  const headerH = 88;
  const h = headerH + pad + list.length * lineH + pad + 36;
  const now = new Date();
  const ts = now.toLocaleString('zh-CN', { hour12: false });

  let rows = '';
  list.forEach((s, i) => {
    const active = current && s.id === current;
    const y = headerH + pad + i * lineH;
    const bg = active ? '#2a2418' : '#161a20';
    const stroke = active ? '#c9a66b' : '#2a3038';
    const mark = s.state === 'live' ? '●' : s.state === 'wait' ? '!' : '○';
    const markColor = s.state === 'live' ? '#6ecf9c' : s.state === 'wait' ? '#e07a72' : '#8b9099';
    const sid = sessionShortId(s.id);
    const sub = `${s.tool} · ${sid}${s.gitBranch && s.gitBranch !== '—' ? ` · ${s.gitBranch}` : ''} · ${s.rel || ''}`;
    rows += `
    <rect x="16" y="${y}" width="${w - 32}" height="${lineH - 6}" rx="10" fill="${bg}" stroke="${stroke}" stroke-width="${active ? 2 : 1}"/>
    <text x="32" y="${y + 22}" fill="${markColor}" font-size="16" font-family="system-ui,sans-serif">${mark}</text>
    <text x="52" y="${y + 22}" fill="#e8e6e1" font-size="15" font-weight="600" font-family="system-ui,sans-serif">${i + 1}. ${esc(clip(s.title, 34))}</text>
    <text x="52" y="${y + 42}" fill="#8b9099" font-size="12" font-family="ui-monospace,monospace">${esc(clip(sub, 62))}</text>
    ${cwdTail(s.cwd) ? `<text x="${w - 24}" y="${y + 22}" fill="#6a7080" font-size="11" text-anchor="end" font-family="ui-monospace,monospace">${esc(cwdTail(s.cwd))}</text>` : ''}`;
  });

  if (!list.length) {
    rows = `<text x="32" y="${headerH + 40}" fill="#8b9099" font-size="14" font-family="system-ui,sans-serif">（暂无会话）</text>`;
  }

  const curLine = current
    ? (() => {
      const hit = list.find((s) => s.id === current);
      const label = hit ? `${hit.tool} · ${clip(hit.title, 28)} · #${sessionShortId(current)}` : `#${sessionShortId(current)}`;
      return `<text x="32" y="${h - 14}" fill="#c9a66b" font-size="12" font-family="system-ui,sans-serif">当前绑定：${esc(label)}</text>`;
    })()
    : `<text x="32" y="${h - 14}" fill="#8b9099" font-size="12" font-family="system-ui,sans-serif">当前：未选择（回数字切换）</text>`;

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">
  <rect width="100%" height="100%" fill="#0d0f12"/>
  <text x="32" y="36" fill="#e8e6e1" font-size="20" font-weight="700" font-family="Georgia,serif">${esc(opts.title || 'Tether 会话列表')}</text>
  <text x="32" y="58" fill="#8b9099" font-size="12" font-family="system-ui,sans-serif">${esc(ts)} · 高亮=当前绑定 · 短码对齐 Cursor chatId</text>
  ${rows}
  ${curLine}
</svg>`;
}

let sharpModule;

async function getSharp() {
  if (sharpModule !== undefined) return sharpModule;
  try {
    const mod = await import('sharp');
    sharpModule = mod.default;
    return sharpModule;
  } catch {
    sharpModule = null;
    return null;
  }
}

export async function renderSessionListPng(sessions, opts = {}) {
  const svg = buildSessionListSvg(sessions, opts);
  const sharp = await getSharp();
  if (!sharp) {
    return {
      ok: false,
      error: '缺少 sharp。在 tools/tether 下执行：npm install',
    };
  }
  try {
    const buffer = await sharp(Buffer.from(svg, 'utf8'), { density: 144 })
      .png({ compressionLevel: 9 })
      .toBuffer();
    if (buffer.length > 1.9 * 1024 * 1024) {
      return { ok: false, error: '图片超过企微 2MB 限制' };
    }
    return { ok: true, buffer, md5: crypto.createHash('md5').update(buffer).digest('hex') };
  } catch (e) {
    return { ok: false, error: e.message || String(e) };
  }
}