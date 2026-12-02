import { useEffect } from 'react'
import { AnimatePresence, motion } from 'framer-motion'
import { useStore, accentFor, type Phase } from '../store'
import { Suggestions } from './Suggestions'
import { BladeSweep, Blades } from './Blades'
import { Effects } from './Effects'
import { Pointer } from './Pointer'
import { GestureGuide } from './GestureGuide'
import { TerminalLog } from './TerminalLog'
import { FrequencyBar } from './FrequencyBar'
import { Readouts } from './Readouts'
import { Composer } from './Composer'
import { useLanes } from '../lib/lanes'
import { OutputsButton } from './Outputs'
import { ActivityButton } from './Activity'
import { MemoryButton } from './Memory'
import { PlansButton } from './PlanPanel'

/**
 * The frame — modelled on video 2:
 *
 *   ┌───────────────────────────────────────────────────────────────┐
 *   │ MONDAY                                              STANDBY ● │
 *   │                                                               │
 *   │ monday@core:~$ ...                                            │
 *   │ monday@core:~$ ...                                            │
 *   │ ...                                                           │
 *   │                                                               │
 *   │ ──────── waveform ──────────                   TELEMETRY  ──→ │
 *   └───────────────────────────────────────────────────────────────┘
 */

const statusText: Record<Phase, string> = {
  offline: 'OFFLINE',
  boot: 'INITIALISING',
  dormant: 'STANDBY — SAY "HEY MONDAY"',
  waking: 'ONLINE',
  listening: 'LISTENING',
  thinking: 'PROCESSING',
  tooling: 'ACCESSING SYSTEMS',
  speaking: 'RESPONDING',
}

/* ------------------------------------------------------------------ frame */

export function Hud({ onSend, onStop }: { onSend: (text: string) => void; onStop: () => void }) {
  const phase = useStore((s) => s.phase)
  const caption = useStore((s) => s.caption)
  const activeTool = useStore((s) => s.activeTool)
  const error = useStore((s) => s.error)
  const voice = useStore((s) => s.voice)
  const bootNote = useStore((s) => s.bootNote)
  const gestures = useStore((s) => s.gestures)
  const looking = useStore((s) => s.looking)
  const ui = useStore((s) => s.ui)

  const colour = accentFor(phase, ui)

  useEffect(() => {
    const root = document.documentElement
    if (ui.background) root.style.setProperty('--bg', ui.background)
    else root.style.removeProperty('--bg')
  }, [ui.background])

  return (
    <div className="hud v2" style={{ ['--accent' as string]: colour }}>
      <BladeSweep />

      {/* Top strip — tiny wordmark and phase pill. Nothing else. */}
      <header className="v2-top">
        {ui.chrome.brand && <span className="v2-mark">MONDAY</span>}
        <span className="v2-status">
          <span className="v2-dot" />
          <span className="v2-stext">
            {phase === 'boot' && bootNote ? bootNote : statusText[phase]}
          </span>
        </span>
        <PlansButton />
        <ActivityButton />
        <MemoryButton />
        <OutputsButton />
      </header>

      {/* Left column — dense scrolling terminal log, video-2 style. */}
      {ui.chrome.systems && <TerminalLog />}

      {/* Right column — numeric telemetry readouts, replacing the old
          transcript panel's role as the on-screen status surface. */}
      <Readouts />

      {/* Tool chip floats top-centre while a tool runs. */}
      <AnimatePresence>
        {activeTool && ui.chrome.toolBadge && (
          <motion.div
            className="v2-tool"
            initial={{ opacity: 0, x: '-50%', y: -6 }}
            animate={{ opacity: 1, x: '-50%', y: 0 }}
            exit={{ opacity: 0, x: '-50%', y: -6 }}
            transition={{ type: 'spring', stiffness: 300, damping: 26 }}
          >
            <span className="v2-tool-k">
              <span className="v2-tool-spin" />
              ACCESSING
            </span>
            <span className="v2-tool-n">{activeTool.replace(/[_-]/g, ' ')}</span>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Bottom — a horizontal frequency bar that moves with the mic level. */}
      <div className="hud-dock">
        {ui.chrome.transcript && <FrequencyBar />}
        <div className="hud-chat-row">
          <ModelUsed />
          <Composer onSend={onSend} onStop={onStop} />
        </div>
      </div>

      <AnimatePresence>
        {caption && (
          <motion.div
            className="v2-caption"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
          >
            {caption}
          </motion.div>
        )}
      </AnimatePresence>

      <Blades />

      {ui.chrome.suggestions && <Suggestions />}

      {error && <div className="v2-error">{error}</div>}

      <footer className="v2-foot">
        <span className="v2-hint">
          <kbd>SPACE</kbd> TALK
          <span className="v2-sep" />
          <kbd>G</kbd> HANDS
          <span className="v2-sep" />
          <kbd>V</kbd> VOICE
          {voice && (
            <span className="v2-voice">
              {voice.replace(/\(.*?\)/g, '').trim()}
            </span>
          )}
        </span>
      </footer>

      <Effects />
      <Pointer />
      {(gestures || looking) && (
        <div className="hands-live">
          {looking ? `LOOKING — ${looking.toUpperCase()}` : 'CAMERA ON · G TO STOP'}
        </div>
      )}
      <GestureGuide live={gestures} />
    </div>
  )
}


function ModelUsed() {
  const last = useLanes((s) => s.last)
  const lanes = useLanes((s) => s.lanes)
  const choice = useLanes((s) => s.choice)
  const selected = lanes.find((lane) => lane.id === choice && lane.available)
  const current = last ? lanes.find((lane) => lane.id === last.lane) : selected ?? lanes.find((lane) => lane.defaultForChat)
  const model = last ? last.model : current?.model
  const label = current?.label ?? last?.lane

  return (
    <div className="model-used" title={last?.reason ?? current?.why} aria-live="polite">
      {model && label && model !== label && <span>{label} ·</span>}
      <strong>{model || label || 'Auto model'}</strong>
    </div>
  )
}
