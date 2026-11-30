import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, watch } from 'node:fs'
import { homedir } from 'node:os'
import { basename, extname, join, parse } from 'node:path'
import { saveHandoff, recentHandoffs } from './state.mjs'
import { OUTPUTS_DIR } from './tools.mjs'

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
 * Every app opens the same way: copy, then open. The ?q= prefill links in the
 * brief could not be verified here, and ChatGPT's is reported to send the
 * prompt by itself, which would break "I press Enter myself".
 */

export const TARGETS = {
  chatgpt: { label: 'ChatGPT', url: 'https://chatgpt.com/' },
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

/* ------------------------------------------------------------ handoffs */

export function createHandoffs({
  broadcast,
  downloadsDir = process.env.MONDAY_DOWNLOADS_DIR ?? join(homedir(), 'Downloads'),
  opener = openInBrowser,
  copier = copyToClipboard,
  watchers = true,
  clipboardWatch = process.env.MONDAY_CLIPBOARD_WATCH !== '0',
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
  async function create({ app, prompt, from = 'you' }) {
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
    opener(target.url)
    changed(h)
    toast(copied ? `Prompt copied. Paste it into ${target.label} and press Enter.` : `Opened ${target.label}; copy the prompt from the card.`)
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
    broadcast({ type: 'output', output: { prompt: h.prompt, text: h.result, lane: h.app, model: h.label } })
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

  /** A file that appeared in Downloads: copied to outputs, shown, linked. */
  function importFile(path) {
    const h = waiting()[0]
    if (!h) return null
    const name = basename(path)
    const st = statSync(path)
    if (!st.isFile() || st.size === 0) return null
    if (st.size > MAX_IMPORT_BYTES) {
      toast(`${name} is too large to bring into Outputs (${Math.round(st.size / 1e6)} MB).`)
      return null
    }
    const day = new Date().toISOString().slice(0, 10)
    const dir = join(OUTPUTS_DIR, day)
    mkdirSync(dir, { recursive: true })
    let dest = join(dir, name)
    for (let n = 2; existsSync(dest); n++) dest = join(dir, `${parse(name).name}-${n}${parse(name).ext}`)
    copyFileSync(path, dest)
    const mime = mimeOf(name)
    const buf = readFileSync(dest)
    const isImage = mime.startsWith('image/')
    const isText = TEXTUAL.has(mime)
    broadcast({
      type: 'output_file',
      file: {
        name,
        mime,
        type: isImage ? 'image' : isText ? 'text' : 'file',
        content: isText ? buf.toString('utf8') : `data:${mime};base64,${buf.toString('base64')}`,
        prompt: h.prompt,
        lane: h.app,
        model: h.label,
        path: dest,
      },
    })
    h.files.push({ name, path: dest, mime, created: Date.now() })
    h.status = 'done'
    changed(h)
    toast(`${name} added to Outputs, linked to your ${h.label} handoff.`)
    return dest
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
        const h = waiting().find((x) => x.app === found.app)
        if (!h || h.chat_url === found.url) continue
        h.chat_url = found.url
        h.chat_link_kind = found.kind
        changed(h)
        toast(`Linked your ${h.label} chat to handoff #${h.id}.`)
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

  return { create, link, result, setStatus, reopen, importFile, pauseClipboard, list, state, get: (id) => view(get(id)) }
}
