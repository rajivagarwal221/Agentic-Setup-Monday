import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk'
import { execFile } from 'node:child_process'
import { z } from 'zod'

/**
 * The laptop itself: installed applications, open windows, machine status.
 *
 * Windows only. Everything goes through PowerShell, and nothing the model
 * says is ever spliced into a script — arguments travel in environment
 * variables ($env:MONDAY_ARG) and the scripts below are constants. A name with
 * a quote or a semicolon in it is just an odd name, not a second command.
 *
 * Like the browser server, this one gates itself at construction: the looking
 * tools (what is installed, what is open, how the machine is doing) are always
 * built, and the acting tools (open, close) only when writes are allowed.
 */

const run = (script, arg = '') =>
  new Promise((resolve, reject) => {
    execFile(
      'powershell.exe',
      // UTF-8 out, or app names with accents arrive in the console codepage.
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command',
        `[Console]::OutputEncoding = [Text.Encoding]::UTF8\n${script}`],
      { env: { ...process.env, MONDAY_ARG: String(arg) }, timeout: 20_000, windowsHide: true, maxBuffer: 1 << 20 },
      (err, stdout, stderr) => {
        if (err) reject(new Error((stderr || err.message).trim().split('\n')[0]))
        else resolve(stdout.trim())
      },
    )
  })

const LIST_APPS = `
$q = $env:MONDAY_ARG
Get-StartApps | Where-Object { -not $q -or $_.Name -like "*$q*" } |
  Sort-Object Name | Select-Object -First 60 -ExpandProperty Name`

/** Exact name first, then the shortest name that contains the query. */
const OPEN_APP = `
$q = $env:MONDAY_ARG
$apps = @(Get-StartApps | Where-Object { $_.Name -like "*$q*" })
if (-not $apps.Count) { Write-Output "NOT_FOUND"; exit }
$hit = $apps | Where-Object { $_.Name -eq $q } | Select-Object -First 1
if (-not $hit) { $hit = $apps | Sort-Object { $_.Name.Length } | Select-Object -First 1 }
Start-Process "shell:AppsFolder\\$($hit.AppID)"
Write-Output "OPENED $($hit.Name)"`

const OPEN_TARGET = `
$t = $env:MONDAY_ARG
if ($t -match '^https?://') { Start-Process $t; Write-Output "OPENED"; exit }
if (Test-Path -LiteralPath $t) { Start-Process -FilePath $t; Write-Output "OPENED"; exit }
Write-Output "NOT_FOUND"`

const LIST_WINDOWS = `
Get-Process | Where-Object { $_.MainWindowTitle } | Sort-Object ProcessName |
  ForEach-Object { "$($_.ProcessName) — $($_.MainWindowTitle)" }`

/** Asks the window to close, as clicking the X would, so unsaved work can prompt. */
const CLOSE_APP = `
$q = $env:MONDAY_ARG
$procs = @(Get-Process | Where-Object { $_.MainWindowTitle -and ($_.ProcessName -like "*$q*" -or $_.MainWindowTitle -like "*$q*") })
if (-not $procs.Count) {
  # Store apps (Calculator, WhatsApp) draw inside a shared host process and own
  # no window themselves, so they are matched by process name in this session
  # and stopped; Windows restores their state on the next launch.
  if ($q.Length -lt 3) { Write-Output "NOT_FOUND"; exit }
  $me = (Get-Process -Id $PID).SessionId
  $procs = @(Get-Process | Where-Object { $_.SessionId -eq $me -and $_.ProcessName -like "*$q*" })
  if (-not $procs.Count) { Write-Output "NOT_FOUND"; exit }
  $procs | Stop-Process -ErrorAction SilentlyContinue
  Write-Output "CLOSED $(($procs | Select-Object -ExpandProperty ProcessName -Unique) -join ', ')"
  exit
}
$procs | ForEach-Object { [void]$_.CloseMainWindow() }
Write-Output "CLOSED $(($procs | Select-Object -ExpandProperty ProcessName -Unique) -join ', ')"`

const STATUS = `
$os = Get-CimInstance Win32_OperatingSystem
$cpu = (Get-CimInstance Win32_Processor | Measure-Object -Property LoadPercentage -Average).Average
$bat = Get-CimInstance Win32_Battery | Select-Object -First 1
$disk = Get-CimInstance Win32_LogicalDisk -Filter "DeviceID='C:'"
"CPU load: $([math]::Round($cpu))%"
"Memory: $([math]::Round(($os.TotalVisibleMemorySize - $os.FreePhysicalMemory) / 1MB, 1)) of $([math]::Round($os.TotalVisibleMemorySize / 1MB, 1)) GB used"
"Disk C: $([math]::Round($disk.FreeSpace / 1GB)) GB free of $([math]::Round($disk.Size / 1GB)) GB"
if ($bat) { "Battery: $($bat.EstimatedChargeRemaining)%$(if ($bat.BatteryStatus -eq 2) { ' (charging)' })" }
"Uptime: $([math]::Round(((Get-Date) - $os.LastBootUpTime).TotalHours, 1)) hours"`

