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
  const picker = useRef<HTMLDetailsElement>(null)
  const selected = lanes.find((lane) => lane.id === choice)?.label ?? 'Auto'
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
      {lanes.length > 0 && (
        <details
          className="model-picker"
          ref={picker}
          onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false
          }}
          onKeyDown={(event) => {
            if (event.key !== 'Escape' || !event.currentTarget.open) return
            event.preventDefault()
            event.stopPropagation()
            event.currentTarget.querySelector('summary')?.focus()
            event.currentTarget.open = false
          }}
        >
          <summary aria-label={`Select model · ${selected}`}>{selected}<span aria-hidden>⌄</span></summary>
          <div className="model-picker-list" role="group" aria-label="Select model">
            <div className="model-picker-heading">Select model</div>
            {[
              { id: 'auto', label: 'Auto', available: true, detail: 'Monday chooses a model' },
              ...lanes.map((lane) => ({
                ...lane,
                detail: lane.available ? (lane.model === 'default' ? null : lane.model) : lane.why,
              })),
            ].map((lane) => (
              <button
                key={lane.id}
                type="button"
                disabled={!lane.available}
                aria-pressed={choice === lane.id}
                onClick={() => {
                  setChoice(lane.id)
                  picker.current?.querySelector('summary')?.focus()
                  if (picker.current) picker.current.open = false
                }}
              >
                <span>{lane.label}{lane.detail && <small>{lane.detail}</small>}</span>
                {choice === lane.id && <span aria-hidden>✓</span>}
              </button>
            ))}
          </div>
        </details>
      )}
      <textarea
        id="composer"
        ref={box}
        rows={1}
        value={draft}
        disabled={!ready}
        placeholder={ready ? 'Type to Monday' : 'Power on to type'}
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
