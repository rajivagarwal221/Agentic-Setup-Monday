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
$q = $env:MONDAY_ARG.Trim()
if (!$q) { throw "Choose a window first." }
$windows = @(Get-Process | Where-Object { $_.MainWindowTitle })
$hits = @($windows | Where-Object { $_.MainWindowTitle -eq $q })
if (!$hits.Count) { $hits = @($windows | Where-Object { $_.ProcessName -eq $q }) }
if ($hits.Count -gt 1) { throw "Several windows match. Choose an exact window title." }
if (!$hits.Count) { Write-Output "NOT_FOUND"; exit }
if (!$hits[0].CloseMainWindow()) { throw "The window did not accept the close request." }
Write-Output "CLOSED $($hits[0].MainWindowTitle)"`

// Windows accessibility controls have runtime IDs, so duplicate captions and
// changing focus cannot redirect an approved click or edit to a different field.
const WINDOW_CONTROL = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
$a = $env:MONDAY_ARG | ConvertFrom-Json
$windows = @(Get-Process | Where-Object { $_.MainWindowTitle -and $_.MainWindowTitle -eq $a.window })
if ($windows.Count -ne 1) { throw 'Choose one exact open window title from list_windows.' }
if ($a.action -eq 'switch_tab' -and $windows[0].ProcessName -notin @('chrome','msedge','firefox','explorer')) { throw 'Choose a browser or File Explorer window.' }
$root = [System.Windows.Automation.AutomationElement]::FromHandle($windows[0].MainWindowHandle)
if ($a.action -eq 'focus') {
  $shell = New-Object -ComObject WScript.Shell
  if (!$shell.AppActivate($windows[0].Id)) { throw 'Windows could not focus that app.' }
  Write-Output 'Activated the application.'; exit
}
$nodes = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
foreach ($node in $nodes) {
  $c = $node.Current
  if ($c.IsOffscreen -or $c.IsPassword -or !$c.IsEnabled) { continue }
  $id = $node.GetRuntimeId() -join '.'
  if ($a.action -eq 'inspect') {
    if ($c.Name -or $c.ControlType.ProgrammaticName -eq 'ControlType.Edit') {
      "$id  $($c.ControlType.ProgrammaticName)  $($c.Name)"
    }
    continue
  }
  if ($id -ne $a.control) { continue }
  switch ($a.action) {
    'click' { $node.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke() }
    'switch_tab' {
      if ($c.ControlType -ne [System.Windows.Automation.ControlType]::TabItem) { throw 'Choose a tab item.' }
      $node.GetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern).Select()
    }
    'select' { $node.GetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern).Select() }
    'type' { $node.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).SetValue([string]$a.value) }
    default { throw 'Unknown window action.' }
  }
  Write-Output 'Windows accepted the action.'; exit
}
if ($a.action -ne 'inspect') { throw 'The control changed. Inspect the window again.' }`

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

const TELEMETRY = `
$cpu = Get-CimInstance Win32_PerfFormattedData_PerfOS_Processor -Filter "Name='_Total'" -ErrorAction SilentlyContinue
$os = Get-CimInstance Win32_OperatingSystem -ErrorAction SilentlyContinue
$battery = Get-CimInstance Win32_Battery -ErrorAction SilentlyContinue | Select-Object -First 1
$thermal = Get-CimInstance -Namespace root/wmi -ClassName MSAcpi_ThermalZoneTemperature -ErrorAction SilentlyContinue | Where-Object { $_.CurrentTemperature -gt 0 }
# The Windows performance counter can expose ACPI zones even when root/wmi is unavailable.
$temperatures = @($thermal | ForEach-Object { $_.CurrentTemperature / 10 - 273.15 })
if (-not $temperatures.Count) {
  $temperatures = @(Get-CimInstance Win32_PerfFormattedData_Counters_ThermalZoneInformation -ErrorAction SilentlyContinue |
    ForEach-Object {
      if ($_.HighPrecisionTemperature -gt 0) { $_.HighPrecisionTemperature / 10 - 273.15 }
      elseif ($_.Temperature -gt 0) { $_.Temperature - 273.15 }
    })
}
$temperature = ($temperatures | Measure-Object -Maximum).Maximum
$network = Get-CimInstance Win32_PerfFormattedData_Tcpip_NetworkInterface -ErrorAction SilentlyContinue | Where-Object { $_.Name -notmatch 'Loopback' }
[pscustomobject]@{
  cpu = $cpu.PercentProcessorTime
  mem = $(if ($os.TotalVisibleMemorySize -gt 0) { 100 * (1 - $os.FreePhysicalMemory / $os.TotalVisibleMemorySize) })
  temperature = $temperature
  battery = $battery.EstimatedChargeRemaining
  network = $(if ($network) { ($network | Measure-Object BytesTotalPersec -Sum).Sum })
} | ConvertTo-Json -Compress`

