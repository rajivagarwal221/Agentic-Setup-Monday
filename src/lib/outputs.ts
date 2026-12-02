import { create } from 'zustand'
import { BACKEND, BRIDGE_HTTP_URL } from '../config'

/**
 * The Outputs page's data: every finished reply, and every image or file the
 * user drops, pastes or picks.
 *
 * Browser-only for now. IndexedDB rather than localStorage because a single
 * pasted screenshot is already past localStorage's ~5 MB ceiling. Every call
 * into IndexedDB is wrapped: a private window, a full disk or a blocked origin
 * must cost persistence and nothing else, so the zustand list below is the
 * source of truth for the page and the database is a mirror of it.
 *
 * With the bridge (the default), the bridge is the store: SQLite plus files
 * under data/outputs/<date>/ (bridge/outputs.mjs), loaded and changed over
 * HTTP, so plans, Hermes and every open window see the same outputs. The
 * first load copies anything still kept only in this browser across, once,
 * and leaves the browser copy as a backup. If the bridge cannot be reached the
 * page falls back to IndexedDB and says so.
 */

export type OutputType = 'text' | 'code' | 'image' | 'file'

export type Output = {
  id: string
  type: OutputType
  title: string
  /** What produced it: the user's question, or a note for an added file. */
  prompt: string
  /** Free-form notes the user adds in the detail view. */
  notes?: string
  /** The text itself, or a data: URL for images and binary files. */
  content: string
  model: string
  lane: string
  mime: string
  /** Original file name, for added files. */
  name: string
  created: number
}

const DB_NAME = 'monday'
const DB_VERSION = 1
const STORE = 'outputs'

/** Past this a file is refused rather than stored. A data: URL is ~1.37x the
 *  file, and IndexedDB quota is shared with the voice models in the cache. */
export const MAX_FILE_BYTES = 25 * 1024 * 1024

let dbPromise: Promise<IDBDatabase> | null = null

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise
  dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION)
      req.onupgradeneeded = () => {
        const db = req.result
        if (!db.objectStoreNames.contains(STORE)) {
          db.createObjectStore(STORE, { keyPath: 'id' })
        }
      }
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => reject(req.error ?? new Error('IndexedDB open failed'))
      req.onblocked = () => reject(new Error('IndexedDB open blocked'))
    } catch (err) {
      reject(err)
    }
  })
  // A failed open is not cached, so the next write gets a fresh attempt.
  dbPromise.catch(() => {
    dbPromise = null
  })
  return dbPromise
}

async function tx<T>(
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<T> | void,
): Promise<T | undefined> {
  const db = await openDb()
  return new Promise<T | undefined>((resolve, reject) => {
    const t = db.transaction(STORE, mode)
    const req = run(t.objectStore(STORE))
    t.oncomplete = () => resolve(req ? req.result : undefined)
    t.onerror = () => reject(t.error ?? new Error('IndexedDB transaction failed'))
    t.onabort = () => reject(t.error ?? new Error('IndexedDB transaction aborted'))
  })
}

const REMOTE = BACKEND === 'bridge'

