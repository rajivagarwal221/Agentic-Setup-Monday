import { useEffect, useRef, useState, type DragEvent } from 'react'
import { useStore } from '../store'
import {
  useOutputs,
  visible,
  addFiles,
  addPastedText,
  copyOutput,
  downloadOutput,
  type Filter,
  type Output,
  type OutputType,
} from '../lib/outputs'
import { useHandoffs, waitingHandoffs } from '../lib/handoffs'
import { HandoffForm, HandoffList, ImageForm } from './Handoffs'
import { Markdown } from './Markdown'

/**
 * The Outputs page: everything MONDAY has answered, plus every image and file
 * dropped or pasted in, as a searchable grid.
 *
 * It is a full-screen sheet over the HUD rather than a blade, because a blade
 * is something MONDAY puts up mid-turn and clears on the next one; this is the
 * user's own archive and stays until they close it. Esc closes it (the detail
 * view first), and while it is open App's single-key shortcuts — Space, V, G,
 * T, Esc-to-standby — stand down so typing in the search box or pressing Esc
 * cannot wake him or switch voices behind the page.
 */

const ICON: Record<OutputType, string> = {
  text: '¶',
  code: '</>',
  image: '▣',
  file: '⎘',
}

const CHIPS: { id: Filter; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'text', label: 'Text' },
  { id: 'code', label: 'Code' },
  { id: 'image', label: 'Images' },
  { id: 'file', label: 'Files' },
  { id: 'waiting', label: 'Waiting' },
]

function when(ts: number) {
  return new Date(ts).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  })
}

function laneLabel(o: Output) {
  if (o.model) return o.model
  if (o.lane === 'paste') return 'pasted'
  if (o.lane === 'drop') return 'dropped'
  if (o.lane === 'picker') return 'added'
  return o.lane || '—'
}

/** Focus the chat box with the given text after it, once the page has gone. */
function sendToChat(o: Output) {
  const s = useStore.getState()
  const block = `Context (${o.title}):\n${o.content}\n\n`
  s.setDraft(block + s.draft)
  useOutputs.getState().setOpen(false)
  requestAnimationFrame(() => {
    const el = document.getElementById('composer') as HTMLTextAreaElement | null
    if (!el) return
    el.focus()
    el.setSelectionRange(el.value.length, el.value.length)
  })
}

const canChat = (o: Output) => o.type === 'text' || o.type === 'code'

/* ------------------------------------------------------------------ button */

/** The HUD entry point, with a count badge. Lives in the HUD header. */
export function OutputsButton() {
  const count = useOutputs((s) => s.items.length)
  const setOpen = useOutputs((s) => s.setOpen)
  return (
    <button
      type="button"
      className="out-open"
      onClick={() => setOpen(true)}
      aria-label={`Outputs, ${count} saved`}
    >
      Outputs
      <span className="out-badge">{count > 999 ? '999+' : count}</span>
    </button>
  )
}

/* -------------------------------------------------------------------- card */

function Preview({ o, full }: { o: Output; full?: boolean }) {
  if (o.type === 'image') return <img className="out-img" src={o.content} alt={o.title} />
  if (o.type === 'file')
    return (
      <div className="out-file">
        <span className="out-file-icon">{ICON.file}</span>
        <span>{o.name}</span>
        <span className="out-dim">{o.mime}</span>
      </div>
    )
  return <Markdown text={o.content} className={full ? 'md-full' : undefined} />
}

