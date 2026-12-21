const vscode = require('vscode');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');

const execFileAsync = promisify(execFile);

const PROBE_TEXT = 'TETHER_PROBE_TEXT';
const STEP_DELAY_MS = 800;
const FOCUS_DELAY_MS = 500;
const STARTUP_DELAY_MS = 3000;
const F_SCREENSHOT_DELAY_MS = 900;
/** AppActivate 后等待前台/DWM 就绪再截屏 */
const POST_ACTIVATE_SCREENSHOT_MS = 700;

/** 含 send/submit/accept 等 — 绝不在实测中调用 */
const FORBIDDEN_CMD_PATTERN =
  /send|submit|accept|desktopbridge\.sendmessage|pendingfromnotification/i;

const COMMAND_WATCHLIST = [
  'addToChat',
  'aichat.newchataction',
  'aichat.newfollowupaction',
  'new-chat',
  'new-agent',
  'cursorai.action.createNewAgentWithImagePrompt',
  'composer.openPromptQuality',
];

function isChatRelatedCommandId(id) {
  const s = String(id).toLowerCase();
  return (
    s.includes('chat') ||
    s.includes('composer') ||
    s.includes('agent') ||
    s.includes('prompt')
  );
}

function describeApiNamespace(value) {
  if (value == null || (typeof value !== 'object' && typeof value !== 'function')) {
    return { present: false, keys: [], methods: [] };
  }
  const keys = Object.keys(value).sort();
  const proto = Object.getPrototypeOf(value);
  const methods = [];
  if (proto && proto !== Object.prototype) {
    for (const name of Object.getOwnPropertyNames(proto)) {
      if (name === 'constructor') continue;
      try {
        if (typeof proto[name] === 'function') methods.push(name);
      } catch {
        /* 宿主属性不可读 */
      }
    }
  }
  methods.sort();
  return { present: true, keys, methods };
}

function tetherProbeDir() {
  return path.join(os.homedir(), '.tether');
}

function outputPathLive() {
  return path.join(tetherProbeDir(), 'cmd-probe2.json');
}

function outputPathProbe3() {
  return path.join(tetherProbeDir(), 'cmd-probe3.json');
}

function outputPathProbe4() {
  return path.join(tetherProbeDir(), 'cmd-probe4.json');
}

