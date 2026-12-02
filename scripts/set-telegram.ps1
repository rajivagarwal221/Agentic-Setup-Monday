<#
  Connects Hermes (Monday's brain) to Telegram, for you only.

  Before running it:
    1. In Telegram, message @BotFather, send /newbot, pick a name and a
       username ending in "bot". BotFather replies with the bot's token.
    2. Message @userinfobot; it replies with your numeric user ID.

  Then, from the Monday folder:
    powershell -ExecutionPolicy Bypass -File scripts\set-telegram.ps1

  It checks the token with Telegram, saves TELEGRAM_BOT_TOKEN and
  TELEGRAM_ALLOWED_USERS (only your ID) to Hermes's .env and to Monday's
  .env.local (so Monday can message you: approvals, decisions, updates, see
  bridge/telegram.mjs), restarts the Hermes
  gateway hidden, and confirms Telegram connected. Anyone else who messages the
  bot is refused (Hermes denies everyone not on the allowlist).

  Undo: delete those two lines from %LOCALAPPDATA%\hermes\.env and restart the
  gateway; revoke the token with /revoke in @BotFather if it ever leaks.
#>

$ErrorActionPreference = 'Stop'
$HermesHome = Join-Path $env:LOCALAPPDATA 'hermes'
$HermesEnv = Join-Path $HermesHome '.env'
$Launcher = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\Startup\Hermes_Gateway.vbs'

function Set-EnvLine([string]$File, [string]$Name, [string]$Value) {
  # Replaces NAME=... or appends it; writes UTF-8 without a byte-order mark.
  $lines = @()
  if (Test-Path $File) { $lines = [IO.File]::ReadAllLines($File) }
  $found = $false
  $out = foreach ($l in $lines) {
    if ($l -match "^$Name=") { $found = $true; "$Name=$Value" } else { $l }
  }
  if (-not $found) { $out = @($out) + "$Name=$Value" }
  [IO.File]::WriteAllText($File, (($out -join "`n") + "`n"), (New-Object Text.UTF8Encoding($false)))
}

# 1. The bot token, unseen, checked with Telegram before anything is saved.
$secure = Read-Host -AsSecureString 'Paste the bot token from @BotFather (it will not be shown)'
$bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
try { $token = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr).Trim() } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
if ($token -notmatch '^\d{6,}:[A-Za-z0-9_-]{30,}$') { throw 'That does not look like a bot token (digits, a colon, then a long code). Nothing was changed.' }
try {
  $me = Invoke-RestMethod -Uri "https://api.telegram.org/bot$token/getMe" -TimeoutSec 20
} catch {
  throw "Telegram refused the token ($($_.Exception.Message)). Nothing was changed."
}
if (-not $me.ok) { throw 'Telegram refused the token. Nothing was changed.' }
$botName = $me.result.username
Write-Host "Token works: @$botName" -ForegroundColor Green

# 2. Your user ID: only you may talk to the bot.
$userId = (Read-Host 'Your numeric Telegram user ID (from @userinfobot)').Trim()
if ($userId -notmatch '^\d{5,15}$') { throw 'A Telegram user ID is a number like 123456789 (not your @username). Nothing was changed.' }

# 3. Save both where Hermes reads them.
Copy-Item $HermesEnv (Join-Path $HermesHome ("backups\env.before-telegram-" + (Get-Date -Format yyyyMMdd-HHmmss)))
Set-EnvLine $HermesEnv 'TELEGRAM_BOT_TOKEN' $token
Set-EnvLine $HermesEnv 'TELEGRAM_ALLOWED_USERS' $userId
$MondayEnv = Join-Path $PSScriptRoot '..\.env.local'
Set-EnvLine $MondayEnv 'TELEGRAM_BOT_TOKEN' $token
Set-EnvLine $MondayEnv 'TELEGRAM_ALLOWED_USERS' $userId
$token = $null
Write-Host "Saved to Hermes .env and Monday .env.local (only user $userId is allowed). Restart Monday so it can message you."

# 4. Restart the gateway hidden, the same way it starts at login. The log's
#    current length is noted first, so only lines written after the restart count.
$log = Join-Path $HermesHome 'logs\gateway.log'
$before = 0
if (Test-Path $log) { $before = (Get-Content $log | Measure-Object -Line).Lines }
Get-CimInstance Win32_Process -Filter "Name='python.exe'" |
  Where-Object { $_.CommandLine -match 'hermes_cli.main' -and $_.CommandLine -match 'gateway' } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Confirm:$false }
Start-Sleep -Seconds 2
if (Test-Path $Launcher) { Start-Process wscript.exe -ArgumentList "`"$Launcher`"" } else { hermes gateway ensure --timeout 120 | Out-Null }

# 5. Wait for Telegram to connect: the adapter logs "Connected to Telegram (polling mode)".
$connected = $false
for ($i = 0; $i -lt 60 -and -not $connected; $i++) {
  Start-Sleep -Seconds 2
  if (Test-Path $log) {
    $new = Get-Content $log | Select-Object -Skip $before
    $connected = [bool]($new | Where-Object { $_ -match 'Connected to Telegram' })
  }
}
if ($connected) {
  Write-Host ''
  Write-Host "Done. Open https://t.me/$botName on your phone, press Start and say hi." -ForegroundColor Green
} else {
  Write-Host 'Saved, but Telegram did not report connected within two minutes. Check: hermes gateway status' -ForegroundColor Yellow
}
