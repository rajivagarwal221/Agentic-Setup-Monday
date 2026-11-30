import { useEffect, useMemo, useState } from 'react'
import { usePlans, awaiting, PLAN_TOOL_NAMES, ON_FAILURE, TOOL_FIELDS, type Plan, type PlanStep, type MemoryItem } from '../lib/plans'
import { sendPlan } from '../lib/bridge'
import { useOutputs } from '../lib/outputs'
import { Markdown } from './Markdown'

/**
 * The approval screen. A plan arrives as a draft; you read it, fill in any
 * TODOs, edit steps if you like, then run it all or one step at a time. While
 * it runs each step shows its state and output; a failed step that asks waits
 * here for Retry, Skip or Stop. Nothing runs without a click on this screen.
 */

const TOOL_LABEL: Record<string, string> = {
  run_claude: 'Claude',
  run_codex: 'Codex',
  run_antigravity: 'Antigravity',
  run_free: 'Free API',
  run_local: 'Local',
  save_output: 'Save to Outputs',
  list_dir: 'List folder',
  read_file: 'Read file',
  write_file: 'Write file',
  run_shell: 'Shell command',
  read_url: 'Read web page',
  browse_url: 'Open in browser',
  handoff: 'Hand off to an app',
}

/** Fields that hold a lot of text get a textarea; the rest a single line. */
const LONG_FIELD = new Set(['prompt', 'content', 'context'])

const STATUS_LABEL: Record<Plan['status'], string> = {
  drafting: 'Planning…',
  asking: 'A few questions first',
  draft: 'Waiting for your approval',
  running: 'Running',
  paused: 'Paused',
  waiting: 'A step needs your decision',
  done: 'Done',
  failed: 'Failed',
  cancelled: 'Cancelled',
}

const send = (msg: { type: string } & Record<string, unknown>) =>
  sendPlan(msg).catch((err) => usePlans.getState().setError(err instanceof Error ? err.message : String(err)))

/** The button in the top strip, with a count of plans waiting on you. */
export function PlansButton() {
  const plans = usePlans((s) => s.plans)
  const open = usePlans((s) => s.open)
  const pending = awaiting(plans)
  const newest = Object.values(plans).sort((a, b) => b.updated - a.updated)[0]
  if (!newest) return null
  return (
    <button type="button" className="out-open act-open" onClick={() => open((pending[0] ?? newest).id)} title="Plans">
      Plans
      {pending.length > 0 && <span className="out-badge">{pending.length}</span>}
    </button>
  )
}

