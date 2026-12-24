import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export async function clickCursorApproval({ command, decision }) {
  if (process.platform !== 'win32') {
    return { ok: false, reason: '仅 Windows 能点 Cursor 的确认按钮' };
  }
  const allow = decision === 'allow' || decision === 'always';
  const labels = allow ? ['Run', '运行', 'Allow', '允许', 'Accept'] : ['Skip', '跳过', 'Deny', '拒绝', 'Reject'];
  const needle = String(command || '').replace(/\s+/g, ' ').trim().slice(0, 48);
  const ps = `
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$labels = @(${labels.map((s) => `'${s}'`).join(',')})
$needle = @'
${needle.replace(/'/g, "''")}
'@
$root = [System.Windows.Automation.AutomationElement]::RootElement
$winCond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Window)
$windows = $root.FindAll([System.Windows.Automation.TreeScope]::Children, $winCond)
$target = $null
foreach ($w in $windows) {
  $name = [string]$w.Current.Name
  if ($name -match 'Cursor|Grok Build|tether') { $target = $w; break }
}
if (-not $target) { Write-Output 'NO_WINDOW'; exit 2 }
$btnCond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Button)
$buttons = $target.FindAll([System.Windows.Automation.TreeScope]::Descendants, $btnCond)
$fallback = $null
foreach ($b in $buttons) {
  $name = [string]$b.Current.Name
  if ($labels -notcontains $name) { continue }
  if (-not $fallback) { $fallback = $b }
  if ($needle) {
    $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
    $p = $walker.GetParent($b)
    $text = ''
    if ($p) { $text = [string]$p.Current.Name }
    if ($text -and $text.Contains($needle.Substring(0, [Math]::Min(18, $needle.Length)))) { $fallback = $b; break }
  }
}
if (-not $fallback) { Write-Output 'NO_BUTTON'; exit 3 }
$inv = $fallback.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
$inv.Invoke()
Write-Output 'OK'
`;
  try {
    const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', ps], {
      windowsHide: true,
      timeout: 8000,
    });
    const out = String(stdout || '').trim();
    if (out.includes('OK')) return { ok: true };
    return { ok: false, reason: out || '没有点到 Cursor 确认按钮' };
  } catch (err) {
    return { ok: false, reason: err?.message || String(err) };
  }
}
