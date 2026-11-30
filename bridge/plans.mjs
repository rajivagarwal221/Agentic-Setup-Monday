/**
 * Plans: a task turned into numbered, typed steps that are checked before
 * anything runs, approved by you, then executed one step at a time with a
 * cheap check after each.
 *
 *   [{ "id": 1, "tool": "run_free", "inputs": { "prompt": "…" },
 *      "expected": "a bullet summary", "verify": { "type": "min_length", "n": 200 },
 *      "on_failure": "stop" },
 *    { "id": 2, "tool": "run_claude", "inputs": { "prompt": "…", "context": "<step1.output>" },
 *      "expected": "final answer", "on_failure": "retry_once_then_ask" }]
 *
 * The executor never improvises: all thinking happens when the plan is made.
 * Unknown facts are written as "TODO: <question>" and filled in on the
 * approval screen, not by more chat. "The model returned" is not success:
 * every step's output must pass its verifier.
 */

import { TOOL_SPECS } from './tools.mjs'
import { TARGETS } from './handoffs.mjs'

/** What a step may call: model lanes, then tools that run without a model. */
export const PLAN_TOOLS = {
  run_claude: { lane: 'claude-cli', about: 'Claude (paid plan): hard reasoning, careful writing, web lookups, reading files, final review' },
  run_codex: { lane: 'codex-cli', about: 'Codex (paid plan): code, scripts, a second opinion from another model family' },
  run_antigravity: { lane: 'antigravity', about: 'Gemini via Antigravity (paid plan): very long inputs' },
  run_free: { lane: 'free', about: 'a free-tier API model: summarise, rewrite, classify, draft' },
  run_local: { lane: 'local', about: 'an Ollama model: quick, cheap language work' },
  save_output: { lane: null, about: 'put a finished result on the Outputs page' },
  list_dir: { lane: null, about: 'list a folder (inputs: path, optional glob like "*.pdf")' },
  read_file: { lane: null, about: 'read a text file up to 200 KB (inputs: path)' },
  write_file: { lane: null, about: "write a file into Monday's outputs folder (inputs: path relative to it, content)" },
  run_shell: { lane: null, about: 'run a PowerShell command (inputs: command, optional cwd). Read-only commands like git status run freely; anything else waits for the user to allow it' },
  read_url: { lane: null, about: 'read a web page as text (inputs: url)' },
  browse_url: {
    lane: null,
    about: 'open a page in a real headless browser, for pages built by JavaScript that read_url sees as empty (inputs: url, optional screenshot: "yes")',
  },
  handoff: {
    lane: null,
    about: `hand a polished prompt to an app the user finishes by hand (inputs: app = ${Object.keys(TARGETS).join(' | ')}, prompt). Copies the prompt and opens the app; the user presses Enter and saves the result, which Monday picks up`,
  },
}

const LANE_INPUTS = { prompt: true, context: false }
export const TOOL_INPUTS = {
  run_claude: LANE_INPUTS,
  run_codex: LANE_INPUTS,
  run_antigravity: LANE_INPUTS,
  run_free: LANE_INPUTS,
  run_local: LANE_INPUTS,
  save_output: { content: true, title: false },
  ...TOOL_SPECS,
  handoff: { app: true, prompt: true },
}

export const ON_FAILURE = ['stop', 'retry_once_then_ask', 'skip', 'ask']
export const VERIFY_TYPES = ['non_empty', 'contains', 'min_length', 'json']
export const MAX_STEPS = 12

const REF = /<step(\d+)\.output>/g
/**
 * An input the user must fill is written as "TODO: <question>" from its first
 * word. TODO markers inside a longer prompt ("[TODO: phone number]" left in a
 * draft on purpose) are content, not questions.
 */
const TODO = /^\s*TODO\b/

/**
 * Checks a plan before anything runs. Returns { ok, errors, todos }; todos
 * are inputs still marked TODO, which block running until filled in.
 */
