import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, watch, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, extname, join, parse } from 'node:path'
import { saveHandoff, recentHandoffs, deleteHandoff } from './state.mjs'
import { OUTPUTS_DIR, dayFolder } from './tools.mjs'
import { saveOutput, saveReplyOutput, publicOutput } from './outputs.mjs'

/**
 * Handoffs (phase 6): the finishing step that happens in another app.
 *
 * Monday copies the prompt to the clipboard and opens the app in your normal
 * browser. You paste it, check it and press Enter yourself. Nothing is sent
 * for you and nothing is read back out of those pages.
 *
 * While at least one handoff is waiting, two watchers run:
 *   - Downloads: a new file there is copied into data/outputs/<date>/ and put
 *     on the Outputs page, linked to the newest waiting handoff.
 *   - Clipboard: when you copy a ChatGPT, Gemini, Claude or Canva link, it is
 *     attached to the newest waiting handoff for that app. The filter runs
 *     inside the watcher process, so anything else you copy (a password, a
 *     message) never leaves it and is never logged.
 * Both stop when nothing is waiting, and the clipboard one can be paused.
 *
 * Image jobs (phase 7) are handoffs with kind 'image': the downloaded image,
 * any pasted or dropped one, and a version finished in Canva all land on the
 * same job, newest last. "Create in both" makes two jobs sharing a group id.
 *
 * Every app opens the same way: copy, then open. The ?q= prefill links in the
 * brief could not be verified here, and ChatGPT's is reported to send the
 * prompt by itself, which would break "I press Enter myself".
 */

export const TARGETS = {
  chatgpt: { label: 'ChatGPT', url: 'https://chatgpt.com/' },
  // The desktop app (brief section 7: method paste, auto_enter false). Monday
  // pastes into its message box and never presses Enter. Its chat links are
  // the same chatgpt.com links, so they attach the same way.
  chatgpt_desktop: { label: 'ChatGPT app', url: 'https://chatgpt.com/', paste: 'ChatGPT', linkApp: 'chatgpt' },
  claude_web: { label: 'Claude', url: 'https://claude.ai/new' },
  gemini: { label: 'Gemini', url: 'https://gemini.google.com/app' },
  canva: { label: 'Canva', url: 'https://www.canva.com/' },
}

/** Which app a copied link belongs to, and whether only you can open it. */
const LINKS = [
  { app: 'chatgpt', kind: 'private', re: /^https:\/\/chatgpt\.com\/c\/[\w-]+/ },
  { app: 'chatgpt', kind: 'share', re: /^https:\/\/chatgpt\.com\/share\/[\w-]+/ },
  { app: 'gemini', kind: 'private', re: /^https:\/\/gemini\.google\.com\/app\/[\w-]+/ },
  { app: 'gemini', kind: 'share', re: /^https:\/\/(gemini\.google\.com\/share|g\.co\/gemini\/share)\/[\w-]+/ },
  { app: 'claude_web', kind: 'private', re: /^https:\/\/claude\.ai\/chat\/[\w-]+/ },
  { app: 'claude_web', kind: 'share', re: /^https:\/\/claude\.ai\/share\/[\w-]+/ },
  { app: 'canva', kind: 'private', re: /^https:\/\/www\.canva\.com\/design\/[\w-]+/ },
]

/** Exported for tests. Only exact app domains; anything else is null. */
export function classifyLink(text) {
  const t = String(text ?? '').trim()
  if (!/^https:\/\/[^\s]+$/.test(t) || t.length > 500) return null
  for (const l of LINKS) if (l.re.test(t)) return { app: l.app, kind: l.kind, url: t }
  return null
}

/** The same patterns, for the watcher process (PowerShell regex). */
const PS_LINK_RE =
  '^https://(chatgpt\\.com/(c|share)/|gemini\\.google\\.com/(app|share)/|g\\.co/gemini/share/|claude\\.ai/(chat|share)/|www\\.canva\\.com/design/)[\\w./?=&%#-]+$'

/** Partial downloads and system files the Downloads watcher must skip. */
export const PARTIAL = /\.(crdownload|part|partial|tmp|download|opdownload)$|^~\$|^\.|^desktop\.ini$/i
const MAX_IMPORT_BYTES = 15 * 1024 * 1024

