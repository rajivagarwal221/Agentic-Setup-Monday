import type { CSSProperties } from 'react'
import { useStore, accentFor } from '../store'

/** Light reticle around the reactor — kept minimal so chrome stays readable. */
export function Instruments() {
  const phase = useStore((s) => s.phase)
  const ui = useStore((s) => s.ui)
  const turns = useStore((s) => s.turns.length)
  const colour = accentFor(phase, ui)

  const hidden =
    phase === 'offline' ||
    phase === 'boot' ||
    !ui.reactor.visible ||
  /* Conversation content earns the center; rings step back. */
    turns > 0

  if (hidden) return null

  const spin = phase === 'tooling' || phase === 'thinking' ? '14s' : '28s'

  const insStyle = {
    ['--ins' as string]: colour,
    ['--spin' as string]: spin,
  } as CSSProperties

  return (
    <div className="instruments" style={insStyle} aria-hidden>
      <svg viewBox="-500 -500 1000 1000">
        <g className="ins-spin-ccw">
          <circle className="ins-ring ins-ring-dashed" r="390" />
          {Array.from({ length: 36 }, (_, i) => {
            const a = (i / 36) * Math.PI * 2
            const major = i % 3 === 0
            const r0 = major ? 378 : 384
            const r1 = 390
            return (
              <path
                key={i}
                className={major ? 'ins-tick-major' : 'ins-tick'}
                d={`M ${Math.cos(a) * r0} ${Math.sin(a) * r0} L ${Math.cos(a) * r1} ${Math.sin(a) * r1}`}
              />
            )
          })}
        </g>
      </svg>
    </div>
  )
}