export function validatePlan(steps, machineCheck = null) {
  const errors = []
  const todos = []
  if (!Array.isArray(steps) || steps.length === 0) return { ok: false, errors: ['the plan has no steps'], todos }
  if (steps.length > MAX_STEPS) errors.push(`the plan has ${steps.length} steps; the limit is ${MAX_STEPS}`)
  const seen = new Set()
  let last = 0
  for (const [i, step] of steps.entries()) {
    const where = `step ${step?.id ?? i + 1}`
    if (!step || typeof step !== 'object') {
      errors.push(`${where} is not an object`)
      continue
    }
    if (!Number.isInteger(step.id) || step.id < 1) errors.push(`${where}: id must be a positive whole number`)
    else if (seen.has(step.id)) errors.push(`${where}: id ${step.id} is used twice`)
    else if (step.id <= last) errors.push(`${where}: ids must increase`)
    if (Number.isInteger(step.id)) {
      seen.add(step.id)
      last = Math.max(last, step.id)
    }
    const spec = TOOL_INPUTS[step.tool]
    if (!spec) {
      errors.push(`${where}: unknown tool "${step.tool}". Tools: ${Object.keys(TOOL_INPUTS).join(', ')}`)
      continue
    }
    const inputs = step.inputs
    if (!inputs || typeof inputs !== 'object' || Array.isArray(inputs)) {
      errors.push(`${where}: inputs must be an object`)
      continue
    }
    for (const [name, required] of Object.entries(spec)) {
      const v = inputs[name]
      if (required && (typeof v !== 'string' || !v.trim())) errors.push(`${where}: missing input "${name}"`)
      if (v !== undefined && typeof v !== 'string') errors.push(`${where}: input "${name}" must be text`)
    }
    for (const name of Object.keys(inputs)) {
      if (!(name in spec)) errors.push(`${where}: unexpected input "${name}"`)
    }
    for (const [name, v] of Object.entries(inputs)) {
      if (typeof v !== 'string') continue
      for (const m of v.matchAll(REF)) {
        const ref = Number(m[1])
        if (!seen.has(ref) || ref >= step.id) errors.push(`${where}: "${m[0]}" refers to a step that does not come before it`)
      }
      if (TODO.test(v)) todos.push({ step: step.id, field: name, question: v.replace(/^.*?\bTODO\b:?\s*/s, '').trim() || v })
    }
    if (step.on_failure !== undefined && !ON_FAILURE.includes(step.on_failure))
      errors.push(`${where}: on_failure must be one of ${ON_FAILURE.join(', ')}`)
    if (step.verify !== undefined) {
      const v = step.verify
      if (!v || !VERIFY_TYPES.includes(v.type)) errors.push(`${where}: verify.type must be one of ${VERIFY_TYPES.join(', ')}`)
      else if (v.type === 'contains' && (typeof v.text !== 'string' || !v.text)) errors.push(`${where}: verify "contains" needs text`)
      else if (v.type === 'min_length' && !(Number.isInteger(v.n) && v.n > 0)) errors.push(`${where}: verify "min_length" needs a positive n`)
    }
    if (step.expected !== undefined && typeof step.expected !== 'string') errors.push(`${where}: expected must be text`)
    if (step.confirmed !== undefined && typeof step.confirmed !== 'boolean') errors.push(`${where}: confirmed must be true or false`)
    if (step.tool === 'handoff' && typeof inputs.app === 'string' && !TARGETS[inputs.app])
      errors.push(`${where}: unknown app "${inputs.app}". Apps: ${Object.keys(TARGETS).join(', ')}`)
    // Paths, URLs and the shell allowlist need the machine (tools.mjs).
    const problem = machineCheck?.(step)
    if (problem) errors.push(problem)
  }
  return { ok: errors.length === 0 && todos.length === 0, errors, todos }
}

