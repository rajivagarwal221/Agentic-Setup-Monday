<#
  Lets Monday ring your phone through Twilio (bridge/phone.mjs).

  Before running it, at twilio.com (free trial; paid after its trial credit):
    1. Sign up. Twilio verifies your own mobile number during sign-up.
    2. In the Console, get a trial phone number ("Get a phone number").
    3. Copy the Account SID and Auth Token from the Console's home page.

  Then, from the Monday folder:
    powershell -ExecutionPolicy Bypass -File scripts\set-twilio.ps1

  It checks the keys with Twilio, finds your Twilio number and the numbers
  Twilio has verified for you, asks which one is yours, and saves
  TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_PHONE_NUMBER and
  MONDAY_MY_PHONE to .env.local (git-ignored). Restart Monday afterwards.
  Monday can only ever call MONDAY_MY_PHONE, at most 5 times a day.
#>

$ErrorActionPreference = 'Stop'
$MondayEnv = Join-Path $PSScriptRoot '..\.env.local'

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

# 1. Keys: the SID is not secret; the token is, so it is never shown.
$sid = (Read-Host 'Account SID (starts with AC)').Trim()
if ($sid -notmatch '^AC[0-9a-fA-F]{32}$') { throw 'An Account SID is AC followed by 32 letters and digits. Nothing was changed.' }
$secure = Read-Host -AsSecureString 'Auth Token (it will not be shown)'
$bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
try { $token = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr).Trim() } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
$auth = @{ Authorization = 'Basic ' + [Convert]::ToBase64String([Text.Encoding]::ASCII.GetBytes("${sid}:$token")) }
$base = "https://api.twilio.com/2010-04-01/Accounts/$sid"

# 2. Check them with Twilio before saving anything.
try { $account = Invoke-RestMethod -Uri "$base.json" -Headers $auth -TimeoutSec 20 } catch { throw "Twilio refused these keys ($($_.Exception.Message)). Nothing was changed." }
Write-Host "Keys work: account '$($account.friendly_name)' ($($account.type), $($account.status))." -ForegroundColor Green

# 3. The Twilio number that will call you.
$owned = @((Invoke-RestMethod -Uri "$base/IncomingPhoneNumbers.json" -Headers $auth -TimeoutSec 20).incoming_phone_numbers)
if ($owned.Count -eq 0) { throw 'This account has no Twilio phone number yet. In the Console, choose "Get a phone number", then run this again. Nothing was changed.' }
$from = $owned[0].phone_number
if ($owned.Count -gt 1) { Write-Host "Several Twilio numbers; using the first, $from." }
$voiceOk = $owned[0].capabilities.voice
if (-not $voiceOk) { throw "$from cannot make voice calls. Get a number with Voice capability. Nothing was changed." }
Write-Host "Calls will come from $from."

# 4. Your number: on a trial account it must be one Twilio verified.
$verified = @((Invoke-RestMethod -Uri "$base/OutgoingCallerIds.json" -Headers $auth -TimeoutSec 20).outgoing_caller_ids | ForEach-Object { $_.phone_number })
if ($verified.Count) { Write-Host ('Numbers Twilio has verified for you: ' + ($verified -join ', ')) }
$default = if ($verified.Count) { $verified[0] } else { '' }
$mine = (Read-Host "Your mobile number with country code (Enter for $default)").Trim() -replace '[\s-]', ''
if (-not $mine) { $mine = $default }
if ($mine -notmatch '^\+[1-9]\d{7,14}$') { throw 'Write it with the country code, like +919876543210. Nothing was changed.' }
if ($account.type -eq 'Trial' -and $verified -notcontains $mine) {
  Write-Host "Warning: $mine is not verified, and trial accounts can only call verified numbers. Verify it in the Console (Phone Numbers > Verified Caller IDs)." -ForegroundColor Yellow
}

# 5. Save.
Set-EnvLine $MondayEnv 'TWILIO_ACCOUNT_SID' $sid
Set-EnvLine $MondayEnv 'TWILIO_AUTH_TOKEN' $token
Set-EnvLine $MondayEnv 'TWILIO_PHONE_NUMBER' $from
Set-EnvLine $MondayEnv 'MONDAY_MY_PHONE' $mine
$token = $null
Write-Host ''
Write-Host 'Saved to .env.local. Restart Monday (npm start); then Hermes can ring you with its call_me tool.' -ForegroundColor Green
