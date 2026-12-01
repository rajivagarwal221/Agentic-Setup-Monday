import { useEffect, useMemo, useState } from 'react'
import { useBrain, type Memory as MemoryRow, type MemoryKind } from '../lib/memory'
import { useOutputs } from '../lib/outputs'
import { BACKEND } from '../config'

/**
 * The Memory page: everything Monday knows about you, grouped the way you
 * would think of it, and every conversation it has summarised. Edit a line,
 * change how much it matters, delete it, or add one yourself. Nothing here is
 * hidden from you: this is the whole of what Monday remembers.
 */

const GROUPS: { kind: MemoryKind; label: string; hint: string }[] = [
  { kind: 'rule', label: 'How you want Monday to behave', hint: 'Rules from your corrections. Always followed.' },
  { kind: 'person', label: 'People', hint: '' },
  { kind: 'project', label: 'Projects and goals', hint: '' },
  { kind: 'preference', label: 'Preferences', hint: '' },
  { kind: 'fact', label: 'About you', hint: '' },
  { kind: 'event', label: 'Events and dates', hint: '' },
  { kind: 'pattern', label: 'Patterns Monday noticed', hint: 'Found while tidying, across several conversations.' },
]

const ADDABLE: MemoryKind[] = ['fact', 'person', 'project', 'preference', 'rule', 'event']

const SOURCE: Record<string, string> = { you: 'you', conversation: 'heard', reflection: 'noticed', hermes: 'Hermes' }

function when(ts: number) {
  return new Date(ts).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
}

export function MemoryButton() {
  const open = useBrain((s) => s.open)
  const setOpen = useBrain((s) => s.setOpen)
  return (
    <button
      type="button"
      className="out-open act-open"
      onClick={() => setOpen(!open)}
      aria-expanded={open}
      title="What Monday remembers about you"
    >
      Memory
    </button>
  )
}

function Importance({ value, onChange, disabled }: { value: number; onChange: (v: number) => void; disabled: boolean }) {
  return (
    <span className="mem-imp" role="group" aria-label={`Importance ${value} of 5`}>
      {[1, 2, 3, 4, 5].map((n) => (
        <button
          key={n}
          type="button"
          className={n <= value ? 'mem-dot mem-dot-on' : 'mem-dot'}
          onClick={() => onChange(n)}
          disabled={disabled || n === value}
          aria-label={`Set importance to ${n}`}
          title={`Importance ${n}`}
        />
      ))}
    </span>
  )
}

function Row({ m }: { m: MemoryRow }) {
  const patch = useBrain((s) => s.patch)
  const remove = useBrain((s) => s.remove)
  const busy = useBrain((s) => s.busy) === String(m.id)
  const [editing, setEditing] = useState(false)
  const [text, setText] = useState(m.text)

  useEffect(() => {
    if (!editing) setText(m.text)
  }, [m.text, editing])

  const save = async () => {
    const t = text.trim()
    if (!t || t === m.text) return setEditing(false)
    if (await patch(m.id, { text: t })) setEditing(false)
  }

  return (
    <li className="mem-row">
      {editing ? (
        <div className="mem-edit">
          <textarea
            className="out-field"
            value={text}
            maxLength={280}
            rows={2}
            autoFocus
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault()
                void save()
              }
              if (e.key === 'Escape') {
                e.stopPropagation()
                setEditing(false)
              }
            }}
            aria-label="Memory text"
          />
          <div className="mem-acts">
            <button type="button" className="bl-btn" onClick={() => void save()} disabled={busy}>
              {busy ? 'Saving…' : 'Save'}
            </button>
            <button type="button" className="bl-btn" onClick={() => setEditing(false)} disabled={busy}>
              Cancel
            </button>
          </div>
        </div>
      ) : (
        <p className="mem-text">{m.text}</p>
      )}
      <div className="mem-meta">
        <Importance value={m.importance} onChange={(v) => void patch(m.id, { importance: v })} disabled={busy} />
        <span className="out-chip">{SOURCE[m.source] ?? m.source}</span>
        <span className="mem-dim" title={`Added ${when(m.created)}`}>
          {m.recalled ? `recalled ${m.recalled}×` : 'not recalled yet'}
        </span>
        {!editing && (
          <span className="mem-acts">
            <button type="button" className="bl-btn" onClick={() => setEditing(true)} disabled={busy}>
              Edit
            </button>
            <button
              type="button"
              className="bl-btn out-danger"
              onClick={() => void remove(m.id)}
              disabled={busy}
              aria-label={`Forget: ${m.text}`}
            >
              Forget
            </button>
          </span>
        )}
      </div>
    </li>
  )
}

