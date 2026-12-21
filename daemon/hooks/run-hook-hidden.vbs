' Tether hook launcher (Windows): no console flash.
' Usage: wscript //nologo run-hook-hidden.vbs <absolute-path-to-bridge.js>
' Forwards stdin/stdout/stderr and exit code to the parent (Cursor / Claude).
Option Explicit

Dim sh, exec, script, line, outAll, errAll
If WScript.Arguments.Count < 1 Then
  WScript.Quit 2
End If

script = WScript.Arguments(0)
Set sh = CreateObject("WScript.Shell")
' Exec uses no visible console window
Set exec = sh.Exec("node """ & script & """")

Do While Not WScript.StdIn.AtEndOfStream
  line = WScript.StdIn.ReadLine
  exec.StdIn.WriteLine line
Loop
exec.StdIn.Close

Do While exec.Status = 0
  WScript.Sleep 40
Loop

outAll = ""
errAll = ""
On Error Resume Next
outAll = exec.StdOut.ReadAll
errAll = exec.StdErr.ReadAll
On Error GoTo 0

If Len(outAll) > 0 Then WScript.StdOut.Write outAll
If Len(errAll) > 0 Then WScript.StdErr.Write errAll
WScript.Quit exec.ExitCode
