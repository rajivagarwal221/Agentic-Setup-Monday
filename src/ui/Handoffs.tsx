import { useState } from 'react'
import { useHandoffs, waitingHandoffs, HANDOFF_APPS, type Handoff } from '../lib/handoffs'
import { sendPlan as sendBridge } from '../lib/bridge'
import { useOutputs } from '../lib/outputs'
import { useStore } from '../store'

/**
 * Handoff cards on the Outputs page. A card is one prompt you are finishing
 * in another app: open it again, attach or fix the chat link, paste a text
 * answer back, or mark it done. Downloads and copied chat links attach
 * themselves while a card is waiting.
 */

const send = (msg: { type: string } & Record<string, unknown>) =>
  sendBridge(msg).catch((err) => useOutputs.getState().say(err instanceof Error ? err.message : String(err)))

function ago(ts: number) {
  const s = Math.round((Date.now() - ts) / 1000)
  if (s < 60) return 'just now'
  if (s < 3600) return `${Math.round(s / 60)} min ago`
  if (s < 86400) return `${Math.round(s / 3600)} h ago`
  return new Date(ts).toLocaleDateString()
}

/** The "Hand off" form: pick an app, write or paste the prompt, open it. */
export function HandoffForm({ onClose }: { onClose: () => void }) {
  const draft = useStore((s) => s.draft)
  const [app, setApp] = useState<Handoff['app']>('chatgpt')
  const [prompt, setPrompt] = useState(draft)
  return (
    <form
      className="hand-form"
      onSubmit={(e) => {
        e.preventDefault()
        if (!prompt.trim()) return
        void send({ type: 'handoff_create', app, prompt: prompt.trim() })
        onClose()
      }}
    >
      <div className="hand-form-row">
        <select className="lane-pick" value={app} onChange={(e) => setApp(e.target.value as Handoff['app'])} aria-label="App to hand off to">
          {HANDOFF_APPS.map((a) => (
            <option key={a.id} value={a.id}>
              {a.label}
            </option>
          ))}
        </select>
        <span className="hand-hint">Monday copies the prompt and opens the app. You paste it and press Enter.</span>
      </div>
      <textarea
        className="plan-input"
        rows={4}
        value={prompt}
        placeholder="The finished prompt"
        aria-label="Prompt to hand off"
        onChange={(e) => setPrompt(e.target.value)}
        autoFocus
      />
      <div className="hand-form-row">
        <button type="submit" className="bl-btn" disabled={!prompt.trim()}>
          Copy and open
        </button>
        <button type="button" className="bl-btn" onClick={onClose}>
          Cancel
        </button>
      </div>
    </form>
  )
}

