import { useEffect, useState, type ReactNode } from 'react'
import { useStore } from '../store'
import { BACKEND, BRIDGE_HTTP_URL } from '../config'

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
}

/* ------------------------------------------------------------------ comp */

export function Readouts() {
  const level = useStore((s) => s.level)
  const [snap, setSnap] = useState<Partial<Record<'cpu' | 'mem' | 'temperature' | 'battery' | 'network' | 'uptime', number | null>>>({})
  const [status, setStatus] = useState(BACKEND === 'bridge' ? 'Loading' : 'Unavailable')

  useEffect(() => {
    if (BACKEND !== 'bridge') return
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    const sample = async () => {
      try {
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(22_000)])
        const response = await fetch(`${BRIDGE_HTTP_URL}/telemetry`, { signal })
        if (!response.ok) throw new Error('Telemetry unavailable')
        const data = await response.json()
        if (controller.signal.aborted) return
        setSnap(data)
        setStatus('Live')
      } catch {
        if (controller.signal.aborted) return
        setSnap({})
        setStatus('Unavailable')
      }
      timer = setTimeout(sample, 5_000)
    }
    void sample()
    return () => { controller.abort(); clearTimeout(timer) }
  }, [])

  const available = (value: number | null | undefined): value is number =>
    typeof value === 'number' && Number.isFinite(value)
  const fmt = (value: number | null | undefined, format: (n: number) => string) =>
    available(value) ? format(value) : '—'
  const percent = (n: number) => `${Math.round(n)}%`
  const rows = [
    { key: 'cpu', label: 'CPU', title: 'CPU load', value: fmt(snap.cpu, percent), bar: (snap.cpu ?? 0) / 100 },
    { key: 'mem', label: 'MEM', title: 'Physical memory in use', value: fmt(snap.mem, percent), bar: (snap.mem ?? 0) / 100 },
    { key: 'tmp', label: 'TMP', title: 'Hottest reported Windows thermal zone', value: fmt(snap.temperature, (n) => `${Math.round(n)}°C`) },
    { key: 'pwr', label: 'PWR', title: 'Battery charge', value: fmt(snap.battery, percent), bar: (snap.battery ?? 0) / 100 },
    { key: 'net', label: 'NET', title: 'Total network send and receive rate', value: fmt(snap.network, (n) =>
      n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)} MB/s` : `${(n / 1_000).toFixed(1)} kB/s`) },
    { key: 'sig', label: 'SIG', title: 'Microphone signal level', value: percent(level * 100), bar: level },
    { key: 'unx', label: 'UP', title: 'System uptime', value: fmt(snap.uptime, (n) =>
      `${Math.floor(n / 3600)}h ${Math.floor(n / 60) % 60}m`) },
  ] as const

  return (
    <aside className="rd" aria-label="System telemetry">
      <div className="rd-head">
        <span className="rd-title">TELEMETRY</span>
        <span className="rd-seq">{status}</span>
      </div>
      <div className="rd-rows">
        {rows.map((r) => (
          <div key={r.key} className="rd-row" title={r.title}>
            <span className="rd-icon">{ICON[r.key]}</span>
            <div className="rd-main">
              <div className="rd-top">
                <span className="rd-label">{r.label}</span>
                <span className="rd-value">{r.value}</span>
              </div>
              {'bar' in r && <span className="rd-bar">
                <span
                  className="rd-bar-fill"
                  style={{ transform: `scaleX(${Math.max(0, Math.min(1, r.bar))})` }}
                />
              </span>}
            </div>
          </div>
        ))}
      </div>
    </aside>
  )
}