const MIME = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif',
  '.svg': 'image/svg+xml', '.pdf': 'application/pdf', '.txt': 'text/plain', '.md': 'text/markdown',
  '.csv': 'text/csv', '.json': 'application/json', '.html': 'text/html', '.zip': 'application/zip',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
}
export const mimeOf = (name) => MIME[extname(name).toLowerCase()] ?? 'application/octet-stream'
const TEXTUAL = new Set(['text/plain', 'text/markdown', 'text/csv', 'application/json'])

/* ---------------------------------------------------------- OS helpers */

function openInBrowser(url) {
  const [cmd, args] =
    process.platform === 'win32' ? ['explorer.exe', [url]] : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]]
  spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true }).on('error', () => {}).unref()
}

/** Puts text on the clipboard. UTF-8 explicitly: PowerShell 5.1 reads stdin as the OEM code page. */
function copyToClipboard(text) {
  return new Promise((resolve, reject) => {
    if (process.platform !== 'win32') return reject(new Error('clipboard copy is only wired for Windows'))
    const ps = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', '[Console]::InputEncoding=[Text.Encoding]::UTF8; $t=[Console]::In.ReadToEnd(); Set-Clipboard -Value $t'],
      { windowsHide: true },
    )
    ps.on('error', reject)
    ps.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`clipboard copy failed (${code})`))))
    ps.stdin.end(text, 'utf8')
  })
}

/**
 * Pastes the clipboard into a desktop app's window: brings the window whose
 * process and title are the app's to the front, checks that it really is the
 * foreground window, then sends Ctrl+V. Never Enter. Resolves to true when it
 * pasted, false when the app is not open or something else took the focus.
 */
export function pasteIntoWindow(app) {
  if (process.platform !== 'win32') return Promise.resolve(false)
  const name = String(app).replace(/[^\w .-]/g, '')
  const script = `
$p = Get-Process -Name '${name}' -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle -like '*${name}*' } | Select-Object -First 1
if (-not $p) { 'absent'; exit }
Add-Type @'
using System; using System.Runtime.InteropServices; using System.Text;
public static class MondayWin {
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr h, int n);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
}
'@
[void][MondayWin]::ShowWindowAsync($p.MainWindowHandle, 9)
[void][MondayWin]::SetForegroundWindow($p.MainWindowHandle)
Start-Sleep -Milliseconds 400
if ([MondayWin]::GetForegroundWindow() -ne $p.MainWindowHandle) { 'focus-lost'; exit }
Add-Type -AssemblyName System.Windows.Forms
[System.Windows.Forms.SendKeys]::SendWait('^v')
'pasted'`
  return new Promise((resolve) => {
    const ps = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true })
    let out = ''
    ps.stdout.setEncoding('utf8').on('data', (c) => (out += c))
    ps.on('error', () => resolve(false))
    ps.on('close', () => resolve(out.trim().endsWith('pasted')))
  })
}

/* ------------------------------------------------------------ handoffs */

