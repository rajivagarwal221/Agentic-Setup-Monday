<#
  Gives Hermes (Monday's brain) and Monday's free lane a Groq key.

  Run it from the Monday folder:   powershell -ExecutionPolicy Bypass -File scripts\set-groq-key.ps1

  What it does, in order, stopping at the first thing that fails:
    1. Asks for the key without showing it (paste it, press Enter).
    2. Checks the key with Groq and that openai/gpt-oss-120b is on your plan.
    3. Saves it as GROQ_API_KEY in Monday's .env.local and Hermes's .env
       (both git-ignored; it is never printed or written anywhere else).
    4. Switches Hermes's brain to gpt-oss-120b on Groq. The local LFM3 stays
       as Hermes's fallback for rate limits and outages.
    5. Restarts Hermes's gateway and runs a live check of the chain.
  Afterwards restart Monday (npm start) so its free lane picks the key up.

  Undo: hermes config set model.base_url http://127.0.0.1:8787/v1
        hermes config set model.default lfm3-1.7b
        hermes config set model.api_key '${MONDAY_BRIDGE_TOKEN}'
#>

$ErrorActionPreference = 'Stop'
$Model = 'openai/gpt-oss-120b'
$MondayEnv = Join-Path $PSScriptRoot '..\.env.local'
$HermesHome = Join-Path $env:LOCALAPPDATA 'hermes'
$HermesEnv = Join-Path $HermesHome '.env'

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

# 1. The key, unseen.
$secure = Read-Host -AsSecureString 'Paste your Groq API key (it will not be shown)'
$bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
try { $key = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr).Trim() } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
if (-not $key.StartsWith('gsk_')) { throw 'That does not look like a Groq key (they start with gsk_). Nothing was changed.' }

# 2. Check it with Groq before saving anything.
try {
  $models = Invoke-RestMethod -Uri 'https://api.groq.com/openai/v1/models' -Headers @{ Authorization = "Bearer $key" } -TimeoutSec 20
} catch {
  throw "Groq refused the key ($($_.Exception.Message)). Nothing was changed."
}
if (-not ($models.data | Where-Object { $_.id -eq $Model })) { throw "$Model is not available on this key's plan. Nothing was changed." }
Write-Host "Key works; $Model is available." -ForegroundColor Green

# 3. Save it where Monday and Hermes read it.
Copy-Item $HermesEnv (Join-Path $HermesHome ("backups\env.before-groq-" + (Get-Date -Format yyyyMMdd-HHmmss)))
Set-EnvLine $MondayEnv 'GROQ_API_KEY' $key
Set-EnvLine $HermesEnv 'GROQ_API_KEY' $key
$key = $null
Write-Host 'Saved to Monday .env.local and Hermes .env.'

# 4. Hermes thinks on Groq; LFM3 stays as its fallback (already in config).
Copy-Item (Join-Path $HermesHome 'config.yaml') (Join-Path $HermesHome ("backups\config.yaml.before-groq-" + (Get-Date -Format yyyyMMdd-HHmmss)))
hermes config set model.provider custom | Out-Null
hermes config set model.base_url 'https://api.groq.com/openai/v1' | Out-Null
hermes config set model.default $Model | Out-Null
hermes config set model.context_length 131072 | Out-Null
hermes config set model.api_key '${GROQ_API_KEY}' | Out-Null
Write-Host "Hermes now thinks on $Model (Groq), falling back to the local LFM3."

# 5. Restart Hermes's gateway and check the chain for real.
Get-CimInstance Win32_Process -Filter "Name='python.exe'" |
  Where-Object { $_.CommandLine -match 'hermes_cli.main' -and $_.CommandLine -match 'gateway' } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Confirm:$false }
Start-Sleep -Seconds 2
hermes gateway ensure --timeout 120 | Out-Null
hermes fallback check --live

Write-Host ''
Write-Host 'Done. Restart Monday (npm start) so its free lane uses the key too.' -ForegroundColor Green