/** Files come back as a path on the bridge; the page needs the full URL. */
const absolute = (o: Output): Output =>
  o.content.startsWith('/outputs/file/') ? { ...o, content: `${BRIDGE_HTTP_URL}${o.content}` } : o

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${BRIDGE_HTTP_URL}${path}`, {
    ...init,
    headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
  })
  const body = (await res.json().catch(() => ({}))) as T & { error?: string }
  if (!res.ok) throw new Error(body.error ?? `the bridge answered ${res.status}`)
  return body
}

/**
 * Copies outputs kept only in this browser to the bridge, on every load: the
 * old ones from before the bridge kept outputs, and any saved here while the
 * bridge was unreachable. A copy leaves this browser once the bridge has it,
 * so nothing is sent twice; ids make a repeated send harmless anyway.
 */
async function migrate(known: Set<string>): Promise<Output[]> {
  const local = (await tx<Output[]>('readonly', (s) => s.getAll()).catch(() => [])) ?? []
  const moved: Output[] = []
  const done: string[] = local.filter((o) => known.has(o.id)).map((o) => o.id)
  for (const o of local.filter((x) => !known.has(x.id))) {
    try {
      const { item } = await api<{ item: Output }>('/outputs/import', { method: 'POST', body: JSON.stringify(o) })
      moved.push(absolute(item))
      done.push(o.id)
    } catch (err) {
      console.warn('[outputs] could not move an output to the bridge; it stays in this browser:', err)
      break
    }
  }
  if (done.length) {
    await tx('readwrite', (s) => {
      for (const id of done) s.delete(id)
    }).catch((err) => console.warn('[outputs] could not tidy this browser’s copies:', err))
  }
  return moved
}

const newId = () =>
  globalThis.crypto?.randomUUID?.() ??
  `o${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`

/* ------------------------------------------------------------------ store */

/** 'waiting' shows handoffs still being finished in another app. */
export type Filter = 'all' | OutputType | 'waiting'

type OutputsState = {
  items: Output[]
  loaded: boolean
  /** False once any save has failed; the page says so. */
  persisted: boolean
  /** True while the bridge is the store (SQLite + data/outputs files). */
  remote: boolean
  open: boolean
  /** The output shown in the detail modal, or null. */
  detail: string | null
  filter: Filter
  query: string
  /** A short status line ("Copied", "Added 2 files"), cleared on a timer. */
  toast: string

  load: () => Promise<void>
  add: (o: Omit<Output, 'id' | 'created'> & Partial<Pick<Output, 'id' | 'created'>>) => Output
  update: (id: string, patch: Partial<Pick<Output, 'prompt' | 'notes' | 'title'>>) => void
  remove: (id: string) => void
  clear: () => void
  /** An output the bridge saved itself (a lane answer, a download): show it. */
  ingest: (o: Output) => void
  setOpen: (open: boolean) => void
  setDetail: (id: string | null) => void
  setFilter: (f: Filter) => void
  setQuery: (q: string) => void
  say: (msg: string) => void
}

let toastTimer: ReturnType<typeof setTimeout> | null = null

export const useOutputs = create<OutputsState>((set, get) => {
  const fail = (what: string, err: unknown) => {
    console.warn(`[outputs] ${what} failed; keeping it in memory only:`, err)
    set({ persisted: false })
  }

  return {
    items: [],
    loaded: false,
    persisted: true,
    remote: false,
    open: false,
    detail: null,
    filter: 'all',
    query: '',
    toast: '',

    load: async () => {
      if (get().loaded) return
      if (REMOTE) {
        try {
          const { items } = await api<{ items: Output[] }>('/outputs')
          const fromBridge = items.map(absolute)
          const known = new Set(fromBridge.map((o) => o.id))
          // Anything added before the load finished is kept, and wins on id.
          const mine = get().items.filter((o) => !known.has(o.id))
          set({ items: [...mine, ...fromBridge].sort((a, b) => b.created - a.created), loaded: true, remote: true })
          const moved = await migrate(new Set([...known, ...mine.map((o) => o.id)]))
          if (moved.length) {
            set((s) => ({ items: [...s.items, ...moved].sort((a, b) => b.created - a.created) }))
            get().say(`Moved ${moved.length} output${moved.length === 1 ? '' : 's'} from this browser into Monday's store`)
          }
          return
        } catch (err) {
          console.warn('[outputs] the bridge store is unreachable; using this browser instead:', err)
        }
      }
      try {
        const rows = (await tx<Output[]>('readonly', (s) => s.getAll())) ?? []
        // Anything added before the load finished is kept, and wins on id.
        const mine = new Set(get().items.map((o) => o.id))
        const merged = [...get().items, ...rows.filter((r) => !mine.has(r.id))]
        merged.sort((a, b) => b.created - a.created)
        set({ items: merged, loaded: true })
      } catch (err) {
        fail('load', err)
        set({ loaded: true })
      }
    },

    add: (partial) => {
      const o: Output = { ...partial, id: partial.id ?? newId(), created: partial.created ?? Date.now() }
      set((s) => ({ items: [o, ...s.items.filter((x) => x.id !== o.id)] }))
      const local = () =>
        tx('readwrite', (s) => {
          s.put(o)
        }).catch((err) => fail('save', err))
      if (get().remote) {
        api<{ item: Output }>('/outputs', { method: 'POST', body: JSON.stringify(o) })
          .then(({ item }) => set((s) => ({ items: s.items.map((x) => (x.id === o.id ? absolute(item) : x)) })))
          .catch((err) => {
            console.warn('[outputs] the bridge did not save it; keeping it in this browser:', err)
            void local()
          })
      } else void local()
      return o
    },

    ingest: (o) => {
      const item = absolute(o)
      set((s) => (s.items.some((x) => x.id === item.id) ? s : { items: [item, ...s.items] }))
    },

    update: (id, patch) => {
      const cur = get().items.find((o) => o.id === id)
      if (!cur) return
      const row: Output = { ...cur, ...patch }
      set((s) => ({ items: s.items.map((o) => (o.id === id ? row : o)) }))
      if (get().remote) {
        api(`/outputs/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(patch) }).catch((err) => fail('update', err))
        return
      }
      tx('readwrite', (s) => {
        s.put(row)
      }).catch((err) => fail('update', err))
    },

    remove: (id) => {
      set((s) => ({
        items: s.items.filter((o) => o.id !== id),
        detail: s.detail === id ? null : s.detail,
      }))
      if (get().remote) {
        api(`/outputs/${encodeURIComponent(id)}`, { method: 'DELETE' }).catch((err) => fail('delete', err))
        return
      }
      tx('readwrite', (s) => {
        s.delete(id)
      }).catch((err) => fail('delete', err))
    },

    clear: () => {
      set({ items: [], detail: null })
      if (get().remote) {
        api('/outputs', { method: 'DELETE' }).catch((err) => fail('clear', err))
        return
      }
      tx('readwrite', (s) => {
        s.clear()
      }).catch((err) => fail('clear', err))
    },

    setOpen: (open) => set(open ? { open } : { open, detail: null }),
    setDetail: (detail) => set({ detail }),
    setFilter: (filter) => set({ filter }),
    setQuery: (query) => set({ query }),
    say: (toast) => {
      if (toastTimer) clearTimeout(toastTimer)
      set({ toast })
      toastTimer = setTimeout(() => set({ toast: '' }), 2600)
    },
  }
})

/* ---------------------------------------------------------------- helpers */

const FENCE = /```/

/** First meaningful line of a reply, stripped of markdown, for the card title. */
export function titleFrom(text: string): string {
  const line =
    text
      .split('\n')
      .map((l) => l.replace(/^[#>*\-\d.\s`]+/, '').replace(/[*_`]/g, '').trim())
      .find(Boolean) ?? ''
  return line.length > 80 ? `${line.slice(0, 79)}…` : line || 'Untitled'
}

/** Save a finished assistant reply. Empty replies (a barge-in before any
 *  words) are not outputs. */
export function saveReply(r: { prompt: string; text: string; lane: string; model: string }) {
  const text = r.text.trim()
  if (!text) return
  useOutputs.getState().add({
    type: FENCE.test(text) ? 'code' : 'text',
    title: titleFrom(text),
    prompt: r.prompt,
    content: text,
    lane: r.lane,
    model: r.model,
    mime: 'text/markdown',
    name: '',
  })
}

const CODE_EXT =
  /\.(ts|tsx|js|jsx|mjs|cjs|py|rb|go|rs|java|kt|c|h|cpp|hpp|cs|php|swift|sh|ps1|bat|sql|html|css|scss|json|yaml|yml|toml|xml|ini|lua|r|dart|vue|svelte)$/i
const TEXT_EXT = /\.(txt|md|markdown|csv|tsv|log|rst|tex)$/i

function isTextFile(f: File) {
  return f.type.startsWith('text/') || CODE_EXT.test(f.name) || TEXT_EXT.test(f.name) || f.type === 'application/json'
}

function readAs(f: File, how: 'text' | 'dataUrl'): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader()
    r.onload = () => resolve(String(r.result ?? ''))
    r.onerror = () => reject(r.error ?? new Error(`Could not read ${f.name}`))
    if (how === 'text') r.readAsText(f)
    else r.readAsDataURL(f)
  })
}

/**
 * Turn dropped, pasted or picked files into outputs. Text and code are read as
 * text so they render and search like replies; images and everything else are
 * kept as data: URLs. Reports what happened through the page toast.
 */
export async function addFiles(files: File[], source: 'drop' | 'paste' | 'picker'): Promise<number> {
  const { add, say } = useOutputs.getState()
  let added = 0
  const skipped: string[] = []
  for (const f of files) {
    if (f.size > MAX_FILE_BYTES) {
      skipped.push(`${f.name || 'file'} (over 25 MB)`)
      continue
    }
    try {
      const name = f.name || (f.type.startsWith('image/') ? `pasted-${Date.now()}.${f.type.split('/')[1] || 'png'}` : 'pasted')
      const base = {
        title: name,
        prompt: '',
        lane: source,
        model: '',
        mime: f.type || 'application/octet-stream',
        name,
      }
      if (f.type.startsWith('image/')) {
        add({ ...base, type: 'image', content: await readAs(f, 'dataUrl') })
      } else if (isTextFile(f)) {
        add({ ...base, type: CODE_EXT.test(name) ? 'code' : 'text', content: await readAs(f, 'text') })
      } else {
        add({ ...base, type: 'file', content: await readAs(f, 'dataUrl') })
      }
      added++
    } catch (err) {
      console.warn('[outputs] could not read file:', err)
      skipped.push(f.name || 'file')
    }
  }
  if (skipped.length) say(`Skipped ${skipped.join(', ')}`)
  else if (added) say(added === 1 ? 'Added 1 item' : `Added ${added} items`)
  return added
}

/** Plain text pasted onto the Outputs page becomes a text (or code) output. */
export function addPastedText(text: string) {
  const t = text.trim()
  if (!t) return
  useOutputs.getState().add({
    type: FENCE.test(t) ? 'code' : 'text',
    title: titleFrom(t),
    prompt: '',
    content: t,
    lane: 'paste',
    model: '',
    mime: 'text/plain',
    name: '',
  })
  useOutputs.getState().say('Added pasted text')
}

/** Items matching the current filter chip and search box, newest first. */
export function visible(items: Output[], filter: Filter, query: string): Output[] {
  const q = query.trim().toLowerCase()
  return items.filter((o) => {
    if (filter !== 'all' && o.type !== filter) return false
    if (!q) return true
    const hay = [o.title, o.prompt, o.notes ?? '', o.name, o.model, o.lane]
    if (o.type === 'text' || o.type === 'code') hay.push(o.content)
    return hay.some((h) => h.toLowerCase().includes(q))
  })
}

/* --------------------------------------------------------------- actions */

function dataUrlToBlob(url: string): Blob {
  const [head, body = ''] = url.split(',')
  const mime = /data:([^;]+)/.exec(head)?.[1] ?? 'application/octet-stream'
  const bin = atob(body)
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  return new Blob([bytes], { type: mime })
}

/** Clipboard only accepts PNG images, so anything else is redrawn as one. */
async function toPng(blob: Blob): Promise<Blob> {
  if (blob.type === 'image/png') return blob
  const bmp = await createImageBitmap(blob)
  const canvas = document.createElement('canvas')
  canvas.width = bmp.width
  canvas.height = bmp.height
  canvas.getContext('2d')?.drawImage(bmp, 0, 0)
  return new Promise((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('PNG encode failed'))), 'image/png'),
  )
}

export async function copyOutput(o: Output): Promise<void> {
  const { say } = useOutputs.getState()
  try {
    if (o.type === 'image') {
      const png = await toPng(await contentBlob(o))
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })])
    } else if (o.type === 'file') {
      await navigator.clipboard.writeText(o.name)
      say('Copied the file name (files cannot go on the clipboard)')
      return
    } else {
      await navigator.clipboard.writeText(o.content)
    }
    say('Copied')
  } catch (err) {
    console.warn('[outputs] copy failed:', err)
    say('Copy failed — the browser refused clipboard access')
  }
}

function slug(s: string) {
  return (
    s
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48) || 'output'
  )
}

/** The bytes of an image or file output, from its data: URL or from the bridge. */
async function contentBlob(o: Output): Promise<Blob> {
  if (o.content.startsWith('data:')) return dataUrlToBlob(o.content)
  const res = await fetch(o.content)
  if (!res.ok) throw new Error(`the file is not available (${res.status})`)
  return res.blob()
}

export async function downloadOutput(o: Output): Promise<void> {
  try {
    const blob =
      o.type === 'image' || o.type === 'file'
        ? await contentBlob(o)
        : new Blob([o.content], { type: 'text/markdown;charset=utf-8' })
    const name =
      o.type === 'image' || o.type === 'file'
        ? o.name || `${slug(o.title)}.${blob.type.split('/')[1] || 'bin'}`
        : `${slug(o.title)}.md`
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = name
    document.body.appendChild(a)
    a.click()
    a.remove()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  } catch (err) {
    console.warn('[outputs] download failed:', err)
    useOutputs.getState().say('Download failed')
  }
}
