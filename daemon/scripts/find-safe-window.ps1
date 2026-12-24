Add-Type -TypeDefinition @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public class TetherFindSafe {
  public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lp);
  [DllImport("user32.dll")] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int count);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
}
"@
$script:count = 0
$cb = [TetherFindSafe+EnumProc]{
  param($h, $l)
  if (-not [TetherFindSafe]::IsWindowVisible($h)) { return $true }
  $sb = New-Object System.Text.StringBuilder 512
  [void][TetherFindSafe]::GetWindowText($h, $sb, $sb.Capacity)
  if ($sb.ToString() -like '*tether-safe-retest*') { $script:count++ }
  return $true
}
[void][TetherFindSafe]::EnumWindows($cb, [IntPtr]::Zero)
Write-Output ('{"safeWindows":' + $script:count + '}')
