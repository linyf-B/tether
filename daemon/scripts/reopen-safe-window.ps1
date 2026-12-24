$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public class TetherSafeClose {
  public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lp);
  [DllImport("user32.dll")] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int count);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);
}
"@
$script:hit = [IntPtr]::Zero
$cb = [TetherSafeClose+EnumProc]{
  param($h, $l)
  if (-not [TetherSafeClose]::IsWindowVisible($h)) { return $true }
  $sb = New-Object System.Text.StringBuilder 512
  [void][TetherSafeClose]::GetWindowText($h, $sb, $sb.Capacity)
  if ($sb.ToString() -like '*tether-safe-retest*') {
    $script:hit = $h
    return $false
  }
  return $true
}
[void][TetherSafeClose]::EnumWindows($cb, [IntPtr]::Zero)
if ($script:hit -eq [IntPtr]::Zero) {
  Write-Output '{"ok":false,"reason":"safe-window-not-found"}'
  exit 2
}
[void][TetherSafeClose]::PostMessage($script:hit, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero)
Write-Output '{"ok":true,"closed":true}'
