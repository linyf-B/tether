const vscode = require('vscode');
const path = require('path');
const fs = require('fs');
const http = require('http');
const { spawn, spawnSync, execFile } = require('child_process');
const util = require('util');
const os = require('os');

const execFileAsync = util.promisify(execFile);
const EXT_VERSION = require('./package.json').version;

let watchTimer = null;
let injectServer = null;
let injectBoundPort = null;
let statusBar = null;
let pairPanel = null;
let extensionContext = null;
let cachedNodeBin = undefined;
/** Daemon/隧道已就绪：左下角状态栏点击应打开配对二维码，不被 refreshStatus 冲掉 */
let appReady = false;
let appReadyUrl = '';

function guessTetherRoot(configRoot) {
  if (configRoot && fs.existsSync(path.join(configRoot, 'server.js'))) {
    return configRoot;
  }
  for (const f of vscode.workspace.workspaceFolders || []) {
    const cand = path.join(f.uri.fsPath, 'tools', 'tether');
    if (fs.existsSync(path.join(cand, 'server.js'))) return cand;
  }
  // 开发联接：扩展目录的上一级即 tools/tether
  const fallback = path.resolve(__dirname, '..');
  if (fs.existsSync(path.join(fallback, 'server.js'))) return fallback;
  // 发行 vsix：内置 bundled-tether
  const bundled = path.join(__dirname, 'bundled-tether');
  if (fs.existsSync(path.join(bundled, 'server.js'))) return bundled;
  return null;
}

function getTetherRoot() {
  const cfg = vscode.workspace.getConfiguration('tetherWechat');
  return guessTetherRoot(cfg.get('tetherRoot') || '');
}

/** 优先插件内便携 Node，避免用 Electron 跑原生模块；其次系统 node */
function resolveNodeBin() {
  if (cachedNodeBin !== undefined) return cachedNodeBin;
  const root = getTetherRoot();
  const candidates = [];
  if (root) {
    if (process.platform === 'win32') {
      candidates.push(path.join(root, 'node', 'node.exe'));
    } else {
      candidates.push(path.join(root, 'node', 'bin', 'node'));
      candidates.push(path.join(root, 'node', 'node'));
    }
  }
  for (const c of candidates) {
    if (c && fs.existsSync(c)) {
      cachedNodeBin = c;
      return cachedNodeBin;
    }
  }
  // PATH 上的 node
  try {
    const probe = spawnSync(process.platform === 'win32' ? 'where' : 'which', ['node'], {
      windowsHide: true,
      encoding: 'utf8',
    });
    const line = String(probe.stdout || '').split(/\r?\n/).map((s) => s.trim()).find(Boolean);
    if (line && fs.existsSync(line)) {
      cachedNodeBin = line;
      return cachedNodeBin;
    }
  } catch { /* */ }
  cachedNodeBin = null;
  return null;
}

function requireNodeBin() {
  const bin = resolveNodeBin();
  if (!bin) {
    throw new Error(
      '未找到 Node.js。请安装 https://nodejs.org ，或使用官方打包的 vsix（内含便携 Node）',
    );
  }
  return bin;
}

function channel() {
  return vscode.workspace.getConfiguration('tetherWechat').get('channel') || 'wecom';
}

function runNodeScript(scriptRel, args = []) {
  const root = getTetherRoot();
  if (!root) {
    return Promise.reject(new Error('找不到 Tether 运行时（请安装含 bundled-tether 的 vsix，或设 tetherWechat.tetherRoot）'));
  }
  const nodeBin = requireNodeBin();
  const script = path.join(root, scriptRel);
  return new Promise((resolve, reject) => {
    const child = spawn(nodeBin, [script, ...args], {
      cwd: root,
      windowsHide: true,
      env: { ...process.env, TETHER_NODE_BIN: nodeBin },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d.toString(); });
    child.stderr.on('data', (d) => { err += d.toString(); });
    child.on('close', (code) => {
      if (code === 0) resolve({ out, err, root });
      else reject(new Error(err.trim() || out.trim() || `exit ${code}`));
    });
  });
}

function parseJsonOut(out) {
  const line = String(out || '').trim().split(/\r?\n/).filter(Boolean).pop() || '{}';
  try {
    return JSON.parse(line);
  } catch {
    return { ok: false, error: 'bad json', raw: line };
  }
}

async function daemonCtl(cmd) {
  const { out } = await runNodeScript(path.join('scripts', 'daemon-ctl.mjs'), [cmd]);
  return parseJsonOut(out);
}

function runCtlScript(scriptRel, cmd, stdinText) {
  const root = getTetherRoot();
  if (!root) return Promise.reject(new Error('找不到 Tether 运行时'));
  const nodeBin = requireNodeBin();
  const script = path.join(root, scriptRel);
  return new Promise((resolve, reject) => {
    const child = spawn(nodeBin, [script, cmd], {
      cwd: root,
      windowsHide: true,
      env: { ...process.env, TETHER_NODE_BIN: nodeBin },
      stdio: [stdinText != null ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d.toString(); });
    child.stderr.on('data', (d) => { err += d.toString(); });
    if (stdinText != null) {
      child.stdin.write(stdinText);
      child.stdin.end();
    }
    child.on('close', (code) => {
      const r = parseJsonOut(out);
      if (code === 0 || r.ok) resolve(r);
      else reject(new Error(r.error || err.trim() || out.trim() || `exit ${code}`));
    });
  });
}

async function wxbridgeCtl(cmd, stdinText) {
  return runCtlScript(path.join('scripts', 'wxbridge-ctl.mjs'), cmd, stdinText);
}

async function digestCtl(cmd) {
  return runCtlScript(path.join('scripts', 'digest-ctl.mjs'), cmd);
}

function wecomPath() {
  return path.join(os.homedir(), '.tether', 'wecom.json');
}

function loadWecom() {
  try {
    return JSON.parse(fs.readFileSync(wecomPath(), 'utf8'));
  } catch {
    return {};
  }
}

function saveWecom(partial) {
  const dir = path.dirname(wecomPath());
  fs.mkdirSync(dir, { recursive: true });
  const next = { ...loadWecom(), ...partial, enabled: true };
  fs.writeFileSync(wecomPath(), JSON.stringify(next, null, 2), 'utf8');
  return next;
}

function refreshStatus() {
  if (!statusBar) return;
  // App 已就绪：左下角固定「点开配对二维码」，监视状态只写进 tooltip
  if (appReady) {
    const on = Boolean(watchTimer);
    statusBar.text = '$(radio-tower) Tether · App就绪';
    statusBar.tooltip = [
      appReadyUrl ? `App 可连（本机专属）\n${appReadyUrl}` : '隧道/Daemon 已开',
      '点击显示配对二维码',
      on ? `监视中（${channel()}）· 用命令面板可停止` : '',
    ].filter(Boolean).join('\n');
    statusBar.command = 'tetherWechat.showPairLink';
    statusBar.show();
    return;
  }
  const ch = channel();
  const on = Boolean(watchTimer);
  statusBar.text = on
    ? `$(radio-tower) Tether · ${ch}`
    : `$(plug) Tether`;
  statusBar.tooltip = on ? `监视中 · 点击停止` : `点击打开安装向导`;
  statusBar.command = on ? 'tetherWechat.stopWatch' : 'tetherWechat.setupWizard';
  statusBar.show();
}

async function startDaemon() {
  return vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: '启动 Tether Daemon…' },
    async () => {
      const r = await daemonCtl('start');
      if (!r.ok) throw new Error(r.error || 'start failed');
      vscode.window.showInformationMessage(
        r.already
          ? `Daemon 已在运行 :${r.port}`
          : `Daemon 已启动 :${r.port}`,
      );
      return r;
    },
  );
}

async function stopDaemon() {
  const r = await daemonCtl('stop');
  vscode.window.showInformationMessage(
    r.listening ? '已发送停止，端口可能仍占用' : 'Daemon 已停止',
  );
  return r;
}

async function installHooks() {
  return vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: '安装审批 Hooks…' },
    async () => {
      // 先保证 token/port 写入 hook-env
      await daemonCtl('status').catch(() => null);
      await runNodeScript(path.join('hooks', 'install-hook.js'), []);
      vscode.window.showInformationMessage(
        '已安装 Claude + Cursor 审批钩子。请 Reload Window，并保持 Daemon 运行。',
      );
    },
  );
}

async function configureWebhook() {
  const cur = loadWecom().webhookUrl || '';
  const v = await vscode.window.showInputBox({
    title: '企业微信群机器人 Webhook',
    value: cur,
    prompt: '粘贴完整 URL（用于简报/通知，不负责对话）。留空跳过。',
    placeHolder: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=…',
    ignoreFocusOut: true,
  });
  if (v == null) return null;
  const url = String(v).trim();
  if (!url) {
    vscode.window.showInformationMessage('已跳过 Webhook');
    return null;
  }
  if (!url.includes('qyapi.weixin.qq.com')) {
    const ok = await vscode.window.showWarningMessage(
      'URL 不像企微 webhook，仍要保存？',
      '保存',
      '取消',
    );
    if (ok !== '保存') return null;
  }
  saveWecom({ webhookUrl: url });
  vscode.window.showInformationMessage('Webhook 已写入 ~/.tether/wecom.json');
  return url;
}

async function configureWecomApp() {
  const cur = loadWecom();
  const corpId = await vscode.window.showInputBox({
    title: '企微自建应用 · CorpId（可跳过）',
    value: cur.corpId || '',
    ignoreFocusOut: true,
  });
  if (corpId == null) return;
  if (!String(corpId).trim()) {
    vscode.window.showInformationMessage('已跳过自建应用');
    return;
  }
  const corpSecret = await vscode.window.showInputBox({
    title: 'CorpSecret',
    value: cur.corpSecret || '',
    password: true,
    ignoreFocusOut: true,
  });
  if (corpSecret == null) return;
  const agentId = await vscode.window.showInputBox({
    title: 'AgentId',
    value: String(cur.agentId || ''),
    ignoreFocusOut: true,
  });
  if (agentId == null) return;
  const touser = await vscode.window.showInputBox({
    title: 'touser（UserId，可用 @all）',
    value: cur.touser || '@all',
    ignoreFocusOut: true,
  });
  if (touser == null) return;
  saveWecom({
    channel: 'app',
    corpId: String(corpId).trim(),
    corpSecret: String(corpSecret).trim(),
    agentId: Number(agentId) || 0,
    touser: String(touser).trim() || '@all',
  });
  vscode.window.showInformationMessage(
    '自建应用已保存。外网回调需公网 HTTPS（npm run tunnel:cf），URL 形如 …/api/wecom/callback',
  );
}

