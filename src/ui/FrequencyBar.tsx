import { useEffect, useRef } from 'react'
import { useStore } from '../store'

/**
 * A smooth oscilloscope-style waveform pinned to the bottom of the HUD.
 *
 * One continuous SVG path redrawn each frame: a sum of a few sine waves at
 * different frequencies, with the whole amplitude scaled by the live mic
 * level. It reads as a single flowing line, not an equaliser.
 *
 * The level comes from the store imperatively in rAF — subscribing would
 * re-render the HUD sixty times a second for no gain.
 */

const SAMPLES = 180

export function FrequencyBar() {
  const path = useRef<SVGPathElement>(null)
  const raf = useRef(0)
  const start = useRef(performance.now())

  useEffect(() => {
    const step = () => {
      const now = (performance.now() - start.current) / 1000
      const level = useStore.getState().level
      /* Floor of ~6% so the line is always breathing even in silence; it
         opens up to full amplitude when the mic drives level toward 1. */
      const amp = (0.06 + level * 0.94) * 44
      let d = ''
      for (let i = 0; i < SAMPLES; i++) {
        const x = (i / (SAMPLES - 1)) * 1000
        // Envelope: taper to zero at both ends so the waveform resolves out
        // of the floor instead of hitting the edges hard.
        const u = i / (SAMPLES - 1)
        const env = Math.sin(u * Math.PI)
        // Sum of three sines at coprime-ish rates for a lively, non-repeating
        // oscilloscope trace.
        const y =
          50 +
          env *
            amp *
            (Math.sin(u * 14 - now * 2.8) * 0.5 +
              Math.sin(u * 32 + now * 4.1) * 0.3 +
              Math.sin(u * 7 - now * 1.6) * 0.2)
        d += i === 0 ? `M${x.toFixed(1)} ${y.toFixed(2)}` : ` L${x.toFixed(1)} ${y.toFixed(2)}`
      }
      if (path.current) path.current.setAttribute('d', d)
      raf.current = requestAnimationFrame(step)
    }
    raf.current = requestAnimationFrame(step)
    return () => cancelAnimationFrame(raf.current)
  }, [])

  return (
    <div className="wave" aria-hidden>
      <svg viewBox="0 0 1000 100" preserveAspectRatio="none">
        <defs>
          <linearGradient id="wave-stroke" x1="0" x2="1" y1="0" y2="0">
            <stop offset="0" stopColor="currentColor" stopOpacity="0" />
            <stop offset="0.12" stopColor="currentColor" stopOpacity="0.9" />
            <stop offset="0.88" stopColor="currentColor" stopOpacity="0.9" />
            <stop offset="1" stopColor="currentColor" stopOpacity="0" />
          </linearGradient>
          <filter id="wave-glow" x="-10%" y="-50%" width="120%" height="200%">
            <feGaussianBlur stdDeviation="1.4" />
          </filter>
        </defs>
        {/* Soft glow underneath, then the crisp line on top — two passes of
            the same path driven by the shared ref. */}
        <path
          ref={path}
          className="wave-glow"
          stroke="url(#wave-stroke)"
          fill="none"
          strokeWidth="2.6"
          filter="url(#wave-glow)"
        />
      </svg>
    </div>
  )
}
