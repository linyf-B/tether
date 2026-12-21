/**
 * 本机语音识别（无需联网、无需第三方依赖）。
 *
 * 两条路径：
 *  1) audioPath 给了音频文件 → 用 SAPI/WinRT 识别不了裸文件（System.Speech 只吃 WAV）。
 *  2) 没给文件 → 直接用 System.Speech 从默认麦克风听写（手机端录音 WAV 上传后也能走同一条）。
 *
 * 注意：System.Speech 只支持 16k/8k 单声道 PCM WAV。浏览器 MediaRecorder 默认是 webm/opus，
 * 所以前端录音后统一转成 16k 单声道 WAV 再上传（见 public/tether-app.js 的 encodeWav）。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PS_SCRIPT = `
param([string]$AudioPath, [int]$TimeoutSec = 20)
# 控制台默认 GBK，会把中文识别结果打成乱码
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Speech
$rec = New-Object System.Speech.Recognition.SpeechRecognitionEngine
if ($AudioPath -and (Test-Path $AudioPath)) {
  $rec.SetInputToWaveFile($AudioPath)
} else {
  $rec.SetInputToDefaultAudioDevice()
}
$g = New-Object System.Speech.Recognition.DictationGrammar
$rec.LoadGrammar($g)
$rec.InitialSilenceTimeout = [TimeSpan]::FromSeconds(8)
$rec.BabbleTimeout = [TimeSpan]::FromSeconds(3)
$rec.EndSilenceTimeout = [TimeSpan]::FromSeconds(2)
try {
  $r = $rec.Recognize([TimeSpan]::FromSeconds($TimeoutSec))
  if ($r) { Write-Output ("RESULT:" + $r.Text) } else { Write-Output "RESULT:" }
} catch {
  Write-Output ("ERR:" + $_.Exception.Message)
}
`;

function findPowershell() {
  const candidates = [
    path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    'powershell.exe',
  ];
  for (const c of candidates) {
    if (c === 'powershell.exe' || fs.existsSync(c)) return c;
  }
  return 'powershell.exe';
}

/** 写一个临时 .ps1（带 UTF-8 BOM，PowerShell 5 才能正确读中文） */
function scriptPath() {
  const dir = path.join(os.tmpdir(), 'tether-speech');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'recognize.ps1');
  const want = `﻿${PS_SCRIPT}`;
  let cur = '';
  try { cur = fs.readFileSync(file, 'utf8'); } catch { /* */ }
  if (cur !== want) fs.writeFileSync(file, want, 'utf8');
  return file;
}

function runPs(args, { timeoutMs = 30000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(findPowershell(), [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', scriptPath(),
      ...args,
    ], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });

    // 显式按 UTF-8 解码（脚本里已设置 OutputEncoding）
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* */ }
    }, timeoutMs);
    child.on('close', () => { clearTimeout(timer); resolve({ stdout, stderr }); });
    child.on('error', (e) => { clearTimeout(timer); resolve({ stdout, stderr: String(e.message || e) }); });
  });
}

/**
 * @param {{ audioPath?: string, timeoutSec?: number }} opts
 * @returns {Promise<{ ok: boolean, text?: string, reason?: string }>}
 */
export async function transcribe({ audioPath = '', timeoutSec = 20 } = {}) {
  if (process.platform !== 'win32') {
    return { ok: false, reason: '本机语音识别仅支持 Windows' };
  }
  if (audioPath && !fs.existsSync(audioPath)) {
    return { ok: false, reason: '音频文件不存在' };
  }
  const { stdout, stderr } = await runPs([
    '-AudioPath', String(audioPath || ''),
    '-TimeoutSec', String(timeoutSec),
  ], { timeoutMs: (timeoutSec + 12) * 1000 });

  const out = String(stdout || '');
  const m = out.match(/RESULT:(.*)/);
  if (m) {
    const text = m[1].trim();
    if (!text) return { ok: false, reason: '没有识别到语音内容' };
    return { ok: true, text };
  }
  if (/没有识别到/.test(out)) return { ok: false, reason: '没有识别到语音内容' };
  const err = out.match(/ERR:(.*)/);
  if (err) return { ok: false, reason: err[1].trim() || '识别失败' };
  return { ok: false, reason: (stderr || '语音识别无输出').trim().slice(0, 300) };
}

