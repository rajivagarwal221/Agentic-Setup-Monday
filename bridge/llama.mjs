import { spawn } from 'node:child_process'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'

/**
 * The local model, without Ollama: llama.cpp's own server (llama-server),
 * started by the bridge the first time something needs it and stopped after
 * a quiet spell, so it holds RAM only while it is being used.
 *
 * One copy of the model serves everything on this laptop: Monday's local
 * lane, the brain's memory work, and Hermes, which reaches it through the
 * bridge at http://127.0.0.1:8787/v1 (see proxy() below). Nothing else stays
 * resident: no Ollama service, no tray app.
 *
 * Files (both under data/, which git ignores):
 *   data/llama/<build>/llama-server.exe   from github.com/ggml-org/llama.cpp releases (CPU build)
 *   data/models/*.gguf                     the model, e.g. LFM3-1.7B-Q4_K_M.gguf
 *
 * Settings (monday.config.yaml, lanes.local, or .env.local):
 *   MONDAY_LLAMA_SERVER   path to llama-server.exe (default: newest under data/llama)
 *   MONDAY_LLAMA_MODEL    path to the .gguf (default: the first under data/models)
 *   MONDAY_LLAMA_PORT     default 8790, on 127.0.0.1 only
 *   MONDAY_LLAMA_CTX      context in tokens, default 65536 (Hermes needs ~64K)
 *   MONDAY_LLAMA_THREADS  CPU threads, default llama.cpp's choice
 *   MONDAY_LLAMA_IDLE_MS  stop after this long unused, default 600000 (10 min)
 *   MONDAY_LOCAL_BACKEND  "ollama" to use Ollama for the local lane instead
 */

const DATA = process.env.MONDAY_DATA_DIR ?? join(import.meta.dirname, '..', 'data')

const newest = (dir, test) => {
  try {
    return readdirSync(dir)
      .map((n) => join(dir, n))
      .filter(test)
      .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0] ?? null
  } catch {
    return null
  }
}

/** Where the server and model are, and how to run them. Null when either is missing. Exported for tests. */
export function llamaConfig(env = process.env, data = DATA) {
  const exe =
    env.MONDAY_LLAMA_SERVER && existsSync(env.MONDAY_LLAMA_SERVER)
      ? env.MONDAY_LLAMA_SERVER
      : (() => {
          const build = newest(join(data, 'llama'), (p) => existsSync(join(p, 'llama-server.exe')) || existsSync(join(p, 'llama-server')))
          if (!build) return null
          return existsSync(join(build, 'llama-server.exe')) ? join(build, 'llama-server.exe') : join(build, 'llama-server')
        })()
  const model =
    env.MONDAY_LLAMA_MODEL && existsSync(env.MONDAY_LLAMA_MODEL)
      ? env.MONDAY_LLAMA_MODEL
      : newest(join(data, 'models'), (p) => p.toLowerCase().endsWith('.gguf'))
  if (!exe || !model) return null
  return {
    exe,
    model,
    // The name the API answers to: the file's name without the quantisation, e.g. lfm3-1.7b.
    alias: basename(model, '.gguf').replace(/[-_.](q\d.*|qad.*|iq\d.*|bf16|f16|nvfp4)$/i, '').toLowerCase(),
    port: Number(env.MONDAY_LLAMA_PORT) || 8790,
    ctx: Number(env.MONDAY_LLAMA_CTX) || 65536,
    threads: Number(env.MONDAY_LLAMA_THREADS) || 0,
    idleMs: Number(env.MONDAY_LLAMA_IDLE_MS) || 600_000,
  }
}

/** "llama" when the local lane runs here through llama.cpp, "ollama" otherwise. */
export function localBackend(env = process.env) {
  if (String(env.MONDAY_LOCAL_BACKEND ?? '').toLowerCase() === 'ollama') return 'ollama'
  return llamaConfig(env) ? 'llama' : 'ollama'
}