/** The cheap check after a step. Returns { ok, reason }. */
export function verifyOutput(step, output) {
  const text = typeof output === 'string' ? output.trim() : ''
  const v = step.verify ?? { type: 'non_empty' }
  if (!text) return { ok: false, reason: 'the step produced nothing' }
  switch (v.type) {
    case 'contains':
      return text.toLowerCase().includes(String(v.text).toLowerCase())
        ? { ok: true, reason: `contains "${v.text}"` }
        : { ok: false, reason: `does not contain "${v.text}"` }
    case 'min_length':
      return text.length >= v.n ? { ok: true, reason: `${text.length} characters` } : { ok: false, reason: `only ${text.length} of ${v.n} characters` }
    case 'json': {
      const body = text.replace(/^```(?:json)?\s*|\s*```$/g, '')
      try {
        JSON.parse(body)
        return { ok: true, reason: 'valid JSON' }
      } catch {
        return { ok: false, reason: 'not valid JSON' }
      }
    }
    default:
      return { ok: true, reason: 'not empty' }
  }
}

/** Which company each model lane belongs to, for write-then-review. */
const FAMILY = { run_claude: 'anthropic', run_codex: 'openai', run_antigravity: 'google', run_free: 'open', run_local: 'open' }

/**
 * Adds a review step on a different model family right after the last
 * writing step (write-then-review), renumbers what follows, and points later
 * steps at the reviewed version instead of the draft. Returns the new steps,
 * or throws when there is nothing to review or no other family to review it.
 */
export function addReviewStep(steps, task, available) {
  const writer = [...steps].reverse().find((s) => FAMILY[s.tool])
  if (!writer) throw new Error('there is no writing step to review')
  const usable = (tool) => available.has(PLAN_TOOLS[tool].lane)
  const reviewer =
    FAMILY[writer.tool] === 'anthropic'
      ? ['run_codex', 'run_antigravity'].find(usable)
      : ['run_claude', 'run_codex', 'run_antigravity'].find((t) => FAMILY[t] !== FAMILY[writer.tool] && usable(t))
  if (!reviewer) throw new Error('no model from a different company is available to review it')
  const at = writer.id + 1
  const bump = (v) =>
    typeof v === 'string'
      ? v.replace(REF, (m, n) => {
          const k = Number(n)
          // Later steps that used the draft now use the reviewed version.
          if (k === writer.id) return `<step${at}.output>`
          return k >= at ? `<step${k + 1}.output>` : m
        })
      : v
  const review = {
    id: at,
    tool: reviewer,
    inputs: {
      prompt:
        `Review the draft in the context against this task: ${JSON.stringify(task)}. ` +
        'List the concrete problems (bugs, wrong facts, unclear or missing parts) in a few lines, then give the full corrected version.',
      context: `<step${writer.id}.output>`,
    },
    expected: 'a short list of problems, then the corrected version',
    on_failure: 'retry_once_then_ask',
  }
  return steps.flatMap((s) => {
    if (s.id < writer.id) return [s]
    if (s.id === writer.id) return [s, review]
    return [{ ...s, id: s.id + 1, inputs: Object.fromEntries(Object.entries(s.inputs ?? {}).map(([k, v]) => [k, bump(v)])) }]
  })
}

/** Fills <stepN.output> references from earlier results. */
export function resolveInputs(inputs, outputs) {
  const out = {}
  for (const [k, v] of Object.entries(inputs ?? {})) {
    out[k] = typeof v === 'string' ? v.replace(REF, (_, n) => outputs[Number(n)] ?? '') : v
  }
  return out
}

/** What a lane step actually sends: the context first, then the instruction. */
export function stepPrompt(inputs) {
  return inputs.context ? `Context:\n${inputs.context}\n\nTask:\n${inputs.prompt}` : inputs.prompt
}

