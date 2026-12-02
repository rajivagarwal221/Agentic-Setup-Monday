import { useEffect, useMemo, useRef } from 'react'
import { useActivity, groupTurns, type MondayEvent } from '../lib/activity'
import { useOutputs } from '../lib/outputs'
import { BACKEND } from '../config'
import { Markdown } from './Markdown'

/**
 * The Activity drawer: every turn as typed regions, the way Claude Code shows
 * one. You, the lane that took it, the streamed answer, each tool call with
 * its input and result folded inside, then tokens, time and cost.
 *
 * All model and tool text goes through React as text nodes (or the Markdown
 * renderer, which builds elements), never innerHTML.
 */

export function ActivityButton() {
  const open = useActivity((s) => s.open)
  const setOpen = useActivity((s) => s.setOpen)
  return (
    <button
      type="button"
      className="out-open act-open"
      onClick={() => setOpen(!open)}
      aria-expanded={open}
      title="What Monday did, step by step"
    >
      Activity
    </button>
  )
}

function fmtNum(n: unknown) {
  return typeof n === 'number' ? n.toLocaleString() : '—'
}

function clockTime(ts: number) {
  return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
}

function Usage({ d }: { d: Record<string, any> }) {
  const parts = [`${fmtNum(d.in)} in`, `${fmtNum(d.out)} out`]
  if (typeof d.ms === 'number') parts.push(`${(d.ms / 1000).toFixed(1)}s`)
  if (typeof d.costUsd === 'number') parts.push(`$${d.costUsd.toFixed(4)} plan-equivalent`)
  return <div className="act-usage">{parts.join(' · ')}</div>
}

function ToolCall({ use, events }: { use: MondayEvent; events: MondayEvent[] }) {
  const id = use.data.id as string
  const result = events.find((e) => e.type === 'tool_result' && e.data.tool_use_id === id)
  // A subagent's own events hang off the tool call that started it.
  const children = events.filter((e) => e.parent === id && e.type !== 'tool_result')
  const state = !result ? 'running' : result.data.is_error ? 'error' : 'ok'
  let input = ''
  try {
    input = JSON.stringify(use.data.input ?? {}, null, 2)
  } catch {
    input = String(use.data.input)
  }
  return (
    <details className={`act-tool act-tool-${state}`}>
      <summary>
        <span className="act-tool-mark" aria-hidden>
          {state === 'running' ? '◌' : state === 'error' ? '✕' : '✓'}
        </span>
        <span className="act-tool-name">{String(use.data.name ?? 'tool')}</span>
        <span className="act-tool-state">
          {state}
          {typeof result?.data.ms === 'number' ? ` · ${(result.data.ms / 1000).toFixed(1)}s` : ''}
        </span>
      </summary>
      <div className="act-tool-body">
        <div className="act-label">Input</div>
        <pre className="act-pre">{input}</pre>
        {children.length > 0 && <Events events={children} all={events} />}
        {result && (
          <>
            <div className="act-label">
              Result{result.data.truncated ? ' (clipped; the full text is in the raw log)' : ''}
            </div>
            <pre className="act-pre">{String(result.data.content ?? '') || '(empty)'}</pre>
          </>
        )}
      </div>
    </details>
  )
}

/** What the brain did: remembered, forgot, filed a conversation, or tidied up. */
function MemoryLine({ d }: { d: Record<string, any> }) {
  const list = (x: unknown) => (Array.isArray(x) ? (x as string[]) : [])
  let head = ''
  let items: string[] = []
  if (d.action === 'remembered') {
    head = d.from === 'hermes' ? 'remembered, from Hermes' : 'remembered'
    items = list(d.items)
  } else if (d.action === 'forgot') {
    head = list(d.items).length ? 'forgot' : 'nothing matched to forget'
    items = list(d.items)
  } else if (d.action === 'refused') head = 'not kept: it looked like a password, key or card number'
  else if (d.action === 'kept') head = 'nothing deleted: clearing all memory is on the Memory page'
  else if (d.action === 'learned') {
    const a = list(d.added).length
    const u = list(d.updated).length
    const r = list(d.removed).length
    head = a + u + r ? `filed the conversation: ${a} new, ${u} updated, ${r} outdated` : 'filed the conversation: nothing new to keep'
    items = [...list(d.added), ...list(d.updated)]
  } else if (d.action === 'reflected') {
    head = `tidied memory: ${d.merged ?? 0} merged, ${d.dropped ?? 0} dropped, ${list(d.patterns).length} patterns noticed`
    items = list(d.patterns)
  }
  return (
    <div className="act-mem">
      <div className="act-route">
        <span className="out-chip">memory</span>
        <span className="act-route-model">
          {head}
          {d.lane ? ` · ${String(d.lane)}` : ''}
        </span>
      </div>
      {items.length > 0 && (
        <ul className="act-mem-items">
          {items.slice(0, 6).map((t, i) => (
            <li key={i}>{t}</li>
          ))}
        </ul>
      )}
    </div>
  )
}