function Card({ o }: { o: Output }) {
  const { setDetail, remove } = useOutputs.getState()
  return (
    <article className={`out-card out-card-${o.type}`}>
      <header className="out-card-head">
        <span className="out-type" title={o.type}>
          {ICON[o.type]}
        </span>
        <span className="out-chip">{laneLabel(o)}</span>
        <time className="out-time">{when(o.created)}</time>
      </header>
      <button type="button" className="out-card-body" onClick={() => setDetail(o.id)} aria-label={`Open ${o.title}`}>
        <span className="out-title">{o.title}</span>
        {o.prompt && <span className="out-prompt">{o.prompt}</span>}
        <span className="out-preview">
          <Preview o={o} />
        </span>
      </button>
      <footer className="out-acts">
        <button type="button" className="bl-btn" onClick={() => void copyOutput(o)}>
          Copy
        </button>
        <button type="button" className="bl-btn" onClick={() => downloadOutput(o)}>
          Download
        </button>
        <button type="button" className="bl-btn" onClick={() => setDetail(o.id)}>
          Open
        </button>
        <button type="button" className="bl-btn out-danger" onClick={() => remove(o.id)}>
          Delete
        </button>
      </footer>
    </article>
  )
}

/* ------------------------------------------------------------------ detail */

function Detail({ o }: { o: Output }) {
  const { setDetail, update, remove } = useOutputs.getState()
  const [prompt, setPrompt] = useState(o.prompt)
  const [notes, setNotes] = useState(o.notes ?? '')

  return (
    <div className="out-modal-back" onMouseDown={(e) => e.target === e.currentTarget && setDetail(null)}>
      <div className="out-modal" role="dialog" aria-modal="true" aria-label={o.title}>
        <span className="pk pk-tl" />
        <span className="pk pk-tr" />
        <span className="pk pk-bl" />
        <span className="pk pk-br" />
        <header className="bl-head out-modal-head">
          <span className="out-type">{ICON[o.type]}</span>
          <span className="bl-title">{o.title}</span>
          <span className="bl-kind">{o.type}</span>
          <button type="button" className="bl-btn" onClick={() => setDetail(null)} aria-label="Close detail">
            ✕
          </button>
        </header>

        <div className="out-modal-body">
          <div className="out-full">
            <Preview o={o} full />
          </div>

          <aside className="out-side">
            <label className="out-field">
              <span>Prompt</span>
              <textarea
                value={prompt}
                rows={3}
                placeholder="What produced this"
                onChange={(e) => setPrompt(e.target.value)}
                onBlur={() => prompt !== o.prompt && update(o.id, { prompt })}
              />
            </label>
            <label className="out-field">
              <span>Notes</span>
              <textarea
                value={notes}
                rows={4}
                placeholder="Anything to remember about it"
                onChange={(e) => setNotes(e.target.value)}
                onBlur={() => notes !== (o.notes ?? '') && update(o.id, { notes })}
              />
            </label>
            <dl className="out-meta">
              <dt>Type</dt>
              <dd>{o.type}</dd>
              <dt>Lane</dt>
              <dd>{o.lane || '—'}</dd>
              <dt>Model</dt>
              <dd>{o.model || '—'}</dd>
              {o.name && (
                <>
                  <dt>File</dt>
                  <dd>{o.name}</dd>
                </>
              )}
              <dt>Mime</dt>
              <dd>{o.mime}</dd>
              <dt>Created</dt>
              <dd>{new Date(o.created).toLocaleString()}</dd>
            </dl>
            <div className="out-side-acts">
              <button type="button" className="bl-btn" onClick={() => void copyOutput(o)}>
                Copy
              </button>
              <button type="button" className="bl-btn" onClick={() => downloadOutput(o)}>
                Download
              </button>
              <button
                type="button"
                className="bl-btn"
                disabled={!canChat(o)}
                title={canChat(o) ? 'Put this into the chat box as context' : 'Only text and code can go into the chat'}
                onClick={() => sendToChat(o)}
              >
                Use in chat
              </button>
              <button type="button" className="bl-btn out-danger" onClick={() => remove(o.id)}>
                Delete
              </button>
            </div>
          </aside>
        </div>
      </div>
    </div>
  )
}

/* -------------------------------------------------------------------- page */

