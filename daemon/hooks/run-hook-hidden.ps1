# Tether Cursor/Claude hook launcher (Windows): CreateNoWindow, no taskbar console.
# Usage: powershell -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File run-hook-hidden.ps1 <bridge.js>
param(
  [Parameter(Mandatory = $true)][string]$Bridge
)
$ErrorActionPreference = 'Stop'

$node = $null
try { $node = (Get-Command node -ErrorAction Stop).Source } catch { }
if (-not $node) { $node = 'node' }

$psi = New-Object System.Diagnostics.ProcessStartInfo
$psi.FileName = $node
$psi.Arguments = '"' + $Bridge + '"'
$psi.UseShellExecute = $false
$psi.RedirectStandardInput = $true
$psi.RedirectStandardOutput = $true
$psi.RedirectStandardError = $true
$psi.CreateNoWindow = $true
$psi.WorkingDirectory = Split-Path -Parent $Bridge

$p = New-Object System.Diagnostics.Process
$p.StartInfo = $psi
[void]$p.Start()

$stdinText = [Console]::In.ReadToEnd()
$p.StandardInput.Write($stdinText)
$p.StandardInput.Close()
$p.WaitForExit()

$stdout = $p.StandardOutput.ReadToEnd()
$stderr = $p.StandardError.ReadToEnd()
if ($stdout) { [Console]::Out.Write($stdout) }
if ($stderr) { [Console]::Error.Write($stderr) }
exit $p.ExitCode
