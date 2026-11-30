import { test } from 'node:test'
import assert from 'node:assert/strict'
import { openState, rememberPlan, similarPlans, listMemory, forgetPlan, contentWords } from '../bridge/state.mjs'
import { createPlans, REUSE_AT } from '../bridge/planrun.mjs'
import { plannerPrompt } from '../bridge/plans.mjs'

const step = (id, tool, inputs, extra = {}) => ({ id, tool, inputs, expected: 'x', on_failure: 'stop', ...extra })
const settle = () => new Promise((r) => setTimeout(r, 20))

test('content words drop filler, keep what the task is about', () => {
  assert.deepEqual(contentWords('Please summarise the PDF in my Downloads for the team'), ['summarise', 'pdf', 'downloads', 'team'])
})

test('similar plans are found and ranked; unrelated ones are not', async () => {
  await openState(':memory:')
  rememberPlan({ task: 'Summarise the weekly sales report and email notes', steps: [step(1, 'run_free', { prompt: 'a' })] })
  rememberPlan({ task: 'Make a poster for the hackathon', steps: [step(1, 'run_claude', { prompt: 'b' })] })
  const hits = similarPlans('Summarise the weekly sales report')
  assert.equal(hits.length, 1)
  assert.match(hits[0].task, /sales report/)
  assert.ok(hits[0].score > 0.5)
  assert.equal(similarPlans('Book a flight to Delhi').length, 0)
})

test('the same plan again refreshes its memory instead of doubling it', async () => {
  await openState(':memory:')
  const a = rememberPlan({ task: 'Check git status and summarise commits', steps: [step(1, 'run_shell', { command: 'git status' })] })
  const b = rememberPlan({ task: 'check git status, summarise commits', steps: [step(1, 'run_shell', { command: 'git log' })] })
  assert.equal(a, b)
  assert.equal(listMemory().length, 1)
  assert.equal(listMemory()[0].steps[0].inputs.command, 'git log')
  assert.equal(forgetPlan(a), true)
  assert.equal(listMemory().length, 0)
})

/** A stand-in for jobs.mjs that counts planner calls. */
function fakeJobs() {
  const jobs = {
    plannerCalls: [],
    run: async () => ({ text: 'the answer' }),
    saveOutput: () => 1,
    recordTool: async (_m, fn) => fn(),
    structured: async (prompt) => {
      jobs.plannerCalls.push(prompt)
      return { summary: 'Fresh', steps: [step(1, 'run_claude', { prompt: 'Do it' }), step(2, 'save_output', { content: '<step1.output>' })] }
    },
  }
  return jobs
}

test('a finished plan is remembered; the same task later reuses it without calling the planner', async () => {
  await openState(':memory:')
  const jobs = fakeJobs()
  const plans = createPlans({ jobs, broadcast: () => {}, claudeModel: 'm' })
  const first = await plans.create({ task: 'Write release notes for Monday phase eight' })
  assert.equal(jobs.plannerCalls.length, 1)
  plans.run(first.id)
  await settle()
  const done = plans.status(first.id)
  assert.equal(done.status, 'done')
  assert.ok(done.remembered)

  const again = await plans.create({ task: 'Write release notes for Monday phase eight' })
  assert.equal(jobs.plannerCalls.length, 1, 'no planner call for a near-identical task')
  assert.equal(again.basedOn.reused, true)
  assert.ok(again.basedOn.score >= REUSE_AT)
  assert.deepEqual(again.steps.map((s) => s.tool), ['run_claude', 'save_output'])
  assert.equal(listMemory()[0].uses, 1)

  // "Plan it fresh" calls the planner after all.
  const fresh = await plans.replan(again.id)
  assert.equal(jobs.plannerCalls.length, 2)
  assert.equal(fresh.basedOn?.reused ?? false, false)
})

test('a similar but different task gets past plans as examples, not a copy', async () => {
  await openState(':memory:')
  rememberPlan({ task: 'Summarise the March sales report for the team', summary: 's', steps: [step(1, 'read_file', { path: 'C:/x/march.pdf' })] })
  const jobs = fakeJobs()
  const plans = createPlans({ jobs, broadcast: () => {}, claudeModel: 'm' })
  const p = await plans.create({ task: 'Summarise the April sales numbers for investors' })
  assert.equal(jobs.plannerCalls.length, 1)
  assert.match(jobs.plannerCalls[0], /Plans that worked before/)
  assert.match(jobs.plannerCalls[0], /March sales report/)
  assert.equal(p.basedOn.reused, false)
})

test('a remembered shell step comes back without its Allow tick', async () => {
  await openState(':memory:')
  rememberPlan({ task: 'Clean the build folder', steps: [step(1, 'run_shell', { command: 'Remove-Item dist -Recurse' }, { confirmed: true })] })
  const plans = createPlans({ jobs: fakeJobs(), broadcast: () => {}, claudeModel: 'm' })
  const p = await plans.create({ task: 'Clean the build folder' })
  assert.equal(p.basedOn.reused, true)
  assert.equal(p.steps[0].confirmed, undefined)
  assert.equal(p.validation.ok, false)
})

test('the planner prompt clips long example inputs', () => {
  const long = 'x'.repeat(1000)
  const prompt = plannerPrompt('task', new Set(['claude-cli']), [{ task: 't', steps: [step(1, 'run_claude', { prompt: long })] }])
  assert.ok(!prompt.includes(long))
  assert.match(prompt, /x{300}…/)
})
