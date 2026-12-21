import fs from 'node:fs';
import path from 'node:path';
import https from 'node:https';
import crypto from 'node:crypto';
import { tetherDataDir } from './paths.js';

const TOKEN_SKEW_MS = 60_000;

function cfgPath() {
  return path.join(tetherDataDir(), 'wecom.json');
}

export function loadWecomConfig() {
  const env = {
    corpId: process.env.WECOM_CORP_ID || process.env.QYWX_CORP_ID || '',
    corpSecret: process.env.WECOM_CORP_SECRET || process.env.QYWX_SECRET || '',
    agentId: Number(process.env.WECOM_AGENT_ID || process.env.QYWX_AGENT_ID || 0),
    touser: process.env.WECOM_TOUSER || '',
    token: process.env.WECOM_TOKEN || '',
    encodingAESKey: process.env.WECOM_ENCODING_AES_KEY || '',
    webhookUrl: process.env.WECOM_WEBHOOK_URL || '',
    enabled: process.env.WECOM_ENABLED !== '0',
    cmdBaseUrl: process.env.TETHER_PUBLIC_URL || process.env.WECOM_CMD_BASE || '',
  };
  let file = {};
  try {
    file = JSON.parse(fs.readFileSync(cfgPath(), 'utf8'));
  } catch { /* */ }
  const merged = {
    corpId: file.corpId || env.corpId,
    corpSecret: file.corpSecret || env.corpSecret,
    agentId: Number(file.agentId || env.agentId || 0),
    touser: file.touser || env.touser || '',
    token: file.token || env.token || '',
    encodingAESKey: file.encodingAESKey || env.encodingAESKey || '',
    webhookUrl: file.webhookUrl || env.webhookUrl || '',
    cmdBaseUrl: file.cmdBaseUrl || env.cmdBaseUrl || '',
    cmdToken: file.cmdToken || process.env.TETHER_TOKEN || process.env.PHONE_BRIDGE_TOKEN || '',
    channel: file.channel || env.WECOM_CHANNEL || '',
    enabled: file.enabled !== false && env.enabled !== false,
    accessToken: file.accessToken || null,
    accessTokenExpireAt: file.accessTokenExpireAt || 0,
    currentSessionId: file.currentSessionId || null,
    watch: Boolean(file.watch),
    intervalSec: Number(file.intervalSec || 45),
    lastFingerprints: file.lastFingerprints || {},
    lastPushAt: file.lastPushAt || 0,
    minPushGapMs: Number(file.minPushGapMs || 20_000),
  };
  return merged;
}

export function saveWecomConfig(partial) {
  const next = { ...loadWecomConfig(), ...partial };
  fs.mkdirSync(path.dirname(cfgPath()), { recursive: true });
  // never log secrets; file is local only
  fs.writeFileSync(cfgPath(), JSON.stringify(next, null, 2), 'utf8');
  return next;
}

export function wecomConfigured(cfg = loadWecomConfig()) {
  if (cfg.webhookUrl && String(cfg.webhookUrl).includes('qyapi.weixin.qq.com')) return true;
  return Boolean(cfg.corpId && cfg.corpSecret && cfg.agentId && cfg.touser);
}

export function wecomMode(cfg = loadWecomConfig()) {
  const hasApp = Boolean(cfg.corpId && cfg.corpSecret && cfg.agentId && cfg.touser);
  const hasHook = Boolean(cfg.webhookUrl && String(cfg.webhookUrl).includes('qyapi.weixin.qq.com'));
  if (cfg.channel === 'webhook' && hasHook) return 'webhook';
  if (cfg.channel === 'app' && hasApp) return 'app';
  // 自建应用优先（截图/单聊推送）；仅配了机器人且未配应用时才走 webhook
  if (hasApp) return 'app';
  if (hasHook) return 'webhook';
  if (cfg.corpId && cfg.corpSecret && cfg.agentId) return 'app';
  return 'none';
}

export async function sendWecomWebhook(content, cfg = loadWecomConfig()) {
  const url = cfg.webhookUrl;
  if (!url) return { ok: false, error: '缺少 webhookUrl' };
  const text = String(content || '').slice(0, 1800);
  const body = {
    msgtype: 'text',
    text: { content: text },
  };
  const j = await httpsJson('POST', url, body);
  if (j.errcode && j.errcode !== 0) {
    return { ok: false, error: `${j.errcode} ${j.errmsg}`, raw: j };
  }
  return { ok: true, raw: j, mode: 'webhook' };
}