const text = (s) => ({ content: [{ type: 'text', text: s }] })
const error = (s) => ({ isError: true, content: [{ type: 'text', text: s }] })
const guard = (fn) => async (args) => {
  try {
    return await fn(args)
  } catch (err) {
    return error(`The laptop did not respond: ${err.message}`)
  }
}

export const laptopAvailable = () => process.platform === 'win32'

/*
 * Plain functions for the bridge's own callers (quick play, the action
 * agent), outside the MCP server. Same constant scripts; the argument still
 * travels in $env:MONDAY_ARG.
 */

/** Opens a web address in the default browser. Throws if Windows would not. */
export async function openUrl(url) {
  if (!/^https:\/\//i.test(url)) throw new Error('Only https addresses are opened directly.')
  const out = await run(OPEN_TARGET, url)
  if (!out.startsWith('OPENED')) throw new Error(`Windows did not open ${url}`)
}

/** Opens an installed application by name. Resolves to the name it matched. */
export async function openApp(name) {
  const out = await run(OPEN_APP, name)
  if (!out.startsWith('OPENED')) throw new Error(`No installed application matches "${name}".`)
  return out.slice(7)
}

/** Open windows as "process — title" lines. */
export const listWindows = () => run(LIST_WINDOWS)

/** CPU, memory, disk, battery and uptime as text lines. */
export const laptopStatus = () => run(STATUS)

export function laptopServer({ allowWrites = false } = {}) {
  const looking = [
    tool(
      'list_apps',
      'List the applications installed on this laptop (everything in the Start menu). ' +
        'Pass `filter` to search by name. Use it to find the exact name before open_app.',
      { filter: z.string().optional().catch(undefined).describe('Part of an application name.') },
      guard(async (args) => text((await run(LIST_APPS, args.filter ?? '')) || 'No applications match.')),
    ),
    tool(
      'list_windows',
      'List the windows that are open right now, as "process — window title". ' +
        'Use it to answer what is running, or to find a name for close_app.',
      {},
      guard(async () => text((await run(LIST_WINDOWS)) || 'No windows are open.')),
    ),
    tool(
      'get_status',
      'Read the laptop\'s vital signs: CPU load, memory, free disk, battery, uptime.',
      {},
      guard(async () => text(await run(STATUS))),
    ),
  ]

  const acting = [
    tool(
      'open_app',
      'Open an installed application by name — "Spotify", "VS Code", "Calculator", ' +
        '"WhatsApp". Matches the Start menu, so anything installed can be opened. ' +
        'If nothing matches, call list_apps to find the right name.',
      { name: z.string().describe('The application name, or part of it.') },
      guard(async (args) => {
        const out = await run(OPEN_APP, args.name)
        return out.startsWith('OPENED')
          ? text(`Opened ${out.slice(7)}.`)
          : error(`No installed application matches "${args.name}".`)
      }),
    ),
    tool(
      'open_target',
      'Open a file, a folder or a web address with whatever this laptop uses for it: ' +
        'a folder opens in Explorer, a document in its own application, an http(s) ' +
        'link in the default browser. Takes a full path or a full URL.',
      { target: z.string().describe('An absolute path, or an http(s) URL.') },
      guard(async (args) => {
        const out = await run(OPEN_TARGET, args.target)
        return out === 'OPENED' ? text('Opened.') : error('Nothing exists at that path.')
      }),
    ),
    tool(
      'close_app',
      'Ask an open application to close, the way clicking its X would — so it can ' +
        'still prompt about unsaved work. Matches the process name or window title. ' +
        'Say what you are closing before you close it.',
      { name: z.string().describe('Process name or part of the window title.') },
      guard(async (args) => {
        const out = await run(CLOSE_APP, args.name)
        return out.startsWith('CLOSED')
          ? text(`Asked ${out.slice(7)} to close.`)
          : error(`Nothing open matches "${args.name}".`)
      }),
    ),
  ]

  return createSdkMcpServer({
    name: 'monday_laptop',
    version: '1.0.0',
    instructions:
      'This laptop: its installed applications, its open windows and its status. ' +
      (allowWrites
        ? 'You can open and close applications, files and folders.'
        : 'Read-only: you can see what is installed and running but not open or close anything.'),
    alwaysLoad: true,
    tools: allowWrites ? [...looking, ...acting] : looking,
  })
}