let telemetryAt = 0
let telemetrySample

export function laptopTelemetry() {
  if (!laptopAvailable()) return Promise.resolve({})
  if (!telemetrySample || Date.now() - telemetryAt >= 5_000) {
    telemetryAt = Infinity
    telemetrySample = run(TELEMETRY)
      .then(JSON.parse)
      .then((sample) => Object.fromEntries(Object.entries(sample).map(([key, value]) => [key, Number.isFinite(value) ? value : null])))
      .catch(() => ({}))
      .finally(() => { telemetryAt = Date.now() })
  }
  return telemetrySample
}

export function laptopTools({ allowWrites = false } = {}) {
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

  looking.push(tool('get_active_window', 'Get the active window and focused control.', {}, guard(async () => text(await run(`
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
$node = [System.Windows.Automation.AutomationElement]::FocusedElement
if (!$node) { throw 'No focused control is available.' }
$walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
$focus = if ($node.Current.IsPassword) { 'Password field' } else { $node.Current.Name }
while ($node -and $node.Current.ControlType -ne [System.Windows.Automation.ControlType]::Window) { $node = $walker.GetParent($node) }
"Window: $($node.Current.Name); control: $focus"`)))))
  looking.push(tool('inspect_window', 'List the visible accessibility controls of an exact open window. Use their IDs for window_action.', {
    window: z.string().min(1),
  }, guard(async (args) => text((await run(WINDOW_CONTROL, JSON.stringify({ ...args, action: 'inspect' }))) || 'No accessible controls in this window.'))))

  const acting = [
    tool('explore_folder', 'List a Windows folder or open it in File Explorer. Omit path for the home folder.', {
      path: z.string().optional(), open: z.boolean().optional(),
    }, guard(async args => text(await run(`
$ErrorActionPreference = 'Stop'
$a = $env:MONDAY_ARG | ConvertFrom-Json
$folderPath = if ($a.path) { $a.path } else { [Environment]::GetFolderPath('UserProfile') }
$folder = Get-Item -LiteralPath $folderPath
if (!$folder.PSIsContainer -or $folder.PSProvider.Name -ne 'FileSystem') { throw 'Choose a filesystem folder.' }
if ($a.open) { (New-Object -ComObject Shell.Application).Explore($folder.FullName) }
$folder.FullName
$entries = @(Get-ChildItem -LiteralPath $folder.FullName | Select-Object -First 201)
$entries | Select-Object -First 200 | ForEach-Object { if ($_.PSIsContainer) { "[folder] $($_.Name)" } else { $_.Name } }
if (!$entries.Count) { '(empty folder)' }
if ($entries.Count -gt 200) { '(first 200 entries)' }`, JSON.stringify(args))))),
    tool('switch_tab', 'Select a visible browser or Explorer tab using its exact window title and tab control ID from inspect_window.', {
      window: z.string().min(1), control: z.string().min(1),
    }, guard(async args => text(await run(WINDOW_CONTROL, JSON.stringify({ ...args, action: 'switch_tab' }))))),
    tool('window_action', 'Focus an app, invoke a button, select a tab or replace the text in an editable field. Inspect the exact window first.', {
      window: z.string().min(1),
      action: z.enum(['focus', 'click', 'select', 'type']),
      control: z.string().optional(),
      value: z.string().optional(),
    }, guard(async (args) => {
      if (args.action !== 'focus' && !args.control) return error('Choose a control from inspect_window.')
      if (args.action === 'type' && args.value === undefined) return error('Provide the requested text.')
      return text(await run(WINDOW_CONTROL, JSON.stringify(args)))
    })),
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

  return allowWrites ? [...looking, ...acting] : looking
}

export function laptopServer({ allowWrites = false } = {}) {
  return createSdkMcpServer({
    name: 'monday_laptop',
    version: '1.0.0',
    instructions:
      'This laptop: its installed applications, its open windows and its status. ' +
      (allowWrites
        ? 'You can open and close applications, files and folders.'
        : 'Read-only: you can see what is installed and running but not open or close anything.'),
    alwaysLoad: true,
    tools: laptopTools({ allowWrites }),
  })
}
