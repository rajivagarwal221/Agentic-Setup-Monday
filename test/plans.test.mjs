import { test } from 'node:test'
import assert from 'node:assert/strict'
import { validatePlan, verifyOutput, resolveInputs, stepPrompt } from '../bridge/plans.mjs'
import { createPlans } from '../bridge/planrun.mjs'
import { openState } from '../bridge/state.mjs'
import { forgetLanes } from '../bridge/router.mjs'

const step = (id, tool, inputs, extra = {}) => ({ id, tool, inputs, expected: 'x', on_failure: 'stop', ...extra })

test('a good plan passes', () => {
  const v = validatePlan([
    step(1, 'run_free', { prompt: 'Summarise the notes' }),
    step(2, 'run_claude', { prompt: 'Review it', context: '<step1.output>' }),
    step(3, 'save_output', { content: '<step2.output>', title: 'Review' }),
  ])
  assert.deepEqual(v, { ok: true, errors: [], todos: [] })
})

test('the validator rejects unknown tools, missing inputs and bad references before anything runs', () => {
  const v = validatePlan([
    step(1, 'run_gpt9', { prompt: 'x' }),
    step(2, 'run_claude', {}),
    step(3, 'run_free', { prompt: 'x', context: '<step7.output>' }),
    step(3, 'run_free', { prompt: 'x' }),
    step(5, 'run_free', { prompt: 'x', colour: 'red' }, { on_failure: 'shrug' }),
  ])
  assert.equal(v.ok, false)
  const all = v.errors.join('\n')
  assert.match(all, /unknown tool "run_gpt9"/)
  assert.match(all, /step 2: missing input "prompt"/)
  assert.match(all, /<step7.output>" refers to a step that does not come before it/)
  assert.match(all, /id 3 is used twice/)
  assert.match(all, /unexpected input "colour"/)
  assert.match(all, /on_failure must be one of/)
})

test('TODOs block running and become questions for you', () => {
  const v = validatePlan([step(1, 'run_free', { prompt: 'TODO: which city is the trip to?' })])
  assert.equal(v.ok, false)
  assert.deepEqual(v.errors, [])
  assert.deepEqual(v.todos, [{ step: 1, field: 'prompt', question: 'which city is the trip to?' }])
})

test('verifiers check the output, not just that a model answered', () => {
  assert.equal(verifyOutput(step(1, 'run_free', {}), '   ').ok, false)
  assert.equal(verifyOutput(step(1, 'run_free', {}, { verify: { type: 'contains', text: 'Mumbai' } }), 'trip to mumbai').ok, true)
  assert.equal(verifyOutput(step(1, 'run_free', {}, { verify: { type: 'min_length', n: 50 } }), 'short').ok, false)
  assert.equal(verifyOutput(step(1, 'run_free', {}, { verify: { type: 'json' } }), '```json\n{"a":1}\n```').ok, true)
  assert.equal(verifyOutput(step(1, 'run_free', {}, { verify: { type: 'json' } }), 'not json').ok, false)
})

test('earlier outputs are passed along by reference', () => {
  const inputs = resolveInputs({ prompt: 'Review', context: 'Draft: <step1.output>' }, { 1: 'hello' })
  assert.deepEqual(inputs, { prompt: 'Review', context: 'Draft: hello' })
  assert.equal(stepPrompt(inputs), 'Context:\nDraft: hello\n\nTask:\nReview')
})

/** A stand-in for jobs.mjs: answers from a script of replies per lane. */
function fakeJobs(script) {
  const calls = []
  return {
    calls,
    run: async ({ lane, prompt }) => {
      calls.push({ lane, prompt })
      const next = script[lane]?.shift()
      if (next instanceof Error) throw next
      return { text: next ?? 'ok', lane }
    },
    saveOutput: () => 1,
    structured: async () => ({ summary: 'Two steps', steps: [step(1, 'run_claude', { prompt: 'Draft it' }), step(2, 'save_output', { content: '<step1.output>' })] }),
  }
}

const settle = () => new Promise((r) => setTimeout(r, 20))

test('a plan is drafted, approved, run, checked and saved', async () => {
  await openState(':memory:')
  forgetLanes()
  const frames = []
  const jobs = fakeJobs({ 'claude-cli': ['The draft.'] })
  const plans = createPlans({ jobs, broadcast: (f) => frames.push(f), claudeModel: 'm' })
  const draft = await plans.create({ task: 'Write a note' })
  assert.equal(draft.status, 'draft')
  assert.equal(draft.validation.ok, true)
  assert.equal(jobs.calls.length, 0, 'nothing runs before approval')
  plans.run(draft.id, 'all')
  await settle()
  const done = plans.status(draft.id)
  assert.equal(done.status, 'done')
  assert.equal(done.results[1].output, 'The draft.')
  assert.equal(done.results[2].state, 'done')
  assert.ok(frames.some((f) => f.type === 'plan' && f.plan.status === 'running'))
})

test('step by step pauses after each step', async () => {
  await openState(':memory:')
  const jobs = fakeJobs({ 'claude-cli': ['one'] })
  const plans = createPlans({ jobs, broadcast: () => {}, claudeModel: 'm' })
  const p = plans.propose({ task: 't', steps: [step(1, 'run_claude', { prompt: 'a' }), step(2, 'save_output', { content: '<step1.output>' })] })
  plans.run(p.id, 'step')
  await settle()
  assert.equal(plans.status(p.id).status, 'paused')
  plans.next(p.id)
  await settle()
  assert.equal(plans.status(p.id).status, 'done')
})

test('retry once, then ask; skip keeps going; stop halts', async () => {
  await openState(':memory:')
  const jobs = fakeJobs({ 'claude-cli': [new Error('flaky'), new Error('flaky again'), 'third time'] })
  const plans = createPlans({ jobs, broadcast: () => {}, claudeModel: 'm' })
  const p = plans.propose({ task: 't', steps: [step(1, 'run_claude', { prompt: 'a' }, { on_failure: 'retry_once_then_ask' })] })
  plans.run(p.id)
  await settle()
  let s = plans.status(p.id)
  assert.equal(s.status, 'waiting')
  assert.equal(s.results[1].attempts, 2)
  plans.decide(p.id, 'retry')
  await settle()
  assert.equal(plans.status(p.id).status, 'done')

  const failing = fakeJobs({ 'claude-cli': [new Error('down')], 'codex-cli': [new Error('down')] })
  const plans2 = createPlans({ jobs: failing, broadcast: () => {}, claudeModel: 'm' })
  const q = plans2.propose({
    task: 't',
    steps: [step(1, 'run_codex', { prompt: 'a' }, { on_failure: 'skip' }), step(2, 'run_claude', { prompt: 'b' }), step(3, 'save_output', { content: 'c' })],
  })
  plans2.run(q.id)
  await settle()
  s = plans2.status(q.id)
  assert.equal(s.results[1].state, 'skipped')
  assert.equal(s.results[2].state, 'failed')
  assert.equal(s.status, 'failed')
  assert.equal(s.results[3], undefined)
})

test('a plan with problems cannot be run', async () => {
  await openState(':memory:')
  const plans = createPlans({ jobs: fakeJobs({}), broadcast: () => {}, claudeModel: 'm' })
  const p = plans.propose({ task: 't', steps: [step(1, 'run_free', { prompt: 'TODO: what topic?' })] })
  assert.throws(() => plans.run(p.id), /problems to fix/)
  const fixed = plans.update(p.id, [step(1, 'run_free', { prompt: 'Topic: tides' })])
  assert.equal(fixed.validation.ok, true)
})

test('a failing step that is not checked as ok fails its verifier', async () => {
  await openState(':memory:')
  const jobs = fakeJobs({ 'claude-cli': ['no city here'] })
  const plans = createPlans({ jobs, broadcast: () => {}, claudeModel: 'm' })
  const p = plans.propose({ task: 't', steps: [step(1, 'run_claude', { prompt: 'a' }, { verify: { type: 'contains', text: 'Mumbai' } })] })
  plans.run(p.id)
  await settle()
  const s = plans.status(p.id)
  assert.equal(s.status, 'failed')
  assert.match(s.results[1].reason, /check failed: does not contain "Mumbai"/)
})

test('the planner may ask up to five questions once, then must plan', async () => {
  await openState(':memory:')
  const prompts = []
  const jobs = {
    run: async () => ({ text: 'ok' }),
    saveOutput: () => 1,
    structured: async (prompt) => {
      prompts.push(prompt)
      return prompts.length === 1
        ? { summary: '', questions: ['Which city?', 'For whom?', 'Budget?', 'When?', 'How long?', 'Sixth?'], steps: [] }
        : { summary: 'Trip', questions: ['Still curious?'], steps: [step(1, 'run_claude', { prompt: 'Plan a trip' })] }
    },
  }
  const plans = createPlans({ jobs, broadcast: () => {}, claudeModel: 'm' })
  const asked = await plans.create({ task: 'Plan a weekend trip' })
  assert.equal(asked.status, 'asking')
  assert.equal(asked.questions.length, 5, 'at most five')
  assert.throws(() => plans.run(asked.id), /cannot run/)
  const planned = await plans.answer(asked.id, ['Goa', 'two friends'])
  assert.equal(planned.status, 'draft', 'no second round, even if the planner asks again')
  assert.match(prompts[1], /must return the plan now/)
  assert.match(prompts[1], /Q: Which city\?\nA: Goa/)
  assert.match(prompts[1], /Q: Budget\?\nA: \(not answered/)
})

test('write-then-review adds a different family after the writer and rewires later steps', async () => {
  const { addReviewStep } = await import('../bridge/plans.mjs')
  const steps = [
    step(1, 'read_file', { path: 'notes.md' }),
    step(2, 'run_codex', { prompt: 'Write the script', context: '<step1.output>' }),
    step(3, 'write_file', { path: 'script.py', content: '<step2.output>' }),
    step(4, 'save_output', { content: 'From <step2.output> and <step3.output>' }),
  ]
  const out = addReviewStep(steps, 'a backup script', new Set(['claude-cli', 'codex-cli']))
  assert.deepEqual(out.map((s) => `${s.id}:${s.tool}`), ['1:read_file', '2:run_codex', '3:run_claude', '4:write_file', '5:save_output'])
  assert.equal(out[2].inputs.context, '<step2.output>')
  assert.equal(out[3].inputs.content, '<step3.output>', 'later steps use the reviewed version')
  assert.equal(out[4].inputs.content, 'From <step3.output> and <step4.output>')
  assert.deepEqual(validatePlan(out), { ok: true, errors: [], todos: [] })

  // Claude wrote it: Codex reviews. Nobody else available: refused.
  const byClaude = addReviewStep([step(1, 'run_claude', { prompt: 'x' })], 't', new Set(['claude-cli', 'codex-cli']))
  assert.equal(byClaude[1].tool, 'run_codex')
  assert.throws(() => addReviewStep([step(1, 'run_claude', { prompt: 'x' })], 't', new Set(['claude-cli'])), /different company/)
  assert.throws(() => addReviewStep([step(1, 'read_file', { path: 'a' })], 't', new Set(['claude-cli'])), /no writing step/)
})

test('a run records a plan event and a step_status for every step', async () => {
  await openState(':memory:')
  const events = []
  const jobs = { ...fakeJobs({ 'claude-cli': ['draft'] }), event: (turn, type, data) => events.push({ turn, type, data }) }
  const plans = createPlans({ jobs, broadcast: () => {}, claudeModel: 'm' })
  const p = plans.propose({ task: 't', steps: [step(1, 'run_claude', { prompt: 'a' }), step(2, 'save_output', { content: '<step1.output>' })] })
  plans.run(p.id)
  await settle()
  assert.deepEqual(events.map((e) => e.type), ['plan', 'step_status', 'step_status'])
  assert.equal(events[0].turn, `plan-${p.id}`)
  assert.deepEqual(events[0].data.steps, [{ id: 1, tool: 'run_claude' }, { id: 2, tool: 'save_output' }])
  assert.deepEqual(events.slice(1).map((e) => `${e.data.id}:${e.data.state}`), ['1:done', '2:done'])
})

test('only an input that starts with TODO is a question; TODO markers inside text are content', () => {
  const v = validatePlan([
    step(1, 'run_free', { prompt: 'Write the email. Leave [TODO: phone number] for the user to fill in later.' }),
    step(2, 'run_free', { prompt: '  TODO: who signs it?' }),
  ])
  assert.deepEqual(v.todos, [{ step: 2, field: 'prompt', question: 'who signs it?' }])
})