function Page() {
  const items = useOutputs((s) => s.items)
  const loaded = useOutputs((s) => s.loaded)
  const persisted = useOutputs((s) => s.persisted)
  const filter = useOutputs((s) => s.filter)
  const query = useOutputs((s) => s.query)
  const detailId = useOutputs((s) => s.detail)
  const { setOpen, setFilter, setQuery, clear } = useOutputs.getState()
  const [confirming, setConfirming] = useState(false)
  const [handing, setHanding] = useState(false)
  const [imaging, setImaging] = useState(false)
  const handoffs = useHandoffs((s) => s.handoffs)
  const waitingCount = waitingHandoffs(handoffs).length
  const hasHandoffs = Object.keys(handoffs).length > 0
  const [dragging, setDragging] = useState(false)
  const picker = useRef<HTMLInputElement>(null)
  const search = useRef<HTMLInputElement>(null)

  const shown = visible(items, filter, query)
  const detail = detailId ? items.find((o) => o.id === detailId) : undefined
  const counts = items.reduce<Record<string, number>>((acc, o) => {
    acc[o.type] = (acc[o.type] ?? 0) + 1
    return acc
  }, {})

  useEffect(() => {
    search.current?.focus()
  }, [])

  // Clear-all asks once, then forgets the question if the user wanders off.
  useEffect(() => {
    if (!confirming) return
    const t = setTimeout(() => setConfirming(false), 5000)
    return () => clearTimeout(t)
  }, [confirming])

  const onDrop = (e: DragEvent) => {
    e.preventDefault()
    setDragging(false)
    const files = Array.from(e.dataTransfer.files)
    if (files.length) void addFiles(files, 'drop')
  }

  return (
    <div
      className="out-page"
      onDragOver={(e) => {
        if (Array.from(e.dataTransfer.types).includes('Files')) {
          e.preventDefault()
          setDragging(true)
        }
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setDragging(false)
      }}
      onDrop={onDrop}
    >
      <header className="out-head">
        <div className="out-heading">
          <h1>Outputs</h1>
          <span className="out-count">{items.length}</span>
          {!persisted && (
            <span className="out-warn" title="IndexedDB is unavailable in this browser session">
              not saved — storage unavailable
            </span>
          )}
        </div>

        <input
          ref={search}
          className="out-search"
          type="search"
          placeholder="Search prompts, replies, notes"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          aria-label="Search outputs"
        />

        <div className="out-chips" role="tablist" aria-label="Filter by type">
          {CHIPS.filter((c) => (c.id !== 'file' || counts.file) && (c.id !== 'waiting' || hasHandoffs)).map((c) => (
            <button
              key={c.id}
              type="button"
              role="tab"
              aria-selected={filter === c.id}
              className={`out-chip-btn${filter === c.id ? ' on' : ''}`}
              onClick={() => setFilter(c.id)}
            >
              {c.label}
              <span>{c.id === 'all' ? items.length : c.id === 'waiting' ? waitingCount : (counts[c.id] ?? 0)}</span>
            </button>
          ))}
        </div>

        <div className="out-head-acts">
          <button type="button" className="bl-btn" onClick={() => setImaging(!imaging)} aria-expanded={imaging}>
            New image
          </button>
          <button type="button" className="bl-btn" onClick={() => setHanding(!handing)} aria-expanded={handing}>
            Hand off
          </button>
          <button type="button" className="bl-btn" onClick={() => picker.current?.click()}>
            Add files
          </button>
          <input
            ref={picker}
            type="file"
            multiple
            hidden
            onChange={(e) => {
              const files = Array.from(e.target.files ?? [])
              e.target.value = ''
              if (files.length) void addFiles(files, 'picker')
            }}
          />
          {confirming ? (
            <>
              <button
                type="button"
                className="bl-btn out-danger"
                onClick={() => {
                  clear()
                  setConfirming(false)
                  useOutputs.getState().say('All outputs deleted')
                }}
              >
                Delete all {items.length}
              </button>
              <button type="button" className="bl-btn" onClick={() => setConfirming(false)}>
                Keep
              </button>
            </>
          ) : (
            <button type="button" className="bl-btn" disabled={!items.length} onClick={() => setConfirming(true)}>
              Clear all
            </button>
          )}
          <button type="button" className="bl-btn" onClick={() => setOpen(false)} aria-label="Close outputs">
            Close
          </button>
        </div>
      </header>

      <main className="out-main">
        {imaging && <ImageForm onClose={() => setImaging(false)} />}
        {handing && <HandoffForm onClose={() => setHanding(false)} />}
        {filter === 'waiting' ? (
          <HandoffList />
        ) : (
          <>
            {filter === 'all' && !query && <HandoffList onlyWaiting />}
            {!loaded ? (
              <p className="out-empty">Loading outputs…</p>
            ) : items.length === 0 ? (
              <div className="out-empty">
                <h2>No outputs yet</h2>
                <p>Every answer MONDAY finishes is saved here automatically, with the question that produced it.</p>
                <p>
                  You can also drop files anywhere on this page, use <b>Add files</b>, or press <kbd>Ctrl</kbd>+<kbd>V</kbd>{' '}
                  to paste an image copied from another app.
                </p>
              </div>
            ) : shown.length === 0 ? (
              <div className="out-empty">
                <p>Nothing matches{query ? ` “${query}”` : ''} in this filter.</p>
                <button
                  type="button"
                  className="bl-btn"
                  onClick={() => {
                    setQuery('')
                    setFilter('all')
                  }}
                >
                  Show everything
                </button>
              </div>
            ) : (
              <div className="out-grid">
                {shown.map((o) => (
                  <Card key={o.id} o={o} />
                ))}
              </div>
            )}
          </>
        )}
      </main>

      {dragging && <div className="out-drop">Drop to add to outputs</div>}
      {detail && <Detail key={detail.id} o={detail} />}
    </div>
  )
}

