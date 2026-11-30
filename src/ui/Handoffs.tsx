import { useState } from 'react'
import { useHandoffs, waitingHandoffs, HANDOFF_APPS, type Handoff } from '../lib/handoffs'
import { sendPlan as sendBridge, requestImagePrompt } from '../lib/bridge'
import { useOutputs } from '../lib/outputs'
import { useStore } from '../store'
import { BRIDGE_HTTP_URL } from '../config'

/**
 * Handoffs and image jobs on the Outputs page.
 *
 * A handoff card is one prompt you are finishing in another app: open it
 * again, attach or fix the chat link, paste a text answer back, or mark it
 * done. An image job (phase 7) is the same card with the image on it: every
 * version (downloaded, pasted, finished in Canva), its chat link, and the
 * buttons to download it, run the prompt again, or finish it in Canva.
 * Downloads and copied chat links attach themselves while a job waits.
 */

const send = (msg: { type: string } & Record<string, unknown>) =>
  sendBridge(msg).catch((err) => useOutputs.getState().say(err instanceof Error ? err.message : String(err)))

const fileUrl = (id: string, n: number, download = false) =>
  `${BRIDGE_HTTP_URL}/handoff-file?id=${encodeURIComponent(id)}&n=${n}${download ? '&download=1' : ''}`

const SOURCE_LABEL: Record<string, string> = { chatgpt: 'ChatGPT', gemini: 'Gemini', canva: 'Canva', claude_web: 'Claude', paste: 'pasted' }

function ago(ts: number) {
  const s = Math.round((Date.now() - ts) / 1000)
  if (s < 60) return 'just now'
  if (s < 3600) return `${Math.round(s / 60)} min ago`
  if (s < 86400) return `${Math.round(s / 3600)} h ago`
  return new Date(ts).toLocaleDateString()
}

function readAsDataUrl(f: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader()
    r.onload = () => resolve(String(r.result))
    r.onerror = () => reject(r.error ?? new Error('could not read the file'))
    r.readAsDataURL(f)
  })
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

const ASPECTS = ['1:1', '4:5', '3:2', '16:9', '9:16']

/**
 * Phase 7, steps 1–3: a few answers about the image, a prompt written by the
 * cheapest working model for you to edit, then the app (or both).
 */
