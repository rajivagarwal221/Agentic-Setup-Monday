import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { extname, isAbsolute, join, relative } from 'node:path'
import { putOutput, getOutput, listOutputs, searchOutputs, patchOutput, deleteOutputRow } from './state.mjs'
import { OUTPUTS_DIR, dayFolder } from './tools.mjs'

/**
 * Outputs (brief section 6, second half): every result kept by the bridge
 * in SQLite plus a real file under data/outputs/<date>/, so the Outputs page,
 * plans and Hermes all see the same things and nothing lives only in one
 * browser. Text and code are .md files; images and other files keep their
 * bytes. The page loads them over HTTP; the bridge's own results (lane answers,
 * handoff downloads, plan saves) are stored here directly and pushed to every
 * open HUD as they land.
 */

const TYPES = new Set(['text', 'code', 'image', 'file'])
export const MAX_OUTPUT_BYTES = 25 * 1024 * 1024
const EXT = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/gif': '.gif', 'image/svg+xml': '.svg', 'application/pdf': '.pdf' }

const inside = (p) => {
  const rel = relative(OUTPUTS_DIR, p)
  return !!rel && !rel.startsWith('..') && !isAbsolute(rel)
}

const slug = (s) =>
  String(s || 'output')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'output'

/** A free path in today's folder for this name. */
function freePath(name) {
  const dir = join(OUTPUTS_DIR, dayFolder())
  mkdirSync(dir, { recursive: true })
  const ext = extname(name)
  const base = name.slice(0, name.length - ext.length)
  let p = join(dir, name)
  for (let n = 2; existsSync(p); n++) p = join(dir, `${base}-${n}${ext}`)
  return p
}

/** What the HUD sees: text inline, files as a URL on the bridge. */
export function publicOutput(row, base = '') {
  if (!row) return null
  const binary = row.type === 'image' || row.type === 'file'
  return {
    id: row.id,
    type: row.type,
    title: row.title,
    prompt: row.prompt ?? '',
    notes: row.notes ?? undefined,
    content: binary ? `${base}/outputs/file/${encodeURIComponent(row.id)}` : (row.text ?? ''),
    model: row.model ?? '',
    lane: row.lane ?? '',
    mime: row.mime ?? '',
    name: row.name ?? '',
    created: row.created,
  }
}

/**
 * Saves one output. `content` is the text, or a data: URL for a file; or pass
 * `path` for a file already inside data/outputs (a handoff download), which is
 * recorded where it is instead of copied. Keeps `id` and `created` when given,
 * so an import is idempotent. Returns the stored row.
 */
export function saveOutput(o) {
  const type = TYPES.has(o.type) ? o.type : 'text'
  const id = typeof o.id === 'string' && /^[\w-]{1,64}$/.test(o.id) ? o.id : randomUUID()
  const existing = getOutput(id)
  if (existing) return existing
  const title = String(o.title || 'Untitled').slice(0, 300)
  let file = null
  let text = null
  let mime = String(o.mime || '')
  let name = String(o.name || '')
  if (type === 'text' || type === 'code') {
    text = String(o.content ?? '')
    file = freePath(`${slug(title)}-${id.slice(0, 6)}.md`)
    writeFileSync(file, text, 'utf8')
    mime ||= 'text/markdown'
  } else if (o.path && inside(o.path) && existsSync(o.path)) {
    file = o.path
  } else {
    const m = /^data:([\w/+.-]+)?(;[^,]*)?;base64,([A-Za-z0-9+/=\s]+)$/.exec(String(o.content ?? ''))
    if (!m) throw new Error('a file output needs its contents as a data: URL')
    const buf = Buffer.from(m[3], 'base64')
    if (buf.length > MAX_OUTPUT_BYTES) throw new Error('that file is too large (25 MB limit)')
    mime ||= m[1] || 'application/octet-stream'
    const fileName = (name || `${slug(title)}${EXT[mime] ?? ''}`).replace(/[\\/:*?"<>|]/g, '_')
    file = freePath(fileName)
    writeFileSync(file, buf)
    name ||= fileName
  }
  const row = {
    id,
    type,
    title,
    prompt: String(o.prompt ?? ''),
    notes: o.notes ? String(o.notes) : null,
    lane: o.lane ? String(o.lane) : null,
    model: o.model ? String(o.model) : null,
    mime,
    name,
    file,
    text,
    created: Number.isFinite(o.created) ? o.created : Date.now(),
  }
  putOutput(row)
  return getOutput(id)
}

/** Path and type of an output's file, only from inside data/outputs. */
export function outputFile(id) {
  const row = getOutput(id)
  if (!row?.file || !inside(row.file) || !existsSync(row.file)) return null
  return { path: row.file, mime: row.mime || 'application/octet-stream', name: row.name || row.title }
}

/** Deletes an output and its file (only ever a file inside data/outputs). */
export function deleteOutput(id) {
  const row = getOutput(id)
  if (!row) return false
  if (row.file && inside(row.file)) rmSync(row.file, { force: true })
  return deleteOutputRow(id)
}

export function clearOutputs() {
  let n = 0
  for (const row of listOutputs(100_000)) if (deleteOutput(row.id)) n++
  return n
}

export { listOutputs, searchOutputs, patchOutput }

/** First meaningful line of a reply, stripped of markdown: the card title. */
export function titleFrom(text) {
  const line =
    String(text ?? '')
      .split('\n')
      .map((l) => l.replace(/^[#>*\-\d.\s`]+/, '').replace(/[*_`]/g, '').trim())
      .find(Boolean) ?? ''
  return line.length > 80 ? `${line.slice(0, 79)}…` : line || 'Untitled'
}

/** A finished answer, saved: code if it carries a fenced block, else text. */
export function saveReplyOutput({ prompt, text, lane, model, title }) {
  const body = String(text ?? '').trim()
  if (!body) return null
  return saveOutput({ type: body.includes('```') ? 'code' : 'text', title: title || titleFrom(body), prompt, content: body, lane, model })
}