/** The JSON schema the planner's answer must match (Agent SDK outputFormat). */
export const PLAN_SCHEMA = {
  type: 'object',
  properties: {
    summary: { type: 'string' },
    questions: { type: 'array', items: { type: 'string' }, maxItems: 5 },
    steps: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'integer' },
          tool: { type: 'string', enum: Object.keys(PLAN_TOOLS) },
          inputs: {
            type: 'object',
            properties: {
              prompt: { type: 'string' },
              context: { type: 'string' },
              content: { type: 'string' },
              title: { type: 'string' },
              path: { type: 'string' },
              glob: { type: 'string' },
              command: { type: 'string' },
              cwd: { type: 'string' },
              url: { type: 'string' },
              screenshot: { type: 'string' },
              app: { type: 'string', enum: Object.keys(TARGETS) },
            },
            additionalProperties: false,
          },
          expected: { type: 'string' },
          verify: {
            type: 'object',
            properties: { type: { type: 'string', enum: VERIFY_TYPES }, text: { type: 'string' }, n: { type: 'integer' } },
            required: ['type'],
            additionalProperties: false,
          },
          on_failure: { type: 'string', enum: ON_FAILURE },
        },
        required: ['id', 'tool', 'inputs', 'expected', 'on_failure'],
        additionalProperties: false,
      },
    },
  },
  required: ['summary', 'steps'],
  additionalProperties: false,
}

/** The planner's instructions, with the lanes that can actually run now. */
export function plannerPrompt(task, available, examples = [], { mayAsk = true } = {}) {
  const tools = Object.entries(PLAN_TOOLS)
    .filter(([, t]) => t.lane === null || available.has(t.lane))
    .map(([name, t]) => `- ${name}: ${t.about}`)
    .join('\n')
  return `Turn this task into a short plan that another program will execute step by step, without improvising.

Task:
${task}

Tools available now:
${tools}

Rules:
- At most 8 steps. Fewer is better. ids start at 1 and increase.
- Every lane step's "prompt" must be complete on its own: the model running it sees nothing else.
  To pass an earlier result along, put "<stepN.output>" in "context" (or in "content" for save_output).
- Save the user's paid plans: plain language work (summarise, rewrite, classify, draft) goes to run_free or
  run_local when available; run_claude for hard reasoning, the web or files; run_codex for code;
  run_antigravity only for very long inputs.
${
    mayAsk
      ? `- Discuss first, briefly: if the plan would be wrong without facts only the user knows (which file, which
  audience, a date, a budget), return up to 5 short questions in "questions" and an empty "steps". Ask only what
  changes the plan. If you can plan without asking, return "questions": [] and the steps.`
      : `- The user has answered your questions (they follow the task). You must return the plan now: "questions": [].`
  }
- If a fact is still unknown, write that input as "TODO: <question>". Do not guess.
- "expected" says in a few words what a good output looks like. Add "verify" when a cheap check fits:
  {"type":"contains","text":"..."}, {"type":"min_length","n":200} or {"type":"json"}; otherwise omit it.
- on_failure: "stop" for steps later ones depend on, "retry_once_then_ask" for flaky model steps,
  "skip" for nice-to-have steps.
- Write then review: for code, or writing the user will publish or send, have one model family write and a
  DIFFERENT family review (run_codex writes, run_claude reviews; or run_claude writes, run_codex reviews), with
  the draft passed as "<stepN.output>" context. Ask the reviewer for the corrected version, and save that.
- End with save_output when the result is something the user will keep.
- Use the non-model tools (list_dir, read_file, read_url, browse_url, run_shell, write_file) to gather or write
  things directly instead of asking a model to. Paths are Windows paths. Prefer read-only shell
  commands; only use another command when the task truly needs it, because the user must allow it.
- "summary" is one sentence describing the plan.${pastPlans(examples)}`
}

/** Plans that worked before, as examples for the planner (phase 8 memory). */
function pastPlans(examples) {
  if (!examples?.length) return ''
  const clip = (v) => (typeof v === 'string' && v.length > 300 ? `${v.slice(0, 300)}…` : v)
  const shown = examples.map((m, i) => {
    const steps = (m.steps ?? []).map((s) => ({ ...s, inputs: Object.fromEntries(Object.entries(s.inputs ?? {}).map(([k, v]) => [k, clip(v)])) }))
    return `Example ${i + 1} (task: ${JSON.stringify(m.task)}):\n${JSON.stringify(steps)}`
  })
  return `

Plans that worked before for similar tasks. Reuse their structure where it fits this task, and change
every input to match this task; never copy details that belong to the old one:
${shown.join('\n')}`
}
