' Runs steamfarm without a window. Started by Windows Task Scheduler.
' Exit code 75 means "updated, start me again".
Dim fso, sh, dir, rc
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
dir = fso.GetParentFolderName(WScript.ScriptFullName)
sh.CurrentDirectory = dir
If Not fso.FolderExists(dir & "\data") Then fso.CreateFolder(dir & "\data")
Do
  rc = sh.Run("cmd /c """"" & dir & "\node\node.exe"" app.js >> """ & dir & "\data\service.log"" 2>&1""", 0, True)
Loop While rc = 75
