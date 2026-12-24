$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public class TetherSafeReload {
  public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lp);
  [DllImport("user32.dll")] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int count);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
  [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);
  public static void ForceForeground(IntPtr hWnd) {
    IntPtr fg = GetForegroundWindow();
    uint pid;
    uint fgThread = GetWindowThreadProcessId(fg, out pid);
    uint curThread = GetCurrentThreadId();
    if (fgThread != curThread) AttachThreadInput(curThread, fgThread, true);
    keybd_event(0x12, 0, 0, UIntPtr.Zero);
    keybd_event(0x12, 0, 2, UIntPtr.Zero);
    ShowWindow(hWnd, 9);
    SetForegroundWindow(hWnd);
    if (fgThread != curThread) AttachThreadInput(curThread, fgThread, false);
  }
}
"@
$script:hit = [IntPtr]::Zero
$script:safePid = 0
$cb = [TetherSafeReload+EnumProc]{
  param($h, $l)
  if (-not [TetherSafeReload]::IsWindowVisible($h)) { return $true }
  $sb = New-Object System.Text.StringBuilder 512
  [void][TetherSafeReload]::GetWindowText($h, $sb, $sb.Capacity)
  $title = $sb.ToString()
  if ($title -like '*tether-safe-retest*') {
    $script:hit = $h
    $pidOut = 0
    [void][TetherSafeReload]::GetWindowThreadProcessId($h, [ref]$pidOut)
    $script:safePid = $pidOut
    return $false
  }
  return $true
}
[void][TetherSafeReload]::EnumWindows($cb, [IntPtr]::Zero)
if ($script:hit -eq [IntPtr]::Zero) {
  Write-Output '{"ok":false,"reason":"safe-window-not-found"}'
  exit 2
}
[TetherSafeReload]::ForceForeground($script:hit)
Start-Sleep -Milliseconds 700
$fg = [TetherSafeReload]::GetForegroundWindow()
if ($fg -ne $script:hit) {
  Write-Output '{"ok":false,"reason":"safe-window-not-foreground"}'
  exit 3
}
Add-Type -AssemblyName System.Windows.Forms
[System.Windows.Forms.SendKeys]::SendWait('^+p')
Start-Sleep -Milliseconds 800
[System.Windows.Forms.SendKeys]::SendWait('Developer: Reload Window')
Start-Sleep -Milliseconds 500
[System.Windows.Forms.SendKeys]::SendWait('{ENTER}')
Write-Output ('{"ok":true,"pid":' + $script:safePid + '}')
