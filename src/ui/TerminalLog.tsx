import { useActivity } from '../lib/activity'

export function TerminalLog() {
  const runs = useActivity((state) => state.shellRuns)
  if (runs.length === 0) return null

  return (
    <aside className="t-log" aria-label="Running terminal commands">
      <div className="t-log-head">
        <span className="t-log-title">Terminal</span>
        <span className="t-log-seq">{runs.length} running</span>
      </div>
      <div className="t-log-body" role="status">
        {runs.map((run) => (
          <div key={run.id} className="t-log-line">{run.source && <span className="dim">{run.source} · </span>}{run.command}</div>
        ))}
      </div>
    </aside>
  )
}