/** The command line, exported for tests. Flags checked against llama-server --help (build 12898). */
export function llamaArgs(cfg, key) {
  const args = [
    '-m', cfg.model,
    '--alias', cfg.alias,
    '--host', '127.0.0.1',
    '--port', String(cfg.port),
    '-c', String(cfg.ctx),
    '-np', '1', // one conversation at a time: the whole context is one slot, not split four ways
    '--no-ui', // the built-in chat page is not needed and costs memory
    '--jinja',
    // The context cache at 8 bits: measured on this laptop, 64K of context
    // costs about 380 MB this way instead of 730 MB, at no audible loss.
    '-ctk', 'q8_0',
    '-ctv', 'q8_0',
    // No thinking unless a request asks for it: with it on, LFM3 spent a
    // 150-token answer entirely on hidden reasoning (6.7 s, no reply); off,
    // the same answer took 1.3 s. Hermes and Monday both get this default.
    '--chat-template-kwargs', JSON.stringify({ enable_thinking: false }),
  ]
  if (cfg.threads) args.push('-t', String(cfg.threads))
  if (key) args.push('--api-key', key)
  return args
}

let child = null
let starting = null
let idleTimer = null
let inFlight = 0
let lastError = null

/** The shared secret: the bridge token, read lazily (jobs.mjs imports the router, which imports this). */
async function key() {
  const { bridgeToken } = await import('./jobs.mjs')
  return bridgeToken()
}

const base = (cfg) => `http://127.0.0.1:${cfg.port}`

async function healthy(cfg, timeoutMs = 1_000) {
  try {
    const r = await fetch(`${base(cfg)}/health`, { signal: AbortSignal.timeout(timeoutMs) })
    return r.ok
  } catch {
    return false
  }
}

function armIdle(cfg) {
  clearTimeout(idleTimer)
  idleTimer = setTimeout(() => {
    if (inFlight > 0 || holds > 0) return armIdle(cfg)
    stop('idle')
  }, cfg.idleMs)
  idleTimer.unref?.()
}

let holds = 0

/**
 * Keeps the model loaded while a HUD is open, and starts loading it now, so
 * the first question does not wait on a cold start. Hermes's prompt cache
 * lives in the loaded model, so a stop throws away a minute of reading on
 * this CPU. Returns the release function; once every HUD has closed, the
 * usual idle stop applies again and frees the memory.
 */
export function hold(env = process.env) {
  const cfg = llamaConfig(env)
  if (!cfg) return () => {}
  holds++
  void ensure(env).catch((err) => console.warn('[monday] local model did not start:', err?.message ?? err))
  let released = false
  return () => {
    if (released) return
    released = true
    holds = Math.max(0, holds - 1)
    armIdle(cfg)
  }
}

/** Stops the server, freeing its memory. */
export function stop(reason = 'stopped') {
  clearTimeout(idleTimer)
  if (child) {
    console.log(`[monday] local model ${reason}; memory freed`)
    child.kill()
    child = null
  }
}

/**
 * Makes sure the server is up and returns its base URL ("http://127.0.0.1:8790").
 * Starts it on first use and waits for the model to load.
 */
export async function ensure(env = process.env) {
  const cfg = llamaConfig(env)
  if (!cfg) throw new Error('no local model: put llama-server under data/llama and a .gguf under data/models')
  armIdle(cfg)
  if (child && (await healthy(cfg))) return base(cfg)
  if (starting) return starting
  starting = (async () => {
    const k = await key()
    console.log(`[monday] starting the local model (${basename(cfg.model)}, ${cfg.ctx} tokens of context)`)
    const p = spawn(cfg.exe, llamaArgs(cfg, k), { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] })
    let tail = ''
    p.stderr.setEncoding('utf8').on('data', (c) => (tail = (tail + c).slice(-2000)))
    p.on('exit', (code) => {
      if (child === p) child = null
      if (code) lastError = `llama-server exited with ${code}: ${tail.trim().split('\n').slice(-3).join(' | ')}`
    })
    p.on('error', (err) => (lastError = String(err?.message ?? err)))
    child = p
    const deadline = Date.now() + 120_000
    while (Date.now() < deadline) {
      if (child !== p) throw new Error(lastError ?? 'llama-server stopped while loading')
      if (await healthy(cfg, 1_000)) return base(cfg)
      await new Promise((r) => setTimeout(r, 300))
    }
    stop('did not load in time')
    throw new Error('the local model did not load within two minutes')
  })()
  try {
    return await starting
  } finally {
    starting = null
  }
}