function StepEditor({
  step,
  editable,
  onChange,
  result,
}: {
  step: PlanStep
  editable: boolean
  onChange: (s: PlanStep) => void
  result?: Plan['results'][string]
}) {
  const fields = TOOL_FIELDS[step.tool] ?? Object.keys(step.inputs)
  const field = fields[0]
  const state = result?.state ?? 'pending'
  return (
    <li className={`plan-step plan-${state}`}>
      <div className="plan-step-head">
        <span className="plan-num">{step.id}</span>
        {editable ? (
          <select
            className="lane-pick"
            value={step.tool}
            aria-label={`Tool for step ${step.id}`}
            onChange={(e) => {
              const tool = e.target.value
              // Keep what still applies; the main field carries over by position.
              const next = TOOL_FIELDS[tool] ?? []
              const inputs: Record<string, string> = {}
              for (const f of next) if (step.inputs[f]) inputs[f] = step.inputs[f]
              if (!inputs[next[0]]) inputs[next[0]] = step.inputs[field] ?? ''
              onChange({ ...step, tool, inputs, confirmed: undefined })
            }}
          >
            {PLAN_TOOL_NAMES.map((t) => (
              <option key={t} value={t}>
                {TOOL_LABEL[t]}
              </option>
            ))}
          </select>
        ) : (
          <span className="out-chip">{TOOL_LABEL[step.tool] ?? step.tool}</span>
        )}
        <span className="plan-state">{state}</span>
        {result?.attempts && result.attempts > 1 ? <span className="plan-meta">try {result.attempts}</span> : null}
        {typeof result?.ms === 'number' && <span className="plan-meta">{(result.ms / 1000).toFixed(1)}s</span>}
      </div>
      {editable ? (
        fields.map((f) =>
          LONG_FIELD.has(f) || (f === 'command' && step.tool === 'run_shell') ? (
            <textarea
              key={f}
              className={`plan-input${f === 'command' ? ' plan-mono' : ''}`}
              value={step.inputs[f] ?? ''}
              placeholder={f === field ? undefined : `${f} (optional)`}
              aria-label={`Step ${step.id} ${f}`}
              onChange={(e) => onChange({ ...step, inputs: { ...step.inputs, [f]: e.target.value } })}
              rows={f === field ? 3 : 2}
            />
          ) : (
            <input
              key={f}
              type="text"
              className="plan-input plan-line plan-mono"
              value={step.inputs[f] ?? ''}
              placeholder={f === field ? f : `${f} (optional)`}
              aria-label={`Step ${step.id} ${f}`}
              onChange={(e) => onChange({ ...step, inputs: { ...step.inputs, [f]: e.target.value } })}
            />
          ),
        )
      ) : (
        <p className={`plan-text${step.tool === 'run_shell' || step.tool.endsWith('_dir') || step.tool.endsWith('_file') || step.tool === 'read_url' ? ' plan-mono' : ''}`}>
          {step.inputs[field]}
        </p>
      )}
      {!editable && step.inputs.context && <p className="plan-ctx">context: {step.inputs.context.slice(0, 160)}</p>}
      {step.tool === 'run_shell' && (
        <label className="plan-allow">
          <input
            type="checkbox"
            checked={step.confirmed === true}
            disabled={!editable}
            onChange={(e) => onChange({ ...step, confirmed: e.target.checked })}
          />
          Allow this command. Read-only commands such as git status run without this; anything else needs it.
        </label>
      )}
      <div className="plan-step-foot">
        {step.expected && <span>expects: {step.expected}</span>}
        {step.verify && step.verify.type !== 'non_empty' && (
          <span>
            check: {step.verify.type}
            {step.verify.text ? ` "${step.verify.text}"` : ''}
            {step.verify.n ? ` ${step.verify.n}` : ''}
          </span>
        )}
        {editable ? (
          <select
            className="lane-pick"
            value={step.on_failure ?? 'stop'}
            aria-label={`If step ${step.id} fails`}
            onChange={(e) => onChange({ ...step, on_failure: e.target.value })}
          >
            {ON_FAILURE.map((f) => (
              <option key={f} value={f}>
                if it fails: {f.replace(/_/g, ' ')}
              </option>
            ))}
          </select>
        ) : (
          <span>if it fails: {(step.on_failure ?? 'stop').replace(/_/g, ' ')}</span>
        )}
      </div>
      {result?.reason && state !== 'done' && <p className="act-flag act-err">{result.reason}</p>}
      {result?.output && (
        <details className="plan-out">
          <summary>Output{result.reason ? ` · ${result.reason}` : ''}</summary>
          <Markdown text={result.output} />
        </details>
      )}
    </li>
  )
}

/**
 * Phase 8: the plans Monday remembers. Each one finished cleanly; a similar
 * task later reuses it (near-identical) or learns from it (similar). Forget
 * removes it for good.
 */
function MemoryList({ items }: { items: MemoryItem[] | null }) {
  if (items === null) return <p className="act-note">Loading remembered plans…</p>
  if (items.length === 0)
    return (
      <p className="act-note">
        Nothing remembered yet. Every plan that finishes cleanly is kept here, and a similar task later starts from it instead of
        from scratch.
      </p>
    )
  return (
    <ul className="mem-list">
      {items.map((m) => (
        <li key={m.id} className="mem-item">
          <p className="plan-text">{m.task}</p>
          <div className="plan-step-foot">
            <span>{m.steps.map((s) => TOOL_LABEL[s.tool] ?? s.tool).join(' → ')}</span>
            <span>reused {m.uses}×</span>
            <span>{new Date(m.updated).toLocaleDateString()}</span>
            <button type="button" className="bl-btn out-danger" onClick={() => void send({ type: 'plan_memory_forget', memoryId: m.id })}>
              Forget
            </button>
          </div>
        </li>
      ))}
    </ul>
  )
}

