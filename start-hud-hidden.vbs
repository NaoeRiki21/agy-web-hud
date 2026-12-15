Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")

scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
serverPath = fso.BuildPath(scriptDir, "server.js")

If Not fso.FileExists(serverPath) Then
  MsgBox "server.js not found next to this script:" & vbCrLf & serverPath & vbCrLf & vbCrLf & _
         "Do not copy this .vbs file directly into Startup. Run install-autostart.bat or create a shortcut (.lnk) pointing to it.", _
         vbExclamation, "agy-web-hud"
  WScript.Quit 1
End If

nodeExe = "node"
pf = shell.ExpandEnvironmentStrings("%ProgramFiles%")
If fso.FileExists(pf & "\nodejs\node.exe") Then
  nodeExe = """" & pf & "\nodejs\node.exe"""
End If

shell.CurrentDirectory = scriptDir
cmd = nodeExe & " """ & serverPath & """"
shell.Run cmd, 0, False
