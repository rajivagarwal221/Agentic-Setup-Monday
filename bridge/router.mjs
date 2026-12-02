import { conversation } from './conversation.mjs'
import { complete, configured, providers } from './models.mjs'
import { findCli } from './clis.mjs'
import { localBackend, status as llamaStatus, chat as llamaChat } from './llama.mjs'
import { hermesConfig, hermesIsBrain, hermesUp } from './hermes.mjs'

/**
 * The router: which lane answers a turn.
 *
 * Frontier calls count against your plan limits, so cheap work goes to a free
 * or local lane first and Claude keeps what needs it: tools, the browser, the
 * laptop, files, code, anything current, anything long. A small local model
 * (Ollama) makes the call when one is pulled; otherwise plain rules do, so
 * routing never depends on a model being up.
 *
 * Lanes:
 *   claude-cli  the Agent SDK session: tools, memory of the conversation, voice persona
 *   local       an Ollama model on this laptop: free, offline, private
 *   free        a free-tier API (Groq, Gemini API, OpenRouter …) whose key is in .env.local
 *   antigravity Antigravity CLI (agy) on your Google login: very long inputs, a second opinion
 *   codex-cli   Codex CLI on your ChatGPT login: a second coding agent, a second opinion
 *
 * The two CLI lanes draw on paid plans too, so auto-routing only ever sends
 * them work Claude would struggle with (very long inputs); otherwise they are
 * picked by hand. Gemini CLI itself refuses personal Google logins as of
 * 2026-11-30, which is why Antigravity carries Gemini here.
 *
 * A cheap lane answers without tools and without the agent's memory, so the
 * bridge hands it the last few exchanges explicitly and tells Claude about
 * cheap turns on its next one.
 */

const OLLAMA = process.env.MONDAY_OLLAMA_URL ?? 'http://127.0.0.1:11434'
const LANES_TTL_MS = 30_000
const ROUTER_TIMEOUT_MS = 4_000

/** Work that needs Claude: tools, the outside world, code, the machine. */
const NEEDS_CLAUDE =
  /\b(open|search|google|look ?up|browse|website|web ?page|link|url|weather|news|today|tonight|tomorrow|yesterday|latest|current|right now|price|stock|score|email|mail|inbox|calendar|meeting|remind|schedule|book|file|folder|download|upload|run|install|deploy|commit|push|code|script|function|bug|error|stack ?trace|refactor|repo|github|screenshot|screen|camera|look at|click|type|phone|laptop|battery|volume|play|music|spotify|youtube|image|picture|photo|draw|plan|outputs?)\b/i

/** Work a small model does as well: language in, language out. */
const CHEAP =
  /\b(rewrite|rephrase|reword|paraphrase|summari[sz]e|tl;?dr|translate|define|definition|meaning of|synonyms?|antonyms?|spell|spelling|grammar|proofread|tone|joke|pun|fun fact|riddle|haiku|poem|limerick|explain like|eli5|how do you say|convert|format this|bullet points|title for|caption for)\b/i

