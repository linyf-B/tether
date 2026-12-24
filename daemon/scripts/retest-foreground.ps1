Add-Type -TypeDefinition @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public class TetherFgTest {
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
  [DllImport("user32.dll")] public static extern bool SwitchToThisWindow(IntPtr hWnd, bool fAltTab);
  public static string ForegroundProcess() {
    uint pid;
    GetWindowThreadProcessId(GetForegroundWindow(), out pid);
    try { return System.Diagnostics.Process.GetProcessById((int)pid).ProcessName; } catch { return "unknown"; }
  }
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
$cb = [TetherFgTest+EnumProc]{
  param($h, $l)
  if (-not [TetherFgTest]::IsWindowVisible($h)) { return $true }
  $sb = New-Object System.Text.StringBuilder 512
  [void][TetherFgTest]::GetWindowText($h, $sb, $sb.Capacity)
  $title = $sb.ToString()
  if ($title -like '* - tether-safe-retest - *') { $script:hit = $h; return $false }
  return $true
}
[void][TetherFgTest]::EnumWindows($cb, [IntPtr]::Zero)
if ($script:hit -eq [IntPtr]::Zero) {
  'hit=none'
} else {
  $before = [TetherFgTest]::ForegroundProcess()
  [TetherFgTest]::ForceForeground($script:hit)
  Start-Sleep -Milliseconds 400
  $sb = New-Object System.Text.StringBuilder 512
  [void][TetherFgTest]::GetWindowText([TetherFgTest]::GetForegroundWindow(), $sb, 512)
  $after = if ($sb.ToString() -like '*tether-safe-retest*') { 'safe' } else { 'other' }
  "before=$before after=$after fg=$([TetherFgTest]::ForegroundProcess())"
}