/* -------------------------------------------------------------------- root */

const editable = (t: EventTarget | null) => {
  const el = t as HTMLElement | null
  return !!el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable)
}

/**
 * Always mounted. Loads the archive once, listens for pasted and dropped files
 * anywhere in the app, and shows the page and its toast.
 */
export function Outputs() {
  const open = useOutputs((s) => s.open)
  const toast = useOutputs((s) => s.toast)

  useEffect(() => {
    void useOutputs.getState().load()

    // Ctrl+V anywhere: images and files always land here, so an image copied
    // out of ChatGPT can be pasted straight onto the HUD. Plain text only
    // counts while the page is open — on the HUD it is far more likely to be
    // headed for the chat box, which handles its own paste.
    const onPaste = (e: ClipboardEvent) => {
      if (editable(e.target)) return
      const dt = e.clipboardData
      if (!dt) return
      const files = Array.from(dt.files)
      if (files.length) {
        e.preventDefault()
        void addFiles(files, 'paste')
        return
      }
      if (useOutputs.getState().open) {
        const text = dt.getData('text/plain')
        if (text.trim()) {
          e.preventDefault()
          addPastedText(text)
        }
      }
    }

    // A file dropped on the HUD would otherwise make the browser navigate to
    // it and throw the session away. Catch it and file it instead.
    const onDragOver = (e: globalThis.DragEvent) => {
      if (e.dataTransfer && Array.from(e.dataTransfer.types).includes('Files')) e.preventDefault()
    }
    const onDrop = (e: globalThis.DragEvent) => {
      if (e.defaultPrevented) return // the page handled it
      const files = Array.from(e.dataTransfer?.files ?? [])
      if (!files.length) return
      e.preventDefault()
      void addFiles(files, 'drop')
    }

    window.addEventListener('paste', onPaste)
    window.addEventListener('dragover', onDragOver)
    window.addEventListener('drop', onDrop)
    return () => {
      window.removeEventListener('paste', onPaste)
      window.removeEventListener('dragover', onDragOver)
      window.removeEventListener('drop', onDrop)
    }
  }, [])

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      const s = useOutputs.getState()
      if (s.detail) s.setDetail(null)
      else s.setOpen(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open])

  return (
    <>
      {open && <Page />}
      {toast && (
        <div className="out-toast" role="status">
          {toast}
        </div>
      )}
    </>
  )
}