function httpGetJson(urlStr) {
  return new Promise((resolve, reject) => {
    const req = http.get(urlStr, (res) => {
      let raw = '';
      res.on('data', (d) => { raw += d.toString(); });
      res.on('end', () => {
        try {
          resolve(JSON.parse(raw));
        } catch (e) {
          reject(new Error(`bad json (${res.statusCode}): ${raw.slice(0, 120)}`));
        }
      });
    });
    req.on('error', reject);
    req.setTimeout(8000, () => {
      req.destroy();
      reject(new Error('timeout'));
    });
  });
}

function escapeHtml(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

const INJECT_TEXT_MAX = 20_000;
const INJECT_LOG = path.join(os.homedir(), '.tether', 'inject.log');

function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function loadInjectToken() {
  try {
    const p = path.join(os.homedir(), '.tether', 'hook-env.json');
    const j = JSON.parse(fs.readFileSync(p, 'utf8'));
    return j.TETHER_TOKEN || process.env.TETHER_TOKEN || 'mvp-local';
  } catch {
    return process.env.TETHER_TOKEN || 'mvp-local';
  }
}

function appendInjectLog(entry) {
  try {
    fs.mkdirSync(path.dirname(INJECT_LOG), { recursive: true });
    fs.appendFileSync(
      INJECT_LOG,
      `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`,
      'utf8',
    );
  } catch { /* */ }
}

function escapeSendKeys(s) {
  return String(s).replace(/[+^%~(){}[\]]/g, (c) => `{${c}}`);
}

function isLocalInjectPeer(req) {
  const addr = req.socket?.remoteAddress || '';
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

function isCursorForegroundTitle(title) {
  if (title == null || typeof title !== 'string') return false;
  const t = title.toLowerCase();
  return t.includes('cursor') || t.includes('grok build') || t.includes('tether');
}

function isCursorForeground(fg) {
  if (fg == null) return false;
  if (typeof fg === 'string') return isCursorForegroundTitle(fg);
  if (isCursorForegroundTitle(fg.title)) return true;
  const proc = String(fg.process || '').toLowerCase();
  return proc === 'cursor';
}

async function sendKeys(keys) {
  if (process.platform !== 'win32') {
    return { ok: false, error: 'SendKeys 仅支持 Windows' };
  }
  const escaped = String(keys).replace(/'/g, "''");
  const ps = [
    'Add-Type -AssemblyName System.Windows.Forms',
    `[System.Windows.Forms.SendKeys]::SendWait('${escaped}')`,
  ].join('; ');
  try {
    await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', ps],
      { windowsHide: true },
    );
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}

async function queryForegroundWindow() {
  if (process.platform !== 'win32') {
    return { title: null, process: null, hwnd: null, error: '非 Windows' };
  }
  const ps = [
    "$ErrorActionPreference = 'Stop'",
    'Add-Type -TypeDefinition @"',
    'using System;',
    'using System.Runtime.InteropServices;',
    'using System.Text;',
    'public class TetherWinFocus {',
    '  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();',
    '  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int count);',
    '  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);',
    '  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);',
    '  public static string ForegroundTitle() {',
    '    var sb = new StringBuilder(512);',
    '    GetWindowText(GetForegroundWindow(), sb, 512);',
    '    return sb.ToString();',
    '  }',
    '  public static uint ForegroundPid() {',
    '    uint pid;',
    '    GetWindowThreadProcessId(GetForegroundWindow(), out pid);',
    '    return pid;',
    '  }',
    '  public static long ForegroundHwnd() {',
    '    return (long)GetForegroundWindow();',
    '  }',
    '}',
    '"@',
    '$title = [TetherWinFocus]::ForegroundTitle()',
    '$process = $null',
    '$fpid = [TetherWinFocus]::ForegroundPid()',
    'if ($fpid -gt 0) {',
    '  $gp = Get-Process -Id $fpid -ErrorAction SilentlyContinue',
    '  if ($gp) { $process = $gp.ProcessName }',
    '}',
    '$hwnd = [TetherWinFocus]::ForegroundHwnd()',
    '@{ title = $title; process = $process; hwnd = $hwnd } | ConvertTo-Json -Compress',
  ].join('\n');
  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', ps],
      { windowsHide: true, encoding: 'utf8', maxBuffer: 1024 * 1024 },
    );
    const raw = String(stdout || '').replace(/^\uFEFF/, '').trim();
    if (!raw) return { title: null, process: null, hwnd: null, error: 'empty stdout' };
    const parsed = JSON.parse(raw);
    return {
      title: parsed.title != null ? String(parsed.title) : '',
      process: parsed.process != null ? String(parsed.process) : null,
      hwnd: parsed.hwnd != null ? Number(parsed.hwnd) : null,
    };
  } catch (err) {
    return { title: null, process: null, hwnd: null, error: err?.message || String(err) };
  }
}

async function activateCursorWindow(settleMs = 0) {
  if (process.platform !== 'win32') return { ok: false };
  const wait = Math.max(0, Number(settleMs) || 0);
  const hints = cursorWorkspacePaths().map((p) => path.basename(p)).filter(Boolean);
  const hintLiteral = hints.map((h) => `'${String(h).replace(/'/g, "''")}'`).join(',');
  const ps = [
    'Add-Type -TypeDefinition @"',
    'using System;',
    'using System.Text;',
    'using System.Runtime.InteropServices;',
    'public class TetherFg {',
    '  public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);',
    '  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lp);',
    '  [DllImport("user32.dll")] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int count);',
    '  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);',
    '  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);',
    '  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);',
    '  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();',
    '  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);',
    '  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();',
    '  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);',
    '  [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);',
    '  public static void ForceForeground(IntPtr hWnd) {',
    '    IntPtr fg = GetForegroundWindow();',
    '    uint pid;',
    '    uint fgThread = GetWindowThreadProcessId(fg, out pid);',
    '    uint curThread = GetCurrentThreadId();',
    '    if (fgThread != curThread) AttachThreadInput(curThread, fgThread, true);',
    '    keybd_event(0x12, 0, 0, UIntPtr.Zero);',
    '    keybd_event(0x12, 0, 2, UIntPtr.Zero);',
    '    ShowWindow(hWnd, 9);',
    '    SetForegroundWindow(hWnd);',
    '    if (fgThread != curThread) AttachThreadInput(curThread, fgThread, false);',
    '  }',
    '}',
    '"@',
    `$hints = @(${hintLiteral || "''"})`,
    '$script:hit = [IntPtr]::Zero',
    '$cb = [TetherFg+EnumProc]{ param($h, $l) if (-not [TetherFg]::IsWindowVisible($h)) { return $true }; $sb = New-Object System.Text.StringBuilder 512; [void][TetherFg]::GetWindowText($h, $sb, $sb.Capacity); $title = $sb.ToString(); foreach ($hint in $hints) { if ($hint -and $title -like ("* - " + $hint + " - *")) { $script:hit = $h; return $false } }; return $true }',
    '[void][TetherFg]::EnumWindows($cb, [IntPtr]::Zero)',
    'if ($script:hit -ne [IntPtr]::Zero) { [TetherFg]::ForceForeground($script:hit) }',
    wait > 0 ? `Start-Sleep -Milliseconds ${wait}` : '',
  ].filter(Boolean).join('\n');
  try {
    await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', ps],
      { windowsHide: true },
    );
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}

async function ensureCursorForeground() {
  let fg = await queryForegroundWindow();
  if (fg.error) {
    return { ok: false, title: fg.title, process: fg.process, error: fg.error };
  }
  for (let i = 0; i < 4; i += 1) {
    const hints = cursorWorkspacePaths().map((p) => path.basename(p).toLowerCase()).filter(Boolean);
    const title = String(fg.title || '').toLowerCase();
    const matched = isCursorForeground(fg) && (!hints.length || hints.some((hint) => title.includes(` - ${hint} - `) || title.endsWith(` - ${hint}`)));
    if (matched) break;
    await activateCursorWindow(500);
    fg = await queryForegroundWindow();
    if (fg.error) return { ok: false, title: fg.title, process: fg.process, error: fg.error };
  }
  const hints = cursorWorkspacePaths().map((p) => path.basename(p).toLowerCase()).filter(Boolean);
  const titleMatches = (title) => {
    const t = String(title || '').toLowerCase();
    return hints.some((hint) => t.includes(` - ${hint} - `) || t.endsWith(` - ${hint}`));
  };
  if (!isCursorForeground(fg) || (hints.length && !titleMatches(fg.title))) {
    await activateCursorWindow(900);
    fg = await queryForegroundWindow();
    if (fg.error) {
      return { ok: false, title: fg.title, process: fg.process, error: fg.error };
    }
  }
  const focusedHere = isCursorForeground(fg) && (!hints.length || titleMatches(fg.title));
  return {
    ok: focusedHere,
    title: typeof fg.title === 'string' ? fg.title : null,
    process: fg.process ?? null,
  };
}

async function restoreForeground(prev) {
  if (process.platform !== 'win32' || !prev) return;
  if (prev.hwnd && prev.hwnd > 0) {
    const ps = [
      'Add-Type -TypeDefinition @"',
      'using System;',
      'using System.Runtime.InteropServices;',
      'public class TetherRestore {',
      '  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);',
      '}',
      '"@',
      `[void][TetherRestore]::SetForegroundWindow([IntPtr]${prev.hwnd})`,
    ].join('\n');
    try {
      await execFileAsync(
        'powershell.exe',
        ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', ps],
        { windowsHide: true },
      );
      return;
    } catch { /* fall through */ }
  }
  const title = String(prev.title || '').trim().slice(0, 48);
  if (!title) return;
  const safe = title.replace(/'/g, "''");
  const ps2 = `$wshell = New-Object -ComObject wscript.shell; [void]$wshell.AppActivate('${safe}')`;
  try {
    await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', ps2],
      { windowsHide: true },
    );
  } catch { /* */ }
}

function cursorWorkspacePaths() {
  return (vscode.workspace.workspaceFolders || []).map((f) => f.uri.fsPath);
}

function normWinPath(p) {
  return String(p || '').replace(/\//g, '\\').replace(/\\+/g, '\\').replace(/\\+$/, '').toLowerCase();
}

function workspaceMatchesRequest(workspace) {
  if (!workspace) return true;
  const want = normWinPath(workspace);
  return cursorWorkspacePaths().some((w) => {
    const got = normWinPath(w);
    return got === want || got.startsWith(`${want}\\`) || want.startsWith(`${got}\\`);
  });
}

function pathsMatch(a, b) {
  const got = normWinPath(a);
  const want = normWinPath(b);
  if (!got || !want) return false;
  return got === want || got.startsWith(`${want}\\`) || want.startsWith(`${got}\\`);
}

function decodeProjectKey(projectKey) {
  const m = String(projectKey || '').match(/^([a-zA-Z])-(.+)$/);
  if (!m) return null;
  const drive = `${m[1].toUpperCase()}:`;
  const parts = m[2].split('-').filter(Boolean);
  if (parts.length < 2) return null;
  let cur = `${drive}\\`;
  let matched = 0;
  let index = 0;
  while (index < parts.length) {
    let next = null;
    let used = 0;
    for (let end = parts.length; end > index; end -= 1) {
      const seg = parts.slice(index, end).join('-');
      const variants = seg.startsWith('_') ? [seg] : [seg, `_${seg}`];
      for (const v of variants) {
        const cand = path.join(cur, v);
        try {
          if (fs.existsSync(cand) && fs.statSync(cand).isDirectory()) {
            next = cand;
            used = end - index;
            break;
          }
        } catch { /* */ }
      }
      if (next) break;
    }
    if (!next) return null;
    cur = next;
    index += used;
    matched += 1;
  }
  return matched >= 2 ? cur : null;
}

function composerWorkspace(uuid) {
  if (!uuid) return null;
  const root = path.join(os.homedir(), '.cursor', 'projects');
  let keys = [];
  try { keys = fs.readdirSync(root); } catch { return null; }
  for (const key of keys) {
    const dir = path.join(root, key, 'agent-transcripts', uuid);
    if (!fs.existsSync(dir)) continue;
    return decodeProjectKey(key);
  }
  return null;
}

function newestComposerUuidForWorkspace(workspace, avoidUuid = '') {
  const root = path.join(os.homedir(), '.cursor', 'projects');
  let keys = [];
  try { keys = fs.readdirSync(root); } catch { return ''; }
  const hits = [];
  for (const key of keys) {
    const decoded = decodeProjectKey(key);
    if (!decoded || !pathsMatch(decoded, workspace)) continue;
    const transcripts = path.join(root, key, 'agent-transcripts');
    let dirs = [];
    try { dirs = fs.readdirSync(transcripts); } catch { continue; }
    for (const uuid of dirs) {
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(uuid)) continue;
      const dir = path.join(transcripts, uuid);
      let mtime = 0;
      try { mtime = fs.statSync(dir).mtimeMs || 0; } catch { continue; }
      hits.push({ uuid, mtime });
    }
  }
  hits.sort((a, b) => b.mtime - a.mtime);
  const preferred = hits.find((h) => h.uuid !== avoidUuid);
  return (preferred || hits[0] || {}).uuid || '';
}

async function ensureComposerWorkspace(workspace) {
  if (!workspace) return { ok: true };
  const ids = await listOpenComposerIds();
  const current = composerUuid(ids[0] || '');
  const currentWs = composerWorkspace(current);
  if (currentWs && pathsMatch(currentWs, workspace)) return { ok: true };
  const anchor = newestComposerUuidForWorkspace(workspace, current);
  if (!anchor) {
    if (workspaceMatchesRequest(workspace)) return { ok: true };
    return { ok: false, reason: '当前 Cursor 对话不属于目标仓库，且找不到该仓库的已有会话可切换' };
  }
  const opened = await openComposerById(anchor);
  if (!opened) {
    return { ok: false, reason: '无法切换到目标仓库的会话，已取消新建' };
  }
  await sleepMs(500);
  const afterIds = await listOpenComposerIds();
  const after = composerUuid(afterIds[0] || '');
  const afterWs = composerWorkspace(after);
  if (afterWs && !pathsMatch(afterWs, workspace)) {
    return { ok: false, reason: '切换后仍停在其他仓库的对话，已取消新建' };
  }
  return { ok: true, switched: true };
}

function composerChatWorkspace(uuid) {
  if (!uuid) return null;
  const chatsRoot = path.join(os.homedir(), '.cursor', 'chats');
  let hashes = [];
  try { hashes = fs.readdirSync(chatsRoot); } catch { return null; }
  for (const hash of hashes) {
    const metaPath = path.join(chatsRoot, hash, uuid, 'meta.json');
    if (!fs.existsSync(metaPath)) continue;
    try {
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      if (meta?.cwd) return meta.cwd;
    } catch { /* */ }
  }
  return null;
}

function composerHasUserText(uuid, text) {
  const needle = String(text || '').trim().slice(0, 24);
  if (!uuid || !needle) return false;
  const root = path.join(os.homedir(), '.cursor', 'projects');
  let keys = [];
  try { keys = fs.readdirSync(root); } catch { return false; }
  for (const key of keys) {
    const file = path.join(root, key, 'agent-transcripts', uuid, `${uuid}.jsonl`);
    if (!fs.existsSync(file)) continue;
    try {
      const raw = fs.readFileSync(file, 'utf8');
      if (raw.includes(needle)) return true;
    } catch { /* */ }
  }
  return false;
}

async function waitComposerWorkspace(uuid, workspace, timeoutMs = 20000) {
  if (!uuid || !workspace) return { ok: false, reason: '新建会话缺少仓库信息' };
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const landed = composerWorkspace(uuid) || composerChatWorkspace(uuid);
    if (landed) {
      if (pathsMatch(landed, workspace)) return { ok: true, workspace: landed };
      return { ok: false, reason: '新建会话落到了其他仓库', workspace: landed };
    }
    await sleepMs(300);
  }
  return { ok: false, reason: '新建会话还没写入目标仓库' };
}

