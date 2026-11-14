import { useEffect, useRef, useState } from 'react'

/**
 * The terminal column on the left — a scrolling stream of shell commands
 * that look like a real session: a prompt line with a command, followed by
 * a few lines of output, then another prompt. Entries are picked from a
 * vocabulary of plausible JARVIS-flavoured commands and set-dressed with
 * fake output so the column reads as a live operator at work.
 *
 * None of these commands actually run. The log is visual flavour, the same
 * way a CRT in a film shows text that never computed anything.
 */

type Entry = {
  cmd: string
  out?: string[]
  ok?: boolean
}

/** Vocabulary of plausible commands JARVIS might run while on standby. */
const RECIPES: Entry[] = [
  {
    cmd: 'monday scan --uplink',
    out: ['linking satellite feed..', '3 streams locked', 'signal 98.4%'],
    ok: true,
  },
  {
    cmd: 'sys status --all',
    out: ['core 97%  mem 54%  tmp 38C', 'reactor nominal'],
    ok: true,
  },
  { cmd: 'npm run reactor:sync', out: ['linking modules..', 'done in 412ms'], ok: true },
  { cmd: 'git pull origin main', out: ['already up to date.'], ok: true },
  {
    cmd: 'neural load --model=mk7',
    out: ['loading weights..', '82MB cached', 'ready'],
    ok: true,
  },
  { cmd: 'telemetry stream --quiet', out: ['streaming to bridge'], ok: true },
  { cmd: 'vault unlock --session', out: ['session key issued'], ok: true },
  {
    cmd: 'cal fetch --range=7d',
    out: ['4 events', '2 holds', '1 conflict'],
    ok: true,
  },
  { cmd: 'news fetch --top=10', out: ['10 stories indexed'], ok: true },
  { cmd: 'weather now', out: ['NYC  54F  clear'], ok: true },
  { cmd: 'mem query "today"', out: ['17 matches'], ok: true },
  { cmd: 'hands probe', out: ['tracker idle'], ok: true },
  { cmd: 'speech warm --voice=british', out: ['voice ready'], ok: true },
  {
    cmd: 'docker ps',
    out: ['CONTAINER   STATUS', 'bridge      up 4m', 'face        up 4m'],
    ok: true,
  },
  { cmd: 'ping satcom.int', out: ['14ms  14ms  13ms'], ok: true },
  {
    cmd: 'curl -s api.local/status',
    out: ['{"ok":true,"queue":0}'],
    ok: true,
  },
  { cmd: 'ls ~/vault', out: ['keys/  memory/  recent/'], ok: true },
  { cmd: 'who', out: ['anthony   console   mon 22:14'], ok: true },
  { cmd: 'free -h', out: ['total 16G  used 7.2G  free 4.9G'], ok: true },
  { cmd: 'uptime', out: ['up 2d 14h, load 0.42 0.38'], ok: true },
  {
    cmd: 'security audit --quick',
    out: ['perimeter intact', 'no new events'],
    ok: true,
  },
  { cmd: 'backup incremental', out: ['228MB in 00:04'], ok: true },
  { cmd: 'journalctl -n 2', out: ['reactor: idle', 'bridge: ready'], ok: true },
  { cmd: 'trace --follow=user', out: ['listening..'], ok: true },
]

const PROMPT = 'monday@core:~$'
const MAX_LINES = 160
const CMD_MS = 1400 // how often a new command fires

type Line = { id: number; kind: 'cmd' | 'out' | 'ok'; text: string }

export function TerminalLog() {
  const [lines, setLines] = useState<Line[]>(() => {
    // Seed a few entries so the column is not empty on first paint.
    const out: Line[] = []
    let id = 0
    for (let i = 0; i < 6; i++) {
      const e = RECIPES[Math.floor(Math.random() * RECIPES.length)]
      out.push({ id: id++, kind: 'cmd', text: `${PROMPT} ${e.cmd}` })
      for (const l of e.out ?? []) out.push({ id: id++, kind: 'out', text: `  ${l}` })
      if (e.ok) out.push({ id: id++, kind: 'ok', text: '  ✓ ok' })
    }
    return out
  })
  const seq = useRef(lines.length)
  const nextId = useRef(lines.length)
  const body = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const push = () => {
      const e = RECIPES[Math.floor(Math.random() * RECIPES.length)]
      const fresh: Line[] = []
      fresh.push({ id: nextId.current++, kind: 'cmd', text: `${PROMPT} ${e.cmd}` })
      for (const l of e.out ?? []) {
        fresh.push({ id: nextId.current++, kind: 'out', text: `  ${l}` })
      }
      if (e.ok) fresh.push({ id: nextId.current++, kind: 'ok', text: '  ✓ ok' })
      seq.current += 1
      setLines((prev) => {
        const next = prev.concat(fresh)
        if (next.length > MAX_LINES) next.splice(0, next.length - MAX_LINES)
        return next
      })
    }
    const id = setInterval(push, CMD_MS)
    return () => clearInterval(id)
  }, [])

  useEffect(() => {
    const el = body.current
    if (el) el.scrollTop = el.scrollHeight
  }, [lines])

  return (
    <aside className="t-log" aria-hidden>
      <div className="t-log-head">
        <span className="t-log-title">monday@core</span>
        <span className="t-log-seq">cmd {String(seq.current).padStart(4, '0')}</span>
      </div>
      <div className="t-log-body" ref={body}>
        {lines.map((l) => (
          <div key={l.id} className={`t-log-line t-log-${l.kind}`}>
            {l.text}
          </div>
        ))}
      </div>
    </aside>
  )
}