function httpsJson(method, url, body) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const data = body == null ? null : JSON.stringify(body);
    const req = https.request({
      protocol: u.protocol,
      hostname: u.hostname,
      path: u.pathname + u.search,
      method,
      headers: data
        ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }
        : {},
    }, (res) => {
      let raw = '';
      res.on('data', (c) => { raw += c; });
      res.on('end', () => {
        try {
          resolve(JSON.parse(raw || '{}'));
        } catch (e) {
          reject(new Error(`bad json: ${raw.slice(0, 200)}`));
        }
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

export async function getAccessToken(cfg = loadWecomConfig()) {
  if (cfg.accessToken && cfg.accessTokenExpireAt > Date.now() + TOKEN_SKEW_MS) {
    return cfg.accessToken;
  }
  if (!cfg.corpId || !cfg.corpSecret) {
    throw new Error('缺少 corpId / corpSecret，请写 ~/.tether/wecom.json');
  }
  const url = `https://qyapi.weixin.qq.com/cgi-bin/gettoken?corpid=${encodeURIComponent(cfg.corpId)}&corpsecret=${encodeURIComponent(cfg.corpSecret)}`;
  const j = await httpsJson('GET', url);
  if (j.errcode && j.errcode !== 0) {
    throw new Error(`gettoken failed: ${j.errcode} ${j.errmsg}`);
  }
  saveWecomConfig({
    accessToken: j.access_token,
    accessTokenExpireAt: Date.now() + (Number(j.expires_in || 7200) * 1000),
  });
  return j.access_token;
}

function hasWebhook(cfg) {
  return Boolean(cfg?.webhookUrl && String(cfg.webhookUrl).includes('qyapi.weixin.qq.com'));
}

/** 自建应用 API 失败（常见 60020 IP 未加白）时回退群机器人 webhook */
async function fallbackWebhook(content, c, appError) {
  if (!hasWebhook(c)) {
    return {
      ok: false,
      error: `${appError}（未配 webhook；可在企微后台把本机出口 IP 加入「企业可信 IP」）`,
    };
  }
  const wh = await sendWecomWebhook(content, c);
  if (wh.ok) {
    return { ...wh, fallback: 'webhook', appError };
  }
  return {
    ok: false,
    error: `${appError}；webhook 也失败：${wh.error || 'unknown'}`,
    raw: wh.raw,
  };
}

export async function sendWecomText(content, { touser, cfg } = {}) {
  const c = cfg || loadWecomConfig();
  if (!wecomConfigured(c)) {
    return { ok: false, error: '企微未配置：群机器人 webhookUrl，或自建应用 corpId/secret/agentId/touser' };
  }
  if (wecomMode(c) === 'webhook') {
    return sendWecomWebhook(content, c);
  }
  try {
    const token = await getAccessToken(c);
    const body = {
      touser: touser || c.touser,
      msgtype: 'text',
      agentid: c.agentId,
      text: { content: String(content || '').slice(0, 2000) },
      safe: 0,
    };
    const j = await httpsJson(
      'POST',
      `https://qyapi.weixin.qq.com/cgi-bin/message/send?access_token=${encodeURIComponent(token)}`,
      body,
    );
    if (j.errcode && j.errcode !== 0) {
      // token 过期重试一次
      if (j.errcode === 42001 || j.errcode === 40014) {
        saveWecomConfig({ accessToken: null, accessTokenExpireAt: 0 });
        const token2 = await getAccessToken(loadWecomConfig());
        const j2 = await httpsJson(
          'POST',
          `https://qyapi.weixin.qq.com/cgi-bin/message/send?access_token=${encodeURIComponent(token2)}`,
          body,
        );
        if (j2.errcode && j2.errcode !== 0) {
          return fallbackWebhook(content, c, `${j2.errcode} ${j2.errmsg}`);
        }
        return { ok: true, raw: j2, mode: 'app' };
      }
      return fallbackWebhook(content, c, `${j.errcode} ${j.errmsg}`);
    }
    return { ok: true, raw: j, mode: 'app' };
  } catch (e) {
    return fallbackWebhook(content, c, e.message || String(e));
  }
}

export async function sendWecomWebhookImage(pngBuffer, cfg = loadWecomConfig()) {
  const url = cfg.webhookUrl;
  if (!url) return { ok: false, error: '缺少 webhookUrl' };
  const buf = Buffer.isBuffer(pngBuffer) ? pngBuffer : Buffer.from(pngBuffer);
  if (buf.length > 2 * 1024 * 1024) {
    return { ok: false, error: '图片超过 2MB' };
  }
  const md5 = crypto.createHash('md5').update(buf).digest('hex');
  const body = {
    msgtype: 'image',
    image: {
      base64: buf.toString('base64'),
      md5,
    },
  };
  const j = await httpsJson('POST', url, body);
  if (j.errcode && j.errcode !== 0) {
    return { ok: false, error: `${j.errcode} ${j.errmsg}`, raw: j };
  }
  return { ok: true, raw: j, mode: 'webhook' };
}

function httpsMultipartUpload(url, fields, fileField, fileName, fileBuffer) {
  const boundary = `----Tether${crypto.randomBytes(8).toString('hex')}`;
  const parts = [];
  for (const [k, v] of Object.entries(fields)) {
    parts.push(
      `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`,
    );
  }
  parts.push(
    `--${boundary}\r\nContent-Disposition: form-data; name="${fileField}"; filename="${fileName}"\r\nContent-Type: image/png\r\n\r\n`,
  );
  const tail = `\r\n--${boundary}--\r\n`;
  const body = Buffer.concat([
    Buffer.from(parts.join(''), 'utf8'),
    fileBuffer,
    Buffer.from(tail, 'utf8'),
  ]);
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = https.request({
      protocol: u.protocol,
      hostname: u.hostname,
      path: u.pathname + u.search,
      method: 'POST',
      headers: {
        'Content-Type': `multipart/form-data; boundary=${boundary}`,
        'Content-Length': body.length,
      },
    }, (res) => {
      let raw = '';
      res.on('data', (c) => { raw += c; });
      res.on('end', () => {
        try {
          resolve(JSON.parse(raw || '{}'));
        } catch (e) {
          reject(new Error(`bad json: ${raw.slice(0, 200)}`));
        }
      });
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

export async function uploadWecomImage(pngBuffer, cfg = loadWecomConfig()) {
  const token = await getAccessToken(cfg);
  const buf = Buffer.isBuffer(pngBuffer) ? pngBuffer : Buffer.from(pngBuffer);
  const j = await httpsMultipartUpload(
    `https://qyapi.weixin.qq.com/cgi-bin/media/upload?access_token=${encodeURIComponent(token)}&type=image`,
    {},
    'media',
    'cursor-window.png',
    buf,
  );
  if (j.errcode && j.errcode !== 0) {
    return { ok: false, error: `${j.errcode} ${j.errmsg}`, raw: j };
  }
  return { ok: true, mediaId: j.media_id, raw: j };
}

export async function sendWecomImage(pngBuffer, { touser, cfg, preferApp = true } = {}) {
  const c = cfg || loadWecomConfig();
  if (!wecomConfigured(c)) {
    return { ok: false, error: '企微未配置' };
  }
  const buf = Buffer.isBuffer(pngBuffer) ? pngBuffer : Buffer.from(pngBuffer);
  const mode = wecomMode(c);
  if (mode === 'webhook' && !preferApp) {
    return sendWecomWebhookImage(buf, c);
  }
  if (mode === 'webhook') {
    return { ok: false, error: '截图需自建应用（corpId/secret/agentId/touser）。请在 wecom.json 设 channel:\"app\" 并配置应用，勿仅靠群机器人。' };
  }
  const up = await uploadWecomImage(buf, c);
  if (!up.ok) return up;
  const token = await getAccessToken(c);
  const body = {
    touser: touser || c.touser,
    msgtype: 'image',
    agentid: c.agentId,
    image: { media_id: up.mediaId },
  };
  const j = await httpsJson(
    'POST',
    `https://qyapi.weixin.qq.com/cgi-bin/message/send?access_token=${encodeURIComponent(token)}`,
    body,
  );
  if (j.errcode && j.errcode !== 0) {
    return { ok: false, error: `${j.errcode} ${j.errmsg}`, raw: j };
  }
  return { ok: true, raw: j, mode: 'app' };
}

export async function sendWecomMarkdown(content, opts = {}) {
  const c = opts.cfg || loadWecomConfig();
  if (!wecomConfigured(c)) {
    return { ok: false, error: '企微未配置' };
  }
  const token = await getAccessToken(c);
  const body = {
    touser: opts.touser || c.touser,
    msgtype: 'markdown',
    agentid: c.agentId,
    markdown: { content: String(content || '').slice(0, 2000) },
  };
  const j = await httpsJson(
    'POST',
    `https://qyapi.weixin.qq.com/cgi-bin/message/send?access_token=${encodeURIComponent(token)}`,
    body,
  );
  if (j.errcode && j.errcode !== 0) {
    return { ok: false, error: `${j.errcode} ${j.errmsg}`, raw: j };
  }
  return { ok: true, raw: j };
}