async function waitComposerUserText(uuid, text, timeoutMs = 12000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (composerHasUserText(uuid, text)) return true;
    await sleepMs(300);
  }
  return false;
}

function composerUuid(sessionId) {
  const raw = String(sessionId || '').trim();
  if (!raw) return '';
  const tail = raw.replace(/^cursor:/, '').split(':').pop();
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(tail) ? tail : '';
}

async function listOpenComposerIds() {
  try {
    const ids = await vscode.commands.executeCommand('composer.getOrderedSelectedComposerIds');
    return Array.isArray(ids) ? ids.map(String) : [];
  } catch {
    return [];
  }
}

function activeTabKey() {
  const tab = vscode.window.tabGroups?.activeTabGroup?.activeTab;
  if (!tab) return '';
  const input = tab.input || {};
  return [tab.label || '', input.viewType || '', input.uri?.toString?.() || ''].join('|');
}

async function composerIdVisible(uuid) {
  const ids = await listOpenComposerIds();
  return ids.some((id) => composerUuid(id) === uuid || String(id) === uuid);
}

function readLastFocusedComposerId() {
  try {
    const storage = extensionContext?.storageUri?.fsPath;
    if (!storage) return '';
    const dbPath = path.join(storage, '..', 'state.vscdb');
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(dbPath, { readOnly: true });
    const row = db.prepare('SELECT value FROM ItemTable WHERE key = ?').get('composer.composerData');
    db.close();
    const raw = row?.value;
    const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw || '');
    const data = JSON.parse(text);
    return String(data?.lastFocusedComposerIds?.[0] || '');
  } catch {
    return '';
  }
}

async function composerIdFocused(uuid) {
  if (!uuid) return false;
  const last = readLastFocusedComposerId();
  if (last) return last === uuid;
  const ids = await listOpenComposerIds();
  if (!ids.length) return false;
  const focused = ids[0];
  return composerUuid(focused) === uuid || String(focused) === uuid;
}

async function openComposerById(sessionId) {
  const uuid = composerUuid(sessionId);
  if (!uuid) return false;
  const attempts = [
    ['composer.focusComposer', uuid],
    ['composer.openComposer', uuid, { view: 'pane' }],
    ['composer.openComposer', uuid],
    ['composer.focusComposer', uuid],
  ];
  for (const args of attempts) {
    try {
      await vscode.commands.executeCommand(...args);
      await sleepMs(500);
      if (await composerIdFocused(uuid) || await composerIdVisible(uuid)) return true;
    } catch { /* try next */ }
  }
  return (await composerIdFocused(uuid)) || (await composerIdVisible(uuid));
}

function injectRegistryPath() {
  return path.join(os.homedir(), '.tether', 'inject-ports.json');
}

function writeInjectRegistry(port) {
  try {
    const file = injectRegistryPath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    let data = { ports: [] };
    try { data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* */ }
    const ports = Array.isArray(data.ports) ? data.ports.filter((p) => Number(p.pid) !== process.pid) : [];
    ports.push({
      port,
      pid: process.pid,
      workspaces: cursorWorkspacePaths(),
      at: Date.now(),
    });
    fs.writeFileSync(file, JSON.stringify({ ports }, null, 2), 'utf8');
  } catch { /* */ }
}

function clearInjectRegistry() {
  try {
    const file = injectRegistryPath();
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    const ports = Array.isArray(data.ports) ? data.ports.filter((p) => Number(p.pid) !== process.pid) : [];
    fs.writeFileSync(file, JSON.stringify({ ports }, null, 2), 'utf8');
  } catch { /* */ }
}

async function focusComposerSession(sessionId) {
  const uuid = composerUuid(sessionId);
  if (!uuid) return { ok: false, reason: '会话 ID 无效' };
  const fg = await ensureCursorForeground();
  if (!fg.ok) return { ok: false, reason: '无法把 Cursor 切到前台' };
  if (!(await composerIdFocused(uuid))) {
    const opened = await openComposerById(sessionId);
    if (!opened) return { ok: false, reason: '无法在 Cursor IDE 打开目标会话' };
  }
  for (let i = 0; i < 6; i += 1) {
    try { await vscode.commands.executeCommand('composer.focusComposer', uuid); } catch { /* */ }
    try { await vscode.commands.executeCommand('composer.openComposer', uuid); } catch { /* */ }
    await sleepMs(350);
    if (await composerIdFocused(uuid)) return { ok: true, uuid };
  }
  return { ok: false, reason: '目标会话未处于前台，已取消操作' };
}