/** Short small talk with nothing to look up. */
const SMALL_TALK = /^(hi|hello|hey|thanks|thank you|good (morning|afternoon|evening|night)|how are you|what'?s up)\b/i

/**
 * Pure rule-based routing, exported for tests. `available` is the set of lane
 * ids that can run right now.
 */
/** Above this, an input is long enough to be worth a long-context lane. */
export const LONG_INPUT = 8_000

/**
 * Your own routes, from monday.config.yaml (routes.rules) via MONDAY_ROUTES:
 * a list of { match: "words, or phrases", lane }. Parsed once per value.
 */
let routesCache = { raw: null, rules: [] }
function yourRoutes(env) {
  const raw = env.MONDAY_ROUTES ?? ''
  if (raw === routesCache.raw) return routesCache.rules
  let rules = []
  try {
    rules = (JSON.parse(raw || '[]') ?? [])
      .filter((r) => r && typeof r.match === 'string' && typeof r.lane === 'string')
      .map((r) => {
        const phrases = r.match.split(',').map((x) => x.trim()).filter(Boolean)
        const esc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        return { lane: r.lane, phrases, re: new RegExp(`(?<![\\w])(${phrases.map(esc).join('|')})(?![\\w])`, 'i') }
      })
      .filter((r) => r.phrases.length)
  } catch {
    console.warn('[monday] MONDAY_ROUTES is not valid JSON; your route rules are ignored')
  }
  routesCache = { raw, rules }
  return rules
}

/**
 * A model you named for this turn: "ask Codex to …", "use Gemini for …",
 * "with the local model". Only when a verb points at it, so a sentence that
 * merely mentions Claude or Gemini is not hijacked. Exported for tests.
 */
const NAMES = [
  ['codex', 'codex-cli'],
  ['antigravity', 'antigravity'],
  ['gemini', 'antigravity'],
  ['claude', 'claude-cli'],
  ['hermes', 'hermes'],
  ['the local model', 'local'],
  ['local model', 'local'],
  ['the open[- ]source model', 'local'],
  ['open[- ]source model', 'local'],
  ['lfm', 'local'],
  ['the free (?:model|api|lane)', 'free'],
  ['free (?:model|api|lane)', 'free'],
]
const NAMED = new RegExp(
  `\\b(?:ask|use|using|with|via|through|let|have|get|send (?:it|this) to|hand (?:it|this) to|tell)\\s+(${NAMES.map(([n]) => n).join('|')})\\b`,
  'i',
)
export function namedLane(text) {
  const m = NAMED.exec(String(text ?? ''))
  if (!m) return null
  const said = m[1].toLowerCase()
  const hit = NAMES.find(([n]) => new RegExp(`^${n}$`, 'i').test(said))
  return hit ? { lane: hit[1], said: m[1] } : null
}

/** What only the agent session can do: Monday's screen, its camera, your Chrome, this laptop. */
const NEEDS_AGENT = new RegExp(
  [
    // Eyes: the camera and the screen.
    String.raw`\b(?:camera|look at|watch me|see me|what am i (?:holding|wearing)|holding up|in front of (?:me|the camera)|can you see|what do you see|screenshot|screen|blade|on screen|show me)\b`,
    // Your accounts in Chrome, and anything with a time attached.
    String.raw`\b(?:my (?:browser|chrome|tabs?)|inbox|e-?mails?|mail|calendar|meeting|remind(?:er)?s?|alarm|timer|chrome)\b`,
    // Hands on the laptop.
    String.raw`\b(?:click|type (?:in|into)|laptop|battery|volume|brightness|spotify|youtube|desktop|window)\b`,
    String.raw`\bopen\b[^.?!]{0,30}\b(?:app|window|folder|file|tab|website|site|page|downloads|documents)\b`,
    String.raw`\bplay\b[^.?!]{0,25}\b(?:music|songs?|playlist|album|podcast|video)\b`,
  ].join('|'),
  'i',
)

/**
 * Work Hermes's small model should not do itself. Measured 2026-12-01: asked
 * for a PowerShell one-liner, Hermes on LFM3 answered it alone in 66 s
 * instead of handing it to Codex (16 s for the same kind of request). A rule
 * is instant and does not depend on a 1.7B model choosing well.
 */
const CODE_WORDS =
  /\b(code|coding|script|function|regex|one-?liner|powershell|bash|python|javascript|typescript|sql|html|css|div|flexbox|react|vite|next\.?js|nodejs|npm|pip|git|github|json|yaml|docker|bug|debug|stack ?trace|traceback|exception|error (?:message|code)|exit code|compile|refactor|(?:command|query) (?:to|that|for))\b/i
/** Error names (TypeError, ValueError …), case-sensitive so "terror" or "an error" do not count. */
const ERROR_NAME = /\b[A-Z][A-Za-z]*(?:Error|Exception)\b/
const CODE = { test: (t) => CODE_WORDS.test(t) || ERROR_NAME.test(t) }
/** Anything current: Hermes has no web tools here, Claude can browse. */
const CURRENT = /\b(search|google|look ?up|latest|news|weather|right now|today'?s|currently|price of|stock|score|who won)\b/i

// Match requests to act, while keeping explanations and code examples on the chosen lane.
export function desktopRequest(text) {
  const request = String(text ?? '').trim().replace(/^(?:(?:hey\s+)?monday[, ]+|please\s+|(?:can|could|would) you\s+|(?:ask|have|tell) (?:gemini|hermes|codex|claude) to\s+)+/i, '')
  return /^(?:open|launch|switch to|focus|bring up|close)\s+\S/i.test(request)
    || /^(?:click|double-click|select|type into|fill in|navigate to)\s+\S/i.test(request)
    || /^(?:run|execute)\s+(?:(?:this|the|a|my)\s+)?(?:command|script|powershell|cmd|wsl|bash|git|npm|node|python|ls|pwd|dir)\b/i.test(request)
    || /^(?:read|write|edit|create|save|list|inspect|show|find|rename|move|copy|update|append|type|go|change|redirect)\b.*(?:\b(?:file|folder|directory|desktop|windows?|tabs?|terminal|textbox|field)s?\b|[\\/]|[\w-]+\.[a-z0-9]{1,8}\b)/i.test(request)
}

function frontierTask(text) {
  const terminal = /\b(?:terminal|cmd|wsl|git status|run (?:the )?(?:tests?|build|npm|command)|fix (?:the |this |a )?bug)\b/i
  const browser = /\b(?:browser|chrome|website|web page|webpage|tabs?|https?:\/\/|search (?:the )?web|browse the web)\b/i
  if (CODE.test(text) || terminal.test(text)) return 'codex-cli'
  if (browser.test(text) || desktopRequest(text)) return 'antigravity'
  return null
}

export function ruleRoute(text, available, env = process.env) {
  const t = String(text ?? '').trim()
  const cheapest = available.has('local') ? 'local' : available.has('free') ? 'free' : null
  // Your rules first: they say which model does which work.
  for (const r of yourRoutes(env)) {
    const m = r.re.exec(t)
    if (m && available.has(r.lane)) return { lane: r.lane, reason: `your rule: "${m[1]}"`, yours: true }
  }
  // Then a model you named in this very request.
  const named = namedLane(t)
  if (named && available.has(named.lane)) return { lane: named.lane, reason: `you asked for ${named.said}`, yours: true }
  if (env.MONDAY_DESKTOP_ACTIONS === '1') {
    const lane = frontierTask(t)
    if (lane && available.has(lane)) return { lane, reason: lane === 'codex-cli' ? 'coding or terminal task' : 'browser or desktop task', yours: true }
  }
  // Hermes as the brain: everything except what needs Monday's own hands
  // (screen, camera, your Chrome, the laptop) and very long inputs. Hermes
  // calls Claude, Codex, Antigravity or a free API itself when the work needs one.
  if (available.has('hermes') && hermesIsBrain(env)) {
    const long = Number(env.MONDAY_LONG_INPUT) || LONG_INPUT
    if (t.length > long && available.has('antigravity')) return { lane: 'antigravity', reason: 'very long input; long-context lane' }
    if (NEEDS_AGENT.test(t) || /^Context \(/.test(t)) return { lane: 'claude-cli', reason: "needs Monday's screen, camera, your browser or the laptop" }
    if (CODE.test(t) && available.has('codex-cli')) return { lane: 'codex-cli', reason: 'code goes to Codex', yours: true }
    if (CURRENT.test(t)) return { lane: 'claude-cli', reason: 'needs current information from the web' }
    return { lane: 'hermes', reason: 'Hermes is the brain; it calls other models when needed', yours: true }
  }
  const long = Number(env.MONDAY_LONG_INPUT) || LONG_INPUT
  if (t.length > long && available.has('antigravity'))
    return { lane: 'antigravity', reason: 'very long input; long-context lane' }
  if (t.includes('```') || t.length > 600 || /^Context \(/.test(t))
    return { lane: 'claude-cli', reason: 'long or carries attached context' }
  if (NEEDS_CLAUDE.test(t)) return { lane: 'claude-cli', reason: 'needs tools, the web or the machine' }
  if (CHEAP.test(t) || SMALL_TALK.test(t)) {
    if (cheapest) return { lane: cheapest, reason: 'plain language work; no tools needed' }
    return { lane: 'claude-cli', reason: 'a cheap lane would do, but none is set up' }
  }
  return { lane: 'claude-cli', reason: 'default: the full assistant' }
}

/* ------------------------------------------------------------- discovery */

async function ollamaModels(fetcher = fetch) {
  try {
    const res = await fetcher(`${OLLAMA}/api/tags`, { signal: AbortSignal.timeout(2_000) })
    if (!res.ok) return []
    const json = await res.json()
    return (json.models ?? []).map((m) => m.name).filter(Boolean)
  } catch {
    return []
  }
}

/** The first keyed provider that also names a model (e.g. GROQ_MODEL). */
function freeProvider(env) {
  const prefer = env.MONDAY_FREE_PROVIDER?.toLowerCase()
  const keyed = configured(env).filter((p) => p !== 'ollama')
  const order = prefer ? [prefer, ...keyed.filter((p) => p !== prefer)] : keyed
  for (const p of order) {
    if (!keyed.includes(p)) continue
    const model = env[`${p.toUpperCase()}_MODEL`]
    if (model) return { provider: p, model }
  }
  return null
}

let lanesCache = null

/**
 * Lanes paused after the provider refused them: out of credits (402), a key
 * it will not accept (401/403), or a rate limit (429). Without this, auto
 * routing would keep sending work to a lane that fails every time and falling
 * back to Claude, paying for both.
 */
const benched = new Map()

/** Pauses a lane if this error is a refusal worth waiting out. Returns true if it did. */
export function benchOnRefusal(lane, err, now = Date.now()) {
  const m = /\b(401|402|403|429)\b/.exec(String(err?.message ?? err))
  if (!m) return false
  const code = Number(m[1])
  const minutes = code === 429 ? 10 : 60
  const why =
    code === 402
      ? 'the provider asked for payment (402); paused for an hour'
      : code === 429
        ? 'rate-limited by the provider (429); paused for 10 minutes'
        : `the provider refused the key (${code}); paused for an hour`
  benched.set(lane, { why, until: now + minutes * 60_000 })
  lanesCache = null
  return true
}

function benchedWhy(lane, now = Date.now()) {
  const b = benched.get(lane)
  if (!b) return null
  if (now >= b.until) {
    benched.delete(lane)
    return null
  }
  return b.why
}

/**
 * Every lane with whether it can run now and, if not, why. Cached briefly:
 * this is asked on every turn and on every connect.
 */
export async function lanes({ env = process.env, fetcher = fetch, claudeModel = 'claude', fresh = false } = {}) {
  if (!fresh && lanesCache && Date.now() - lanesCache.at < LANES_TTL_MS) return lanesCache.list
  // The local lane runs on llama.cpp when a model is set up in data/ (bridge/llama.mjs);
  // Ollama is only asked when MONDAY_LOCAL_BACKEND=ollama or nothing is set up.
  const llama = localBackend(env) === 'llama' ? llamaStatus(env) : null
  const pulled = llama ? [] : await ollamaModels(fetcher)
  const localModel = llama ? llama.model : env.MONDAY_LOCAL_MODEL || pulled[0] || null
  // Ollama lists cloud models alongside local ones; they run on Ollama's
  // servers and draw on your Ollama plan, which is worth saying in the picker.
  const localIsCloud = Boolean(localModel && /[:-]cloud$/.test(localModel))
  const free = freeProvider(env)
  const hermes = hermesConfig(env)
  const hermesRunning = hermes ? await hermesUp(env, fetcher) : false
  const agy = findCli('agy', env)
  const codex = findCli('codex', env)
  const list = [
    { id: 'claude-cli', label: 'Claude', model: claudeModel, available: true, why: 'Agent SDK on your Claude login' },
    {
      id: 'local',
      label: 'Local',
      model: localModel,
      available: Boolean(llama || (localModel && pulled.includes(localModel))),
      why: llama
        ? `llama.cpp on this laptop, ${llama.file}${llama.running ? '' : ' (loads on first use)'}`
        : localModel
        ? pulled.includes(localModel)
          ? localIsCloud
            ? "Ollama cloud: runs on Ollama's servers, uses your Ollama plan"
            : 'Ollama on this laptop'
          : `${localModel} is not pulled in Ollama`
        : pulled.length === 0
          ? 'no Ollama model pulled (try: ollama pull qwen2.5:3b)'
          : 'set MONDAY_LOCAL_MODEL',
    },
    {
      id: 'free',
      label: 'Free API',
      model: free ? `${free.provider}/${free.model}` : null,
      available: Boolean(free),
      why: free ? `${free.provider} free tier` : 'add a key and a model to .env.local, e.g. GROQ_API_KEY and GROQ_MODEL',
    },
    {
      id: 'antigravity',
      label: 'Antigravity',
      model: env.MONDAY_AGY_MODEL || 'default',
      available: Boolean(agy),
      why: agy ? 'agy on your Google login (read-only)' : 'not installed (agy)',
    },
    {
      id: 'codex-cli',
      label: 'Codex',
      model: env.MONDAY_CODEX_MODEL || 'default',
      available: Boolean(codex),
      why: codex ? 'Codex on your ChatGPT login (read-only)' : 'not installed (codex)',
    },
    {
      id: 'hermes',
      label: 'Hermes',
      model: hermes ? (llama?.model ?? 'hermes-agent') : null,
      available: Boolean(hermes),
      why: hermes
        ? `Hermes Agent${hermesRunning ? '' : ' (starts on first use)'}, thinking on ${llama?.model ?? 'its model'} and calling other lanes when needed`
        : 'set HERMES_API_KEY in .env.local (Hermes API server)',
    },
  ]
  for (const lane of list) {
    const why = lane.available ? benchedWhy(lane.id) : null
    if (why) {
      lane.available = false
      lane.why = why
    }
  }
  lanesCache = { at: Date.now(), list }
  return list
}

/** For tests, and after the user pulls a model or edits .env.local. */
export const forgetLanes = () => {
  lanesCache = null
  benched.clear()
}

/* --------------------------------------------------------------- routing */

const ROUTER_PROMPT = (lanesText) => `You route requests for a voice assistant to the cheapest lane that can answer well.
Lanes available right now:
${lanesText}
Rules: anything needing tools, the web, current information, files, code, the computer, or memory of earlier conversation goes to "claude-cli". Plain language work (rewrite, summarise, translate, define, small talk, a general-knowledge fact) goes to the cheapest lane.
Reply with JSON only: {"lane": "<lane id>", "reason": "<under 12 words>"}`

async function ollamaRoute(text, avail, model, fetcher) {
  const lanesText = avail.map((l) => `- ${l.id}: ${l.why}`).join('\n')
  const res = await fetcher(`${OLLAMA}/api/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model,
      stream: false,
      format: 'json',
      keep_alive: '10m',
      options: { temperature: 0 },
      messages: [
        { role: 'system', content: ROUTER_PROMPT(lanesText) },
        { role: 'user', content: String(text).slice(0, 2000) },
      ],
    }),
    signal: AbortSignal.timeout(ROUTER_TIMEOUT_MS),
  })
  if (!res.ok) throw new Error(`router ${res.status}`)
  const json = await res.json()
  const parsed = JSON.parse(json.message?.content ?? '{}')
  if (!avail.some((l) => l.id === parsed.lane)) throw new Error(`router chose unknown lane ${parsed.lane}`)
  return { lane: parsed.lane, reason: String(parsed.reason ?? '').slice(0, 120) || 'local router' }
}

/**
 * Picks the lane for one turn. Returns the routing_decision event's data:
 * { lane, model, reason, by: override|ollama|rules, ms }.
 */
export async function route(text, { override = null, env = process.env, fetcher = fetch, claudeModel } = {}) {
  const started = Date.now()
  const all = await lanes({ env, fetcher, claudeModel })
  const avail = all.filter((l) => l.available)
  const ids = new Set(avail.map((l) => l.id))
  const pick = (lane, reason, by) => ({
    lane,
    model: all.find((l) => l.id === lane)?.model ?? null,
    reason,
    by,
    ms: Date.now() - started,
  })

  if (env.MONDAY_DESKTOP_ACTIONS === '1' && desktopRequest(text)) {
    const chosen = override && override !== 'auto' ? override : namedLane(text)?.lane ?? yourRoutes(env).find(r => r.re.test(text) && ids.has(r.lane))?.lane ?? frontierTask(text) ?? 'claude-cli'
    return pick(chosen, 'computer action requested', 'rules')
  }

  if (override && override !== 'auto') {
    if (ids.has(override)) return pick(override, 'chosen by you', 'override')
    const why = all.find((l) => l.id === override)?.why ?? 'unknown lane'
    return pick('claude-cli', `${override} unavailable (${why}); used Claude`, 'override')
  }

  // Only worth asking the router when there is a real choice to make, and
  // never for something the rules already know needs Claude.
  const rules = ruleRoute(text, ids, env)
  if (rules.yours) return pick(rules.lane, rules.reason, 'your rule')
  const routerModel = env.MONDAY_ROUTER_MODEL || all.find((l) => l.id === 'local')?.model
  const routable = avail.filter((l) => l.id === 'claude-cli' || l.id === 'local' || l.id === 'free')
  // The model router is Ollama's; with llama.cpp the rules decide, which also
  // saves a model call before every cheap answer on a CPU.
  if (
    localBackend(env) === 'ollama' &&
    routable.length > 1 &&
    ids.has('local') &&
    routerModel &&
    rules.lane !== 'claude-cli' &&
    rules.lane !== 'antigravity'
  ) {
    try {
      const r = await ollamaRoute(text, routable, routerModel, fetcher)
      return pick(r.lane, r.reason, 'ollama')
    } catch {
      /* fall through to the rules */
    }
  }
  return pick(rules.lane, rules.reason, 'rules')
}

/* ----------------------------------------------------------- cheap lanes */

const CHEAP_SYSTEM = `${conversation} Use plain speech without links or markdown. You have no tools. Say when a request needs live information.`

/**
 * Answers one turn on the local or free lane. `history` is the last few
 * exchanges, passed explicitly because these models remember nothing.
 */
export async function runCheap(decision, text, history, { signal, memory = '', env = process.env, fetcher = fetch } = {}) {
  // What the brain recalled for this turn (bridge/brain.mjs) rides in the system prompt.
  const system = memory ? `${CHEAP_SYSTEM}\n\n${memory}` : CHEAP_SYSTEM
  const context = history
    .slice(-4)
    .map((h) => `User: ${h.q}\nMonday: ${h.a}`)
    .join('\n\n')
  const prompt = context ? `Earlier in this conversation:\n${context}\n\nUser: ${text}` : text
  const merged = (url, opts = {}) =>
    fetcher(url, { ...opts, signal: signal ? AbortSignal.any([opts.signal, signal].filter(Boolean)) : opts.signal })

  if (decision.lane === 'local' && localBackend(env) === 'llama') {
    return llamaChat({ system, prompt, maxTokens: 400, signal }, env)
  }
  if (decision.lane === 'local') {
    return complete({ provider: 'ollama', model: decision.model, prompt, system, maxTokens: 400 }, env, merged)
  }
  if (decision.lane === 'free') {
    const [provider, ...rest] = String(decision.model ?? '').split('/')
    if (!providers(env)[provider]) throw new Error(`free lane has no provider (${decision.model})`)
    return complete({ provider, model: rest.join('/'), prompt, system, maxTokens: 400 }, env, merged)
  }
  throw new Error(`no runner for lane ${decision.lane}`)
}
