Set shell = CreateObject("WScript.Shell")
Set files = CreateObject("Scripting.FileSystemObject")
shell.CurrentDirectory = files.GetParentFolderName(WScript.ScriptFullName)
shell.Environment("Process")("PYTHONUTF8") = "1"
shell.Run "pythonw -m lmswitch", 0, False
