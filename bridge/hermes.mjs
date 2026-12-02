import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parse } from 'yaml'

/**
 * Hermes as Monday's brain.
 *
 * Hermes Agent runs its own gateway (the same process that serves Telegram),
 * with an OpenAI-compatible API server on 127.0.0.1:8642. Its brain is the
 * local open model Monday serves at /v1 (bridge/llama.mjs), and it reaches
 * Claude, Codex, Antigravity and the free APIs through Monday's MCP tools
 * (ask_lane and the rest). So a turn routed to the "hermes" lane is: Hermes
 * thinks on the local model, and calls another lane only when the work needs
 * one or you asked for one.
 *
 * Settings (.env.local; the key is a secret):
 *   HERMES_API_KEY   the same value as API_SERVER_KEY in Hermes's own .env
 *   HERMES_API_URL   default http://127.0.0.1:8642
 *   MONDAY_BRAIN     "hermes" (default when the key is set) or "claude"
 */

export function hermesConfig(env = process.env) {
  if (!env.HERMES_API_KEY) return null
  return { key: env.HERMES_API_KEY, url: (env.HERMES_API_URL || 'http://127.0.0.1:8642').replace(/\/+$/, '') }
}

/** True when Hermes should take the turns that do not need Claude's own tools. */
export function hermesIsBrain(env = process.env) {
  return Boolean(hermesConfig(env)) && String(env.MONDAY_BRAIN ?? 'hermes').toLowerCase() !== 'claude'
}

let modelCache = { at: 0, local: false }

/**
 * Whether Hermes's main model is the local one Monday serves (its config's
 * model.base_url points at the bridge's /v1). Only then is it worth keeping
 * that model loaded while a HUD is open: with Hermes on Groq, the local model
 * is only a last fallback, and holding it would sit on 2.4 GB for nothing.
 * Read from Hermes's config.yaml, cached for a minute. Exported for tests.
 */
export function hermesOnLocalModel(env = process.env, file = join(env.LOCALAPPDATA ?? '', 'hermes', 'config.yaml')) {
  if (Date.now() - modelCache.at < 60_000 && modelCache.file === file) return modelCache.local
  let local = false
  try {
    if (existsSync(file)) {
      const url = String(parse(readFileSync(file, 'utf8'))?.model?.base_url ?? '')
      local = /^https?:\/\/(?:127\.0\.0\.1|localhost):\d+\/v1\/?$/.test(url)
    }
  } catch {
    local = false
  }
  modelCache = { at: Date.now(), local, file }
  return local
}

let upCache = { at: 0, up: false }

/** Whether the API server answers right now. Cached for 15 seconds. */
export async function hermesUp(env = process.env, fetcher = fetch) {
  const cfg = hermesConfig(env)
  if (!cfg) return false
  if (Date.now() - upCache.at < 15_000) return upCache.up
  let up = false
  try {
    const r = await fetcher(`${cfg.url}/v1/models`, { headers: { authorization: `Bearer ${cfg.key}` }, signal: AbortSignal.timeout(1_500) })
    up = r.ok
  } catch {
    up = false
  }
  upCache = { at: Date.now(), up }
  return up
}

let starting = null

/** Starts Hermes's gateway when it is not running (hermes gateway ensure), and waits for it. */
export async function ensureHermes(env = process.env, fetcher = fetch) {
  if (await hermesUp(env, fetcher)) return
  if (!starting) {
    starting = new Promise((resolve, reject) => {
      console.log('[monday] starting the Hermes gateway')
      const p = spawn('hermes', ['gateway', 'ensure', '--timeout', '90'], { windowsHide: true, stdio: 'ignore' })
      p.on('error', (err) => reject(new Error(`Hermes could not start: ${err.message}`)))
      p.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`Hermes's gateway did not start (exit ${code})`))))
    }).finally(() => {
      starting = null
      upCache = { at: 0, up: false }
    })
  }
  await starting
}

/**
 * Splits a Server-Sent Events stream into what Monday cares about. Feed it
 * text as it arrives; it calls on.delta(text), on.tool({ name, label, status })
 * and on.tick() (Hermes's keep-alive, every 10 s during long tool calls).
 * Returns a function to feed with the next chunk. Exported for tests.
 */
export function sseReader(on) {
  let buf = ''
  let event = 'message'
  return (chunk) => {
    buf += chunk
    let i
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).replace(/\r$/, '')
      buf = buf.slice(i + 1)
      if (line === '') {
        event = 'message'
        continue
      }
      if (line.startsWith(':')) {
        on.tick?.()
        continue
      }
      if (line.startsWith('event:')) {
        event = line.slice(6).trim()
        continue
      }
      if (!line.startsWith('data:')) continue
      const data = line.slice(5).trim()
      if (data === '[DONE]') continue
      let json
      try {
        json = JSON.parse(data)
      } catch {
        continue
      }
      if (event === 'hermes.tool.progress') {
        on.tool?.({ id: json.toolCallId ?? null, name: String(json.tool ?? 'tool'), label: json.label ?? json.tool, status: json.status ?? 'running' })
      } else {
        const delta = json.choices?.[0]?.delta?.content
        if (delta) on.delta?.(delta)
      }
    }
  }
}

/**
 * Markdown symbols out of spoken text. Character by character, so it is safe on
 * a stream cut anywhere: Hermes on a small model sometimes answers in markdown
 * even when told its reply is read aloud. Exported for tests.
 */
export const speakable = (s) => String(s).replace(/[*`#]/g, '')

/**
 * One turn with Hermes, streamed. `messages` is the OpenAI-style request
 * (system, then the question). `session` names the Hermes session the turn
 * belongs to: Hermes then keeps the history itself (tool calls included), the
 * prompt's opening stays the same from turn to turn so the model's cache is
 * reused, and one conversation is one session instead of one per turn, each
 * of which used to cost an extra model call for its title. Resolves { text }.
 */
export async function hermesChat({ messages, session = null, signal, on = {} }, env = process.env, fetcher = fetch) {
  const cfg = hermesConfig(env)
  if (!cfg) throw new Error('Hermes is not set up: HERMES_API_KEY is missing from .env.local')
  await ensureHermes(env, fetcher)
  const res = await fetcher(`${cfg.url}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${cfg.key}`,
      ...(session ? { 'x-hermes-session-id': session } : {}),
    },
    body: JSON.stringify({ model: 'hermes-agent', stream: true, messages }),
    signal,
  })
  if (!res.ok || !res.body) throw new Error(`Hermes answered ${res.status}: ${(await res.text().catch(() => '')).slice(0, 200)}`)
  let text = ''
  const feed = sseReader({
    delta: (raw) => {
      const d = speakable(raw)
      if (!d) return
      text += d
      on.delta?.(d)
    },
    tool: (t) => on.tool?.(t),
    tick: () => on.tick?.(),
  })
  const decoder = new TextDecoder()
  for await (const chunk of res.body) feed(decoder.decode(chunk, { stream: true }))
  if (!text.trim()) throw new Error('Hermes gave no answer')
  return { text: text.trim() }
}
