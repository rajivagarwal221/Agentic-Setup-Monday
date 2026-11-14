import { useEffect, useState, type ReactNode } from 'react'
import { useStore } from '../store'

/**
 * The right-side telemetry column.
 *
 * Each row is an icon + value + bar gauge. The icons are inline SVG so they
 * pick up the HUD accent through currentColor, and the bars share the same
 * fill treatment as the rest of the chrome so the column reads as a single
 * instrument rather than a widget pile.
 *
 * Values are dressing — randomised drift on a slow timer — with one
 * exception: SIG reads the real mic level from the store so you can see
 * your own voice move a number.
 */

const randAround = (centre: number, spread: number) =>
  centre + (Math.random() * 2 - 1) * spread

/* ----------------------------------------------------------------- icons */

function Ic({ children }: { children: ReactNode }) {
  return (
    <svg className="rd-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
      {children}
    </svg>
  )
}

const ICON = {
  cpu: (
    <Ic>
      <rect x="6" y="6" width="12" height="12" rx="1" />
      <rect x="9" y="9" width="6" height="6" />
      <path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M4.9 19.1L7 17M17 7l2.1-2.1" />
    </Ic>
  ),
  mem: (
    <Ic>
      <rect x="3" y="7" width="18" height="10" rx="1" />
      <path d="M7 11v2M11 11v2M15 11v2M19 11v2" />
    </Ic>
  ),
  tmp: (
    <Ic>
      <path d="M12 3a2 2 0 0 1 2 2v9a4 4 0 1 1-4 0V5a2 2 0 0 1 2-2z" />
      <circle cx="12" cy="17" r="1.4" fill="currentColor" />
    </Ic>
  ),
  pwr: (
    <Ic>
      <path d="M12 3v8" />
      <path d="M6.6 6.6a8 8 0 1 0 10.8 0" />
    </Ic>
  ),
  net: (
    <Ic>
      <path d="M2 20c3-6 7-9 10-9s7 3 10 9" />
      <path d="M6 20c2-3 4-5 6-5s4 2 6 5" />
      <circle cx="12" cy="20" r="1.2" fill="currentColor" />
    </Ic>
  ),
  sig: (
    <Ic>
      <path d="M3 14h2M7 10h2M11 6h2M15 10h2M19 14h2" />
      <path d="M12 2v20" />
    </Ic>
  ),
  unx: (
    <Ic>
      <circle cx="12" cy="12" r="8" />
      <path d="M12 7v5l3 2" />
    </Ic>
  ),
  rng: (
    <Ic>
      <rect x="4" y="4" width="16" height="16" rx="2" />
      <circle cx="9" cy="9" r="1.2" fill="currentColor" />
      <circle cx="15" cy="9" r="1.2" fill="currentColor" />
      <circle cx="9" cy="15" r="1.2" fill="currentColor" />
      <circle cx="15" cy="15" r="1.2" fill="currentColor" />
      <circle cx="12" cy="12" r="1.2" fill="currentColor" />
    </Ic>
  ),
}

/* ------------------------------------------------------------------ comp */

export function Readouts() {
  const level = useStore((s) => s.level)
  const [tick, setTick] = useState(0)

  useEffect(() => {
    const id = setInterval(() => setTick((n) => n + 1), 800)
    return () => clearInterval(id)
  }, [])

  const [snap, setSnap] = useState(() => ({
    cpu: 32,
    mem: 54,
    tmp: 42,
    pwr: 97,
    net: 128,
  }))

  useEffect(() => {
    setSnap((s) => ({
      cpu: Math.max(6, Math.min(99, randAround(s.cpu, 8))),
      mem: Math.max(20, Math.min(98, randAround(s.mem, 4))),
      tmp: Math.max(28, Math.min(82, randAround(s.tmp, 2.5))),
      pwr: Math.max(80, Math.min(100, randAround(s.pwr, 1.2))),
      net: Math.max(12, Math.min(512, randAround(s.net, 42))),
    }))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tick])

  const rows: {
    key: keyof typeof ICON
    label: string
    value: string
    bar: number
  }[] = [
    { key: 'cpu', label: 'CPU', value: `${snap.cpu.toFixed(0)}%`, bar: snap.cpu / 100 },
    { key: 'mem', label: 'MEM', value: `${snap.mem.toFixed(0)}%`, bar: snap.mem / 100 },
    { key: 'tmp', label: 'TMP', value: `${snap.tmp.toFixed(0)}°C`, bar: (snap.tmp - 20) / 60 },
    { key: 'pwr', label: 'PWR', value: `${snap.pwr.toFixed(1)}%`, bar: snap.pwr / 100 },
    { key: 'net', label: 'NET', value: `${snap.net.toFixed(0)}k/s`, bar: snap.net / 512 },
    { key: 'sig', label: 'SIG', value: (level * 100).toFixed(0).padStart(3, '0'), bar: level },
    {
      key: 'unx',
      label: 'UNX',
      value: Math.floor(Date.now() / 1000).toString(16).toUpperCase().slice(-6),
      bar: 0.6,
    },
    {
      key: 'rng',
      label: 'RNG',
      value: Math.floor(Math.random() * 0xffff).toString(16).padStart(4, '0').toUpperCase(),
      bar: Math.random(),
    },
  ]

  return (
    <aside className="rd" aria-hidden>
      <div className="rd-head">
        <span className="rd-title">TELEMETRY</span>
        <span className="rd-seq">{String(tick).padStart(4, '0')}</span>
      </div>
      <div className="rd-rows">
        {rows.map((r) => (
          <div key={r.key} className="rd-row">
            <span className="rd-icon">{ICON[r.key]}</span>
            <div className="rd-main">
              <div className="rd-top">
                <span className="rd-label">{r.label}</span>
                <span className="rd-value">{r.value}</span>
              </div>
              <span className="rd-bar">
                <span
                  className="rd-bar-fill"
                  style={{ transform: `scaleX(${Math.max(0, Math.min(1, r.bar))})` }}
                />
              </span>
            </div>
          </div>
        ))}
      </div>
    </aside>
  )
}