/** Counts a request as in flight, so the idle timer never stops a server mid-answer. */
export async function using(fn, env = process.env) {
  inFlight++
  try {
    return await fn(await ensure(env))
  } finally {
    inFlight--
    const cfg = llamaConfig(env)
    if (cfg) armIdle(cfg)
  }
}

/** For the lanes list and the status line. */
export function status(env = process.env) {
  const cfg = llamaConfig(env)
  return { configured: Boolean(cfg), running: Boolean(child), model: cfg?.alias ?? null, file: cfg ? basename(cfg.model) : null, ctx: cfg?.ctx ?? null, lastError }
}

/**
 * Forwards an OpenAI-style request (/v1/...) from another local program,
 * Hermes, to the model, starting it if needed. The caller must send the
 * bridge token as its API key (Authorization: Bearer <token>). /v1/models is
 * answered here without loading anything.
 */
export async function proxy(req, res, env = process.env) {
  const cfg = llamaConfig(env)
  const send = (status, body) => {
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(JSON.stringify(body))
  }
  if (!cfg) return send(503, { error: { message: 'no local model is set up in Monday (data/llama and data/models)' } })
  const { tokenOk } = await import('./jobs.mjs')
  const given = String(req.headers.authorization ?? '').replace(/^Bearer\s+/i, '')
  if (!tokenOk(given, await key())) return send(401, { error: { message: "missing or wrong API key: use Monday's bridge token" } })
  const path = req.url.split('?')[0]
  if (req.method === 'GET' && path === '/v1/models') {
    return send(200, { object: 'list', data: [{ id: cfg.alias, object: 'model', owned_by: 'monday', meta: { n_ctx: cfg.ctx } }] })
  }
  const chunks = []
  for await (const c of req) chunks.push(c)
  const body = Buffer.concat(chunks)
  try {
    await using(async (url) => {
      const upstream = await fetch(`${url}${req.url}`, {
        method: req.method,
        headers: { 'content-type': req.headers['content-type'] ?? 'application/json', authorization: `Bearer ${await key()}` },
        body: req.method === 'GET' || req.method === 'HEAD' ? undefined : body,
      })
      res.writeHead(upstream.status, { 'content-type': upstream.headers.get('content-type') ?? 'application/json' })
      if (!upstream.body) return res.end()
      // Streamed answers (server-sent events) pass through as they arrive.
      for await (const chunk of upstream.body) res.write(chunk)
      res.end()
    }, env)
  } catch (err) {
    if (!res.headersSent) send(502, { error: { message: String(err?.message ?? err) } })
    else res.end()
  }
}

/**
 * One chat completion on the local model, for Monday's own use (the local
 * lane and the brain). `schema` constrains the answer to that JSON schema
 * with llama.cpp's grammar, so a small model cannot send broken JSON.
 */
export async function chat({ system, prompt, maxTokens = 400, schema = null, signal } = {}, env = process.env) {
  const cfg = llamaConfig(env)
  return using(async (url) => {
    const res = await fetch(`${url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${await key()}` },
      body: JSON.stringify({
        model: cfg.alias,
        messages: [...(system ? [{ role: 'system', content: system }] : []), { role: 'user', content: prompt }],
        max_tokens: maxTokens,
        ...(schema ? { response_format: { type: 'json_schema', json_schema: { name: 'answer', schema } } } : {}),
      }),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(180_000)]) : AbortSignal.timeout(180_000),
    })
    if (!res.ok) throw new Error(`local model: ${res.status} ${(await res.text().catch(() => '')).slice(0, 200)}`)
    const json = await res.json()
    const text = json.choices?.[0]?.message?.content
    if (typeof text !== 'string' || !text.trim()) throw new Error('the local model returned no text')
    return { provider: 'llama.cpp', model: cfg.alias, text: text.trim() }
  }, env)
}

process.on('exit', () => child?.kill())