export function saveSpeechWav(buffer, name = 'speech') {
  const dir = path.join(os.tmpdir(), 'tether-speech');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${Date.now()}-${String(name).replace(/[^\w.-]/g, '')}.wav`);
  fs.writeFileSync(file, buffer);
  return file;
}

/** 当前可用引擎：remote（已配 ASR key）优先，否则 local（Windows SAPI，质量低） */
export function speechEngine() {
  const url = process.env.TETHER_ASR_URL || '';
  const key = process.env.TETHER_ASR_KEY || '';
  if (url) return { engine: 'remote', url, hasKey: Boolean(key), quality: 'high' };
  if (process.platform === 'win32') return { engine: 'local', quality: 'low' };
  return { engine: 'none', quality: 'none' };
}

/**
 * 远端 ASR（OpenAI Whisper 兼容 /v1/audio/transcriptions）。
 * 用环境变量 TETHER_ASR_URL + TETHER_ASR_KEY 配置；模型名 TETHER_ASR_MODEL（默认 whisper-1）。
 */
async function transcribeRemote(wavBuffer, { language = 'zh' } = {}) {
  const { url, hasKey } = speechEngine();
  const endpoint = url.replace(/\/$/, '').endsWith('/audio/transcriptions')
    ? url
    : `${url.replace(/\/$/, '')}/v1/audio/transcriptions`;
  const model = process.env.TETHER_ASR_MODEL || 'whisper-1';

  const form = new FormData();
  form.append('file', new Blob([wavBuffer], { type: 'audio/wav' }), 'speech.wav');
  form.append('model', model);
  if (language) form.append('language', language);

  const headers = {};
  if (hasKey) headers.Authorization = `Bearer ${process.env.TETHER_ASR_KEY}`;

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 30000);
  try {
    const res = await fetch(endpoint, { method: 'POST', headers, body: form, signal: ctrl.signal });
    const raw = await res.text();
    let data;
    try { data = JSON.parse(raw); } catch { data = { text: raw }; }
    if (!res.ok) {
      return { ok: false, reason: `ASR ${res.status}: ${String(data.error?.message || raw).slice(0, 200)}`, engine: 'remote' };
    }
    const text = String(data.text || '').trim();
    if (!text) return { ok: false, reason: 'ASR 返回空文本', engine: 'remote' };
    return { ok: true, text, engine: 'remote' };
  } catch (e) {
    return { ok: false, reason: `ASR 请求失败: ${e.message || e}`, engine: 'remote' };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 统一入口：有远端配置走远端，否则落本地 SAPI。
 * @param {{ wavBuffer?: Buffer, language?: string }} opts
 */
export async function transcribeBuffer({ wavBuffer, language = 'zh' } = {}) {
  const cfg = speechEngine();
  if (!wavBuffer?.length) return { ok: false, reason: '缺少音频数据', engine: cfg.engine };
  if (wavBuffer.length > 25 * 1024 * 1024) return { ok: false, reason: '音频超过 25MB', engine: cfg.engine };

  if (cfg.engine === 'remote') return transcribeRemote(wavBuffer, { language });
  if (cfg.engine === 'none') return { ok: false, reason: '本机未配置语音识别', engine: 'none' };

  const file = saveSpeechWav(wavBuffer);
  const r = await transcribe({ audioPath: file, timeoutSec: 25 });
  try { fs.unlinkSync(file); } catch { /* */ }
  return { ...r, engine: 'local', quality: 'low' };
}