async function stopIdeComposer(sessionId) {
  const focused = await focusComposerSession(sessionId);
  if (!focused.ok) return focused;
  const commands = ['composer.cancelChat', 'composer.cancelComposerStep'];
  for (const command of commands) {
    try {
      await vscode.commands.executeCommand(command);
      return { ok: true, stopped: true, command };
    } catch { /* try next */ }
  }
  return { ok: false, reason: 'Cursor 没有接受停止命令' };
}

async function resolveIdeComposerApproval({ sessionId, decision }) {
  const focused = await focusComposerSession(sessionId);
  if (!focused.ok) return focused;
  const allow = decision === 'allow' || decision === 'always';
  const command = allow
    ? (decision === 'always' ? 'composer.approvePendingShellToolDecisionAllowlist' : 'composer.approvePendingShellToolDecision')
    : 'composer.skipPendingShellToolDecision';
  try {
    await vscode.commands.executeCommand(command);
    return { ok: true, command };
  } catch (err) {
    return { ok: false, reason: err?.message || 'Cursor 没有接受审批命令' };
  }
}

function readComposerModelId(uuid) {
  try {
    const dbPath = path.join(os.homedir(), 'AppData', 'Roaming', 'Cursor', 'User', 'globalStorage', 'state.vscdb');
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(dbPath, { readOnly: true });
    const row = db.prepare('SELECT value FROM cursorDiskKV WHERE key = ?').get(`composerData:${uuid}`);
    db.close();
    const raw = row?.value;
    const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw || '');
    const meta = JSON.parse(text);
    return String(meta?.modelConfig?.selectedModels?.[0]?.modelId || meta?.modelConfig?.modelName || '');
  } catch {
    return '';
  }
}

async function applyIdeComposerModel({ sessionId, model, parameters, effort }) {
  const focused = await focusComposerSession(sessionId);
  if (!focused.ok) return focused;
  const modelId = String(model || '').trim();
  if (!modelId) return { ok: false, reason: '缺少模型' };
  const params = (Array.isArray(parameters) ? parameters : [])
    .filter((item) => item && item.id)
    .map((item) => ({ id: String(item.id), value: String(item.value ?? '') }));
  if (effort && !params.some((item) => item.id === 'effort')) {
    params.push({ id: 'effort', value: String(effort) });
  }
  const modelIdWithParams = JSON.stringify({ modelId, params });
  const payload = { modelSlug: modelId, modelIdWithParams };
  try {
    await vscode.commands.executeCommand('composer.focusComposer', focused.uuid);
    await sleepMs(250);
    await vscode.commands.executeCommand('cursorai.action.switchToModelSlug', payload);
  } catch (err) {
    return { ok: false, reason: err?.message || 'Cursor 没有接受模型切换命令' };
  }
  for (let i = 0; i < 24; i += 1) {
    await sleepMs(500);
    const seen = readComposerModelId(focused.uuid);
    if (seen === modelId) {
      return { ok: true, command: 'cursorai.action.switchToModelSlug', model: modelId };
    }
  }
  const seen = readComposerModelId(focused.uuid);
  return { ok: false, reason: `IDE 当前模型仍是 ${seen || '未知'}，没有切到 ${modelId}`, current: seen || null };
}

async function sendClaudeIdeMessage(sessionId, text) {
  const body = String(text || '').trim();
  if (!sessionId || !body) return { ok: false, reason: '缺少会话或内容' };
  if (process.platform !== 'win32') return { ok: false, reason: '仅 Windows 支持写入 Claude Code' };
  const prev = await queryForegroundWindow();
  const fg = await ensureCursorForeground();
  if (!fg.ok) return { ok: false, reason: '无法把 Cursor 切到前台' };
  const switches = [
    ['claude-vscode.sessionList.switchTo', sessionId],
    ['claude-vscode.sessionList.resume', sessionId],
  ];
  let switched = false;
  for (const args of switches) {
    try {
      await vscode.commands.executeCommand(...args);
      switched = true;
      break;
    } catch { /* try next */ }
  }
  try { await vscode.commands.executeCommand('claude-vscode.focus'); } catch { /* */ }
  await sleepMs(700);
  if (!switched) {
    if (prev?.hwnd) restoreForeground(prev).catch(() => {});
    return { ok: false, reason: '无法在 IDE 里打开这个 Claude 会话' };
  }
  let previousClip = '';
  try { previousClip = await vscode.env.clipboard.readText(); } catch { previousClip = ''; }
  await vscode.env.clipboard.writeText(body);
  await sleepMs(120);
  const pasted = await sendKeys('^v');
  if (!pasted.ok) {
    try { await vscode.env.clipboard.writeText(previousClip); } catch { /* */ }
    if (prev?.hwnd) restoreForeground(prev).catch(() => {});
    return { ok: false, reason: pasted.error || '写入 Claude 输入框失败' };
  }
  await sleepMs(200);
  await sendKeys('{ENTER}');
  await sleepMs(400);
  try { await vscode.env.clipboard.writeText(previousClip); } catch { /* */ }
  if (prev?.hwnd) restoreForeground(prev).catch(() => {});
  return { ok: true, submitted: true, visible: true };
}

async function createClaudeIdeSession() {
  if (process.platform !== 'win32') return { ok: false, reason: '仅 Windows 支持新建 Claude 会话' };
  const prev = await queryForegroundWindow();
  const fg = await ensureCursorForeground();
  if (!fg.ok) return { ok: false, reason: '无法把 Cursor 切到前台' };
  const commands = ['claude-vscode.newConversation', 'claude-vscode.sessionList.newSession'];
  let used = '';
  for (const command of commands) {
    try {
      await vscode.commands.executeCommand(command);
      used = command;
      break;
    } catch { /* try next */ }
  }
  await sleepMs(800);
  if (prev?.hwnd) restoreForeground(prev).catch(() => {});
  if (!used) return { ok: false, reason: '无法在 IDE 里新建 Claude 会话' };
  return { ok: true, command: used };
}

async function injectText(text, { submit = false, sessionId = '' } = {}) {
  if (process.platform !== 'win32') {
    return { ok: false, reason: '仅 Windows 支持 SendKeys 注入' };
  }
  const body = String(text);
  if (body.length > INJECT_TEXT_MAX) {
    return { ok: false, reason: `文本超过 ${INJECT_TEXT_MAX} 字符上限` };
  }

  const prev = await queryForegroundWindow();
  const fg = await ensureCursorForeground();
  if (!fg.ok) {
    return { ok: false, reason: '无法把 Cursor 切到前台（可能被其他窗口锁定）' };
  }

  if (sessionId) {
    const uuid = composerUuid(sessionId);
    const already = uuid ? await composerIdFocused(uuid) : false;
    if (!already) {
      const opened = await openComposerById(sessionId);
      if (!opened) {
        if (prev?.hwnd) restoreForeground(prev).catch(() => {});
        return { ok: false, reason: '无法在 Cursor IDE 打开目标会话' };
      }
    }
  }
  try {
    const focusId = sessionId ? composerUuid(sessionId) : '';
    if (focusId) await vscode.commands.executeCommand('composer.focusComposer', focusId);
    else await vscode.commands.executeCommand('composer.focusComposer');
  } catch { /* */ }
  await sleepMs(800);
  if (sessionId) {
    const uuid = composerUuid(sessionId);
    if (uuid && !(await composerIdFocused(uuid))) {
      await openComposerById(sessionId);
      try { await vscode.commands.executeCommand('composer.focusComposer', uuid); } catch { /* */ }
      await sleepMs(500);
    }
    for (let i = 0; i < 12 && uuid && !(await composerIdFocused(uuid)); i += 1) {
      try { await vscode.commands.executeCommand('composer.focusComposer', uuid); } catch { /* */ }
      await sleepMs(250);
    }
    if (uuid && !(await composerIdFocused(uuid))) {
      if (prev?.hwnd) restoreForeground(prev).catch(() => {});
      return { ok: false, reason: '目标会话未处于前台，已取消注入以免写到其他对话' };
    }
  }

  await sendKeys('^a');
  await sleepMs(120);
  await sendKeys('{BACKSPACE}');
  await sleepMs(120);

  let pasted = false;
  if (body.length > 0) {
    try {
      await vscode.env.clipboard.writeText(body);
      await sleepMs(100);
      const pv = await sendKeys('^v');
      pasted = Boolean(pv.ok);
    } catch { /* */ }
    if (!pasted) {
      const typed = await sendKeys(escapeSendKeys(body));
      if (!typed.ok) {
        return { ok: false, reason: typed.error || 'SendKeys 注入失败' };
      }
    }
  }
  await sleepMs(600);

  let submitted = false;
  if (submit && body.length > 0) {
    await sendKeys('{ENTER}');
    submitted = true;
    await sleepMs(300);
  }

  if (prev?.hwnd) restoreForeground(prev).catch(() => {});

  return { ok: true, injected: true, submitted };
}