export function createHandoffs({
  broadcast,
  downloadsDir = process.env.MONDAY_DOWNLOADS_DIR ?? join(homedir(), 'Downloads'),
  opener = openInBrowser,
  copier = copyToClipboard,
  paster = pasteIntoWindow,
  watchers = true,
  clipboardWatch = process.env.MONDAY_CLIPBOARD_WATCH !== '0',
  record = () => {},
}) {
  const handoffs = new Map()
  for (const h of recentHandoffs(30).reverse()) if (h?.id) handoffs.set(h.id, h)
  let clipPaused = false
  let clip = null
  let dl = null

  const view = (h) => ({ ...h })
  const changed = (h) => {
    h.updated = Date.now()
    saveHandoff(h)
    broadcast({ type: 'handoff', handoff: view(h) })
    syncWatchers()
  }
  const toast = (text) => broadcast({ type: 'toast', text })
  const waiting = () => [...handoffs.values()].filter((h) => h.status === 'waiting').sort((a, b) => b.created - a.created)
  const get = (id) => {
    const h = handoffs.get(id)
    if (!h) throw new Error(`no handoff ${id}`)
    return h
  }

  /** Copies the prompt, opens the app, and waits for you. */
  async function create({ app, prompt, from = 'you', kind = 'general', group = null }) {
    const target = TARGETS[app]
    if (!target) throw new Error(`unknown app "${app}". Apps: ${Object.keys(TARGETS).join(', ')}`)
    if (typeof prompt !== 'string' || !prompt.trim()) throw new Error('the prompt is empty')
    const h = {
      id: randomUUID().slice(0, 6),
      app,
      label: target.label,
      prompt: prompt.trim().slice(0, 20_000),
      from,
      status: 'waiting',
      chat_url: null,
      chat_link_kind: null,
      files: [],
      result: null,
      kind: kind === 'image' ? 'image' : 'general',
      group,
      finishing: null,
      canva_url: null,
      created: Date.now(),
      updated: Date.now(),
    }
    handoffs.set(h.id, h)
    let copied = true
    try {
      await copier(h.prompt)
    } catch (err) {
      copied = false
      h.note = `could not copy the prompt: ${err?.message ?? err}`
    }
    // The desktop app: paste into it (never Enter). If it is not open, or the
    // focus went elsewhere, fall back to the web app with the prompt copied.
    let pasted = false
    if (target.paste && copied) pasted = await paster(target.paste).catch(() => false)
    if (!pasted) opener(target.url)
    if (target.paste && !pasted) h.note = 'The ChatGPT app was not open or not in front, so ChatGPT opened in the browser instead.'
    changed(h)
    record(`handoff-${h.id}`, 'handoff', { id: h.id, app, kind: h.kind, prompt: h.prompt.slice(0, 500), from })
    toast(
      pasted
        ? `Prompt pasted into the ${target.label}. Check it and press Enter there.`
        : copied
          ? `Prompt copied. Paste it into ${target.paste ? 'ChatGPT' : target.label} and press Enter.`
          : `Opened ${target.label}; copy the prompt from the card.`,
    )
    return view(h)
  }

  /** Attaches a chat link (from the clipboard or typed on the card). */
  function link(id, url) {
    const h = get(id)
    if (url === null || url === '') {
      h.chat_url = null
      h.chat_link_kind = null
      changed(h)
      return view(h)
    }
    const found = classifyLink(url)
    if (!found) throw new Error('that is not a ChatGPT, Gemini, Claude or Canva link')
    h.chat_url = found.url
    h.chat_link_kind = found.kind
    changed(h)
    return view(h)
  }

  /** A text answer pasted back on the card: saved to Outputs, handoff done. */
  function result(id, text) {
    const h = get(id)
    if (typeof text !== 'string' || !text.trim()) throw new Error('the pasted result is empty')
    h.result = text.trim()
    h.status = 'done'
    const row = saveReplyOutput({ prompt: h.prompt, text: h.result, lane: h.app, model: h.label })
    if (row) broadcast({ type: 'output_item', item: publicOutput(row) })
    changed(h)
    return view(h)
  }

  function setStatus(id, status) {
    const h = get(id)
    if (!['waiting', 'done', 'cancelled'].includes(status)) throw new Error(`bad status ${status}`)
    h.status = status
    changed(h)
    return view(h)
  }

  /** Copies the prompt again and reopens the app, for a second try. */
  async function reopen(id) {
    const h = get(id)
    await copier(h.prompt).catch(() => {})
    opener(h.chat_url ?? TARGETS[h.app].url)
    if (h.status !== 'waiting') {
      h.status = 'waiting'
      changed(h)
    }
    return view(h)
  }

  /** Where a new file goes: the newest waiting job that takes this kind of file. */
  const targetFor = (mime) => {
    const fits = waiting().filter((h) => h.kind !== 'image' || mime.startsWith('image/'))
    // A job you just sent to Canva is the one expecting this download.
    return fits.find((h) => h.finishing) ?? fits[0]
  }

  /**
   * Keeps a file with a job: copied into data/outputs/<date>/, put on the
   * Outputs page, recorded as a version with where it came from.
   */
  function keep(h, name, write, source) {
    const day = dayFolder()
    const dir = join(OUTPUTS_DIR, day)
    mkdirSync(dir, { recursive: true })
    // Characters Windows forbids in file names, and control characters, become _.
    const safe = [...basename(name)].map((c) => (c.charCodeAt(0) < 32 || '<>:"/\\|?*'.includes(c) ? '_' : c)).join('') || 'file'
    let dest = join(dir, safe)
    for (let n = 2; existsSync(dest); n++) dest = join(dir, `${parse(safe).name}-${n}${parse(safe).ext}`)
    write(dest)
    const mime = mimeOf(safe)
    const isImage = mime.startsWith('image/')
    const isText = TEXTUAL.has(mime)
    // Stored as an output where it already is: the file is not copied again,
    // and the HUD gets a link to it rather than the bytes over the socket.
    const row = saveOutput({
      type: isImage ? 'image' : isText ? 'text' : 'file',
      title: safe,
      prompt: h.prompt,
      lane: source,
      model: TARGETS[source]?.label ?? source,
      mime,
      name: safe,
      ...(isText ? { content: readFileSync(dest, 'utf8') } : { path: dest }),
    })
    broadcast({ type: 'output_item', item: publicOutput(row) })
    if (h.kind === 'image' && isImage)
      record(`handoff-${h.id}`, 'image_generated', { path: dest, prompt: h.prompt.slice(0, 500), model: TARGETS[source]?.label ?? source, lane: source, job: h.id, seed: null })
    h.files.push({ name: safe, path: dest, mime, source, created: Date.now() })
    h.status = 'done'
    h.finishing = null
    changed(h)
    return dest
  }

  /** A file that appeared in Downloads: copied to outputs, shown, linked. */
  function importFile(path) {
    const name = basename(path)
    const h = targetFor(mimeOf(name))
    if (!h) return null
    const st = statSync(path)
    if (!st.isFile() || st.size === 0) return null
    if (st.size > MAX_IMPORT_BYTES) {
      toast(`${name} is too large to bring into Outputs (${Math.round(st.size / 1e6)} MB).`)
      return null
    }
    const source = h.finishing ?? h.app
    const dest = keep(h, name, (to) => copyFileSync(path, to), source)
    toast(
      h.kind === 'image' && !h.chat_url
        ? `${name} added to your ${h.label} image job. Add the chat link? Copy it in ${h.label}.`
        : `${name} added to Outputs, linked to your ${TARGETS[source]?.label ?? source} handoff.`,
    )
    return dest
  }

  /** An image pasted or dropped onto a job card, as a data: URL. */
  function attachData(id, name, dataUrl) {
    const h = get(id)
    const m = /^data:([\w/+.-]+);base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl ?? ''))
    if (!m) throw new Error('that is not a file Monday can read')
    const buf = Buffer.from(m[2], 'base64')
    if (buf.length > MAX_IMPORT_BYTES) throw new Error('that file is too large')
    const ext = extname(String(name ?? '')) || `.${m[1].split('/')[1]?.replace('jpeg', 'jpg') ?? 'bin'}`
    const base = parse(String(name || 'pasted')).name || 'pasted'
    if (h.kind === 'image' && !mimeOf(base + ext).startsWith('image/')) throw new Error('an image job only takes images')
    keep(h, base + ext, (to) => writeFileSync(to, buf), 'paste')
    return view(h)
  }

  /** Moves a version to another job, when the watcher guessed wrong. */
  function moveFile(fromId, index, toId) {
    const from = get(fromId)
    const to = get(toId)
    const [file] = from.files.splice(Number(index), 1)
    if (!file) throw new Error('no such file on that job')
    to.files.push(file)
    to.status = 'done'
    if (from.files.length === 0 && from.status === 'done') from.status = 'waiting'
    changed(from)
    changed(to)
    return view(to)
  }

  /** Opens Canva for finishing touches; the next download becomes a Canva version of this job. */
  async function finishInCanva(id) {
    const h = get(id)
    await copier(h.prompt).catch(() => {})
    h.finishing = 'canva'
    h.status = 'waiting'
    opener(h.canva_url ?? TARGETS.canva.url)
    changed(h)
    toast('Canva opened. Download the finished design and it joins this job as a new version.')
    return view(h)
  }

  /** The same prompt again, as a new job in the same app. */
  const rerun = (id) => {
    const h = get(id)
    return create({ app: h.app, prompt: h.prompt, from: h.from, kind: h.kind })
  }

  /** Forgets a job. Its files stay in data/outputs and on the Outputs page. */
  function remove(id) {
    get(id)
    handoffs.delete(id)
    deleteHandoff(id)
    broadcast({ type: 'handoff_removed', id })
    syncWatchers()
    return true
  }

  /** Serves a job's file to the HUD, only from inside the outputs folder. */
  function filePath(id, index) {
    const f = get(id).files[Number(index)]
    if (!f) throw new Error('no such file')
    const rel = f.path.startsWith(OUTPUTS_DIR) ? f.path : null
    if (!rel || !existsSync(f.path)) throw new Error('that file is no longer there')
    return { path: f.path, mime: f.mime, name: f.name }
  }

  /* ------------------------------------------------------------ watchers */

  function startDownloads() {
    if (dl || !existsSync(downloadsDir)) return
    const pending = new Map()
    const since = Date.now()
    try {
      dl = watch(downloadsDir, { persistent: false }, (_ev, file) => {
        if (!file || PARTIAL.test(file)) return
        clearTimeout(pending.get(file))
        // Wait until the size stops changing: browsers write in bursts and
        // rename at the end, and an import mid-write is a broken file.
        pending.set(
          file,
          setTimeout(function check(lastSize = -1) {
            const full = join(downloadsDir, file)
            let st
            try {
              st = statSync(full)
            } catch {
              return pending.delete(file)
            }
            if (st.mtimeMs < since - 5_000) return pending.delete(file)
            if (st.size !== lastSize) {
              pending.set(file, setTimeout(() => check(st.size), 1_200))
              return
            }
            pending.delete(file)
            try {
              importFile(full)
            } catch (err) {
              console.warn('[monday] could not import download:', err?.message ?? err)
            }
          }, 1_200),
        )
      })
      dl.on('error', () => stopDownloads())
      console.log(`[monday] watching ${downloadsDir} for handoff results`)
    } catch (err) {
      console.warn('[monday] Downloads watcher unavailable:', err?.message ?? err)
      dl = null
    }
  }
  function stopDownloads() {
    dl?.close()
    dl = null
  }

  function startClipboard() {
    if (clip || process.platform !== 'win32') return
    const script = `
$re = '${PS_LINK_RE}'
try { $last = (Get-Clipboard -Raw -ErrorAction Stop) } catch { $last = '' }
if ($last) { $last = $last.Trim() }
while ($true) {
  try { $c = Get-Clipboard -Raw -ErrorAction Stop } catch { $c = '' }
  if ($c) { $c = $c.Trim() }
  if ($c -ne $last) {
    $last = $c
    if ($c -match $re) { [Console]::Out.WriteLine($c); [Console]::Out.Flush() }
  }
  Start-Sleep -Milliseconds 900
}`
    clip = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-Command', script], { windowsHide: true })
    clip.stdout.setEncoding('utf8')
    let buf = ''
    clip.stdout.on('data', (c) => {
      buf += c
      let nl
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim()
        buf = buf.slice(nl + 1)
        const found = classifyLink(line)
        if (!found) continue
        // A Canva design link belongs to a job being finished in Canva.
        const finishing = found.app === 'canva' ? waiting().find((x) => x.finishing === 'canva') : null
        if (finishing) {
          if (finishing.canva_url === found.url) continue
          finishing.canva_url = found.url
          changed(finishing)
          toast(`Linked your Canva design to job #${finishing.id}.`)
          continue
        }
        const h = waiting().find((x) => (TARGETS[x.app]?.linkApp ?? x.app) === found.app)
        if (!h || h.chat_url === found.url) continue
        h.chat_url = found.url
        h.chat_link_kind = found.kind
        changed(h)
        toast(`Linked your ${h.label} chat to ${h.kind === 'image' ? 'image job' : 'handoff'} #${h.id}.`)
      }
    })
    clip.on('error', () => {
      clip = null
    })
    clip.on('close', () => {
      clip = null
    })
  }
  function stopClipboard() {
    if (!clip) return
    spawn('taskkill', ['/pid', String(clip.pid), '/T', '/F'], { windowsHide: true }).on('error', () => {})
    clip = null
  }

  function syncWatchers() {
    if (!watchers) return
    const any = waiting().length > 0
    if (any) startDownloads()
    else stopDownloads()
    if (any && !clipPaused && clipboardWatch) startClipboard()
    else stopClipboard()
  }

  function pauseClipboard(paused) {
    clipPaused = Boolean(paused)
    syncWatchers()
    broadcast({ type: 'handoff_watch', clipboardPaused: clipPaused })
    return clipPaused
  }

  process.on('exit', () => {
    stopClipboard()
    stopDownloads()
  })
  syncWatchers()

  const list = () => [...handoffs.values()].sort((a, b) => b.updated - a.updated).slice(0, 30).map(view)
  const state = () => ({ clipboardPaused: clipPaused, watchingDownloads: Boolean(dl), watchingClipboard: Boolean(clip) })

  return {
    create,
    link,
    result,
    setStatus,
    reopen,
    importFile,
    attachData,
    moveFile,
    finishInCanva,
    rerun,
    remove,
    filePath,
    pauseClipboard,
    list,
    state,
    get: (id) => view(get(id)),
  }
}