export function ImageForm({ onClose }: { onClose: () => void }) {
  const draft = useStore((s) => s.draft)
  const [brief, setBrief] = useState({ subject: draft, style: '', aspect: '1:1', text: '', use: '' })
  const [prompt, setPrompt] = useState('')
  const [lane, setLane] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const field = (k: keyof typeof brief) => ({
    value: brief[k],
    onChange: (e: { target: { value: string } }) => setBrief({ ...brief, [k]: e.target.value }),
  })

  const write = async () => {
    setBusy(true)
    setError(null)
    try {
      const r = await requestImagePrompt(brief)
      setPrompt(r.prompt)
      setLane(r.lane)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }
  const create = (apps: string[]) => {
    void send({ type: 'image_create', prompt: prompt.trim(), apps })
    onClose()
  }

  return (
    <div className="hand-form image-form">
      <div className="act-label">New image</div>
      <label className="plan-todo">
        <span>What is it of?</span>
        <input type="text" {...field('subject')} placeholder="A chai stall on Marine Drive in the monsoon" autoFocus />
      </label>
      <div className="image-grid">
        <label className="plan-todo">
          <span>Style</span>
          <input type="text" {...field('style')} placeholder="watercolour, photo, flat vector…" />
        </label>
        <label className="plan-todo">
          <span>Shape</span>
          <select className="lane-pick" {...field('aspect')}>
            {ASPECTS.map((a) => (
              <option key={a} value={a}>
                {a}
              </option>
            ))}
          </select>
        </label>
        <label className="plan-todo">
          <span>Text in the image (exact words)</span>
          <input type="text" {...field('text')} placeholder="none" />
        </label>
        <label className="plan-todo">
          <span>Where it will be used</span>
          <input type="text" {...field('use')} placeholder="Instagram post, slide, poster…" />
        </label>
      </div>
      <div className="hand-form-row">
        <button type="button" className="bl-btn" disabled={!brief.subject.trim() || busy} onClick={() => void write()}>
          {busy ? 'Writing the prompt…' : prompt ? 'Write it again' : 'Write the prompt'}
        </button>
        <button type="button" className="bl-btn" onClick={onClose}>
          Cancel
        </button>
      </div>
      {error && (
        <p className="act-flag act-err" role="alert">
          {error}
        </p>
      )}
      {prompt && (
        <>
          <div className="act-label">Prompt{lane ? ` · written by ${lane}` : ''} · edit it before you send it</div>
          <textarea className="plan-input" rows={5} value={prompt} onChange={(e) => setPrompt(e.target.value)} aria-label="Image prompt" />
          <div className="hand-form-row">
            <button type="button" className="bl-btn" disabled={!prompt.trim()} onClick={() => create(['chatgpt'])}>
              Create in ChatGPT
            </button>
            <button type="button" className="bl-btn" disabled={!prompt.trim()} onClick={() => create(['gemini'])}>
              Create in Gemini
            </button>
            <button type="button" className="bl-btn" disabled={!prompt.trim()} onClick={() => create(['chatgpt', 'gemini'])}>
              Create in both
            </button>
          </div>
          <p className="hand-hint">The prompt is copied and the app opens. You paste it, press Enter and download the image; it comes back here.</p>
        </>
      )}
    </div>
  )
}

function HandoffCard({ h, others }: { h: Handoff; others: Handoff[] }) {
  const [link, setLink] = useState('')
  const [pasted, setPasted] = useState('')
  const [dropping, setDropping] = useState(false)
  const setDraft = useStore((s) => s.setDraft)
  const waiting = h.status === 'waiting'
  const image = h.kind === 'image'
  const latest = h.files.length - 1

  const attach = async (files: FileList | File[]) => {
    for (const f of Array.from(files)) {
      if (image && !f.type.startsWith('image/')) {
        useOutputs.getState().say('An image job only takes images.')
        continue
      }
      try {
        void send({ type: 'handoff_attach', id: h.id, name: f.name || 'pasted.png', dataUrl: await readAsDataUrl(f) })
      } catch (err) {
        useOutputs.getState().say(err instanceof Error ? err.message : String(err))
      }
    }
  }

  return (
    <article
      className={`hand-card hand-${h.status}${image ? ' hand-image' : ''}${dropping ? ' hand-dropping' : ''}`}
      onDragOver={(e) => {
        if (!e.dataTransfer.types.includes('Files')) return
        e.preventDefault()
        e.stopPropagation()
        setDropping(true)
      }}
      onDragLeave={() => setDropping(false)}
      onDrop={(e) => {
        if (!e.dataTransfer.files.length) return
        e.preventDefault()
        e.stopPropagation()
        setDropping(false)
        void attach(e.dataTransfer.files)
      }}
      onPaste={(e) => {
        const files = Array.from(e.clipboardData.files)
        if (!files.length) return
        e.preventDefault()
        e.stopPropagation()
        void attach(files)
      }}
    >
      <header className="hand-head">
        <span className="out-chip">{h.label}</span>
        {image && <span className="hand-kind">image</span>}
        <span className="hand-id">#{h.id}</span>
        <span className="hand-status">
          {h.finishing === 'canva' ? 'finishing in Canva' : waiting ? (image ? 'waiting for the image' : 'waiting for you') : h.status}
        </span>
        <span className="hand-time">{ago(h.created)}</span>
      </header>

      {image && latest >= 0 && (
        <a className="hand-thumb" href={fileUrl(h.id, latest)} target="_blank" rel="noreferrer noopener" title="Open full size">
          <img src={fileUrl(h.id, latest)} alt={h.prompt.slice(0, 120)} loading="lazy" />
        </a>
      )}
      {image && latest < 0 && <div className="hand-drop">Download it in {h.label}, or paste or drop the image here.</div>}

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
              placeholder={image && !waiting ? `Add the ${h.label} chat link? (or copy it; Monday notices)` : `Paste the ${h.label} chat link (or just copy it; Monday notices)`}
              value={link}
              onChange={(e) => setLink(e.target.value)}
              aria-label="Chat link"
            />
            <button type="submit" className="bl-btn" disabled={!link.trim()}>
              Attach
            </button>
          </form>
        )}
        {h.canva_url && (
          <a className="hand-link" href={h.canva_url} target="_blank" rel="noreferrer noopener">
            Open Canva design
          </a>
        )}
      </div>

      {h.files.length > 0 && (
        <ul className="hand-files">
          {h.files.map((f, i) => (
            <li key={f.path}>
              <span>
                {f.name}
                {f.source ? ` · ${SOURCE_LABEL[f.source] ?? f.source}` : ''}
              </span>
              <a href={fileUrl(h.id, i, true)} download={f.name}>
                download
              </a>
              {others.length > 0 && (
                <select
                  className="lane-pick"
                  value=""
                  aria-label={`Move ${f.name} to another job`}
                  onChange={(e) => e.target.value && void send({ type: 'handoff_move', id: h.id, index: i, to: e.target.value })}
                >
                  <option value="">move to…</option>
                  {others.map((o) => (
                    <option key={o.id} value={o.id}>
                      #{o.id} {o.label}
                    </option>
                  ))}
                </select>
              )}
            </li>
          ))}
        </ul>
      )}

      {waiting && !image && (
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
        {image && (
          <>
            <button type="button" className="bl-btn" onClick={() => void send({ type: 'handoff_rerun', id: h.id })}>
              Re-run in {h.label}
            </button>
            {latest >= 0 && (
              <button type="button" className="bl-btn" onClick={() => void send({ type: 'handoff_canva', id: h.id })}>
                Finish in Canva
              </button>
            )}
            <button
              type="button"
              className="bl-btn"
              title="Put the prompt into the chat box"
              onClick={() => {
                setDraft(`Image prompt (${h.label}${h.chat_url ? `, ${h.chat_url}` : ''}):\n${h.prompt}\n\n`)
                useOutputs.getState().setOpen(false)
                setTimeout(() => document.getElementById('composer')?.focus(), 50)
              }}
            >
              Use in chat
            </button>
          </>
        )}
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
        <button
          type="button"
          className="bl-btn out-danger"
          title="Forget this job. Its files stay in Outputs and data/outputs."
          onClick={() => void send({ type: 'handoff_remove', id: h.id })}
        >
          Delete
        </button>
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
  const images = Object.values(all).filter((h) => h.kind === 'image')

  // "Create in both" jobs sit side by side, so the two results can be compared.
  const rows: Handoff[][] = []
  const placed = new Set<string>()
  for (const h of list) {
    if (placed.has(h.id)) continue
    const pair = h.group ? list.filter((x) => x.group === h.group) : [h]
    pair.forEach((x) => placed.add(x.id))
    rows.push(pair)
  }

  return (
    <section className="hand-list" aria-label="Handoffs">
      <div className="hand-list-head">
        <span className="act-label">{onlyWaiting ? `Waiting for you · ${list.length}` : 'Handoffs and image jobs'}</span>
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
          Nothing here yet. Use <b>New image</b> to make an image in ChatGPT or Gemini, or <b>Hand off</b> to open an app with a
          prompt ready to paste. Files you download while one is waiting come back here.
        </p>
      ) : (
        <div className="hand-grid">
          {rows.map((row) =>
            row.length > 1 ? (
              <div key={row[0].group ?? row[0].id} className="hand-pair">
                {row.map((h) => (
                  <HandoffCard key={h.id} h={h} others={images.filter((o) => o.id !== h.id)} />
                ))}
              </div>
            ) : (
              <HandoffCard key={row[0].id} h={row[0]} others={row[0].kind === 'image' ? images.filter((o) => o.id !== row[0].id) : []} />
            ),
          )}
        </div>
      )}
    </section>
  )
}
