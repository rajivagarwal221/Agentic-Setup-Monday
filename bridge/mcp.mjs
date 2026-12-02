#!/usr/bin/env node
/**
 * Monday as an MCP server, for Hermes (or any MCP client).
 *
 * Hermes launches this over stdio. It does no model work itself: every call is
 * forwarded to the running Monday bridge (npm start), so the job runs through
 * Monday's lanes, is recorded in its SQLite log, appears live in the HUD's
 * Activity drawer and lands on the Outputs page.
 *
 * Tools:
 *   list_lanes    which lanes can run right now, and why the others cannot
 *   ask_lane      run one prompt on one lane (read-only) and get the answer
 *   save_output   put something on Monday's Outputs page
 *   propose_plan  hand Monday a multi-step task; the user approves it on screen
 *   plan_status   follow a plan's steps and results
 *   recall_plans  plans that worked before for a similar task
 *   recall_memory what Monday knows about the user that bears on a topic
 *   remember      tell Monday something about the user worth keeping
 *   tell_me       message the user on Telegram: decisions, approvals, updates, discussion
 *   recent_notices  what Monday last told the user on Telegram
 *   search_outputs  search what is saved on the Outputs page
 *   handoff       open ChatGPT, Gemini, Claude or Canva with a prompt copied; the user sends it
 *
 * Hermes config (config.yaml, under mcp_servers):
 *   monday:
 *     command: "node"
 *     args: ["C:/Users/araji/AI/Monday/bridge/mcp.mjs"]
 *     timeout: 600
 *
 * stdout carries the MCP protocol, so this file only ever logs to stderr.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'

const BRIDGE = (process.env.MONDAY_BRIDGE_URL ?? 'http://127.0.0.1:8787').replace(/\/+$/, '')
const TOKEN_FILE = join(process.env.MONDAY_DATA_DIR ?? join(import.meta.dirname, '..', 'data'), 'bridge-token')

function token() {
  if (process.env.MONDAY_BRIDGE_TOKEN) return process.env.MONDAY_BRIDGE_TOKEN
  try {
    return readFileSync(TOKEN_FILE, 'utf8').trim()
  } catch {
    return null
  }
}

/** One call to the bridge. Throws with a sentence Hermes can act on. */
async function call(path, body) {
  const t = token()
  if (!t) throw new Error(`Monday's token is missing (${TOKEN_FILE}). Start Monday once with npm start to create it.`)
  let res
  try {
    res = await fetch(`${BRIDGE}${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { 'content-type': 'application/json', 'x-monday-token': t },
      body: body ? JSON.stringify(body) : undefined,
    })
  } catch {
    throw new Error(`Monday's bridge is not running at ${BRIDGE}. Start it with npm start in the Monday folder.`)
  }
  const json = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(json.error ?? `Monday answered ${res.status}`)
  return json
}

const ok = (text) => ({ content: [{ type: 'text', text }] })
const fail = (err) => ({ isError: true, content: [{ type: 'text', text: String(err?.message ?? err) }] })

const server = new McpServer({ name: 'monday', version: '1.0.0' })

server.registerTool(
  'list_lanes',
  {
    title: 'List Monday lanes',
    description:
      'List the lanes (models) Monday can run work on right now, with the reason any lane is unavailable. ' +
      'Call this before ask_lane if you are unsure a lane is set up.',
    inputSchema: {},
    annotations: { readOnlyHint: true },
  },
  async () => {
    try {
      const { lanes } = await call('/jobs/lanes')
      return ok(lanes.map((l) => `${l.id}: ${l.available ? 'available' : 'unavailable'}${l.model ? ` (${l.model})` : ''} - ${l.why}`).join('\n'))
    } catch (err) {
      return fail(err)
    }
  },
)

server.registerTool(
  'ask_lane',
  {
    title: 'Run work on a Monday lane',
    description: `Run one self-contained prompt on one of Monday's lanes and return the answer. All lanes are read-only.
Choose the lane for the work, to save the user's paid plan limits:
- claude-cli: Claude (user's Claude plan). Hard reasoning, careful writing, web lookups, reading files, final review.
- codex-cli: Codex (user's ChatGPT plan). Code, scripts, a second opinion from a different model family.
- antigravity: Gemini via Antigravity (user's Google plan). Very long inputs: big documents, whole files.
- free: a free-tier API model. Bulk summarising, rewriting, classifying, drafts.
- local: a model through the user's Ollama. Quick, private, cheap language work.
The lane sees nothing of your conversation: put everything it needs in the prompt.
The job and its answer are recorded in Monday and shown on its screen.`,
    inputSchema: {
      lane: z.enum(['claude-cli', 'codex-cli', 'antigravity', 'free', 'local']).describe('Which lane runs the work.'),
      prompt: z.string().min(1).describe('The complete, self-contained instruction for that model.'),
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async ({ lane, prompt }) => {
    try {
      const r = await call('/jobs/run', { lane, prompt })
      return ok(`${r.text}\n\n[ran on ${r.lane}${r.model ? ` / ${r.model}` : ''} in ${(r.ms / 1000).toFixed(1)}s]`)
    } catch (err) {
      return fail(err)
    }
  },
)

server.registerTool(
  'save_output',
  {
    title: 'Save to Monday Outputs',
    description:
      "Put a finished piece of work (text, markdown or code) on Monday's Outputs page, where the user keeps results. " +
      'Answers from ask_lane are saved automatically; use this for things you composed yourself.',
    inputSchema: {
      title: z.string().max(200).optional().describe('A short title.'),
      content: z.string().min(1).describe('The content, in markdown.'),
      prompt: z.string().optional().describe('The request this answers, so the user can see where it came from.'),
    },
  },
  async ({ title, content, prompt }) => {
    try {
      const r = await call('/jobs/output', { title, content, prompt })
      return ok(r.saved ? 'Saved to Monday Outputs.' : 'Monday could not save it.')
    } catch (err) {
      return fail(err)
    }
  },
)

server.registerTool(
  'handoff',
  {
    title: 'Hand a prompt to an app',
    description: `Open ChatGPT, Gemini, Claude (web) or Canva with your prompt copied to the user's clipboard. The USER pastes
it, checks it and presses Enter; nothing is sent for them. When they download the result or copy the chat link, Monday
attaches it and puts it on the Outputs page. Use for image generation (ChatGPT, Gemini) and design finishing (Canva).
Write the prompt complete and polished: the app sees nothing else.`,
    inputSchema: {
      app: z.enum(['chatgpt', 'chatgpt_desktop', 'gemini', 'claude_web', 'canva']),
      prompt: z.string().min(1),
      image: z.boolean().optional().describe('true for an image job: the downloaded image becomes its result, with versions.'),
    },
  },
  async ({ app, prompt, image }) => {
    try {
      const h = await call('/jobs/handoff', { app, prompt, image })
      return ok(`Opened ${h.label} with the prompt copied (handoff #${h.id}). Waiting for the user to finish it there.`)
    } catch (err) {
      return fail(err)
    }
  },
)

const describePlan = (p) =>
  [
    `Plan ${p.id} — ${p.status}${p.summary ? `: ${p.summary}` : ''}`,
    ...(p.error ? [`Problem: ${p.error}`] : []),
    ...(p.validation?.errors ?? []).map((e) => `Fix: ${e}`),
    ...(p.validation?.todos ?? []).map((t) => `Needs the user: step ${t.step} ${t.field} — ${t.question}`),
    ...(p.steps ?? []).map((s) => {
      const r = p.results?.[s.id]
      const out = r?.output ? `\n    ${String(r.output).slice(0, 600)}` : ''
      return `${s.id}. ${s.tool} [${r?.state ?? 'pending'}]${r?.reason ? ` (${r.reason})` : ''}${out}`
    }),
  ].join('\n')

server.registerTool(
  'propose_plan',
  {
    title: 'Propose a plan to Monday',
    description: `Hand Monday a multi-step task. Either give just "task" and Monday's planner writes the steps,
or give your own "steps". The plan appears on Monday's screen; the USER reviews, edits and approves it there.
You cannot run it. Use plan_status to follow it.
Step format: {"id":1,"tool":"run_free","inputs":{"prompt":"..."},"expected":"...","on_failure":"stop"}.
Tools: run_claude, run_codex, run_antigravity, run_free, run_local (inputs: prompt, optional context),
save_output (inputs: content, optional title), list_dir (path, optional glob), read_file (path),
write_file (path inside Monday's outputs folder, content), run_shell (command, optional cwd; anything
beyond read-only commands waits for the user to allow it), read_url (url).
Pass earlier results with "<stepN.output>" in context.
Write unknown facts as "TODO: <question>" for the user to fill in.`,
    inputSchema: {
      task: z.string().min(1).describe('What the plan should achieve.'),
      summary: z.string().optional(),
      steps: z.array(z.record(z.string(), z.any())).optional().describe('Your own steps; omit to let Monday plan.'),
    },
  },
  async ({ task, summary, steps }) => {
    try {
      return ok(describePlan(await call('/jobs/plan', { task, summary, steps })) + '\n\nWaiting for the user to approve it on Monday.')
    } catch (err) {
      return fail(err)
    }
  },
)

server.registerTool(
  'search_outputs',
  {
    title: "Search Monday's Outputs",
    description:
      "Search everything saved on Monday's Outputs page (answers, code, notes, image and file names) and get the matches with their text. " +
      'Use it before redoing work that may already exist.',
    inputSchema: { query: z.string().min(1) },
    annotations: { readOnlyHint: true },
  },
  async ({ query }) => {
    try {
      const { items } = await call(`/jobs/outputs?q=${encodeURIComponent(query)}`)
      if (!items.length) return ok('Nothing on the Outputs page matches that.')
      return ok(
        items
          .map((o) => `[${o.type}] ${o.title} (${new Date(o.created).toLocaleDateString('en-CA')}, ${o.lane || 'added'})\n${String(o.content).slice(0, 1500)}`)
          .join('\n\n---\n\n'),
      )
    } catch (err) {
      return fail(err)
    }
  },
)

server.registerTool(
  'recall_plans',
  {
    title: "Recall Monday's past plans",
    description:
      'Find plans that finished cleanly before for tasks like this one, with their steps. ' +
      'Use it to shape a propose_plan, or to tell the user how a similar job was done last time.',
    inputSchema: { task: z.string().min(1) },
    annotations: { readOnlyHint: true },
  },
  async ({ task }) => {
    try {
      const { plans } = await call(`/jobs/memory?q=${encodeURIComponent(task)}`)
      if (!plans.length) return ok('No remembered plan is similar to that.')
      return ok(
        plans
          .map((m) => `#${m.id} (${Math.round(m.score * 100)}% similar, reused ${m.uses}x): ${m.task}\n${JSON.stringify(m.steps)}`)
          .join('\n\n'),
      )
    } catch (err) {
      return fail(err)
    }
  },
)

server.registerTool(
  'recall_memory',
  {
    title: 'What Monday knows about the user',
    description:
      "Read what Monday remembers about the user that bears on a topic: people, projects, preferences, and the rules " +
      'they set for how they want to be helped. Use it before doing work for them, so it fits what they already decided.',
    inputSchema: { topic: z.string().describe('What the work is about; an empty string returns their rules and core facts.') },
    annotations: { readOnlyHint: true },
  },
  async ({ topic }) => {
    try {
      const { memory } = await call(`/jobs/brain?q=${encodeURIComponent(topic)}`)
      return ok(memory || 'Monday does not remember anything about that yet.')
    } catch (err) {
      return fail(err)
    }
  },
)

server.registerTool(
  'tell_me',
  {
    title: 'Message the user on Telegram',
    description:
      "Send the user a Telegram message from Monday. Use it, when they are not already talking to you, for: a decision " +
      'only they can make (kind "decision"), something that needs them to act or approve (kind "approval"), the outcome ' +
      'of work they asked for (kind "update"), or a point about their projects worth talking through (kind "discussion"). ' +
      'Write it like a colleague: what happened, what you need from them, and the options if there are any. One message ' +
      "per topic; never chit-chat, never secrets. Approvals still happen on Monday's screen.",
    inputSchema: {
      kind: z.enum(['decision', 'approval', 'update', 'discussion']),
      text: z.string().min(2).max(1500).describe('The message, in plain sentences.'),
    },
    annotations: { openWorldHint: true },
  },
  async ({ kind, text }) => {
    try {
      const r = await call('/jobs/tell', { kind, text })
      return ok(r.sent ? 'Sent to their Telegram.' : `Not sent: ${r.reason}.`)
    } catch (err) {
      return fail(err)
    }
  },
)

server.registerTool(
  'recent_notices',
  {
    title: 'What Monday last told the user on Telegram',
    description:
      'The last messages Monday sent the user on Telegram (plans waiting for approval, decisions, updates, discussion ' +
      'points), newest first. Read it when the user replies on Telegram to something you did not write yourself.',
    inputSchema: {},
    annotations: { readOnlyHint: true },
  },
  async () => {
    try {
      const { notices } = await call('/jobs/notices')
      if (!notices?.length) return ok('Monday has not sent any Telegram messages yet.')
      return ok(notices.map((n) => `${new Date(n.at).toLocaleString('en-IN')} [${n.kind}] ${n.text}`).join('\n'))
    } catch (err) {
      return fail(err)
    }
  },
)

server.registerTool(
  'remember',
  {
    title: 'Tell Monday something worth keeping',
    description:
      'Store one fact about the user in Monday\'s long-term memory, as one short sentence ("Prefers Hindi for voice notes"). ' +
      'Only what the user said or clearly showed; never secrets. They can see and delete it on the Memory page.',
    inputSchema: {
      text: z.string().min(3).max(280),
      kind: z.enum(['rule', 'person', 'project', 'preference', 'fact', 'event']).optional(),
    },
  },
  async ({ text, kind }) => {
    try {
      await call('/jobs/remember', { text, kind })
      return ok('Kept. It shows on the Memory page.')
    } catch (err) {
      return fail(err)
    }
  },
)

server.registerTool(
  'plan_status',
  {
    title: 'Check a Monday plan',
    description: 'Read where a plan is: each step, its state, and its output so far.',
    inputSchema: { id: z.string().min(1) },
    annotations: { readOnlyHint: true },
  },
  async ({ id }) => {
    try {
      return ok(describePlan(await call(`/jobs/plan?id=${encodeURIComponent(id)}`)))
    } catch (err) {
      return fail(err)
    }
  },
)

await server.connect(new StdioServerTransport())
console.error(`[monday-mcp] ready, forwarding to ${BRIDGE}`)
