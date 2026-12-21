' Tether: start a process with a fully hidden window (no taskbar console).
' Usage:
'   wscript //nologo spawn-hidden.vbs <workdir> <executable> [args...]
' WindowStyle 0 = hidden; False = do not wait.
Option Explicit
Dim sh, cmd, i, workdir, exe
If WScript.Arguments.Count < 2 Then
  WScript.Quit 2
End If

workdir = WScript.Arguments(0)
exe = WScript.Arguments(1)
cmd = """" & exe & """"
For i = 2 To WScript.Arguments.Count - 1
  cmd = cmd & " """ & Replace(WScript.Arguments(i), """", """""") & """"
Next

Set sh = CreateObject("WScript.Shell")
sh.CurrentDirectory = workdir
sh.Run cmd, 0, False
