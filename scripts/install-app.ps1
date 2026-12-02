<#
  Makes Monday an app: a "Monday" icon on the Desktop and in the Start menu
  that starts Monday and opens it in its own window, and starts it at login.

  From the Monday folder:
    powershell -ExecutionPolicy Bypass -File scripts\install-app.ps1
  Add -NoStartup to skip starting at login.

  Undo: delete the three "Monday" shortcuts (Desktop, Start menu, and
  shell:startup).
#>
param([switch]$NoStartup)
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$launcher = Join-Path $root 'scripts\monday-app.vbs'
$icon = Join-Path $root 'public\monday.ico'
$shell = New-Object -ComObject WScript.Shell

function New-MondayShortcut([string]$Path, [string]$Arguments) {
  $s = $shell.CreateShortcut($Path)
  $s.TargetPath = Join-Path $env:WINDIR 'System32\wscript.exe'
  $s.Arguments = ('"{0}" {1}' -f $launcher, $Arguments).Trim()
  $s.WorkingDirectory = $root
  $s.IconLocation = "$icon,0"
  $s.Description = 'Monday, your assistant'
  $s.Save()
  Write-Host "Made $Path"
}

New-MondayShortcut (Join-Path ([Environment]::GetFolderPath('Desktop')) 'Monday.lnk') ''
New-MondayShortcut (Join-Path ([Environment]::GetFolderPath('Programs')) 'Monday.lnk') ''
$startupLink = Join-Path ([Environment]::GetFolderPath('Startup')) 'Monday.lnk'
if ($NoStartup) {
  if (Test-Path $startupLink) { Remove-Item $startupLink; Write-Host 'Removed the login shortcut.' }
} else {
  New-MondayShortcut $startupLink '--startup'
}
Write-Host 'Done. Click "Monday" on the Desktop or in Start to open it.' -ForegroundColor Green
