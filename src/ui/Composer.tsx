import { useEffect, useRef } from 'react'
import { useStore } from '../store'
import { useLanes } from '../lib/lanes'
import { sendPlan } from '../lib/bridge'
import { usePlans } from '../lib/plans'

/**
 * The text box. Typing is the same turn as speaking: Enter hands the text to
 * App's respond(), exactly as a finished utterance does, so a typed question
 * interrupts him, streams, speaks and is saved to Outputs like any other.
 *
 * Shift+Enter is a new line. It grows to five lines and then scrolls, which is
 * what a reply pasted in from the Outputs page needs.
 */
export function Composer({ onSend, onStop }: { onSend: (text: string) => void; onStop: () => void }) {
  const draft = useStore((s) => s.draft)
  const setDraft = useStore((s) => s.setDraft)
  const phase = useStore((s) => s.phase)
  const box = useRef<HTMLTextAreaElement>(null)
  const lanes = useLanes((s) => s.lanes)
  const choice = useLanes((s) => s.choice)
  const setChoice = useLanes((s) => s.setChoice)
  const last = useLanes((s) => s.last)
  const ready = phase !== 'offline' && phase !== 'boot'
  // Stop is offered whenever a turn is in flight, typed or spoken.
  const busy = phase === 'thinking' || phase === 'tooling' || phase === 'speaking'

  // Auto-grow to the content, capped by max-height in CSS.
  useEffect(() => {
    const el = box.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${el.scrollHeight}px`
  }, [draft])

  const send = () => {
    const text = draft.trim()
    if (!text || !ready) return
    setDraft('')
    onSend(text)
  }

  return (
    <form
      className="composer"
      onSubmit={(e) => {
        e.preventDefault()
        send()
      }}
    >
      {last && (
        <div className="route-chip" title={last.reason} aria-live="polite">
          <span className="route-arrow" aria-hidden>
            →
          </span>
          {last.lane}
          {last.model ? ` · ${last.model}` : ''}
          <span className="route-by">{last.by === 'override' ? 'your pick' : last.by}</span>
        </div>
      )}
      {lanes.length > 0 && (
        <select
          className="lane-pick"
          value={choice}
          onChange={(e) => setChoice(e.target.value)}
          aria-label="Which lane answers"
          title="Auto lets the router choose; pick a lane to force it"
        >
          <option value="auto">Auto</option>
          {lanes.map((l) => (
            <option key={l.id} value={l.id} disabled={!l.available}>
              {l.label}
              {l.available ? (l.model && l.id !== 'claude-cli' ? ` (${l.model})` : '') : ` (${l.why})`}
            </option>
          ))}
        </select>
      )}
      <textarea
        id="composer"
        ref={box}
        rows={1}
        value={draft}
        disabled={!ready}
        placeholder={ready ? 'Type to Monday · Enter to send' : 'Power on to type'}
        aria-label="Message Monday"
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault()
            send()
          }
        }}
      />
      {busy && (
        <button type="button" className="bl-btn composer-stop" onClick={onStop} title="Stop the answer in progress">
          Stop
        </button>
      )}
      <button type="submit" className="bl-btn" disabled={!ready || !draft.trim()}>
        Send
      </button>
      <button
        type="button"
        className="bl-btn composer-plan"
        disabled={!ready || !draft.trim()}
        title="Turn this into a step-by-step plan you approve before it runs"
        onClick={() => {
          const task = draft.trim()
          if (!task) return
          setDraft('')
          sendPlan({ type: 'plan_create', task }).catch((err) =>
            usePlans.getState().setError(err instanceof Error ? err.message : String(err)),
          )
        }}
      >
        Plan
      </button>
    </form>
  )
}