async function createNewIdeChat({ text = '', submit = false, mode = 'agent', workspace = '' } = {}) {
  if (!workspaceMatchesRequest(workspace)) {
    return { ok: false, reason: '当前 Cursor 窗口不是目标仓库，请先打开对应项目' };
  }
  const aligned = await ensureComposerWorkspace(workspace);
  if (!aligned.ok) return aligned;
  const before = await listOpenComposerIds();
  const beforeFocus = readLastFocusedComposerId();
  const body = String(text || '').trim();
  const unifiedMode = mode === 'plan' || mode === 'ask' ? mode : 'agent';
  let used = null;
  const partialState = { unifiedMode };
  if (workspace) {
    partialState.workspaceIdentifier = { uri: vscode.Uri.file(workspace) };
  }
  try {
    await vscode.commands.executeCommand('composer.createNew', {
      openInNewTab: true,
      partialState,
    });
    used = 'composer.createNew';
  } catch {
    try {
      await vscode.commands.executeCommand('composer.createNew', {
        openInNewTab: true,
        partialState: { unifiedMode },
      });
      used = 'composer.createNew';
    } catch { /* fallback below */ }
  }
  if (!used) {
    const cmds = ['composer.createNew', 'composer.newAgentChat', 'aichat.newchataction'];
    for (const cmd of cmds) {
      try {
        await vscode.commands.executeCommand(cmd);
        used = cmd;
        break;
      } catch { /* try next */ }
    }
  }
  if (!used) {
    return { ok: false, reason: '无法在 Cursor 里新建 Agent 会话' };
  }
  let composerId = '';
  for (let i = 0; i < 16; i += 1) {
    await sleepMs(400);
    const focused = readLastFocusedComposerId();
    if (focused && focused !== beforeFocus) {
      composerId = focused;
      break;
    }
    const after = await listOpenComposerIds();
    composerId = after.find((id) => !before.includes(id)) || '';
    if (composerId && readLastFocusedComposerId() === (composerUuid(composerId) || composerId)) break;
  }
  if (!composerId) {
    return { ok: false, reason: 'Cursor 没有出现新的 Agent 会话，已取消发送以免写到当前对话' };
  }
  const createdUuid = composerUuid(composerId) || composerId;
  await ensureCursorForeground();
  for (let i = 0; i < 16 && readLastFocusedComposerId() !== createdUuid; i += 1) {
    try { await vscode.commands.executeCommand('composer.openComposer', createdUuid); } catch { /* */ }
    try { await vscode.commands.executeCommand('composer.focusComposer', createdUuid); } catch { /* */ }
    await sleepMs(300);
  }
  // Agents 窗口新建后标签名常常不变，不能只凭 tab key 判断失败。
  // 真正的保护是：必须出现新的 composerId，并且随后注入前确认该会话在前台。
  if (!body) {
    return { ok: true, created: true, command: used, injected: false, submitted: false, composerId };
  }
  const inj = await injectText(body, { submit: Boolean(submit), sessionId: composerId });
  if (!inj.ok) {
    const openIds = await listOpenComposerIds();
    const uuid = composerUuid(composerId);
    return {
      ...inj,
      created: true,
      command: used,
      composerId,
      openCount: openIds.length,
      focusedMatch: Boolean(uuid) && composerUuid(openIds[0] || '') === uuid,
      visible: Boolean(uuid) && openIds.some((id) => composerUuid(id) === uuid),
      lastFocusedLen: readLastFocusedComposerId().length,
      lastFocusedMatch: Boolean(uuid) && readLastFocusedComposerId() === uuid,
      storageReady: Boolean(extensionContext?.storageUri?.fsPath),
    };
  }
  const landedUuid = composerUuid(composerId) || composerId;
  if (submit && !(await waitComposerUserText(landedUuid, body))) {
    return {
      ok: false,
      reason: '新会话里还没有看到刚发送的内容，已停止以免写到其他对话',
      created: true,
      command: used,
      composerId,
      injected: Boolean(inj.injected),
      submitted: Boolean(inj.submitted),
    };
  }
  if (workspace) {
    const landed = await waitComposerWorkspace(landedUuid, workspace);
    if (!landed.ok) {
      return { ...landed, created: true, command: used, composerId, injected: Boolean(inj.injected), submitted: Boolean(inj.submitted) };
    }
  }
  return { ...inj, created: true, command: used, composerId };
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch (e) {
        reject(e);
      }
    });
    req.on('error', reject);
  });
}

function injectAuthOk(req) {
  const h = String(req.headers.authorization || '');
  const m = h.match(/^Bearer\s+(.+)$/i);
  if (!m) return false;
  return m[1] === loadInjectToken();
}

function createInjectRequestHandler() {
  return async (req, res) => {
    const reply = (code, obj) => {
      res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(obj));
    };

    if (!isLocalInjectPeer(req)) {
      return reply(403, { ok: false, reason: '仅接受 127.0.0.1' });
    }

    try {
      const urlPath = String(req.url || '').split('?')[0];
      if (req.method === 'GET' && urlPath === '/health') {
        return reply(200, {
          ok: true,
          app: 'cursor',
          version: EXT_VERSION,
          injectPort: injectBoundPort,
          workspaces: cursorWorkspacePaths(),
        });
      }

      if (req.method === 'POST' && urlPath === '/inject') {
        if (!injectAuthOk(req)) {
          appendInjectLog({ ok: false, textLen: 0, submit: false, reason: 'unauthorized' });
          return reply(401, { ok: false, reason: 'unauthorized' });
        }
        const body = await readJsonBody(req);
        const text = String(body.text ?? '');
        const submit = Boolean(body.submit);
        if (text.length > INJECT_TEXT_MAX) {
          appendInjectLog({ ok: false, textLen: text.length, submit, reason: 'too_long' });
          return reply(200, { ok: false, reason: `文本超过 ${INJECT_TEXT_MAX} 字符` });
        }
        const sessionId = String(body.sessionId || '');
        const result = await injectText(text, { submit, sessionId });
        appendInjectLog({
          ok: Boolean(result.ok),
          textLen: text.length,
          submit,
          reason: result.reason || null,
        });
        return reply(200, result);
      }

      if (req.method === 'POST' && urlPath === '/stop') {
        if (!injectAuthOk(req)) return reply(401, { ok: false, reason: 'unauthorized' });
        const body = await readJsonBody(req);
        const result = await stopIdeComposer(String(body.sessionId || ''));
        return reply(200, result);
      }

      if (req.method === 'POST' && urlPath === '/approval') {
        if (!injectAuthOk(req)) return reply(401, { ok: false, reason: 'unauthorized' });
        const body = await readJsonBody(req);
        const result = await resolveIdeComposerApproval({
          sessionId: String(body.sessionId || ''),
          decision: String(body.decision || 'allow'),
        });
        return reply(200, result);
      }

      if (req.method === 'POST' && urlPath === '/model') {
        if (!injectAuthOk(req)) return reply(401, { ok: false, reason: 'unauthorized' });
        const body = await readJsonBody(req);
        const result = await applyIdeComposerModel({
          sessionId: String(body.sessionId || ''),
          model: String(body.model || ''),
          parameters: body.parameters || null,
          effort: String(body.effort || ''),
        });
        return reply(200, result);
      }

      if (req.method === 'POST' && urlPath === '/claude-send') {
        if (!injectAuthOk(req)) return reply(401, { ok: false, reason: 'unauthorized' });
        const body = await readJsonBody(req);
        const result = await sendClaudeIdeMessage(String(body.sessionId || ''), String(body.text || ''));
        return reply(200, result);
      }

      if (req.method === 'POST' && urlPath === '/claude-new') {
        if (!injectAuthOk(req)) return reply(401, { ok: false, reason: 'unauthorized' });
        const result = await createClaudeIdeSession();
        return reply(200, result);
      }

      if (req.method === 'POST' && urlPath === '/new-session') {
        if (!injectAuthOk(req)) {
          appendInjectLog({ ok: false, textLen: 0, submit: false, reason: 'unauthorized' });
          return reply(401, { ok: false, reason: 'unauthorized' });
        }
        const body = await readJsonBody(req);
        const text = String(body.text ?? '');
        const submit = Boolean(body.submit);
        if (text.length > INJECT_TEXT_MAX) {
          return reply(200, { ok: false, reason: `文本超过 ${INJECT_TEXT_MAX} 字符` });
        }
        const result = await createNewIdeChat({
          text,
          submit,
          mode: body.mode || 'agent',
          workspace: body.workspace || '',
        });
        appendInjectLog({
          ok: Boolean(result.ok),
          textLen: text.length,
          submit,
          reason: result.reason || result.command || 'new-session',
        });
        return reply(200, result);
      }

      return reply(404, { ok: false, reason: 'not found' });
    } catch (e) {
      appendInjectLog({ ok: false, textLen: 0, submit: false, reason: e.message || String(e) });
      return reply(500, { ok: false, reason: e.message || String(e) });
    }
  };
}

function startInjectHttpServer() {
  if (injectServer) return injectServer;
  const cfg = vscode.workspace.getConfiguration('tetherWechat');
  const port = Number(cfg.get('injectPort') || process.env.TETHER_INJECT_PORT || 47824);
  const handler = createInjectRequestHandler();

  const tryListen = (candidate, left) => {
    const server = http.createServer(handler);
    const onError = (err) => {
      server.off('error', onError);
      if (err && err.code === 'EADDRINUSE' && left > 0) {
        try { server.close(); } catch { /* */ }
        tryListen(candidate + 1, left - 1);
        return;
      }
      console.warn('[tether] inject server error', err.message || err);
    };
    server.on('error', onError);
    server.listen(candidate, '127.0.0.1', () => {
      injectServer = server;
      injectBoundPort = candidate;
      writeInjectRegistry(candidate);
      console.log(`[tether] inject HTTP 127.0.0.1:${candidate}`);
    });
  };
  tryListen(port, 16);
  return injectServer;
}

function stopInjectHttpServer() {
  if (!injectServer) return;
  try { injectServer.close(); } catch { /* */ }
  injectServer = null;
  injectBoundPort = null;
  clearInjectRegistry();
}

