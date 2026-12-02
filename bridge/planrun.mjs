import { randomUUID } from 'node:crypto'
import { savePlan, recentPlans, rememberPlan, similarPlans, markMemoryUsed } from './state.mjs'
import { checkStep, runTool } from './tools.mjs'
import { lanes } from './router.mjs'
import {
  PLAN_SCHEMA,
  PLAN_TOOLS,
  plannerPrompt,
  resolveInputs,
  addReviewStep,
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
/** At or above this task similarity, a remembered plan is reused as the draft. */
export const REUSE_AT = 0.8

/**
 * The results still true after the steps were edited. `before` maps each step
 * id to its JSON before the edit. A finished step keeps its result only if it
 * is unchanged and reads no output of a step that changed (directly or down a
 * chain of <stepN.output> references); everything else runs again. Results
 * that never finished are always dropped. Exported for tests.
 */
export function keptResults(steps, results, before) {
  const stale = new Set()
  for (const s of steps) if (before.get(s.id) !== JSON.stringify(s)) stale.add(String(s.id))
  const reads = (s) => [...JSON.stringify(s.inputs ?? {}).matchAll(/<step(\d+)\.output>/g)].map((m) => m[1])
  for (let grew = true; grew; ) {
    grew = false
    for (const s of steps) {
      if (!stale.has(String(s.id)) && reads(s).some((id) => stale.has(id))) {
        stale.add(String(s.id))
        grew = true
      }
    }
  }
  const kept = {}
  for (const s of steps) {
    const r = results?.[s.id]
    if (r?.state === 'done' && !stale.has(String(s.id))) kept[s.id] = r
  }
  return kept
}

export function createPlans({ jobs, broadcast, claudeModel, handoffs = null }) {
  const plans = new Map()
  const controllers = new Map()
  const shellRuns = new Map()
  const activeShellRuns = () => [...shellRuns.values()]
  const reportShell = (id, command, running) => {
    if (running) shellRuns.set(id, { id, source: 'Monday', command })
    else if (!shellRuns.delete(id)) return
    broadcast({ type: 'shell_runs', shellRuns: activeShellRuns() })
  }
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
  /** The plan's own timeline in the event log: when it ran, and each step's state. */
  const record = (p, type, data) => jobs.event?.(`plan-${p.id}`, type, data)
  const stepEvent = (p, step) => {
    const r = p.results[step.id] ?? {}
    record(p, 'step_status', { plan: p.id, id: step.id, tool: step.tool, state: r.state, ...(r.reason ? { reason: r.reason } : {}) })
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

  /**
   * Runs the planner for a plan, with similar past plans as examples. On the
   * first round it may come back with up to five questions instead of steps
   * (the plan's DISCUSS step); after you answer, it must plan.
   */
  async function draftWithPlanner(p, examples) {
    try {
      const mayAsk = !p.asked
      const out = await jobs.structured(plannerPrompt(p.task, await available(), examples, { mayAsk }), PLAN_SCHEMA)
      const questions = Array.isArray(out?.questions) ? out.questions.map(String).filter((q) => q.trim()).slice(0, 5) : []
      if (mayAsk && questions.length > 0) {
        p.questions = questions
        p.status = 'asking'
        return
      }
      p.summary = String(out?.summary ?? '')
      p.steps = untrusted(out?.steps)
      p.validation = validate(p.steps)
      p.status = 'draft'
      p.basedOn = examples.length
        ? { id: examples[0].id, task: examples[0].task, score: examples[0].score, reused: false, count: examples.length }
        : null
    } catch (err) {
      p.status = 'failed'
      p.error = `planning failed: ${err?.message ?? err}`
    }
  }

  /**
   * Makes a draft for a task. A remembered plan for a near-identical task is
   * reused as it is (no planner call: nothing spent); otherwise the planner
   * writes one, with the closest past plans as examples to adapt.
   */
  async function create({ task, from = 'you', fresh = false }) {
    if (typeof task !== 'string' || !task.trim()) throw new Error('the task is empty')
    const p = newPlan(task, from)
    const past = similarPlans(p.task, { limit: 3, threshold: 0.25 })
    const best = past[0]
    if (!fresh && best && best.score >= REUSE_AT) {
      p.summary = best.summary ?? ''
      p.steps = untrusted(best.steps)
      p.validation = validate(p.steps)
      p.status = 'draft'
      p.basedOn = { id: best.id, task: best.task, score: best.score, reused: true, count: 1 }
      markMemoryUsed(best.id)
      changed(p)
      return view(p)
    }
    changed(p)
    await draftWithPlanner(p, past)
    changed(p)
    return view(p)
  }

  /**
   * Your answers to the planner's questions. They join the task, and the
   * planner must now produce the plan: there is no second round of questions.
   */
  async function answer(id, answers) {
    const p = get(id)
    if (p.status !== 'asking') throw new Error('this plan is not waiting for answers')
    const qa = (p.questions ?? [])
      .map((q, i) => `Q: ${q}\nA: ${String(answers?.[i] ?? '').trim() || '(not answered; use a TODO if it matters)'}`)
      .join('\n')
    p.task = `${p.task}\n\nAnswers to the planner's questions:\n${qa}`.slice(0, 8000)
    p.asked = true
    p.questions = []
    p.status = 'drafting'
    changed(p)
    await draftWithPlanner(p, similarPlans(p.task, { limit: 3, threshold: 0.25 }))
    changed(p)
    return view(p)
  }

  /** Write-then-review: a review by another model family, after the writing step. */
  async function addReview(id) {
    const p = get(id)
    if (p.status !== 'draft') throw new Error('add a review before the plan runs')
    p.steps = addReviewStep(p.steps, p.task, await available())
    p.validation = validate(p.steps)
    changed(p)
    return view(p)
  }

  /** "Plan it fresh": replaces a reused draft with one from the planner. */
  async function replan(id) {
    const p = get(id)
    if (p.status !== 'draft') throw new Error(`cannot re-plan a plan that is ${p.status}`)
    p.status = 'drafting'
    p.results = {}
    changed(p)
    const past = similarPlans(p.task, { limit: 3, threshold: 0.25 }).filter((m) => m.id !== p.basedOn?.id || !p.basedOn?.reused)
    await draftWithPlanner(p, past)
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
    const before = new Map(p.steps.map((s) => [s.id, JSON.stringify(s)]))
    p.steps = Array.isArray(steps) ? steps : p.steps
    p.validation = validate(p.steps)
    p.results = keptResults(p.steps, p.results, before)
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
    record(p, 'plan', { id: p.id, task: p.task.slice(0, 500), mode: p.mode, steps: p.steps.map((s) => ({ id: s.id, tool: s.tool })) })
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
      // A plan that finished cleanly is remembered for similar tasks later.
      // Ticks on shell commands are not kept: a reused plan asks again.
      if (!p.steps.some((s) => p.results[s.id]?.state === 'failed')) {
        p.remembered = rememberPlan({ task: p.task, summary: p.summary, steps: untrusted(p.steps) })
      }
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
            runTool(step, inputs, {
              signal,
              onShellState: (running) => reportShell(`${p.id}:${step.id}:${r.attempts}`, inputs.command, running),
            }),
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
        stepEvent(p, step)
        return 'ok'
      } catch (err) {
        if (signal.aborted) {
          Object.assign(r, { state: 'cancelled', reason: 'stopped' })
          p.status = 'cancelled'
          changed(p)
          stepEvent(p, step)
          return 'cancelled'
        }
        r.reason = String(err?.message ?? err)
        const policy = step.on_failure ?? 'stop'
        if (policy === 'retry_once_then_ask' && r.attempts < 2) continue
        if (policy === 'skip') {
          r.state = 'skipped'
          changed(p)
          stepEvent(p, step)
          return 'ok'
        }
        r.state = 'failed'
        p.status = policy === 'stop' ? 'failed' : 'waiting'
        p.error = `step ${step.id}: ${r.reason}`
        changed(p)
        stepEvent(p, step)
        return 'halt'
      }
    }
  }

  const list = () => [...plans.values()].sort((a, b) => b.updated - a.updated).slice(0, 20).map(view)
  const status = (id) => view(get(id))

  return { create, replan, answer, addReview, propose, update, run, next, decide, cancel, list, status, activeShellRuns }
}