function writeProbeJson(payload) {
  const dir = tetherProbeDir();
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(outputPathLive(), `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
}

function writeProbe3Json(payload) {
  const dir = tetherProbeDir();
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(outputPathProbe3(), `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
}

function writeProbe4Json(payload) {
  const dir = tetherProbeDir();
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(outputPathProbe4(), `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
}

function cmdSlug(id) {
  return String(id).replace(/\./g, '-');
}

function probeShotPath(slug, tryIndex) {
  if (slug === 'before') {
    return path.join(tetherProbeDir(), 'probe-shot-before.png');
  }
  const n = tryIndex == null ? 1 : tryIndex;
  return path.join(tetherProbeDir(), `probe-shot-${slug}-${n}.png`);
}

/** 尽量把 Cursor 窗口带到前台（失败可忽略）；settleMs>0 时在 PowerShell 内等待再返回 */
/** PowerShell SendKeys（仅限探针白名单序列；绝不发 Enter） */
async function sendKeysViaPowerShell(keys) {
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

/** 前台窗口：标题 + 进程名（user32；单行 JSON 输出便于 Node 解析） */
async function queryForegroundWindow() {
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
    '}',
    '"@',
    '$title = [TetherWinFocus]::ForegroundTitle()',
    '$process = $null',
    '$fpid = [TetherWinFocus]::ForegroundPid()',
    'if ($fpid -gt 0) {',
    '  $gp = Get-Process -Id $fpid -ErrorAction SilentlyContinue',
    '  if ($gp) { $process = $gp.ProcessName }',
    '}',
    '@{ title = $title; process = $process } | ConvertTo-Json -Compress',
  ].join('\n');
  try {
    const { stdout, stderr } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', ps],
      { windowsHide: true, encoding: 'utf8', maxBuffer: 1024 * 1024 },
    );
    const raw = String(stdout || '')
      .replace(/^\uFEFF/, '')
      .trim();
    if (!raw) {
      const detail = String(stderr || '').trim();
      return {
        title: null,
        process: null,
        error: detail || 'empty foreground query stdout',
      };
    }
    try {
      const parsed = JSON.parse(raw);
      return {
        title: parsed.title != null ? String(parsed.title) : '',
        process: parsed.process != null ? String(parsed.process) : null,
      };
    } catch {
      return { title: raw, process: null };
    }
  } catch (err) {
    const detail =
      (err && err.stderr && String(err.stderr).trim()) ||
      err?.message ||
      String(err);
    return { title: null, process: null, error: detail };
  }
}

function isCursorForegroundTitle(title) {
  if (title == null || typeof title !== 'string') return false;
  return title.toLowerCase().includes('cursor');
}

function isCursorForeground(fg) {
  if (fg == null) return false;
  if (typeof fg === 'string') return isCursorForegroundTitle(fg);
  if (isCursorForegroundTitle(fg.title)) return true;
  const proc = String(fg.process || '').toLowerCase();
  return proc === 'cursor';
}

async function ensureCursorForeground() {
  let fg = await queryForegroundWindow();
  if (fg.error) {
    return { ok: false, title: fg.title, process: fg.process, error: fg.error };
  }
  if (!isCursorForeground(fg)) {
    await activateCursorWindow(900);
    fg = await queryForegroundWindow();
    if (fg.error) {
      return { ok: false, title: fg.title, process: fg.process, error: fg.error };
    }
  }
  return {
    ok: isCursorForeground(fg),
    title: typeof fg.title === 'string' ? fg.title : null,
    process: fg.process ?? null,
  };
}

async function activateCursorWindow(settleMs = 0) {
  const parts = [
    '$wshell = New-Object -ComObject wscript.shell',
    "[void]$wshell.AppActivate('Cursor')",
  ];
  const wait = Math.max(0, Number(settleMs) || 0);
  if (wait > 0) {
    parts.push(`Start-Sleep -Milliseconds ${wait}`);
    parts.push("[void]$wshell.AppActivate('Cursor')");
    parts.push(`Start-Sleep -Milliseconds ${Math.min(wait, 400)}`);
  }
  const ps = parts.join('; ');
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

/** 主显示器全屏截屏（Windows PowerShell + GDI） */
async function capturePrimaryScreenPng(targetPath) {
  const escaped = targetPath.replace(/'/g, "''");
  const ps = [
    'Add-Type -AssemblyName System.Windows.Forms,System.Drawing',
    '$b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds',
    '$bmp = New-Object System.Drawing.Bitmap $b.Width, $b.Height',
    '$g = [System.Drawing.Graphics]::FromImage($bmp)',
    '$g.CopyFromScreen($b.Location, [System.Drawing.Point]::Empty, $b.Size)',
    '$g.Dispose()',
    `$bmp.Save('${escaped}', [System.Drawing.Imaging.ImageFormat]::Png)`,
    '$bmp.Dispose()',
  ].join('; ');
  try {
    await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', ps],
      { windowsHide: true },
    );
    return { ok: true, screenshotPath: targetPath };
  } catch (err) {
    return { ok: false, screenshotPath: targetPath, error: err?.message || String(err) };
  }
}

async function screenshotAfterDelay(slug, tryIndex) {
  await sleep(F_SCREENSHOT_DELAY_MS);
  await activateCursorWindow(POST_ACTIVATE_SCREENSHOT_MS);
  const target = probeShotPath(slug, tryIndex);
  const shot = await capturePrimaryScreenPng(target);
  return shot.ok ? shot.screenshotPath : null;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isForbiddenCommandId(id) {
  return FORBIDDEN_CMD_PATTERN.test(String(id));
}

function describeActiveTab() {
  try {
    const group = vscode.window.tabGroups?.activeTabGroup;
    const tab = group?.activeTab;
    if (!tab) return null;
    const label =
      tab.label ??
      tab.input?.uri?.toString?.() ??
      tab.input?.viewType ??
      String(tab);
    return { label, tabCount: countTabs() };
  } catch (err) {
    return { error: err.message || String(err) };
  }
}

function countTabs() {
  try {
    let n = 0;
    for (const g of vscode.window.tabGroups.all) {
      n += g.tabs.length;
    }
    return n;
  } catch {
    return -1;
  }
}

function describeEditorFocus() {
  const ed = vscode.window.activeTextEditor;
  return {
    hasEditor: Boolean(ed),
    uri: ed?.document?.uri?.toString() ?? null,
    tab: describeActiveTab(),
  };
}

async function safeExecute(cmd, arg) {
  if (isForbiddenCommandId(cmd)) {
    return { skipped: true, reason: 'forbidden pattern' };
  }
  try {
    if (arg === undefined) {
      await vscode.commands.executeCommand(cmd);
    } else {
      await vscode.commands.executeCommand(cmd, arg);
    }
    return { ok: true, error: null };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}

/** 实验 A：命令对象键名 + API 表面 + 全量聊天相关命令列表 */
async function runExperimentA(result) {
  const allCommands = await vscode.commands.getCommands(true);
  const commandSet = new Set(allCommands);

  const a = {
    commandsModuleKeys: Object.keys(vscode.commands).sort(),
    chatCommands: allCommands.filter(isChatRelatedCommandId).sort(),
    commandWatchlist: {},
    apiSurface: {},
    cursorExports: Object.keys(vscode)
      .filter((k) => {
        const lower = k.toLowerCase();
        return (
          lower.includes('cursor') ||
          lower.includes('composer') ||
          lower.includes('agent')
        );
      })
      .sort(),
  };

  for (const id of COMMAND_WATCHLIST) {
    a.commandWatchlist[id] = commandSet.has(id);
  }

  a.apiSurface = {
    chat: describeApiNamespace(vscode.chat),
    lm: describeApiNamespace(vscode.lm),
    tabGroups: describeApiNamespace(vscode.window && vscode.window.tabGroups),
  };
  a.apiSurface.hasChat = a.apiSurface.chat.present;
  a.apiSurface.chatKeys = a.apiSurface.chat.keys;
  a.apiSurface.hasLm = a.apiSurface.lm.present;
  a.apiSurface.lmKeys = a.apiSurface.lm.keys;

  result.experiments.A_metadata = a;
  result._allCommands = allCommands;
  return allCommands;
}

/** 实验 B：聚焦 Composer */
async function runExperimentB(result) {
  const before = describeEditorFocus();
  const exec = await safeExecute('composer.focusComposer');
  await sleep(FOCUS_DELAY_MS);
  const after = describeEditorFocus();
  result.experiments.B_focus = {
    editorBefore: before,
    ...exec,
    editorAfter: after,
    tabBefore: before.tab,
    tabAfter: after.tab,
  };
}

/** 实验 C：打开新 chat（仅计数 tab，不发送） */
async function runExperimentC(result) {
  const cmds = [
    'aichat.newchataction',
    'composer.createNew',
    'composer.newAgentChat',
  ];
  const rows = [];
  for (const cmd of cmds) {
    const tabCountBefore = countTabs();
    const row = { cmd, tabCountBefore, ...(await safeExecute(cmd)) };
    await sleep(STEP_DELAY_MS);
    row.tabCountAfter = countTabs();
    rows.push(row);
  }
  result.experiments.C_newChat = rows;
}

/** 实验 D：尝试把文本放进输入框（首个不抛错即停） */
async function runExperimentD(result, allCommands) {
  const candidates = [
    { cmd: 'composer.addsymbolstocomposer', argShape: 'object', arg: { text: PROBE_TEXT } },
    { cmd: 'composer.addsymbolstocomposer', argShape: 'string', arg: PROBE_TEXT },
    { cmd: 'claude-vscode.addToChat', argShape: 'string', arg: PROBE_TEXT },
    { cmd: 'editor.action.addSymbolToChat', argShape: 'string', arg: PROBE_TEXT },
    { cmd: 'composer.addfilestocomposer', argShape: 'object', arg: { text: PROBE_TEXT } },
    { cmd: 'composer.addfilestocomposer', argShape: 'string', arg: PROBE_TEXT },
  ];

  const rows = [];
  let stoppedEarly = false;

  for (const { cmd, argShape, arg } of candidates) {
    if (!allCommands.includes(cmd)) {
      rows.push({
        cmd,
        arg: argShape,
        ok: false,
        skipped: true,
        reason: 'command not registered',
      });
      continue;
    }
    if (isForbiddenCommandId(cmd)) {
      rows.push({ cmd, arg: argShape, skipped: true, reason: 'forbidden' });
      continue;
    }

    const tabCountBefore = countTabs();
    const exec = await safeExecute(cmd, arg);
    await sleep(STEP_DELAY_MS);
    const row = {
      cmd,
      arg: argShape,
      tabCountBefore,
      tabCountAfter: countTabs(),
      ...exec,
    };
    rows.push(row);

    if (exec.ok) {
      stoppedEarly = true;
      break;
    }
  }

  result.experiments.D_insertText = rows;
  result.experiments.D_insertText_stoppedEarly = stoppedEarly;
}

/** 实验 E：能否读取 chat 输入框内容 */
async function runExperimentE(result) {
  const e = {
    cannotReadInput: true,
    attempts: [],
  };

  const chat = vscode.chat;
  if (chat && typeof chat === 'object') {
    for (const key of Object.keys(chat)) {
      const v = chat[key];
      if (typeof v !== 'function') continue;
      const name = key.toLowerCase();
      if (
        !name.includes('get') &&
        !name.includes('read') &&
        !name.includes('input') &&
        !name.includes('state')
      ) {
        continue;
      }
      e.attempts.push({
        api: `vscode.chat.${key}`,
        note: 'callable present; not invoked (unknown side effects)',
      });
    }
  }

  try {
    const tab = vscode.window.tabGroups?.activeTabGroup?.activeTab;
    const input = tab?.input;
    if (input && typeof input === 'object') {
      e.activeTabInputKeys = Object.keys(input).sort();
      const maybeText =
        input.value ?? input.text ?? input.prompt ?? input.query;
      if (typeof maybeText === 'string') {
        e.cannotReadInput = false;
        e.readMethod = 'activeTab.input';
        e.inputSnippet = maybeText.slice(0, 200);
        e.containsProbeText = maybeText.includes(PROBE_TEXT);
      }
    }
  } catch (err) {
    e.attempts.push({ source: 'activeTab.input', error: err.message || String(err) });
  }

  result.experiments.E_readInput = e;
  return e;
}

function buildProbe3Conclusion(attempts) {
  const ran = attempts.filter((a) => a.step !== 'before' && a.ok === true);
  const paste = attempts.find((a) => a.step === 'focus+paste');
  const addsymbols = attempts.filter((a) => String(a.step).startsWith('addsymbols') && a.ok);
  let likelyWorking = null;
  if (paste?.ok) {
    likelyWorking = 'focus+paste（剪贴板粘贴）';
  } else if (addsymbols.length) {
    likelyWorking = addsymbols[addsymbols.length - 1].step;
  } else if (ran.length) {
    likelyWorking = ran[ran.length - 1].step;
  }
  return {
    likelyWorking,
    notes:
      '请对照 ~/.tether/probe-shot-*.png 目视 Composer 输入框是否出现 TETHER_PROBE_TEXT。「命令 ok」仅表示未抛错。',
  };
}

/** 实验 F：每步插入尝试后截屏取证 → cmd-probe3.json */
async function runExperimentF(allCommands) {
  const commandSet = new Set(allCommands);
  const attempts = [];
  let tryCounter = 0;

  const recordAttempt = async (row, slug, tryIndex) => {
    const screenshotPath = await screenshotAfterDelay(slug, tryIndex);
    attempts.push({
      ...row,
      screenshot: screenshotPath,
      screenshotPath,
    });
  };

  fs.mkdirSync(tetherProbeDir(), { recursive: true });
  await activateCursorWindow(POST_ACTIVATE_SCREENSHOT_MS);
  {
    const shot = await capturePrimaryScreenPng(probeShotPath('before'));
    attempts.push({
      step: 'before',
      note: '基线',
      ok: shot.ok,
      error: shot.error ?? null,
      screenshot: shot.ok ? shot.screenshotPath : null,
      screenshotPath: shot.ok ? shot.screenshotPath : null,
    });
  }

  const runInsert = async (step, cmd, arg, argLabel) => {
    if (!commandSet.has(cmd)) {
      tryCounter += 1;
      await recordAttempt(
        {
          step,
          cmd,
          arg: argLabel,
          ok: false,
          skipped: true,
          error: 'command not registered',
        },
        cmdSlug(cmd),
        tryCounter,
      );
      return;
    }
    const exec = await safeExecute(cmd, arg);
    tryCounter += 1;
    await recordAttempt(
      {
        step,
        cmd,
        arg: argLabel,
        ok: exec.ok === true && !exec.skipped,
        error: exec.error ?? null,
        skipped: exec.skipped ?? false,
      },
      cmdSlug(cmd),
      tryCounter,
    );
  };

  await runInsert(
    'addsymbols-object',
    'composer.addsymbolstocomposer',
    { text: PROBE_TEXT },
    'object{text}',
  );
  await runInsert(
    'addsymbols-symbols-array',
    'composer.addsymbolstocomposer',
    { symbols: [{ name: PROBE_TEXT, kind: 'text' }] },
    'object{symbols}',
  );
  await runInsert(
    'addsymbols-string',
    'composer.addsymbolstocomposer',
    PROBE_TEXT,
    'string',
  );

  {
    const focus = await safeExecute('composer.focusComposer');
    await sleep(FOCUS_DELAY_MS);
    const exec = await safeExecute('composer.addsymbolstocomposer', { text: PROBE_TEXT });
    tryCounter += 1;
    await recordAttempt(
      {
        step: 'focus-then-addsymbols-object',
        cmd: 'composer.focusComposer → composer.addsymbolstocomposer',
        arg: 'object{text}',
        focusOk: focus.ok,
        ok: exec.ok === true,
        error: exec.error ?? null,
      },
      'composer-addsymbolstocomposer',
      tryCounter,
    );
  }

  {
    const focus = await safeExecute('composer.focusComposer');
    await sleep(FOCUS_DELAY_MS);
    let pasteOk = false;
    let pasteError = null;
    try {
      await vscode.env.clipboard.writeText(PROBE_TEXT);
      const paste = await safeExecute('editor.action.clipboardPasteAction');
      pasteOk = paste.ok === true;
      pasteError = paste.error ?? null;
    } catch (err) {
      pasteError = err?.message || String(err);
    }
    tryCounter += 1;
    await recordAttempt(
      {
        step: 'focus+paste',
        cmd: 'composer.focusComposer → clipboard.writeText → editor.action.clipboardPasteAction',
        arg: PROBE_TEXT,
        focusOk: focus.ok,
        ok: pasteOk,
        error: pasteError,
      },
      'focus-paste',
      tryCounter,
    );
  }

  const payload = {
    generatedAt: new Date().toISOString(),
    vscodeVersion: vscode.version,
    appName: vscode.env.appName,
    probeText: PROBE_TEXT,
    safetyNotes: '未调用 send/submit/accept/desktopBridge.sendMessage 类命令',
    attempts,
    conclusion: buildProbe3Conclusion(attempts),
  };
  writeProbe3Json(payload);
  return payload;
}

function buildProbe4Conclusion(attempts) {
  const type = attempts.find((a) => a.step === 'sendkeys-type' && a.ok === true && !a.skipped);
  const paste = attempts.find((a) => a.step === 'sendkeys-paste' && a.ok === true && !a.skipped);
  let likelyWorking = null;
  if (paste && !paste.skipped) {
    likelyWorking = 'sendkeys-paste（SendKeys Ctrl+V）';
  } else if (type && !type.skipped) {
    likelyWorking = 'sendkeys-type（SendKeys 直接打字）';
  }
  return {
    likelyWorking,
    notes:
      '请对照 ~/.tether/probe-shot-sendkeys-*.png 目视 Composer 输入框是否出现 TETHER_PROBE_TEXT。未发 Enter，不会提交消息。',
  };
}

/** 实验 G/H：PowerShell SendKeys 模拟键盘 → cmd-probe4.json */
async function runExperimentGH() {
  const attempts = [];
  const foreground = { atStart: null, atG: null, atH: null };

  const shotPathType = path.join(tetherProbeDir(), 'probe-shot-sendkeys-type.png');
  const shotPathPaste = path.join(tetherProbeDir(), 'probe-shot-sendkeys-paste.png');

  fs.mkdirSync(tetherProbeDir(), { recursive: true });

  await activateCursorWindow(POST_ACTIVATE_SCREENSHOT_MS);
  const startFg = await ensureCursorForeground();
  foreground.atStart = startFg.title;

  if (startFg.ok) {
    await safeExecute('composer.focusComposer');
    await sleep(FOCUS_DELAY_MS);
    const clearA = await sendKeysViaPowerShell('^a');
    await sleep(150);
    const clearB = await sendKeysViaPowerShell('{BACKSPACE}');
    attempts.push({
      step: 'clean',
      ok: clearA.ok && clearB.ok,
      error: clearA.error || clearB.error || null,
    });
  } else {
    attempts.push({
      step: 'clean',
      ok: false,
      skipped: true,
      reason: 'foreground is not cursor',
    });
  }

  // G：SendKeys 直接打字
  {
    await activateCursorWindow(700);
    let fg = await ensureCursorForeground();
    let title = fg.title;
    foreground.atG = title;

    if (!fg.ok) {
      attempts.push({
        step: 'sendkeys-type',
        foregroundTitle: title,
        ok: false,
        skipped: true,
        reason: 'foreground is not cursor',
        screenshot: null,
        screenshotPath: null,
      });
    } else {
      const focus = await safeExecute('composer.focusComposer');
      await sleep(600);
      const keys = await sendKeysViaPowerShell(PROBE_TEXT);
      await sleep(900);
      await activateCursorWindow(POST_ACTIVATE_SCREENSHOT_MS);
      const shot = await capturePrimaryScreenPng(shotPathType);
      attempts.push({
        step: 'sendkeys-type',
        foregroundTitle: title,
        focusOk: focus.ok,
        ok: keys.ok && shot.ok,
        error: keys.error || shot.error || null,
        screenshot: shot.ok ? shot.screenshotPath : null,
        screenshotPath: shot.ok ? shot.screenshotPath : null,
      });
    }
  }

  await sleep(STEP_DELAY_MS);

  // H：SendKeys 粘贴（^v）
  {
    await activateCursorWindow(700);
    const fg = await ensureCursorForeground();
    foreground.atH = fg.title;
    const title = fg.title;

    if (!fg.ok) {
      attempts.push({
        step: 'sendkeys-paste',
        foregroundTitle: title,
        ok: false,
        skipped: true,
        reason: 'foreground is not cursor',
        screenshot: null,
        screenshotPath: null,
      });
    } else {
      const focus = await safeExecute('composer.focusComposer');
      await sleep(500);
      let clipOk = true;
      let clipError = null;
      try {
        await vscode.env.clipboard.writeText(PROBE_TEXT);
      } catch (err) {
        clipOk = false;
        clipError = err?.message || String(err);
      }
      const keys = clipOk ? await sendKeysViaPowerShell('^v') : { ok: false, error: clipError };
      await sleep(900);
      await activateCursorWindow(POST_ACTIVATE_SCREENSHOT_MS);
      const shot = await capturePrimaryScreenPng(shotPathPaste);
      attempts.push({
        step: 'sendkeys-paste',
        foregroundTitle: title,
        focusOk: focus.ok,
        ok: keys.ok && shot.ok,
        error: keys.error || shot.error || null,
        screenshot: shot.ok ? shot.screenshotPath : null,
        screenshotPath: shot.ok ? shot.screenshotPath : null,
      });
    }
  }

  const payload = {
    generatedAt: new Date().toISOString(),
    vscodeVersion: vscode.version,
    appName: vscode.env.appName,
    probeText: PROBE_TEXT,
    safetyNotes:
      '未调用 send/submit/accept/desktopBridge.sendMessage；SendKeys 仅 ^a/{BACKSPACE}/探针文本/^v，未发 Enter',
    foreground,
    attempts,
    conclusion: buildProbe4Conclusion(attempts),
  };
  writeProbe4Json(payload);
  return payload;
}

function buildConclusion(experiments) {
  const dRows = experiments.D_insertText || [];
  const winner = dRows.find((r) => r.ok && !r.skipped);

  const e = experiments.E_readInput || {};
  return {
    bestInsertCommand: winner?.cmd ?? null,
    bestInsertArgShape: winner?.arg ?? null,
    canReadInput: e.cannotReadInput === false,
    probeTextVisibleInRead: e.containsProbeText ?? null,
    notes: winner
      ? `首个未抛错的插入命令: ${winner.cmd} (${winner.arg})。请在 Composer 输入框目视确认是否出现 ${PROBE_TEXT}。`
      : `无插入命令在无参/试探参数下成功执行；请在 UI 中目视是否仍有 ${PROBE_TEXT}。`,
  };
}

/**
 * @param {vscode.ExtensionContext} context
 */
function activate(context) {
  const run = async () => {
    await sleep(STARTUP_DELAY_MS);

    const result = {
      generatedAt: new Date().toISOString(),
      vscodeVersion: vscode.version,
      appName: vscode.env.appName,
      appHost: vscode.env.appHost,
      probeText: PROBE_TEXT,
      safetyNotes: '未调用 send/submit/accept/desktopBridge.sendMessage 类命令',
      experiments: {},
    };

    const allCommands = await runExperimentA(result);
    await sleep(STEP_DELAY_MS);

    await runExperimentB(result);
    await sleep(STEP_DELAY_MS);

    await runExperimentC(result);
    await sleep(STEP_DELAY_MS);

    await runExperimentD(result, allCommands);
    await sleep(STEP_DELAY_MS);

    const e = await runExperimentE(result);

    const probe3 = await runExperimentF(allCommands);
    result.experiments.F_screenshotEvidence = {
      outputFile: outputPathProbe3(),
      attemptCount: probe3.attempts.length,
      conclusion: probe3.conclusion,
    };

    await sleep(STEP_DELAY_MS);
    const probe4 = await runExperimentGH();
    result.experiments.G_sendKeysType = probe4.attempts.find((a) => a.step === 'sendkeys-type') ?? null;
    result.experiments.H_sendKeysPaste = probe4.attempts.find((a) => a.step === 'sendkeys-paste') ?? null;
    result.experiments.GH_sendKeysEvidence = {
      outputFile: outputPathProbe4(),
      foreground: probe4.foreground,
      conclusion: probe4.conclusion,
    };

    delete result._allCommands;

    result.conclusion = buildConclusion(result.experiments);
    result.conclusion.cannotReadInput = e.cannotReadInput;
    result.conclusion.screenshotProbe = probe3.conclusion;
    result.conclusion.sendKeysProbe = probe4.conclusion;

    writeProbeJson(result);
    await vscode.window.showInformationMessage(
      'Tether 实测探针完成：cmd-probe2/3/4.json（含 probe-shot-*.png、SendKeys G/H）',
    );
  };

  run().catch((err) => {
    const payload = {
      generatedAt: new Date().toISOString(),
      vscodeVersion: vscode.version,
      error: err && (err.stack || String(err)),
    };
    try {
      writeProbeJson(payload);
    } catch (writeErr) {
      console.error('[tether-probe] 无法写入探针结果:', writeErr);
    }
    console.error('[tether-probe]', err);
    void vscode.window.showErrorMessage(`Tether 实测探针失败：${err.message || err}`);
  });

  context.subscriptions.push({ dispose() {} });
}

function deactivate() {}

module.exports = { activate, deactivate };