export function Memory() {
  const s = useBrain()
  const { open, setOpen } = s
  const [draft, setDraft] = useState('')
  const [kind, setKind] = useState<MemoryKind>('fact')
  const [q, setQ] = useState('')

  // Esc closes, unless the Outputs page is on top: that owns Esc while open.
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || useOutputs.getState().open) return
      e.preventDefault()
      setOpen(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, setOpen])

  const shown = useMemo(() => {
    const needle = q.trim().toLowerCase()
    return needle
      ? s.memories.filter((m) => m.text.toLowerCase().includes(needle) || m.keywords.toLowerCase().includes(needle))
      : s.memories
  }, [s.memories, q])

  if (!s.open) return null

  const submit = async () => {
    const t = draft.trim()
    if (t.length < 3) return
    if (await s.add(t, kind)) setDraft('')
  }

  const clearAll = () => {
    if (window.confirm('Forget everything Monday knows about you, and every conversation summary? This cannot be undone.')) void s.clearAll()
  }

  return (
    <aside className="act-drawer mem-drawer" aria-label="Memory">
      <span className="pk pk-tl" />
      <span className="pk pk-bl" />
      <header className="act-head">
        <h2>Memory</h2>
        <span className="out-count">{s.memories.length}</span>
        <div className="act-head-acts">
          <button
            type="button"
            className="bl-btn"
            onClick={() => void s.reflect()}
            disabled={s.busy !== null || s.memories.length === 0}
            title="Merge duplicates, drop what is stale and look for patterns now"
          >
            {s.busy === 'reflect' ? 'Tidying…' : 'Tidy now'}
          </button>
          <button type="button" className="bl-btn" onClick={() => s.setOpen(false)} aria-label="Close memory">
            Close
          </button>
        </div>
      </header>

      <div className="act-body">
        {BACKEND !== 'bridge' ? (
          <p className="act-note">Memory is kept by the bridge. Monday is talking to the API directly, so it remembers nothing between conversations.</p>
        ) : (
          <>
            <form
              className="mem-add"
              onSubmit={(e) => {
                e.preventDefault()
                void submit()
              }}
            >
              <input
                className="out-field"
                value={draft}
                maxLength={280}
                onChange={(e) => setDraft(e.target.value)}
                placeholder="Tell Monday something to remember"
                aria-label="Something to remember"
              />
              <select className="out-field mem-kind" value={kind} onChange={(e) => setKind(e.target.value as MemoryKind)} aria-label="Kind">
                {ADDABLE.map((k) => (
                  <option key={k} value={k}>
                    {k}
                  </option>
                ))}
              </select>
              <button type="submit" className="bl-btn" disabled={draft.trim().length < 3 || s.busy !== null}>
                {s.busy === 'add' ? 'Keeping…' : 'Remember'}
              </button>
            </form>

            {s.notice && (
              <p className="act-note" role="status">
                {s.notice}
              </p>
            )}
            {s.error && (
              <div className="act-flag act-err" role="alert">
                {s.error}.{' '}
                <button type="button" className="act-link" onClick={() => void s.load()}>
                  Retry
                </button>
              </div>
            )}

            {s.memories.length > 6 && (
              <input
                className="out-field out-search"
                value={q}
                onChange={(e) => setQ(e.target.value)}
                placeholder="Search memories"
                aria-label="Search memories"
              />
            )}

            {s.loading && !s.loaded && <p className="act-note">Loading memory…</p>}
            {s.loaded && s.memories.length === 0 && (
              <p className="act-note">
                Monday does not know anything about you yet. Talk to it: after a few quiet minutes, or when you close
                Monday, it reads the conversation and keeps what is worth remembering here. Say "remember that …" to
                keep something at once, or add it above.
              </p>
            )}
            {s.loaded && s.memories.length > 0 && shown.length === 0 && <p className="act-note">Nothing matches "{q}".</p>}

            {GROUPS.map((g) => {
              const rows = shown.filter((m) => m.kind === g.kind)
              if (!rows.length) return null
              return (
                <section key={g.kind} className="mem-group">
                  <h3 className="mem-head">
                    {g.label} <span className="mem-dim">{rows.length}</span>
                  </h3>
                  {g.hint && <p className="mem-hint">{g.hint}</p>}
                  <ul className="mem-list">
                    {rows.map((m) => (
                      <Row key={m.id} m={m} />
                    ))}
                  </ul>
                </section>
              )
            })}

            {s.episodes.length > 0 && (
              <section className="mem-group">
                <h3 className="mem-head">
                  Conversations <span className="mem-dim">{s.episodes.length}</span>
                </h3>
                <ul className="mem-list">
                  {s.episodes.map((e) => (
                    <li key={e.id} className="mem-row">
                      <div className="mem-meta">
                        <span className="mem-dim">
                          {when(e.ended)} · {e.turns} {e.turns === 1 ? 'exchange' : 'exchanges'}
                        </span>
                        <span className="mem-acts">
                          <button
                            type="button"
                            className="bl-btn out-danger"
                            onClick={() => void s.removeEpisode(e.id)}
                            disabled={s.busy === `e${e.id}`}
                            aria-label="Forget this conversation summary"
                          >
                            Forget
                          </button>
                        </span>
                      </div>
                      <p className="mem-text">{e.summary}</p>
                      {e.topics && <p className="mem-hint">{e.topics}</p>}
                    </li>
                  ))}
                </ul>
              </section>
            )}

            {s.loaded && (s.memories.length > 0 || s.episodes.length > 0) && (
              <footer className="mem-foot">
                <span className="mem-dim">
                  {s.lastReflection ? `Last tidied ${when(s.lastReflection)}` : 'Not tidied yet: it happens about once a day while you are away.'}
                </span>
                <button type="button" className="bl-btn out-danger" onClick={clearAll} disabled={s.busy !== null}>
                  {s.busy === 'clear' ? 'Forgetting…' : 'Forget everything'}
                </button>
              </footer>
            )}
          </>
        )}
      </div>
    </aside>
  )
}