/** 本机专属配对二维码：每人/每台自动独立 URL+token，互不共用 */
async function showPairLink(opts = {}) {
  const auto = Boolean(opts.auto);
  try {
    await daemonCtl('start');
  } catch { /* */ }
  const r = await daemonCtl('pair-url');
  const url = r.url || '';
  const token = r.token || '';
  const port = r.port || 8787;

  let qrSvg = '';
  let pairMeta = null;
  try {
    pairMeta = await httpGetJson(
      `http://127.0.0.1:${port}/api/pair?token=${encodeURIComponent(token)}`,
    );
    qrSvg = pairMeta.qrSvg || '';
  } catch { /* 无 qr 时仍展示链接 */ }

  if (!pairPanel) {
    pairPanel = vscode.window.createWebviewPanel(
      'tetherPair',
      'Tether 配对（扫码连本机）',
      vscode.ViewColumn.Beside,
      { enableScripts: true, retainContextWhenHidden: true },
    );
    pairPanel.onDidDispose(() => { pairPanel = null; });
    pairPanel.webview.onDidReceiveMessage(async (msg) => {
      if (msg?.type === 'copy' && msg.text) {
        await vscode.env.clipboard.writeText(String(msg.text));
        vscode.window.showInformationMessage('已复制');
      } else if (msg?.type === 'open' && msg.url) {
        await vscode.env.openExternal(vscode.Uri.parse(String(msg.url)));
      } else if (msg?.type === 'refresh') {
        await showPairLink({ auto: false });
      }
    });
  }

  const kind = r.tunnelRunning ? '外网隧道（本机专属）' : (r.lanUrl ? '局域网' : '本机');
  const base = String(r.base || '').replace(/\/$/, '');
  const apkUrl = base
    ? `${base}/download/tether.apk${token ? `?token=${encodeURIComponent(token)}` : ''}`
    : '';
  const root = getTetherRoot();
  const hasApk = root && fs.existsSync(path.join(root, 'public', 'download', 'tether.apk'));
  const html = `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="UTF-8"/>
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:;">
<style>
  body{font-family:var(--vscode-font-family);color:var(--vscode-foreground);background:var(--vscode-editor-background);padding:20px;line-height:1.5}
  h1{font-size:16px;margin:0 0 8px}
  .sub{opacity:.75;font-size:12px;margin-bottom:16px}
  .qr{display:inline-flex;padding:12px;background:#fff;border-radius:12px;margin:8px 0 16px}
  .qr svg{width:168px;height:168px;display:block}
  .url{word-break:break-all;font-size:12px;padding:10px;border:1px solid var(--vscode-input-border);border-radius:8px;margin-bottom:12px}
  .row{display:flex;flex-wrap:wrap;gap:8px;margin-top:8px}
  button{cursor:pointer;padding:6px 12px;border-radius:6px;border:1px solid var(--vscode-button-border,transparent);background:var(--vscode-button-background);color:var(--vscode-button-foreground)}
  button.secondary{background:var(--vscode-button-secondaryBackground);color:var(--vscode-button-secondaryForeground)}
  .tip{margin-top:16px;font-size:12px;opacity:.8}
</style></head><body>
  <h1>用手机 App 扫码，连的是这台电脑</h1>
  <div class="sub">通道：${escapeHtml(kind)} · 地址与 token 仅本机生成，不要把别人的链接拿来用</div>
  <div class="qr">${qrSvg || '<div style="width:168px;height:168px;display:flex;align-items:center;justify-content:center;opacity:.6">暂无二维码<br/>请复制链接</div>'}</div>
  <div class="url" id="url">${escapeHtml(url)}</div>
  <div class="row">
    <button id="copy">复制配对链接</button>
    <button class="secondary" id="copyDeep">复制深链</button>
    <button class="secondary" id="open">浏览器打开</button>
    <button class="secondary" id="apk" ${hasApk && apkUrl ? '' : 'disabled'}>下载安卓 App</button>
    <button class="secondary" id="refresh">刷新</button>
  </div>
  <div class="tip">左下角点「Tether · App就绪」可随时再打开本页。手机装 App 后扫此码连本机。</div>
  <script>
    const vscode = acquireVsCodeApi();
    const url = ${JSON.stringify(url)};
    const deep = ${JSON.stringify(r.deepLink || '')};
    const apk = ${JSON.stringify(apkUrl)};
    document.getElementById('copy').onclick = () => vscode.postMessage({ type: 'copy', text: url });
    document.getElementById('copyDeep').onclick = () => vscode.postMessage({ type: 'copy', text: deep || url });
    document.getElementById('open').onclick = () => vscode.postMessage({ type: 'open', url });
    document.getElementById('apk').onclick = () => apk && vscode.postMessage({ type: 'open', url: apk });
    document.getElementById('refresh').onclick = () => vscode.postMessage({ type: 'refresh' });
  </script>
</body></html>`;

  pairPanel.webview.html = html;
  pairPanel.reveal(vscode.ViewColumn.Beside, true);

  if (!auto && !qrSvg) {
    vscode.window.showWarningMessage('已显示配对链接，但未能拉取二维码（Daemon 可能刚启动）');
  }
  return r;
}

async function configureNamedTunnel() {
  const cur = await daemonCtl('tunnel-config-get').catch(() => ({ publicUrl: '' }));
  const publicUrl = await vscode.window.showInputBox({
    title: '命名隧道固定域名',
    value: cur.publicUrl || '',
    prompt: '固定公网域名，如 https://tether.example.com',
    placeHolder: 'https://…',
    ignoreFocusOut: true,
  });
  if (publicUrl == null || !String(publicUrl).trim()) return null;
  const token = await vscode.window.showInputBox({
    title: '固定域名令牌',
    prompt: '配置固定域名时使用的令牌',
    password: true,
    ignoreFocusOut: true,
  });
  if (token == null || !String(token).trim()) return null;
  const r = await new Promise((resolve, reject) => {
    const root = getTetherRoot();
    const script = path.join(root, 'scripts', 'daemon-ctl.mjs');
    const child = spawn(requireNodeBin(), [script, 'tunnel-config'], {
      cwd: root,
      windowsHide: true,
      env: { ...process.env, TETHER_NODE_BIN: requireNodeBin() },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d.toString(); });
    child.stderr.on('data', (d) => { err += d.toString(); });
    child.stdin.write(JSON.stringify({
      token: String(token).trim(),
      publicUrl: String(publicUrl).trim().replace(/\/$/, ''),
    }));
    child.stdin.end();
    child.on('close', (code) => {
      const j = parseJsonOut(out);
      if (code === 0 || j.ok) resolve(j);
      else reject(new Error(j.error || err || out));
    });
  });
  vscode.window.showInformationMessage(`命名隧道已保存：${r.publicUrl}`);
  const go = await vscode.window.showInformationMessage('是否立即启动命名隧道？', '启动', '稍后');
  if (go === '启动') await startTunnel({ preferCloudflare: true });
  return r;
}

async function startTunnel(opts = {}) {
  const preferCloudflare = Boolean(opts && opts.preferCloudflare);
  if (!preferCloudflare) {
    const en = await daemonCtl('enroll-public').catch(() => null);
    if (en && en.ok) {
      return vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: '开启公网隧道…' },
        async () => {
          const r = await daemonCtl('tunnel-start');
          if (!r.ok) throw new Error(r.error || 'tunnel failed');
          const url = r.publicUrl || r.pair?.url || '';
          const pick = await vscode.window.showInformationMessage(
            `${r.already ? '公网入口已在跑' : '公网入口已就绪'}\n${url}`,
            '复制配对链接',
            '关闭',
          );
          if (pick === '复制配对链接') {
            const pair = r.pair?.url || (await daemonCtl('pair-url')).url || url;
            if (pair) await vscode.env.clipboard.writeText(pair);
          }
          return r;
        },
      );
    }
  }
  const cfg = await daemonCtl('tunnel-config-get').catch(() => ({ configured: false }));
  if (!cfg.configured) {
    const pick = await vscode.window.showQuickPick(
      [
        { label: '配置命名隧道（推荐，固定域名）', id: 'named' },
        { label: '使用临时远程入口', id: 'quick' },
      ],
      { title: '外网隧道类型', ignoreFocusOut: true },
    );
    if (!pick) return;
    if (pick.id === 'named') {
      await configureNamedTunnel();
      return;
    }
  }
  return vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: '开启远程入口（可能需数十秒）…' },
    async () => {
      const r = await daemonCtl('tunnel-start');
      if (!r.ok) throw new Error(r.error || 'tunnel failed');
      const url = r.publicUrl || r.pair?.url || '';
      const kind = r.named || r.kind === 'named' ? '命名' : '临时';
      const pick = await vscode.window.showInformationMessage(
        r.already ? `隧道已在跑（${kind}）\n${url}` : `隧道已就绪（${kind}）\n${url}`,
        '复制配对链接',
        '关闭',
      );
      if (pick === '复制配对链接') {
        const pair = r.pair?.url || (await daemonCtl('pair-url')).url || url;
        if (pair) await vscode.env.clipboard.writeText(pair);
      }
      return r;
    },
  );
}

async function digestPushFull() {
  return vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: '推送全日会话简报…' },
    async () => {
      const r = await digestCtl('push-full');
      if (!r.ok) throw new Error(r.error || 'push failed');
      vscode.window.showInformationMessage('全日简报已推送到企微 Webhook');
      return r;
    },
  );
}

async function digestPushInc() {
  return vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: '推送增量简报…' },
    async () => {
      const r = await digestCtl('push-inc');
      if (!r.ok) throw new Error(r.error || 'push failed');
      const skipped = /skipped|暂无新增量|no incremental/i.test(r.out || '');
      vscode.window.showInformationMessage(skipped ? '无新增量，已跳过推送' : '增量简报已推送');
      return r;
    },
  );
}

async function digestWatchStart() {
  const r = await digestCtl('watch-start');
  if (!r.ok) throw new Error(r.error || 'watch failed');
  vscode.window.showInformationMessage(
    r.already ? '简报监视已在运行' : `已开始定时增量简报（pid ${r.pid}）`,
  );
  return r;
}

async function digestWatchStop() {
  const r = await digestCtl('watch-stop');
  vscode.window.showInformationMessage(r.killed ? '已停止简报监视' : '简报监视未在运行');
  return r;
}

async function stopTunnel() {
  const r = await daemonCtl('tunnel-stop');
  vscode.window.showInformationMessage(r.killed ? '隧道已停止' : '隧道未在运行');
  return r;
}

async function configureBot() {
  const botId = await vscode.window.showInputBox({
    title: '企微智能机器人 BotId',
    prompt: '管理后台 → 智能机器人',
    ignoreFocusOut: true,
  });
  if (botId == null || !String(botId).trim()) return;
  const secret = await vscode.window.showInputBox({
    title: '智能机器人 Secret',
    password: true,
    ignoreFocusOut: true,
  });
  if (secret == null || !String(secret).trim()) return;
  await wxbridgeCtl('set-credentials', JSON.stringify({
    botId: String(botId).trim(),
    secret: String(secret).trim(),
  }));
  const start = await vscode.window.showInformationMessage(
    '凭据已保存到 tools/cursor-wxbridge/credentials.json',
    '立即启动机器人',
    '稍后',
  );
  if (start === '立即启动机器人') await startBot();
}

async function startBot() {
  return vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: '启动企微智能机器人…' },
    async () => {
      const r = await wxbridgeCtl('start');
      if (!r.ok) throw new Error(r.error || 'start failed');
      vscode.window.showInformationMessage(
        r.already ? '智能机器人已在运行' : `智能机器人已启动（pid ${r.pid}）`,
      );
      return r;
    },
  );
}

async function stopBot() {
  const r = await wxbridgeCtl('stop');
  vscode.window.showInformationMessage(r.killed ? '智能机器人已停止' : '机器人未在运行');
  return r;
}

