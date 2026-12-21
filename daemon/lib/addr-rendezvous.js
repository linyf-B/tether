import crypto from 'node:crypto';

export function rendezvousBase() {
  return String(process.env.TETHER_RENDEZVOUS_URL || 'https://ntfy.sh').replace(/\/$/, '');
}

export function ntfyTopic(token) {
  const h = crypto.createHash('sha256').update(String(token || '')).digest('hex');
  return `tether-${h.slice(0, 32)}`;
}

export function getRendezvousInfo(token) {
  return { base: rendezvousBase(), topic: ntfyTopic(token) };
}

/** 发布当前地址：POST {base}/{topic}，body 为 JSON 字符串 */
export async function publishAddress(token, info = {}) {
  try {
    const base = rendezvousBase();
    const topic = ntfyTopic(token);
    const body = JSON.stringify({
      v: 1,
      publicUrl: info.publicUrl || '',
      lanUrl: info.lanUrl || '',
      port: info.port ?? null,
      at: new Date().toISOString(),
    });
    const url = `${base}/${topic}`;
    const r = await fetch(url, {
      method: 'POST',
      body,
      headers: { 'Content-Type': 'text/plain' },
      signal: AbortSignal.timeout(8000),
    });
    return r.ok;
  } catch (e) {
    console.warn('publishAddress failed:', e.message || e);
    return false;
  }
}

/** 取最新一条地址 */
export async function fetchLatestAddress(token) {
  try {
    const base = rendezvousBase();
    const topic = ntfyTopic(token);
    const url = `${base}/${topic}/json?poll=1&since=all`;
    const r = await fetch(url, { signal: AbortSignal.timeout(8000) });
    if (!r.ok) return null;
    const text = await r.text();
    let last = null;
    for (const line of text.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let o;
      try {
        o = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (o.event !== 'message') continue;
      let msg;
      try {
        msg = JSON.parse(o.message);
      } catch {
        continue;
      }
      if (msg && String(msg.publicUrl || '').startsWith('http')) {
        last = msg;
      }
    }
    return last;
  } catch {
    return null;
  }
}