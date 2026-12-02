import { readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { groqChat } from './groq.mjs'
// Namespace imports: laptopTools and chromeTools exist only where those
// modules export their tool lists; the agent's own tools work without them.
import * as laptop from './laptop.mjs'
import * as chromeMod from './chrome.mjs'
import { fileRoots, runTool, shellAllowed } from './tools.mjs'

const { laptopAvailable, openUrl, openApp, listWindows, laptopStatus } = laptop
import { playRequest, playTarget } from './quick-play.mjs'

/**
 * The action agent: one model that does things, online or on the laptop.
 *
 * Before this, a "do something" request went either to the Claude session or
 * to a CLI lane (Codex, Antigravity) that started a fresh process for every
 * single step — up to eight cold starts per request, which is why multi-step
 * tasks were slow or gave up. Here one model on Groq's free API calls tools
 * natively in one loop: the tools run in this process, and each step is one
 * HTTP call.
 *
 * The tools are high level on purpose, so most tasks take one or two calls:
 * play_media, open_url, web_search, read_url, find_file, open_app, run_shell,
 * plus the laptop's window tools and, when the extension is connected, your
 * Chrome. Looking and opening run at once; anything that changes something
 * (typing, clicking, closing, a command off the allowlist) asks you first.
 *
 * It throws when it cannot finish (no key, every key rate-limited, too many
 * steps), and the bridge then routes the request as before, usually to Claude.
 */

export const ACTION_MODEL = 'openai/gpt-oss-120b'
const MAX_STEPS = 10
/** Tool output kept per step. The free plan allows 8,000 tokens a minute. */
const MAX_RESULT = 3_500

const text = (s) => ({ content: [{ type: 'text', text: s }] })
const fail = (s) => ({ isError: true, content: [{ type: 'text', text: s }] })
const guard = (fn) => async (args) => {
  try {
    return await fn(args)
  } catch (err) {
    return fail(String(err?.message ?? err))
  }
}

/* ------------------------------------------------------------ web search */

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36'
const unhtml = (s) =>
  s.replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#x27;|&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/\s+/g, ' ').trim()

/** Results from DuckDuckGo's HTML page: no key, no browser. Exported for tests. */
export function parseSearch(html, limit = 8) {
  const out = []
  // One chunk per result: from its title link to the next title link.
  for (const chunk of String(html).split(/(?=<a[^>]+class="result__a")/)) {
    if (out.length >= limit) break
    const m = /^<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/.exec(chunk)
    if (!m) continue
    const snippet = /class="result__snippet"[^>]*>([\s\S]*?)<\/(?:a|div|td)>/.exec(chunk)
    m[3] = snippet?.[1]
    let url = m[1].replace(/&amp;/g, '&')
    const wrapped = /[?&]uddg=([^&]+)/.exec(url)
    if (wrapped) url = decodeURIComponent(wrapped[1])
    if (url.startsWith('//')) url = `https:${url}`
    if (!/^https?:\/\//.test(url) || /duckduckgo\.com\/y\.js/.test(url)) continue
    out.push({ title: unhtml(m[2]), url, snippet: unhtml(m[3] ?? '') })
  }
  return out
}

export async function webSearch(query, { fetcher = fetch, signal } = {}) {
  const res = await fetcher(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`, {
    headers: { 'user-agent': UA, 'accept-language': 'en' },
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(8_000)]) : AbortSignal.timeout(8_000),
  })
  if (!res.ok) throw new Error(`search failed (${res.status})`)
  const results = parseSearch(await res.text())
  if (!results.length) throw new Error('the search returned no results')
  return results.map((r, i) => `${i + 1}. ${r.title}\n   ${r.url}${r.snippet ? `\n   ${r.snippet}` : ''}`).join('\n')
}

/* ------------------------------------------------------------- find file */

const SKIP = /^(?:node_modules|\.git|\.venv|venv|__pycache__|AppData|\$Recycle\.Bin|\.cache|dist|build)$/i

/**
 * Files and folders whose name contains every word of the query, searched
 * breadth-first through your usual folders for up to `budgetMs`. Exported for tests.
 */
export async function findFiles(query, { roots, budgetMs = 4_000, limit = 20, maxDepth = 6 } = {}) {
  const words = String(query).toLowerCase().split(/[\s*]+/).filter(Boolean)
  if (!words.length) throw new Error('say what the file is called')
  const home = homedir()
  const start = roots ?? [...new Set([join(home, 'Desktop'), join(home, 'Documents'), join(home, 'Downloads'), join(home, 'AI'), join(home, 'OneDrive'), ...fileRoots()])]
  const until = Date.now() + budgetMs
  const hits = []
  let queue = start.map((p) => [p, 0])
  const seen = new Set()
  while (queue.length && hits.length < limit && Date.now() < until) {
    const next = []
    for (const [dir, depth] of queue) {
      if (seen.has(dir) || Date.now() >= until || hits.length >= limit) continue
      seen.add(dir)
      let entries
      try {
        entries = await readdir(dir, { withFileTypes: true })
      } catch {
        continue
      }
      for (const e of entries) {
        const full = join(dir, e.name)
        const name = e.name.toLowerCase()
        if (words.every((w) => name.includes(w))) hits.push(`${e.isDirectory() ? '[folder] ' : ''}${full}`)
        if (hits.length >= limit) break
        if (e.isDirectory() && depth < maxDepth && !SKIP.test(e.name) && !e.name.startsWith('.')) next.push([full, depth + 1])
      }
    }
    queue = next
  }
  if (!hits.length) return `Nothing named like "${query}" in ${start.join(', ')}.`
  // Newest first, with the date, so "my resume" means the latest one.
  const dated = await Promise.all(
    hits.map(async (h) => {
      const path = h.replace(/^\[folder\] /, '')
      const mtime = await stat(path).then((s) => s.mtimeMs, () => 0)
      return { h, mtime }
    }),
  )
  dated.sort((a, b) => b.mtime - a.mtime)
  return `${hits.length}${hits.length >= limit ? '+' : ''} found, newest first:\n${dated
    .map(({ h, mtime }) => `${h}${mtime ? `  (modified ${new Date(mtime).toISOString().slice(0, 10)})` : ''}`)
    .join('\n')}`
}

/* ----------------------------------------------------------------- tools */

/** The high-level tools. Each is { name, description, inputSchema (zod shape), handler }. */
export function actionTools({ signal, onShellState } = {}) {
  return [
    {
      name: 'play_media',
      description: 'Play a song, video, artist, podcast or trailer. Opens the first YouTube video for the query (or Spotify search when service is spotify).',
      inputSchema: { query: z.string().min(1), service: z.enum(['youtube', 'spotify']).optional() },
      handler: guard(async ({ query, service }) => {
        const target = await playTarget({ query, service: service === 'spotify' ? 'Spotify' : 'YouTube', mode: 'play' }, { signal })
        await openUrl(target.url)
        return text(`${target.say} (${target.url})`)
      }),
    },
    {
      name: 'open_url',
      description: 'Open an https web address in the default browser.',
      inputSchema: { url: z.string().url() },
      handler: guard(async ({ url }) => {
        await openUrl(url)
        return text(`Opened ${url}.`)
      }),
    },
    {
      name: 'web_search',
      description: 'Search the web. Returns titles, links and snippets. Use it to find a page, a fact or a download before opening or reading it.',
      inputSchema: { query: z.string().min(1) },
      handler: guard(async ({ query }) => text(await webSearch(query, { signal }))),
    },
    {
      name: 'read_url',
      description: 'Read a web page as text, to answer from it.',
      inputSchema: { url: z.string().url() },
      handler: guard(async ({ url }) => text(await runTool({ id: 1, tool: 'read_url' }, { url }, { signal }))),
    },
    {
      name: 'find_file',
      description: 'Find files or folders on this laptop by name (words in the name). Searches Desktop, Documents, Downloads, AI and OneDrive. Returns full paths.',
      inputSchema: { name: z.string().min(1) },
      handler: guard(async ({ name }) => text(await findFiles(name))),
    },
    {
      name: 'run_shell',
      description: 'Run a PowerShell command on this laptop and get its output. Read-only commands run at once; others ask the user first.',
      inputSchema: { command: z.string().min(1) },
      handler: guard(async ({ command }) =>
        text(await runTool({ id: 1, tool: 'run_shell', confirmed: true }, { command }, { signal, onShellState: (running) => onShellState?.(running, command) }))),
    },
  ]
}

/** Laptop tools the agent gets, by name; the rest stay with Claude. */
const LAPTOP_KEEP = new Set(['open_app', 'list_apps', 'list_windows', 'get_status', 'get_active_window', 'inspect_window', 'window_action', 'explore_folder', 'close_app', 'open_target'])
/** Chrome tools the agent gets when the extension is connected. */
const CHROME_KEEP = new Set(['chrome_tabs', 'chrome_navigate', 'chrome_page_text', 'chrome_find', 'chrome_click', 'chrome_type', 'chrome_key', 'chrome_new_tab'])

/** What runs without asking. Everything else goes to the approval prompt. */
const STANDING = new Set([
  'play_media', 'open_url', 'web_search', 'read_url', 'find_file',
  'open_app', 'list_apps', 'list_windows', 'get_status', 'get_active_window', 'inspect_window',
])

/** Whether a call may run without asking. Exported for tests. */
export function granted(name, args = {}, env = process.env) {
  if (STANDING.has(name)) return true
  if (name === 'run_shell') return shellAllowed(args.command, env)
  if (name === 'explore_folder') return true
  if (name === 'open_target') return /^https:\/\//i.test(String(args.target ?? ''))
  // Reading your Chrome and moving between pages; clicking and typing ask.
  if (name === 'chrome_navigate') return /^https?:\/\//i.test(String(args.url ?? '')) || /^(?:back|forward)$/i.test(String(args.url ?? ''))
  return CHROME_READ.has(name)
}
const CHROME_READ = new Set(['chrome_tabs', 'chrome_page_text', 'chrome_find', 'chrome_new_tab'])

/** The agent's own laptop tools, so it can act even where laptop.mjs exports no tool list. */
function laptopBasics() {
  return [
    {
      name: 'open_app',
      description: 'Open an installed application by name, e.g. "Spotify", "VS Code", "Calculator".',
      inputSchema: { name: z.string().min(1) },
      handler: guard(async ({ name }) => text(`Opened ${await openApp(name)}.`)),
    },
    {
      name: 'list_windows',
      description: 'List the windows open right now, as "process — window title".',
      inputSchema: {},
      handler: guard(async () => text((await listWindows()) || 'No windows are open.')),
    },
    {
      name: 'get_status',
      description: "The laptop's CPU load, memory, free disk, battery and uptime.",
      inputSchema: {},
      handler: guard(async () => text(await laptopStatus())),
    },
  ]
}

/** The tool pool for this machine. */
export function agentTools({ disabled = new Set(), chrome = false, signal, onShellState } = {}) {
  const tools = [...actionTools({ signal, onShellState })]
  const add = (list, keep) => {
    for (const t of list) if (keep.has(t.name) && !tools.some((x) => x.name === t.name)) tools.push(t)
  }
  if (!disabled.has('laptop') && laptopAvailable()) {
    tools.push(...laptopBasics())
    if (typeof laptop.laptopTools === 'function') add(laptop.laptopTools({ allowWrites: true }), LAPTOP_KEEP)
  }
  if (chrome && !disabled.has('browser') && typeof chromeMod.chromeTools === 'function') {
    add(chromeMod.chromeTools({ allowWrites: true }), CHROME_KEEP)
  }
  return tools
}

/** OpenAI-style function definitions from the tools' zod shapes. */
export function toFunctions(tools) {
  return tools.map((t) => {
    const schema = z.toJSONSchema(z.object(t.inputSchema))
    delete schema.$schema
    return { type: 'function', function: { name: t.name, description: String(t.description ?? '').slice(0, 300), parameters: schema } }
  })
}

const SYSTEM = (now) => `You are Monday, a voice assistant that acts on this Windows laptop and online. Today is ${now}.
Do the task with the tools, then reply in one or two short spoken sentences saying what you did or found. No markdown, no links unless asked.
Prefer one high-level tool: play_media for anything to play or watch, open_url for a known site, web_search then read_url for facts, find_file then open_target for files, open_app for apps.
Do only what was asked: finding, checking or searching is not opening. Open, play, close or change something only when the user asked for that.
When several files match, use the newest unless the user said otherwise, and say how many others there are.
If the user declines a step, do not try it another way; say what you found or did so far.
Use window and Chrome tools only when a simpler tool cannot do it. Report only what tools actually returned; if a tool fails, try one other way, then say what went wrong.`

/** Words that ask for something to be opened, played or changed. */
const OPENERS = /\b(?:open|play|put on|launch|start|show|watch|listen|go to|navigate|visit|run|close|quit|switch|focus|bring up|download|type|click|install)\b/i
/** Tools that open, play or change something. */
const OPENING_TOOLS = new Set(['play_media', 'open_url', 'open_app', 'open_target', 'close_app', 'window_action', 'switch_tab', 'chrome_click', 'chrome_type', 'chrome_key', 'chrome_new_tab'])

/**
 * Runs one request. `approve(name, args)` resolves true to allow a call that
 * has no standing permission. `onTool(phase, info)` reports each call for the
 * Activity log. Returns { text, steps, ms }.
 */
export async function actionTurn({
  prompt,
  history = [],
  memory = '',
  signal,
  approve = async () => false,
  onTool = () => {},
  onModel = () => {},
  tools,
  env = process.env,
  chat = (body, opts) => groqChat(body, opts),
}) {
  const started = Date.now()
  // "Find my resume" must not open it: the model was told so and opened it
  // anyway (2026-12-02), so a request that asks for nothing to be opened,
  // played or changed does not get the tools that do that.
  const acting = OPENERS.test(prompt)
  const pool = (tools ?? agentTools({ signal })).filter((t) => acting || !OPENING_TOOLS.has(t.name))
  const byName = new Map(pool.map((t) => [t.name, t]))
  const functions = toFunctions(pool)
  const messages = [
    { role: 'system', content: SYSTEM(new Date().toString()) + (memory ? `\n\n${memory}` : '') },
    ...history.slice(-3).flatMap((h) => [{ role: 'user', content: h.q }, { role: 'assistant', content: h.a }]),
    { role: 'user', content: prompt },
  ]
  let steps = 0
  let declined = false
  for (let round = 0; round <= MAX_STEPS; round++) {
    signal?.throwIfAborted()
    const t0 = Date.now()
    const res = await chat(
      { model: env.MONDAY_ACTION_MODEL || ACTION_MODEL, messages, tools: functions, tool_choice: 'auto', temperature: 0.2, max_completion_tokens: 1_024 },
      { env, signal },
    )
    onModel({ ms: Date.now() - t0, model: res.model ?? null, tokens: res.usage?.total_tokens ?? null })
    const msg = res.choices?.[0]?.message
    if (!msg) throw new Error('the model returned nothing')
    const calls = msg.tool_calls ?? []
    if (!calls.length) {
      const answer = String(msg.content ?? '').trim()
      if (!answer) throw new Error('the model returned an empty answer')
      return { text: answer, steps, ms: Date.now() - started }
    }
    if (round === MAX_STEPS) throw new Error(`stopped after ${MAX_STEPS} steps without finishing`)
    messages.push({ role: 'assistant', content: msg.content ?? '', tool_calls: calls })
    for (const call of calls) {
      const t0 = Date.now()
      const name = call.function?.name
      const tool = byName.get(name)
      let args = {}
      let result
      try {
        args = JSON.parse(call.function?.arguments || '{}')
      } catch {
        result = fail('The arguments were not valid JSON.')
      }
      onTool('start', { id: call.id, name, input: args })
      if (!result) {
        if (!tool) result = fail(`There is no tool called ${name}.`)
        else {
          const parsed = z.object(tool.inputSchema).safeParse(args)
          if (!parsed.success) result = fail(`Bad arguments: ${parsed.error.issues.map((i) => `${i.path.join('.')} ${i.message}`).join('; ')}`)
          else if (!acting && !granted(name, parsed.data, env)) {
            // Asked only to find or check, the model once tried `start <file>`
            // through run_shell instead: nothing gets opened or changed, and
            // you are not asked about it either.
            result = fail('The user asked only to find or check, not to open or change anything. Answer with what you have.')
          } else if (!granted(name, parsed.data, env) && (declined || !(await approve(name, parsed.data)))) {
            // A no stands for the rest of the turn: the model answers with what
            // it has instead of asking again in another form.
            declined = true
            result = fail('The user declined this step. Do not try it another way.')
          } else {
            signal?.throwIfAborted()
            result = await tool.handler(parsed.data, {})
            steps++
          }
        }
      }
      const out = (result.content ?? []).filter((c) => c.type === 'text').map((c) => c.text).join('\n')
      const clipped = out.length > MAX_RESULT ? `${out.slice(0, MAX_RESULT)}\n[clipped]` : out
      onTool('end', { id: call.id, isError: Boolean(result.isError), content: clipped, ms: Date.now() - t0 })
      messages.push({ role: 'tool', tool_call_id: call.id, content: `${result.isError ? 'ERROR: ' : ''}${clipped || '(no output)'}` })
    }
  }
  throw new Error('stopped without finishing')
}

/**
 * Requests the action agent takes: something to do on this laptop or online.
 * Not the camera or the screen (Claude sees those) and not mail or calendar
 * (your accounts live in the Claude session's Chrome). Exported for tests.
 */
export function actionRequest(text) {
  const t = String(text ?? '').trim()
  if (!t || t.length > 600) return false
  if (/\b(?:camera|screen|screenshot|look at|see me|what do you see|holding|email|e-mail|inbox|mail|calendar|meeting|remind|whatsapp message|send (?:a )?message)\b/i.test(t)) return false
  if (playRequest(t)) return true
  const req = t.replace(/^(?:(?:hey|ok|okay)\s+)?(?:monday[,!.]?\s+)?(?:please\s+|(?:can|could|would|will) you\s+(?:please\s+)?)*/i, '')
  if (/^(?:open|launch|start|close|quit|play|put on|search|google|look up|find|locate|download|go to|navigate to|show me|check|read|summari[sz]e (?:this|the) (?:page|site|article)|run|switch to|focus|bring up|list|what(?:'s| is) (?:my )?(?:battery|cpu|memory|disk))\b/i.test(req)) return true
  // Questions about where your own things are: "where is my AHAAR report?",
  // "where did I save the invoice", "do I have a file called …". Measured
  // 2026-12-02: Hermes spent 79 s on the first and gave up.
  return /^(?:where(?:'s| is| are)\s+(?:my|the|our)\b|where did i (?:save|put|keep|download)|do i (?:still )?have (?:a|any|the|my)\b.*\b(?:file|folder|pdf|doc|document|photo|picture|video|report|resume|cv|presentation|ppt|sheet|spreadsheet|zip|notes?)\b)/i.test(req)
}
