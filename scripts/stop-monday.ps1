<# Stops Monday (the bridge and the face) started by the Monday app or npm start. #>
$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$stopped = 0
Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
  Where-Object { $_.CommandLine -match 'scripts[\/]start\.mjs' } |
  ForEach-Object { taskkill /PID $_.ProcessId /T /F | Out-Null; $stopped++ }
if ($stopped) { Write-Host 'Monday stopped.' } else { Write-Host 'Monday was not running.' }
