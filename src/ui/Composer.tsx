import { useEffect, useRef } from 'react'
import { useStore } from '../store'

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
    </form>
  )
}
