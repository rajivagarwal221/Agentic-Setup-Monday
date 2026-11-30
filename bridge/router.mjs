import { existsSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { complete, configured, providers } from './models.mjs'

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
 *   gemini-cli  Gemini CLI: listed, but Google no longer serves it on a personal login
 *   codex-cli   Codex CLI on your ChatGPT login (wired once installed and its flags checked)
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
export function ruleRoute(text, available) {
  const t = String(text ?? '').trim()
  const cheapest = available.has('local') ? 'local' : available.has('free') ? 'free' : null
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

/** True when an executable of this name is on PATH (Windows adds .cmd/.exe/.ps1). */
export function onPath(name, env = process.env) {
  const exts = process.platform === 'win32' ? ['.cmd', '.exe', '.ps1', ''] : ['']
  for (const dir of String(env.PATH ?? env.Path ?? '').split(delimiter)) {
    if (!dir) continue
    for (const ext of exts) if (existsSync(join(dir, name + ext))) return true
  }
  return false
}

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
 * Every lane with whether it can run now and, if not, why. Cached briefly:
 * this is asked on every turn and on every connect.
 */
export async function lanes({ env = process.env, fetcher = fetch, claudeModel = 'claude', fresh = false } = {}) {
  if (!fresh && lanesCache && Date.now() - lanesCache.at < LANES_TTL_MS) return lanesCache.list
  const pulled = await ollamaModels(fetcher)
  const localModel = env.MONDAY_LOCAL_MODEL || pulled[0] || null
  const free = freeProvider(env)
  const gemini = onPath('gemini', env)
  const codex = onPath('codex', env)
  const list = [
    { id: 'claude-cli', label: 'Claude', model: claudeModel, available: true, why: 'Agent SDK on your Claude login' },
    {
      id: 'local',
      label: 'Local',
      model: localModel,
      available: Boolean(localModel && pulled.includes(localModel)),
      why: localModel
        ? pulled.includes(localModel)
          ? 'Ollama on this laptop'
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
      id: 'gemini-cli',
      label: 'Gemini CLI',
      model: null,
      available: false,
      // Checked 2026-11-30: Gemini CLI 0.71 refuses personal Google logins
      // ("no longer supported for Gemini Code Assist for individuals"). A free
      // AI Studio key on the Free API lane is the supported route to Gemini.
      why: gemini
        ? 'Google refuses personal logins for the CLI; use GEMINI_API_KEY on the Free API lane'
        : 'not installed; use GEMINI_API_KEY on the Free API lane',
    },
    {
      id: 'codex-cli',
      label: 'Codex CLI',
      model: null,
      available: false,
      why: codex ? 'installed; lane not wired until its flags are checked' : 'not installed',
    },
  ]
  lanesCache = { at: Date.now(), list }
  return list
}

/** For tests, and after the user pulls a model or edits .env.local. */
export const forgetLanes = () => {
  lanesCache = null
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

  if (override && override !== 'auto') {
    if (ids.has(override)) return pick(override, 'chosen by you', 'override')
    const why = all.find((l) => l.id === override)?.why ?? 'unknown lane'
    return pick('claude-cli', `${override} unavailable (${why}); used Claude`, 'override')
  }

  // Only worth asking the router when there is a real choice to make, and
  // never for something the rules already know needs Claude.
  const rules = ruleRoute(text, ids)
  const routerModel = env.MONDAY_ROUTER_MODEL || all.find((l) => l.id === 'local')?.model
  if (avail.length > 1 && ids.has('local') && routerModel && rules.lane !== 'claude-cli') {
    try {
      const r = await ollamaRoute(text, avail, routerModel, fetcher)
      return pick(r.lane, r.reason, 'ollama')
    } catch {
      /* fall through to the rules */
    }
  }
  return pick(rules.lane, rules.reason, 'rules')
}

/* ----------------------------------------------------------- cheap lanes */

const CHEAP_SYSTEM = `You are MONDAY, a calm, precise voice assistant with a dry British manner. Your words are read aloud: answer in one to three short sentences of plain speech, no markdown, no lists, no links, no emoji. You have no tools and cannot look anything up; if the request needs that, say so in one sentence. Never apologise.`

/**
 * Answers one turn on the local or free lane. `history` is the last few
 * exchanges, passed explicitly because these models remember nothing.
 */
export async function runCheap(decision, text, history, { signal, env = process.env, fetcher = fetch } = {}) {
  const context = history
    .slice(-4)
    .map((h) => `User: ${h.q}\nMonday: ${h.a}`)
    .join('\n\n')
  const prompt = context ? `Earlier in this conversation:\n${context}\n\nUser: ${text}` : text
  const merged = (url, opts = {}) =>
    fetcher(url, { ...opts, signal: signal ? AbortSignal.any([opts.signal, signal].filter(Boolean)) : opts.signal })

  if (decision.lane === 'local') {
    return complete({ provider: 'ollama', model: decision.model, prompt, system: CHEAP_SYSTEM, maxTokens: 400 }, env, merged)
  }
  if (decision.lane === 'free') {
    const [provider, ...rest] = String(decision.model ?? '').split('/')
    if (!providers(env)[provider]) throw new Error(`free lane has no provider (${decision.model})`)
    return complete({ provider, model: rest.join('/'), prompt, system: CHEAP_SYSTEM, maxTokens: 400 }, env, merged)
  }
  throw new Error(`no runner for lane ${decision.lane}`)
}
