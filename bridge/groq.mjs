/**
 * Groq for Hermes, with two keys (bridge route /groq/v1).
 *
 * Hermes skips a fallback that points at the same URL as its main model, so
 * it can never move from one Groq key to another. Monday does it instead:
 * Hermes calls this relay with the bridge token, and the relay sends the
 * request to Groq with GROQ_API_KEY, or GROQ_API_KEY_2 once the first is rate
 * limited, keeping to the second for a minute while the first recovers. Both
 * keys limited: the 429 goes back to Hermes, which falls back to the local
 * model. Measured 2026-12-01: each Hermes request is about 6,000 tokens and
 * the free plan allows 8,000 a minute per account, so one key runs out after
 * one or two turns a minute.
 */

const GROQ = 'https://api.groq.com/openai/v1'
const REST_MS = 60_000
/**
 * Groq limits each model separately (8,000 tokens a minute each on the free
 * plan), so when gpt-oss-120b is used up on every key the relay steps down to
 * gpt-oss-20b, still far better than the local 1.7B. Override with
 * MONDAY_GROQ_STEP_DOWN (empty to switch it off).
 */
const STEP_DOWN = { 'openai/gpt-oss-120b': 'openai/gpt-oss-20b' }

/** bucket "model|key name" -> time it may be tried again */
const resting = new Map()

/** The keys in the order to try them now: rested ones first. Exported for tests. */
export function keyOrder(env = process.env, now = Date.now(), model = '') {
  const keys = [
    ['GROQ_API_KEY', env.GROQ_API_KEY],
    ['GROQ_API_KEY_2', env.GROQ_API_KEY_2],
  ].filter(([, v]) => v)
  const tired = ([name]) => (resting.get(`${model}|${name}`) ?? 0) > now
  return [...keys.filter((k) => !tired(k)), ...keys.filter(tired)]
}

/** The models to try, best first. Exported for tests. */
export function modelOrder(model, env = process.env) {
  const down = env.MONDAY_GROQ_STEP_DOWN !== undefined ? env.MONDAY_GROQ_STEP_DOWN : STEP_DOWN[model]
  return down && down !== model ? [model, down] : [model]
}

/** For tests. */
export const resetKeys = () => resting.clear()

const OPENROUTER = 'https://openrouter.ai/api/v1'
// Measured 2026-12-01 on the free tier: Nemotron 3 Ultra 550B did not answer
// within 90 s; Gemma 4 26B/31B were rate-limited upstream; this one answered
// in about 6 s at a reported cost of 0.
const OPENROUTER_FREE = 'nvidia/nemotron-3.5-lightning:free'

/**
 * The last stop before Hermes falls back to the local model: a free model on
 * OpenRouter. Only ids ending ":free" are ever used, so this can never spend
 * money even on an account with credits. Exported for tests.
 */
export function openRouterFree(env = process.env) {
  const model = env.MONDAY_OPENROUTER_FREE_MODEL || OPENROUTER_FREE
  if (!env.OPENROUTER_API_KEY || !model.endsWith(':free')) return null
  return { url: OPENROUTER, key: env.OPENROUTER_API_KEY, model }
}

/**
 * One chat completion for the bridge's own use (the action agent), with the
 * same key rotation and step-down as the relay. Returns the parsed response.
 * Throws with the status in the message, so a 429 on every key reads as one.
 */
export async function groqChat(body, { env = process.env, fetcher = fetch, signal } = {}) {
  if (!keyOrder(env).length) throw new Error('no Groq key: set GROQ_API_KEY in .env.local')
  const tries = modelOrder(body.model, env).flatMap((m) => keyOrder(env, Date.now(), m).map(([name, key]) => ({ m, name, key })))
  let last = ''
  for (const { m, name, key } of tries) {
    if ((resting.get(`${m}|${name}`) ?? 0) > Date.now() && tries.length > 1) continue
    const res = await fetcher(`${GROQ}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify({ ...body, model: m }),
      // A request Groq never answers must not hold the turn: fall back instead.
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000),
    })
    if (res.ok) return res.json()
    last = `Groq ${res.status}: ${(await res.text()).slice(0, 300)}`
    if (res.status === 429) {
      resting.set(`${m}|${name}`, Date.now() + REST_MS)
      continue
    }
    throw new Error(last)
  }
  throw new Error(last || 'Groq 429: every key is resting')
}

/**
 * Relays one /groq/v1/... request. `body` is the raw request body. The caller
 * has already checked the bridge token. Streams the answer through as it comes.
 */
export async function groqRelay(req, res, body, { env = process.env, fetcher = fetch } = {}) {
  const send = (status, obj) => {
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(JSON.stringify(obj))
  }
  if (!keyOrder(env).length) return send(503, { error: { message: 'no Groq key: set GROQ_API_KEY in .env.local' } })
  const path = req.url.replace(/^\/groq\/v1/, '')
  const hasBody = !(req.method === 'GET' || req.method === 'HEAD')
  let json = null
  if (hasBody) {
    try {
      json = JSON.parse(body.toString('utf8'))
    } catch {
      json = null
    }
  }
  const models = json?.model ? modelOrder(json.model, env) : [null]
  // Every (model, key) bucket in order; a 429 rests that bucket for a minute.
  const tries = models.flatMap((m) => keyOrder(env, Date.now(), m ?? '').map(([name, key]) => ({ m, name, key, url: GROQ })))
  const free = json?.model ? openRouterFree(env) : null
  if (free) tries.push({ m: free.model, name: 'OPENROUTER_API_KEY', key: free.key, url: free.url })
  let last = null
  for (let i = 0; i < tries.length; i++) {
    const { m, name, key, url } = tries[i]
    if ((resting.get(`${m ?? ''}|${name}`) ?? 0) > Date.now() && i < tries.length - 1 && url !== GROQ) continue
    const payload = !hasBody ? undefined : m && json ? JSON.stringify({ ...json, model: m }) : body
    const upstream = await fetcher(`${url}${path}`, {
      method: req.method,
      headers: { 'content-type': req.headers['content-type'] ?? 'application/json', authorization: `Bearer ${key}` },
      body: payload,
    })
    if (upstream.status === 429 && i < tries.length - 1) {
      resting.set(`${m ?? ''}|${name}`, Date.now() + REST_MS)
      last = upstream
      continue
    }
    if (upstream.status === 429) resting.set(`${m ?? ''}|${name}`, Date.now() + REST_MS)
    res.writeHead(upstream.status, { 'content-type': upstream.headers.get('content-type') ?? 'application/json' })
    if (!upstream.body) return res.end()
    for await (const chunk of upstream.body) res.write(chunk)
    return res.end()
  }
  // Every key is rate limited: tell Hermes so it falls back.
  res.writeHead(429, { 'content-type': 'application/json', 'retry-after': last?.headers.get('retry-after') ?? '10' })
  res.end(await last.text())
}