async function setupWizard() {
  const root = getTetherRoot();
  if (!root) {
    const v = await vscode.window.showInputBox({
      title: 'Tether 根目录',
      prompt: '找不到 tools/tether，请填绝对路径（含 server.js）',
      ignoreFocusOut: true,
    });
    if (!v) return;
    await vscode.workspace.getConfiguration('tetherWechat').update('tetherRoot', v.trim(), true);
    if (!fs.existsSync(path.join(v.trim(), 'server.js'))) {
      vscode.window.showErrorMessage('路径无效：没有 server.js');
      return;
    }
  }

  const steps = await vscode.window.showQuickPick(
    [
      { label: '完整安装（推荐）', description: 'Daemon + Hooks + Webhook + 配对', id: 'full' },
      { label: '完整安装 + 外网隧道', description: '同上并开启远程入口（出门用）', id: 'full-tunnel' },
      { label: '仅启动 Daemon', id: 'daemon' },
      { label: '仅安装审批 Hooks', id: 'hooks' },
      { label: '仅配置 Webhook', id: 'webhook' },
      { label: '配置企微自建应用', id: 'app' },
      { label: '配置/启动智能机器人', id: 'bot' },
      { label: '配置命名隧道（固定域名）', id: 'named-tunnel' },
      { label: '开启外网隧道', id: 'tunnel' },
      { label: '推送全日会话简报', id: 'digest' },
      { label: '显示安卓配对链接', id: 'pair' },
    ],
    { title: 'Tether 安装向导', ignoreFocusOut: true },
  );
  if (!steps) return;

  try {
    if (steps.id === 'full' || steps.id === 'full-tunnel' || steps.id === 'daemon') await startDaemon();
    if (steps.id === 'full' || steps.id === 'full-tunnel' || steps.id === 'hooks') await installHooks();
    if (steps.id === 'full' || steps.id === 'full-tunnel' || steps.id === 'webhook') await configureWebhook();
    if (steps.id === 'app') await configureWecomApp();
    if (steps.id === 'bot') {
      await configureBot();
    }
    if (steps.id === 'named-tunnel') await configureNamedTunnel();
    if (steps.id === 'full-tunnel' || steps.id === 'tunnel') await startTunnel();
    if (steps.id === 'digest') await digestPushFull();
    if (steps.id === 'full' || steps.id === 'full-tunnel' || steps.id === 'pair') await showPairLink();
    if (steps.id === 'full' || steps.id === 'full-tunnel') {
      const startW = await vscode.window.showInformationMessage(
        '基础安装完成。是否开始监视推送？',
        '开始监视',
        '稍后',
      );
      if (startW === '开始监视') startWatch();
    }
  } catch (e) {
    vscode.window.showErrorMessage(`安装失败：${e.message || e}`);
  }
}

async function testPush() {
  const ch = channel();
  if (ch === 'wechat') {
    const ok = await vscode.window.showWarningMessage(
      '个人微信推送会抢鼠标焦点，推荐改用企微。仍要继续？',
      '继续微信',
      '取消',
    );
    if (ok !== '继续微信') return;
  }
  try {
    await startDaemon();
  } catch { /* */ }
  await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: ch === 'wecom' ? '企微推送中…' : '微信推送中…' },
    async () => {
      try {
        if (ch === 'wecom') {
          const { out } = await runNodeScript(path.join('scripts', 'wecom-watch.mjs'), ['--test']);
          let detail = '';
          try {
            const j = JSON.parse(String(out || '').trim().split(/\r?\n/).filter(Boolean).pop() || '{}');
            const r = j.text || j;
            if (r.fallback === 'webhook') {
              detail = '（自建应用 IP 受限，已改走群 Webhook）';
            } else if (r.mode === 'app') {
              detail = '（自建应用）';
            } else if (r.mode === 'webhook') {
              detail = '（群 Webhook）';
            }
          } catch { /* */ }
          vscode.window.showInformationMessage(`已推送到企业微信${detail}，请在手机企微查看`);
        } else {
          await runNodeScript(path.join('scripts', 'wechat-watch.mjs'), ['--test']);
          vscode.window.showInformationMessage('已推送到个人微信（可能已抢焦点）');
        }
      } catch (e) {
        const msg = e.message || String(e);
        if (/60020|not allow to access from your ip/i.test(msg)) {
          vscode.window.showErrorMessage(
            '企微自建应用推送被拒（60020：出口 IP 未加入企业可信 IP）。可改用群 Webhook，或在企微后台加白本机公网 IP。',
            '打开说明',
          ).then((p) => {
            if (p === '打开说明') vscode.commands.executeCommand('tetherWechat.openWecomDoc');
          });
        } else if (/未配置企微|corpId|wecom\.json|webhook/i.test(msg)) {
          const open = await vscode.window.showErrorMessage(`企微未配置：${msg}`, '安装向导', '打开说明');
          if (open === '安装向导') vscode.commands.executeCommand('tetherWechat.setupWizard');
          if (open === '打开说明') vscode.commands.executeCommand('tetherWechat.openWecomDoc');
        } else {
          vscode.window.showErrorMessage(`推送失败：${msg.slice(0, 300)}`);
        }
      }
    },
  );
}

