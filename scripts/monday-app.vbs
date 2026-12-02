' Opens MONDAY as an app: starts the bridge and the face hidden if they are
' not already running, waits for them, then opens Monday in its own window
' (Chrome or Edge app mode, no tabs or address bar). Clicking it again while
' Monday runs just opens the window.
'
' "monday-app.vbs --startup" is what runs at login (see install-app.ps1).
' Output goes to data\logs\monday.log. To stop Monday, run
' scripts\stop-monday.ps1 (or end the "node" processes).
Option Explicit
Dim sh, fso, root, url, log, i, browser, startup
Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
root = fso.GetParentFolderName(fso.GetParentFolderName(WScript.ScriptFullName))
url = "http://localhost:5173/"
startup = (WScript.Arguments.Count > 0)

Function Up(address)
  Dim http
  Up = False
  On Error Resume Next
  Set http = CreateObject("MSXML2.ServerXMLHTTP.6.0")
  http.setTimeouts 1000, 1000, 1000, 1000
  http.open "GET", address, False
  http.send
  If Err.Number = 0 Then Up = (http.status = 200)
  On Error GoTo 0
End Function

If Not (Up(url) And Up("http://127.0.0.1:8787/health")) Then
  If Not fso.FolderExists(root & "\data") Then fso.CreateFolder root & "\data"
  If Not fso.FolderExists(root & "\data\logs") Then fso.CreateFolder root & "\data\logs"
  log = root & "\data\logs\monday.log"
  sh.CurrentDirectory = root
  sh.Run "cmd /c node scripts\start.mjs > """ & log & """ 2>&1", 0, False
  For i = 1 To 90
    WScript.Sleep 1000
    If Up(url) And Up("http://127.0.0.1:8787/health") Then Exit For
  Next
  If i > 90 Then
    MsgBox "Monday did not start within 90 seconds." & vbCrLf & "See " & log, vbExclamation, "Monday"
    WScript.Quit 1
  End If
End If

browser = sh.ExpandEnvironmentStrings("%LOCALAPPDATA%") & "\Google\Chrome\Application\chrome.exe"
If Not fso.FileExists(browser) Then browser = sh.ExpandEnvironmentStrings("%ProgramFiles%") & "\Google\Chrome\Application\chrome.exe"
If Not fso.FileExists(browser) Then browser = sh.ExpandEnvironmentStrings("%ProgramFiles(x86)%") & "\Microsoft\Edge\Application\msedge.exe"
If fso.FileExists(browser) Then
  sh.Run """" & browser & """ --app=" & url, 1, False
Else
  sh.Run url, 1, False
End If