/** Renders one level of the tree: top-level events, or a subagent's. */
function Events({ events, all }: { events: MondayEvent[]; all: MondayEvent[] }) {
  return (
    <>
      {events.map((e, i) => {
        const k = e.id ?? `live-${e.data?.key ?? i}`
        switch (e.type) {
          case 'user_message':
            return (
              <div key={k} className="act-you">
                <span className="act-who">
                  {e.data.from === 'hermes'
                    ? 'Hermes'
                    : e.data.from === 'plan'
                      ? 'Plan'
                      : e.data.from === 'image'
                        ? 'Image'
                        : e.data.from === 'monday'
                          ? 'Monday'
                          : 'You'}
                </span>
                <span className="act-you-text">{String(e.data.text ?? '')}</span>
              </div>
            )
          case 'routing_decision':
            return (
              <div key={k} className="act-route" title={String(e.data.reason ?? '')}>
                <span className="out-chip">{String(e.data.lane ?? '?')}</span>
                <span className="act-route-model">{String(e.data.model ?? '')}</span>
              </div>
            )
          case 'assistant_text':
            return <Markdown key={k} className={e.live ? 'act-text act-live' : 'act-text'} text={String(e.data.text ?? '')} />
          case 'tool_use':
            return <ToolCall key={k} use={e} events={all} />
          case 'usage':
            return <Usage key={k} d={e.data} />
          case 'plan':
            return (
              <div key={k} className="act-route">
                <span className="out-chip">plan</span>
                <span className="act-route-model">
                  {Array.isArray(e.data.steps) ? `${e.data.steps.length} steps: ${e.data.steps.map((s: { tool: string }) => s.tool).join(' → ')}` : ''}
                </span>
              </div>
            )
          case 'step_status':
            return (
              <div key={k} className={`act-step act-step-${e.data.state}`}>
                step {String(e.data.id)} · {String(e.data.tool)} · {String(e.data.state)}
                {e.data.reason ? ` · ${String(e.data.reason).slice(0, 120)}` : ''}
              </div>
            )
          case 'handoff':
            return (
              <div key={k} className="act-route">
                <span className="out-chip">{String(e.data.app)}</span>
                <span className="act-route-model">{e.data.kind === 'image' ? 'image job opened' : 'handoff opened'} · prompt copied</span>
              </div>
            )
          case 'image_generated':
            return (
              <div key={k} className="act-route">
                <span className="out-chip">image</span>
                <span className="act-route-model">from {String(e.data.model)} · {String(e.data.path).split(/[\\/]/).pop()}</span>
              </div>
            )
          case 'memory':
            return <MemoryLine key={k} d={e.data} />
          case 'phone_call':
            return (
              <div key={k} className="act-route">
                <span className="out-chip">call</span>
                <span className="act-route-model">
                  rang your phone: “{String(e.data.message ?? '')}”
                  {typeof e.data.left === 'number' ? ` · ${e.data.left} left today` : ''}
                </span>
              </div>
            )
          case 'output_saved':
            return (
              <div key={k} className="act-step">
                saved to Outputs{e.data.title ? `: ${String(e.data.title)}` : ''}
              </div>
            )
          case 'cancelled':
            return (
              <div key={k} className="act-flag act-stopped">
                Stopped
              </div>
            )
          case 'error':
            return (
              <div key={k} className="act-flag act-err" role="alert">
                {String(e.data.message ?? 'Something went wrong.')}
              </div>
            )
          default:
            return null
        }
      })}
    </>
  )
}

export function Activity() {
  const open = useActivity((s) => s.open)
  const setOpen = useActivity((s) => s.setOpen)
  const events = useActivity((s) => s.events)
  const loading = useActivity((s) => s.loading)
  const error = useActivity((s) => s.error)
  const loadHistory = useActivity((s) => s.loadHistory)
  const body = useRef<HTMLDivElement>(null)
  const turns = useMemo(() => groupTurns(events), [events])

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

  // Follow the newest event, unless the reader has scrolled up to look back.
  useEffect(() => {
    const el = body.current
    if (!el) return
    if (el.scrollHeight - el.scrollTop - el.clientHeight < 160) el.scrollTop = el.scrollHeight
  }, [events, open])

  if (!open) return null

  return (
    <aside className="act-drawer" aria-label="Activity">
      <span className="pk pk-tl" />
      <span className="pk pk-bl" />
      <header className="act-head">
        <h2>Activity</h2>
        <span className="out-count">{turns.length}</span>
        <div className="act-head-acts">
          <button type="button" className="bl-btn" onClick={() => void loadHistory()} disabled={loading}>
            {loading ? 'Loading…' : 'Reload'}
          </button>
          <button type="button" className="bl-btn" onClick={() => setOpen(false)} aria-label="Close activity">
            Close
          </button>
        </div>
      </header>

      <div className="act-body" ref={body}>
        {BACKEND !== 'bridge' && (
          <p className="act-note">
            Activity is recorded by the bridge. Monday is talking to the API directly, so there is nothing to show.
          </p>
        )}
        {error && (
          <div className="act-flag act-err" role="alert">
            Could not load history from the bridge: {error}.{' '}
            <button type="button" className="act-link" onClick={() => void loadHistory()}>
              Retry
            </button>
          </div>
        )}
        {loading && turns.length === 0 && <p className="act-note">Loading history…</p>}
        {!loading && turns.length === 0 && BACKEND === 'bridge' && !error && (
          <p className="act-note">
            Nothing yet. Ask Monday something and every step shows up here: the lane that took it, the answer as it
            streams, each tool call and what it cost. Everything is also kept in data/monday.db.
          </p>
        )}
        {turns.map((t) => {
          const top = t.events.filter((e) => e.parent === null)
          const first = t.events[0]
          return (
            <section key={t.id} className="act-turn">
              <div className="act-time">{first ? clockTime(first.ts) : ''}</div>
              <Events events={top} all={t.events} />
            </section>
          )
        })}
      </div>
    </aside>
  )
}