async function tick() {
  const root = getTetherRoot();
  if (!root) return;
  const ch = channel();
  try {
    if (ch === 'wecom') {
      await new Promise((resolve, reject) => {
        const code = `
          import { tickWecomWatch } from './lib/wecom-bridge.js';
          const r = await tickWecomWatch({ push: true, force: false });
          console.log(JSON.stringify({
            pushed: !!(r.pushed && r.pushed.ok),
            err: (r.pushed && r.pushed.error) || r.error || null,
            changes: (r.changes && r.changes.length) || 0
          }));
        `;
        const child = spawn(requireNodeBin(), ['--input-type=module', '-e', code], {
          cwd: root,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let o = '';
        let e = '';
        child.stdout.on('data', (d) => { o += d.toString(); });
        child.stderr.on('data', (d) => { e += d.toString(); });
        child.on('close', (c) => (c === 0 ? resolve(o) : reject(new Error(e || o))));
      });
    } else {
      await new Promise((resolve, reject) => {
        const code = `
          import { tickWatch } from './lib/wechat-bridge.js';
          const r = await tickWatch({ push: true, force: false });
          console.log(JSON.stringify({ pushed: !!(r.pushed && r.pushed.ok) }));
        `;
        const child = spawn(requireNodeBin(), ['--input-type=module', '-e', code], {
          cwd: root,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let o = '';
        let e = '';
        child.stdout.on('data', (d) => { o += d.toString(); });
        child.stderr.on('data', (d) => { e += d.toString(); });
        child.on('close', (c) => (c === 0 ? resolve(o) : reject(new Error(e || o))));
      });
    }
  } catch (e) {
    console.warn('[tether]', e.message);
  }
}

function startWatch() {
  if (watchTimer) {
    vscode.window.showInformationMessage('已在监视中');
    return;
  }
  if (channel() === 'wechat') {
    vscode.window.showWarningMessage('当前通道是个人微信，监视推送会抢鼠标。建议 wecom');
  }
  const sec = Math.max(15, Number(vscode.workspace.getConfiguration('tetherWechat').get('intervalSec') || 45));
  daemonCtl('start').catch(() => null).then(() => {
    tick();
    watchTimer = setInterval(tick, sec * 1000);
    refreshStatus();
    vscode.window.showInformationMessage(`已开始监视（${channel()}，每 ${sec}s）`);
  });
}

function stopWatch() {
  if (watchTimer) clearInterval(watchTimer);
  watchTimer = null;
  refreshStatus();
  vscode.window.showInformationMessage('已停止监视');
}

async function openWecomDoc() {
  const root = getTetherRoot();
  const doc = root ? path.join(root, 'OPENSOURCE.md') : null;
  const wecom = root ? path.join(root, 'WECOM.md') : null;
  const prefer = doc && fs.existsSync(doc) ? doc : wecom;
  if (prefer && fs.existsSync(prefer)) {
    const docu = await vscode.workspace.openTextDocument(prefer);
    await vscode.window.showTextDocument(docu);
  } else {
    vscode.window.showInformationMessage('请打开 tools/tether/OPENSOURCE.md');
  }
}

async function setReporter() {
  const cur = vscode.workspace.getConfiguration('tetherWechat').get('reporter') || '文件传输助手';
  const v = await vscode.window.showInputBox({
    title: '个人微信报告人（不推荐）',
    value: cur,
    prompt: '会抢鼠标。推荐企微 Webhook / 自建应用',
  });
  if (v == null || !String(v).trim()) return;
  await vscode.workspace.getConfiguration('tetherWechat').update('reporter', String(v).trim(), true);
  const cfgPath = path.join(os.homedir(), '.tether', 'wechat-bridge.json');
  let curCfg = {};
  try { curCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8')); } catch { /* */ }
  fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
  fs.writeFileSync(cfgPath, JSON.stringify({ ...curCfg, reporter: String(v).trim() }, null, 2));
}

async function downloadAndroidApp() {
  try {
    await daemonCtl('start');
  } catch { /* */ }
  const root = getTetherRoot();
  const apkPath = root ? path.join(root, 'public', 'download', 'tether.apk') : '';
  if (!apkPath || !fs.existsSync(apkPath)) {
    vscode.window.showErrorMessage('未打包 APK。请用含 public/download/tether.apk 的官方 vsix，或先编译 android APK。');
    return;
  }
  const pair = await daemonCtl('pair-url').catch(() => ({}));
  const base = String(pair.base || `http://127.0.0.1:${pair.port || 8787}`).replace(/\/$/, '');
  const token = pair.token || '';
  const url = `${base}/download/tether.apk${token ? `?token=${encodeURIComponent(token)}` : ''}`;
  const pick = await vscode.window.showInformationMessage(
    `安卓 App 下载（手机浏览器打开）\n${url}`,
    '复制链接',
    '本机打开',
    '关闭',
  );
  if (pick === '复制链接') {
    await vscode.env.clipboard.writeText(url);
    vscode.window.showInformationMessage('已复制 APK 链接，手机浏览器打开即可安装');
  } else if (pick === '本机打开') {
    await vscode.env.openExternal(vscode.Uri.parse(url));
  }
}

class SessionProvider {
  constructor() {
    this._onDidChangeTreeData = new vscode.EventEmitter();
    this.onDidChangeTreeData = this._onDidChangeTreeData.event;
  }
  refresh() { this._onDidChangeTreeData.fire(); }
  getTreeItem(el) { return el; }
  async getChildren() {
    const items = [];
    const pairItem = new vscode.TreeItem('▶ 配对二维码（扫码连本机）', vscode.TreeItemCollapsibleState.None);
    pairItem.iconPath = new vscode.ThemeIcon('qrcode');
    pairItem.command = { command: 'tetherWechat.showPairLink', title: '配对' };
    items.push(pairItem);

    const apkItem = new vscode.TreeItem('下载安卓 App（APK）', vscode.TreeItemCollapsibleState.None);
    apkItem.iconPath = new vscode.ThemeIcon('cloud-download');
    apkItem.command = { command: 'tetherWechat.downloadAndroidApp', title: '下载 App' };
    items.push(apkItem);

    const setup = new vscode.TreeItem('安装向导（企微等可选）', vscode.TreeItemCollapsibleState.None);
    setup.iconPath = new vscode.ThemeIcon('rocket');
    setup.command = { command: 'tetherWechat.setupWizard', title: '向导' };
    items.push(setup);

    let daemonLabel = 'Daemon：未知';
    try {
      const st = await daemonCtl('status');
      daemonLabel = st.listening
        ? `Daemon：运行中 :${st.port}`
        : 'Daemon：未运行（将自动启动）';
    } catch {
      daemonLabel = 'Daemon：无法检测';
    }
    const dItem = new vscode.TreeItem(daemonLabel, vscode.TreeItemCollapsibleState.None);
    dItem.iconPath = new vscode.ThemeIcon('server-process');
    dItem.command = { command: 'tetherWechat.startDaemon', title: '启动' };
    items.push(dItem);

    const ch = channel();
    const head = new vscode.TreeItem(
      `通道：${ch === 'wecom' ? '企业微信' : '个人微信'}${watchTimer ? ' · 监视中' : ''}`,
      vscode.TreeItemCollapsibleState.None,
    );
    head.iconPath = new vscode.ThemeIcon(watchTimer ? 'radio-tower' : 'silence');
    items.push(head);

    const root = getTetherRoot();
    if (!root) {
      items.push(new vscode.TreeItem('未找到运行时 — 请安装官方 vsix（含 bundled-tether）'));
      return items;
    }
    if (!resolveNodeBin()) {
      const n = new vscode.TreeItem('未找到 Node — 请装 Node.js 或使用含便携 Node 的 vsix');
      n.iconPath = new vscode.ThemeIcon('warning');
      items.push(n);
    }

    const wc = loadWecom();
    if (!wc.webhookUrl && !(wc.corpId && wc.corpSecret)) {
      const tip = new vscode.TreeItem('企微未配置（App 扫码不需要）');
      tip.command = { command: 'tetherWechat.setupWizard', title: '向导' };
      tip.iconPath = new vscode.ThemeIcon('info');
      items.push(tip);
    }

    try {
      const listed = await new Promise((resolve, reject) => {
        const code = `
          import { listAllSessions } from './lib/sessions.js';
          const r = await listAllSessions();
          console.log(JSON.stringify(r.sessions.slice(0, 20).map(s => ({
            tool: s.tool, title: s.title, state: s.state, rel: s.rel
          }))));
        `;
        const child = spawn(requireNodeBin(), ['--input-type=module', '-e', code], {
          cwd: root,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let o = '';
        let e = '';
        child.stdout.on('data', (d) => { o += d.toString(); });
        child.stderr.on('data', (d) => { e += d.toString(); });
        child.on('close', (c) => {
          if (c !== 0) reject(new Error(e || o));
          else {
            try { resolve(JSON.parse(o.trim().split('\n').pop())); }
            catch (err) { reject(err); }
          }
        });
      });
      for (const s of listed) {
        const item = new vscode.TreeItem(
          `${s.tool} · ${String(s.title || '').slice(0, 40)}`,
          vscode.TreeItemCollapsibleState.None,
        );
        item.description = `${s.state} · ${s.rel || ''}`;
        item.iconPath = new vscode.ThemeIcon(
          s.state === 'live' ? 'debug-start' : s.state === 'wait' ? 'warning' : 'circle-outline',
        );
        items.push(item);
      }
    } catch (e) {
      items.push(new vscode.TreeItem(`加载失败：${e.message}`));
    }
    return items;
  }
}

function activate(context) {
  extensionContext = context;
  const provider = new SessionProvider();
  context.subscriptions.push(
    vscode.window.registerTreeDataProvider('tetherWechat.sessions', provider),
  );
  statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  context.subscriptions.push(statusBar);
  startInjectHttpServer();
  context.subscriptions.push({ dispose: stopInjectHttpServer });
  refreshStatus();

  context.subscriptions.push(
    vscode.commands.registerCommand('tetherWechat.setupWizard', setupWizard),
    vscode.commands.registerCommand('tetherWechat.startDaemon', startDaemon),
    vscode.commands.registerCommand('tetherWechat.stopDaemon', stopDaemon),
    vscode.commands.registerCommand('tetherWechat.installHooks', installHooks),
    vscode.commands.registerCommand('tetherWechat.configureWebhook', configureWebhook),
    vscode.commands.registerCommand('tetherWechat.configureWecomApp', configureWecomApp),
    vscode.commands.registerCommand('tetherWechat.configureBot', configureBot),
    vscode.commands.registerCommand('tetherWechat.startBot', startBot),
    vscode.commands.registerCommand('tetherWechat.stopBot', stopBot),
    vscode.commands.registerCommand('tetherWechat.startTunnel', startTunnel),
    vscode.commands.registerCommand('tetherWechat.stopTunnel', stopTunnel),
    vscode.commands.registerCommand('tetherWechat.configureNamedTunnel', configureNamedTunnel),
    vscode.commands.registerCommand('tetherWechat.digestPushFull', digestPushFull),
    vscode.commands.registerCommand('tetherWechat.digestPushInc', digestPushInc),
    vscode.commands.registerCommand('tetherWechat.digestWatchStart', digestWatchStart),
    vscode.commands.registerCommand('tetherWechat.digestWatchStop', digestWatchStop),
    vscode.commands.registerCommand('tetherWechat.showPairLink', () => showPairLink({ auto: false })),
    vscode.commands.registerCommand('tetherWechat.downloadAndroidApp', downloadAndroidApp),
    vscode.commands.registerCommand('tetherWechat.testPush', testPush),
    vscode.commands.registerCommand('tetherWechat.startWatch', startWatch),
    vscode.commands.registerCommand('tetherWechat.stopWatch', stopWatch),
    vscode.commands.registerCommand('tetherWechat.refreshSessions', () => provider.refresh()),
    vscode.commands.registerCommand('tetherWechat.openWecomDoc', openWecomDoc),
    vscode.commands.registerCommand('tetherWechat.setReporter', setReporter),
  );

  const cfg = vscode.workspace.getConfiguration('tetherWechat');

  // 开 Cursor → Daemon + 隧道就绪 → 弹出本机专属二维码（别人扫码连的是他自己的电脑）
  (async () => {
    try {
      if (!getTetherRoot()) {
        vscode.window.showWarningMessage(
          'Tether：找不到运行时。请安装官方打包的 vsix（内含 bundled-tether），或设置 tetherWechat.tetherRoot',
          '打开设置',
        ).then((p) => {
          if (p === '打开设置') {
            vscode.commands.executeCommand('workbench.action.openSettings', 'tetherWechat.tetherRoot');
          }
        });
        return;
      }
      cachedNodeBin = undefined;
      if (!resolveNodeBin()) {
        vscode.window.showErrorMessage(
          'Tether：未找到 Node.js。请安装 https://nodejs.org ，或改用含便携 Node 的官方 vsix',
          '打开 Node 下载页',
        ).then((p) => {
          if (p === '打开 Node 下载页') {
            vscode.env.openExternal(vscode.Uri.parse('https://nodejs.org/en/download'));
          }
        });
        return;
      }
      if (cfg.get('autoStartDaemon') !== false) {
        const r = await daemonCtl('start');
        refreshStatus();
        if (r.listening || r.ok) {
          appReady = true;
          appReadyUrl = '';
          refreshStatus();
        } else if (statusBar) {
          statusBar.text = '$(warning) Tether · 未启动';
          statusBar.tooltip = 'Daemon 未启动 · 点击打开向导';
          statusBar.command = 'tetherWechat.setupWizard';
        }
        if (!r.already) {
          vscode.window.setStatusBarMessage('Tether Daemon 已自动启动', 4000);
        }
      }
      // 默认开隧道：App 出门也能连；关掉设置则仅局域网
      if (cfg.get('autoStartTunnel') !== false) {
        await daemonCtl('enroll-public').catch(() => null);
        const ts = await daemonCtl('tunnel-status').catch(() => ({ running: false }));
        if (!ts.running) {
          vscode.window.setStatusBarMessage('Tether：正在开启外网隧道（App 可用）…', 8000);
          if (statusBar) {
            statusBar.text = '$(sync~spin) Tether · 开隧道';
          }
          const tr = await daemonCtl('tunnel-start');
          if (!tr.ok) throw new Error(tr.error || 'tunnel-start failed');
        }
        const pair = await daemonCtl('pair-url').catch(() => ({}));
        appReady = true;
        appReadyUrl = pair.url || '';
        refreshStatus();
        vscode.window.setStatusBarMessage('Tether App 就绪：点左下角显示配对二维码', 6000);
      }
      // 默认不自动弹；需要时点左下角「Tether · App就绪」
      if (cfg.get('autoShowPairPanel') === true) {
        await showPairLink({ auto: true });
      }
      if (cfg.get('autoStartWatch')) {
        startWatch();
      }
    } catch (e) {
      console.warn('[tether] autoStart', e.message || e);
      if (statusBar) {
        statusBar.text = '$(warning) Tether · 启动失败';
        statusBar.command = 'tetherWechat.setupWizard';
      }
      vscode.window.showErrorMessage(
        `Tether 自动启动失败：${e.message || e}`,
        '启动 Daemon',
        '开启隧道',
        '安装向导',
      ).then((p) => {
        if (p === '启动 Daemon') vscode.commands.executeCommand('tetherWechat.startDaemon');
        if (p === '开启隧道') vscode.commands.executeCommand('tetherWechat.startTunnel');
        if (p === '安装向导') vscode.commands.executeCommand('tetherWechat.setupWizard');
      });
    }
  })();

  // 首次提示
  const marker = path.join(os.homedir(), '.tether', 'wizard-seen');
  if (!fs.existsSync(marker)) {
    vscode.window.showInformationMessage(
      'Tether：建议先跑「安装向导」启动 Daemon 并配置通道',
      '安装向导',
      '稍后',
    ).then((pick) => {
      fs.mkdirSync(path.dirname(marker), { recursive: true });
      fs.writeFileSync(marker, new Date().toISOString(), 'utf8');
      if (pick === '安装向导') vscode.commands.executeCommand('tetherWechat.setupWizard');
    });
  }
}

function deactivate() {
  stopInjectHttpServer();
  if (watchTimer) clearInterval(watchTimer);
  watchTimer = null;
}

module.exports = { activate, deactivate };
