import { randomUUID } from 'node:crypto'
import { savePlan, recentPlans } from './state.mjs'
import { checkStep, runTool } from './tools.mjs'
import { lanes } from './router.mjs'
import {
  PLAN_SCHEMA,
  PLAN_TOOLS,
  plannerPrompt,
  resolveInputs,
  stepPrompt,
  validatePlan,
  verifyOutput,
} from './plans.mjs'

/**
 * The plan lifecycle:
 *
 *   drafting ─▶ draft ──(you approve)──▶ running ─▶ done
 *                 ▲  edit                  │  ├─▶ paused   (step by step: after each step)
 *                 └────────────────────────┘  ├─▶ waiting  (a step failed and asks you: retry, skip, stop)
 *                                             ├─▶ failed   (a "stop" step failed)
 *                                             └─▶ cancelled
 *
 * Only a person approves: run(), next() and decide() come from the HUD.
 * Hermes may propose a plan and read its status, never run one.
 * Every change is saved to SQLite and broadcast to every open HUD.
 */
export function createPlans({ jobs, broadcast, claudeModel, handoffs = null }) {
  const plans = new Map()
  const controllers = new Map()
  for (const p of recentPlans(20).reverse()) {
    // A plan that was mid-run when the bridge stopped cannot pick up where it
    // left off safely; show it as paused so you decide what happens next.
    if (p?.id) plans.set(p.id, p.status === 'running' || p.status === 'drafting' ? { ...p, status: p.status === 'drafting' ? 'failed' : 'paused', error: p.status === 'drafting' ? 'the bridge restarted while planning' : p.error } : p)
  }

  const view = (p) => ({ ...p })
  const validate = (steps) => validatePlan(steps, checkStep)
  /**
   * Only a person ticks "Allow this command", on the approval screen. A plan
   * from the planner or from Hermes never arrives pre-allowed.
   */
  const untrusted = (steps) => (Array.isArray(steps) ? steps.map(({ confirmed: _c, ...s }) => s) : [])
  const changed = (p) => {
    p.updated = Date.now()
    savePlan(p)
    broadcast({ type: 'plan', plan: view(p) })
  }
  const get = (id) => {
    const p = plans.get(id)
    if (!p) throw new Error(`no plan ${id}`)
    return p
  }
  const available = async () => new Set((await lanes({ claudeModel })).filter((l) => l.available).map((l) => l.id))

  function newPlan(task, from) {
    const p = {
      id: randomUUID().slice(0, 8),
      task: String(task ?? '').slice(0, 4000),
      summary: '',
      from,
      status: 'drafting',
      steps: [],
      validation: { ok: false, errors: [], todos: [] },
      results: {},
      mode: 'all',
      error: null,
      created: Date.now(),
      updated: Date.now(),
    }
    plans.set(p.id, p)
    return p
  }

  /** Asks the planner for steps. Resolves once the draft is ready (or failed). */
  async function create({ task, from = 'you' }) {
    if (typeof task !== 'string' || !task.trim()) throw new Error('the task is empty')
    const p = newPlan(task, from)
    changed(p)
    try {
      const out = await jobs.structured(plannerPrompt(p.task, await available()), PLAN_SCHEMA)
      p.summary = String(out?.summary ?? '')
      p.steps = untrusted(out?.steps)
      p.validation = validate(p.steps)
      p.status = 'draft'
    } catch (err) {
      p.status = 'failed'
      p.error = `planning failed: ${err?.message ?? err}`
    }
    changed(p)
    return view(p)
  }

  /** A plan written elsewhere (Hermes). Validated, then shown for approval. */
  function propose({ task, summary = '', steps, from = 'hermes' }) {
    const p = newPlan(task || summary || 'Plan from Hermes', from)
    p.summary = String(summary ?? '')
    p.steps = untrusted(steps)
    p.validation = validate(p.steps)
    p.status = 'draft'
    changed(p)
    return view(p)
  }

  /** Edits from the approval screen. Only before running or while paused. */
  function update(id, steps) {
    const p = get(id)
    if (!['draft', 'paused', 'waiting', 'failed'].includes(p.status)) throw new Error(`cannot edit a plan that is ${p.status}`)
    p.steps = Array.isArray(steps) ? steps : p.steps
    p.validation = validate(p.steps)
    // Results of steps that were edited no longer describe them.
    for (const s of p.steps) {
      const r = p.results[s.id]
      if (r && r.state !== 'done') delete p.results[s.id]
    }
    if (p.status === 'failed' && !p.error?.startsWith('planning')) p.status = 'paused'
    changed(p)
    return view(p)
  }

  /** Approved: run everything ('all') or one step at a time ('step'). */
  function run(id, mode = 'all') {
    const p = get(id)
    if (!['draft', 'paused'].includes(p.status)) throw new Error(`cannot run a plan that is ${p.status}`)
    p.validation = validate(p.steps)
    if (!p.validation.ok) throw new Error('the plan has problems to fix first')
    p.mode = mode === 'step' ? 'step' : 'all'
    void drive(p)
    return view(p)
  }

  const next = (id) => run(id, 'step')

  /** After a step that asked: retry it, skip it, or stop the plan. */
  function decide(id, choice) {
    const p = get(id)
    if (p.status !== 'waiting') throw new Error('the plan is not waiting for a decision')
    const step = p.steps.find((s) => p.results[s.id]?.state === 'failed')
    if (!step) throw new Error('no failed step to decide about')
    if (choice === 'stop') {
      p.status = 'failed'
      changed(p)
      return view(p)
    }
    if (choice === 'skip') p.results[step.id] = { ...p.results[step.id], state: 'skipped' }
    else p.results[step.id] = { state: 'pending', attempts: 0 }
    p.status = 'paused'
    return run(id, p.mode)
  }

  function cancel(id) {
    const p = get(id)
    controllers.get(id)?.abort()
    if (!['done', 'cancelled'].includes(p.status)) {
      p.status = 'cancelled'
      changed(p)
    }
    return view(p)
  }

  async function drive(p) {
    const ctrl = new AbortController()
    controllers.set(p.id, ctrl)
    p.status = 'running'
    p.error = null
    changed(p)
    let ranOne = false
    try {
      for (const step of p.steps) {
        const r = (p.results[step.id] ??= { state: 'pending', attempts: 0 })
        if (r.state === 'done' || r.state === 'skipped') continue
        if (p.mode === 'step' && ranOne) {
          p.status = 'paused'
          changed(p)
          return
        }
        const outcome = await runStep(p, step, ctrl.signal)
        if (outcome === 'cancelled' || outcome === 'halt') return
        ranOne = true
      }
      p.status = 'done'
      changed(p)
    } finally {
      if (controllers.get(p.id) === ctrl) controllers.delete(p.id)
    }
  }

  /** Runs one step with its retry policy. Returns 'ok', 'halt' or 'cancelled'. */
  async function runStep(p, step, signal) {
    const r = p.results[step.id]
    for (;;) {
      r.state = 'running'
      r.attempts = (r.attempts ?? 0) + 1
      r.started = Date.now()
      changed(p)
      try {
        const outputs = Object.fromEntries(Object.entries(p.results).filter(([, x]) => x.state === 'done').map(([k, x]) => [k, x.output]))
        const inputs = resolveInputs(step.inputs, outputs)
        let output
        if (step.tool === 'save_output') {
          jobs.saveOutput({ title: inputs.title, content: inputs.content, prompt: p.task, from: 'plan' })
          output = inputs.content
        } else if (step.tool === 'handoff') {
          if (!handoffs) throw new Error('handoffs are not available')
          const h = await handoffs.create({ app: inputs.app, prompt: inputs.prompt, from: 'plan' })
          output = `Opened ${h.label} with the prompt copied (handoff #${h.id}). The user finishes it there; the result comes back to Outputs.`
        } else if (!PLAN_TOOLS[step.tool]?.lane) {
          // A machine tool: no model involved. Recorded in Activity like any tool call.
          output = await jobs.recordTool({ name: step.tool, input: inputs, from: 'plan' }, () =>
            runTool(step, inputs, { signal }),
          )
        } else {
          const lane = PLAN_TOOLS[step.tool]?.lane
          // Saved to Outputs only by an explicit save_output step, so a plan
          // does not fill the page with every intermediate draft.
          output = (await jobs.run({ lane, prompt: stepPrompt(inputs), from: 'plan', save: false }, signal)).text
        }
        const check = verifyOutput(step, output)
        if (!check.ok) throw Object.assign(new Error(`check failed: ${check.reason}`), { verify: true })
        Object.assign(r, { state: 'done', output, reason: check.reason, ms: Date.now() - r.started })
        changed(p)
        return 'ok'
      } catch (err) {
        if (signal.aborted) {
          Object.assign(r, { state: 'cancelled', reason: 'stopped' })
          p.status = 'cancelled'
          changed(p)
          return 'cancelled'
        }
        r.reason = String(err?.message ?? err)
        const policy = step.on_failure ?? 'stop'
        if (policy === 'retry_once_then_ask' && r.attempts < 2) continue
        if (policy === 'skip') {
          r.state = 'skipped'
          changed(p)
          return 'ok'
        }
        r.state = 'failed'
        p.status = policy === 'stop' ? 'failed' : 'waiting'
        p.error = `step ${step.id}: ${r.reason}`
        changed(p)
        return 'halt'
      }
    }
  }

  const list = () => [...plans.values()].sort((a, b) => b.updated - a.updated).slice(0, 20).map(view)
  const status = (id) => view(get(id))

  return { create, propose, update, run, next, decide, cancel, list, status }
}