function HandoffCard({ h }: { h: Handoff }) {
  const [link, setLink] = useState('')
  const [pasted, setPasted] = useState('')
  const waiting = h.status === 'waiting'
  return (
    <article className={`hand-card hand-${h.status}`}>
      <header className="hand-head">
        <span className="out-chip">{h.label}</span>
        <span className="hand-id">#{h.id}</span>
        <span className="hand-status">{waiting ? 'waiting for you' : h.status}</span>
        <span className="hand-time">{ago(h.created)}</span>
      </header>
      <p className="hand-prompt" title={h.prompt}>
        {h.prompt}
      </p>
      {h.note && <p className="act-flag act-err">{h.note}</p>}

      <div className="hand-row">
        {h.chat_url ? (
          <>
            <a className="hand-link" href={h.chat_url} target="_blank" rel="noreferrer noopener">
              Open {h.label} chat
            </a>
            <span className="hand-kind" title={h.chat_link_kind === 'share' ? 'Anyone with the link can open it' : 'Opens only while you are logged in'}>
              {h.chat_link_kind === 'share' ? 'share link' : 'private link'}
            </span>
            <button type="button" className="bl-btn" onClick={() => void navigator.clipboard?.writeText(h.chat_url!).catch(() => {})}>
              Copy link
            </button>
            <button type="button" className="bl-btn" onClick={() => void send({ type: 'handoff_link', id: h.id, url: null })}>
              Remove link
            </button>
          </>
        ) : (
          <form
            className="hand-inline"
            onSubmit={(e) => {
              e.preventDefault()
              if (link.trim()) void send({ type: 'handoff_link', id: h.id, url: link.trim() })
              setLink('')
            }}
          >
            <input
              type="url"
              className="plan-input plan-line plan-mono"
              placeholder={`Paste the ${h.label} chat link (or just copy it; Monday notices)`}
              value={link}
              onChange={(e) => setLink(e.target.value)}
              aria-label="Chat link"
            />
            <button type="submit" className="bl-btn" disabled={!link.trim()}>
              Attach
            </button>
          </form>
        )}
      </div>

      {h.files.length > 0 && (
        <ul className="hand-files">
          {h.files.map((f) => (
            <li key={f.path}>{f.name}</li>
          ))}
        </ul>
      )}

      {waiting && (
        <form
          className="hand-inline"
          onSubmit={(e) => {
            e.preventDefault()
            if (pasted.trim()) void send({ type: 'handoff_result', id: h.id, text: pasted })
            setPasted('')
          }}
        >
          <textarea
            className="plan-input"
            rows={2}
            placeholder="Got a text answer? Paste it here to save it to Outputs."
            value={pasted}
            onChange={(e) => setPasted(e.target.value)}
            aria-label="Paste the result"
          />
          <button type="submit" className="bl-btn" disabled={!pasted.trim()}>
            Save result
          </button>
        </form>
      )}

      <footer className="hand-acts">
        <button type="button" className="bl-btn" onClick={() => void send({ type: 'handoff_reopen', id: h.id })}>
          {h.chat_url ? 'Copy prompt, open chat' : 'Copy prompt, open again'}
        </button>
        {waiting ? (
          <>
            <button type="button" className="bl-btn" onClick={() => void send({ type: 'handoff_status', id: h.id, status: 'done' })}>
              Mark done
            </button>
            <button type="button" className="bl-btn out-danger" onClick={() => void send({ type: 'handoff_status', id: h.id, status: 'cancelled' })}>
              Cancel
            </button>
          </>
        ) : (
          <button type="button" className="bl-btn" onClick={() => void send({ type: 'handoff_status', id: h.id, status: 'waiting' })}>
            Wait for more
          </button>
        )}
      </footer>
    </article>
  )
}

/** The cards. `onlyWaiting` is the strip at the top of All; otherwise every handoff. */
export function HandoffList({ onlyWaiting = false }: { onlyWaiting?: boolean }) {
  const all = useHandoffs((s) => s.handoffs)
  const watch = useHandoffs((s) => s.watch)
  const list = onlyWaiting ? waitingHandoffs(all) : Object.values(all).sort((a, b) => b.updated - a.updated)
  if (onlyWaiting && list.length === 0) return null
  return (
    <section className="hand-list" aria-label="Handoffs">
      <div className="hand-list-head">
        <span className="act-label">{onlyWaiting ? `Waiting for you · ${list.length}` : 'Handoffs'}</span>
        {waitingHandoffs(all).length > 0 && (
          <label className="hand-pause">
            <input
              type="checkbox"
              checked={!watch.clipboardPaused}
              onChange={(e) => void send({ type: 'handoff_pause', paused: !e.target.checked })}
            />
            Watch the clipboard for chat links
          </label>
        )}
      </div>
      {list.length === 0 ? (
        <p className="act-note">
          No handoffs yet. Use <b>Hand off</b> to open ChatGPT, Gemini, Claude or Canva with a prompt ready to paste.
          Files you download while one is waiting come back here.
        </p>
      ) : (
        <div className="hand-grid">
          {list.map((h) => (
            <HandoffCard key={h.id} h={h} />
          ))}
        </div>
      )}
    </section>
  )
}