export function PlanPanel() {
  const openId = usePlans((s) => s.openId)
  const plan = usePlans((s) => (openId ? s.plans[openId] : undefined))
  const error = usePlans((s) => s.error)
  const memory = usePlans((s) => s.memory)
  const [showMemory, setShowMemory] = useState(false)
  const close = () => usePlans.getState().open(null)

  // Local edits until you run or save them; reset whenever the bridge sends a new version.
  const [steps, setSteps] = useState<PlanStep[]>([])
  const [answers, setAnswers] = useState<Record<string, string>>({})
  const serverSteps = plan?.steps
  useEffect(() => {
    setSteps(serverSteps ?? [])
    setAnswers({})
  }, [serverSteps])

  useEffect(() => {
    if (!openId) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !useOutputs.getState().open) close()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [openId])

  const editable = plan ? ['draft', 'paused', 'waiting', 'failed'].includes(plan.status) && plan.steps.length > 0 : false
  const dirty = useMemo(() => JSON.stringify(steps) !== JSON.stringify(plan?.steps ?? []), [steps, plan?.steps])
  const todos = plan?.validation.todos ?? []

  if (!openId) return null
  if (!plan) {
    return (
      <aside className="act-drawer plan-drawer" aria-label="Plan">
        <header className="act-head">
          <h2>Plan</h2>
          <div className="act-head-acts">
            <button type="button" className="bl-btn" onClick={close}>
              Close
            </button>
          </div>
        </header>
        <div className="act-body">
          <p className="act-note">This plan is no longer available.</p>
        </div>
      </aside>
    )
  }

  /** Applies TODO answers and edits, then sends them before any run. */
  const withAnswers = () =>
    steps.map((s) => {
      const filled = { ...s.inputs }
      for (const t of todos.filter((t) => t.step === s.id)) {
        const a = answers[`${t.step}:${t.field}`]
        if (a?.trim()) filled[t.field] = a.trim()
      }
      return { ...s, inputs: filled }
    })

  const save = () => send({ type: 'plan_update', id: plan.id, steps: withAnswers() })
  const runAs = async (mode: 'all' | 'step') => {
    if (dirty || Object.values(answers).some((a) => a.trim())) await save()
    await send({ type: 'plan_run', id: plan.id, mode })
  }
  const unanswered = todos.some((t) => !answers[`${t.step}:${t.field}`]?.trim())
  const blocked = (plan.validation.errors.length > 0 && !dirty) || (todos.length > 0 && unanswered)

  return (
    <aside className="act-drawer plan-drawer" aria-label="Plan">
      <span className="pk pk-tl" />
      <span className="pk pk-bl" />
      <header className="act-head">
        <h2>Plan</h2>
        <span className={`plan-status plan-status-${plan.status}`}>{STATUS_LABEL[plan.status]}</span>
        <div className="act-head-acts">
          <button
            type="button"
            className="bl-btn"
            aria-pressed={showMemory}
            onClick={() => {
              if (!showMemory) void send({ type: 'plan_memory_list' })
              setShowMemory(!showMemory)
            }}
          >
            {showMemory ? 'Back to plan' : 'Memory'}
          </button>
          <button type="button" className="bl-btn" onClick={close} aria-label="Close plan">
            Close
          </button>
        </div>
      </header>

      <div className="act-body">
        {showMemory ? (
          <MemoryList items={memory} />
        ) : (
          <>
            <div className="plan-task">
              <span className="act-who">{plan.from === 'hermes' ? 'From Hermes' : 'Task'}</span>
              <p>{plan.task}</p>
              {plan.summary && <p className="plan-summary">{plan.summary}</p>}
              {plan.basedOn && (
                <p className="plan-memory">
                  {plan.basedOn.reused
                    ? `Reused your plan for “${plan.basedOn.task}” (${Math.round(plan.basedOn.score * 100)}% alike), so the planner was not called.`
                    : `Planned with ${plan.basedOn.count} past plan${plan.basedOn.count === 1 ? '' : 's'} as examples; closest: “${plan.basedOn.task}”.`}
                  {plan.basedOn.reused && plan.status === 'draft' && (
                    <button type="button" className="act-link" onClick={() => void send({ type: 'plan_replan', id: plan.id })}>
                      Plan it fresh
                    </button>
                  )}
                </p>
              )}
              {plan.status === 'done' && plan.remembered ? <p className="plan-memory">Remembered for next time.</p> : null}
            </div>

            {plan.status === 'drafting' && <p className="act-note">The planner is writing the steps. This usually takes under a minute.</p>}
        {plan.status === 'asking' && (
          <form
            className="plan-todos"
            onSubmit={(e) => {
              e.preventDefault()
              void send({ type: 'plan_answer', id: plan.id, answers: (plan.questions ?? []).map((_, i) => answers[`q${i}`] ?? '') })
            }}
          >
            <div className="act-label">The planner needs to know</div>
            {(plan.questions ?? []).map((q, i) => (
              <label key={q} className="plan-todo">
                <span>{q}</span>
                <input type="text" value={answers[`q${i}`] ?? ''} onChange={(e) => setAnswers({ ...answers, [`q${i}`]: e.target.value })} />
              </label>
            ))}
            <div className="hand-form-row">
              <button type="submit" className="bl-btn">
                Answer and plan
              </button>
              <button type="button" className="bl-btn" onClick={() => void send({ type: 'plan_answer', id: plan.id, answers: [] })}>
                Skip, plan anyway
              </button>
            </div>
          </form>
        )}
            {error && (
              <div className="act-flag act-err" role="alert">
                {error}
              </div>
            )}
            {plan.error && <div className="act-flag act-err">{plan.error}</div>}
            {plan.validation.errors.length > 0 && (
              <div className="act-flag act-err" role="alert">
                Fix before running:
                <ul>
                  {plan.validation.errors.map((e) => (
                    <li key={e}>{e}</li>
                  ))}
                </ul>
              </div>
            )}

            {todos.length > 0 && editable && (
              <div className="plan-todos">
                <div className="act-label">The planner needs these from you</div>
                {todos.map((t) => (
                  <label key={`${t.step}:${t.field}`} className="plan-todo">
                    <span>
                      Step {t.step}: {t.question}
                    </span>
                    <input
                      type="text"
                      value={answers[`${t.step}:${t.field}`] ?? ''}
                      onChange={(e) => setAnswers({ ...answers, [`${t.step}:${t.field}`]: e.target.value })}
                    />
                  </label>
                ))}
              </div>
            )}

            {plan.steps.length === 0 && plan.status !== 'drafting' && <p className="act-note">This plan has no steps.</p>}
            <ol className="plan-steps">
              {(editable ? steps : plan.steps).map((s, i) => (
                <StepEditor
                  key={s.id}
                  step={s}
                  editable={editable && plan.results[s.id]?.state !== 'done'}
                  result={plan.results[s.id]}
                  onChange={(next) => setSteps(steps.map((x, j) => (j === i ? next : x)))}
                />
              ))}
            </ol>
          </>
        )}
      </div>

      <footer className="plan-foot">
        {plan.status === 'draft' && (
          <>
            <button type="button" className="bl-btn" disabled={blocked} onClick={() => void runAs('all')}>
              Approve and run
            </button>
            <button type="button" className="bl-btn" disabled={blocked} onClick={() => void runAs('step')}>
              Step by step
            </button>
            {dirty && (
              <button type="button" className="bl-btn" onClick={() => void save()}>
                Save edits
              </button>
            )}
            <button
              type="button"
              className="bl-btn"
              title="Have a model from a different company check the writing step and give a corrected version"
              onClick={() => void send({ type: 'plan_review', id: plan.id })}
            >
              Add a review step
            </button>
            <button type="button" className="bl-btn out-danger" onClick={() => void send({ type: 'plan_cancel', id: plan.id })}>
              Discard
            </button>
          </>
        )}
        {plan.status === 'paused' && (
          <>
            <button type="button" className="bl-btn" disabled={blocked} onClick={() => void runAs('step')}>
              Next step
            </button>
            <button type="button" className="bl-btn" disabled={blocked} onClick={() => void runAs('all')}>
              Run the rest
            </button>
            <button type="button" className="bl-btn out-danger" onClick={() => void send({ type: 'plan_cancel', id: plan.id })}>
              Stop
            </button>
          </>
        )}
        {plan.status === 'waiting' && (
          <>
            <button type="button" className="bl-btn" onClick={() => void send({ type: 'plan_decide', id: plan.id, choice: 'retry' })}>
              Retry step
            </button>
            <button type="button" className="bl-btn" onClick={() => void send({ type: 'plan_decide', id: plan.id, choice: 'skip' })}>
              Skip it
            </button>
            <button type="button" className="bl-btn out-danger" onClick={() => void send({ type: 'plan_decide', id: plan.id, choice: 'stop' })}>
              Stop plan
            </button>
          </>
        )}
        {plan.status === 'running' && (
          <button type="button" className="bl-btn out-danger" onClick={() => void send({ type: 'plan_cancel', id: plan.id })}>
            Stop
          </button>
        )}
      </footer>
    </aside>
  )
}
