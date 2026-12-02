import { trackAgentShell } from './agent-terminal.mjs'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { startSession, logEvent, rawLog, resultText } from './state.mjs'
import { benchOnRefusal, lanes, runCheap } from './router.mjs'
import { runCliLane, CLI_TIMEOUT_MS } from './clis.mjs'
import { saveReplyOutput, publicOutput } from './outputs.mjs'

/**
 * Jobs from outside the HUD — today, Hermes over MCP (bridge/mcp.mjs).
 *
 * Hermes is the front brain: it decides which lane gets a piece of work and
 * calls in here to run it. The job goes through the same lanes as a spoken
 * turn, is recorded in the same SQLite log, streams into every open HUD's
 * Activity drawer, and lands on the Outputs page, so a job sent from your
 * phone is never invisible on the laptop.
 *
 * Every lane runs read-only here. The Claude lane gets only the read-only
 * built-ins, whatever MONDAY_ALLOW_WRITES says for the voice session.
 *
 * Access needs the token in data/bridge-token, created on first start. The
 * HTTP server already refuses foreign hosts and browser origins; the token
 * also keeps any other local program from spending your plan limits.
 */

const DATA = process.env.MONDAY_DATA_DIR ?? join(import.meta.dirname, '..', 'data')
export const TOKEN_FILE = join(DATA, 'bridge-token')

/** The shared secret for /jobs/*, created once and kept in data/ (git-ignored). */
export function bridgeToken() {
  if (process.env.MONDAY_BRIDGE_TOKEN) return process.env.MONDAY_BRIDGE_TOKEN
  try {
    if (existsSync(TOKEN_FILE)) {
      const t = readFileSync(TOKEN_FILE, 'utf8').trim()
      if (t.length >= 32) return t
    }
    mkdirSync(DATA, { recursive: true })
    const t = randomBytes(24).toString('hex')
    writeFileSync(TOKEN_FILE, t + '\n', { mode: 0o600 })
    return t
  } catch (err) {
    console.warn('[monday] job token unavailable, /jobs is disabled:', err?.message ?? err)
    return null
  }
}

/** Constant-time comparison, so the token cannot be guessed a byte at a time. */
export function tokenOk(given, token) {
  if (!token || typeof given !== 'string') return false
  const a = Buffer.from(given)
  const b = Buffer.from(token)
  return a.length === b.length && timingSafeEqual(a, b)
}

export const JOB_LANES = ['claude-cli', 'codex-cli', 'antigravity', 'local', 'free']

const JOB_SYSTEM = `You are doing one piece of work handed over by another agent (Hermes) on behalf of the user.
Answer completely and precisely in markdown; the reply is read on screen, not spoken. You are read-only:
you may read, search and look things up, but you cannot change files or run commands that change anything.`

export function createJobs({ query, model, effort, workspace, tools, hooks, canUseTool, broadcast }) {
  let session = null
  const sess = () => (session ??= startSession({ lane: 'hermes', model: 'mcp' }))
  let seq = 0

  const emit = (turn, type, data, parent = null) => {
    const event = logEvent(sess(), { turn, parent, type, data })
    broadcast({ type: 'event', event })
    return event
  }
  const live = (turn, key, delta) =>
    broadcast({
      type: 'event',
      event: { id: null, live: true, turn, parent: null, type: 'assistant_text', data: { key, delta }, ts: Date.now() },
    })

  /** One self-contained Claude run through the Agent SDK, read-only. */
  async function claudeOnce(prompt, on, signal) {
    const ctrl = new AbortController()
    const stop = () => ctrl.abort()
    signal?.addEventListener('abort', stop, { once: true })
    const timer = setTimeout(stop, CLI_TIMEOUT_MS * 2)
    let text = ''
    let usage = null
    const announced = new Set()
    const shell = trackAgentShell('Claude')
    try {
      const run = query({
        prompt,
        options: {
          systemPrompt: JOB_SYSTEM,
          cwd: workspace,
          tools,
          hooks,
          settingSources: [],
          model,
          effort,
          maxTurns: 16,
          persistSession: false,
          permissionMode: 'default',
          includePartialMessages: true,
          canUseTool,
          abortController: ctrl,
        },
      })
      for await (const msg of run) {
        shell.claude(msg)
        on.raw(msg)
        if (msg.type === 'stream_event') {
          const ev = msg.event
          if (ev?.type === 'content_block_delta' && ev.delta?.type === 'text_delta' && ev.delta.text && !msg.parent_tool_use_id) {
            text += ev.delta.text
            on.delta(ev.delta.text)
          }
        } else if (msg.type === 'assistant') {
          for (const b of msg.message?.content ?? []) {
            if (b?.type === 'tool_use' && b.id && !announced.has(b.id)) {
              announced.add(b.id)
              on.toolUse(b.id, b.name, b.input ?? {})
            }
          }
        } else if (msg.type === 'user') {
          for (const b of Array.isArray(msg.message?.content) ? msg.message.content : []) {
            if (b?.type === 'tool_result') on.toolResult(b.tool_use_id, resultText(b.content), b.is_error === true)
          }
        } else if (msg.type === 'result') {
          if (msg.subtype !== 'success') throw new Error(`Claude ended with ${msg.subtype}`)
          text = msg.result ?? text
          usage = {
            in: msg.usage?.input_tokens ?? null,
            out: msg.usage?.output_tokens ?? null,
            cacheRead: msg.usage?.cache_read_input_tokens ?? null,
            costUsd: msg.total_cost_usd ?? null,
          }
        }
      }
    } finally {
      clearTimeout(timer)
      shell.close()
      signal?.removeEventListener('abort', stop)
    }
    if (!text.trim()) throw new Error('Claude gave no answer')
    return { text: text.trim(), usage }
  }

  /** Runs one job on the lane the caller chose. Resolves { text, lane, model, ms }. */
  async function run({ lane, prompt, from = 'hermes', save = true }, signal) {
    if (!JOB_LANES.includes(lane)) throw new Error(`unknown lane "${lane}". Lanes: ${JOB_LANES.join(', ')}`)
    if (typeof prompt !== 'string' || !prompt.trim()) throw new Error('prompt is empty')
    const info = (await lanes({ claudeModel: model })).find((l) => l.id === lane)
    if (!info?.available) throw new Error(`${lane} is not available right now: ${info?.why ?? 'unknown lane'}`)

    const turn = `${from}-${Date.now().toString(36)}-${++seq}`
    const key = `job:${turn}`
    const started = Date.now()
    const shownModel = lane === 'claude-cli' ? model : info.model
    emit(turn, 'user_message', { text: prompt, from })
    emit(turn, 'routing_decision', { lane, model: shownModel, reason: `chosen by ${from === 'hermes' ? 'Hermes' : from}`, by: from, ms: 0 })
    const on = {
      raw: (ev) => rawLog(sess(), lane, ev),
      delta: (d) => live(turn, key, d),
      toolUse: (id, name, input) => emit(turn, 'tool_use', { id, name, input }),
      toolResult: (id, res, isError) => emit(turn, 'tool_result', { tool_use_id: id, is_error: isError, ...res }, id),
    }
    try {
      let r
      if (lane === 'claude-cli') r = await claudeOnce(prompt, on, signal)
      else if (lane === 'codex-cli' || lane === 'antigravity') r = await runCliLane(lane, prompt, { signal, on })
      else {
        const c = await runCheap({ lane, model: info.model }, prompt, [], { signal })
        r = { text: c.text, usage: null }
      }
      const ms = Date.now() - started
      emit(turn, 'assistant_text', { key, text: r.text })
      emit(turn, 'usage', { in: r.usage?.in ?? null, out: r.usage?.out ?? null, cacheRead: r.usage?.cacheRead ?? null, ms, costUsd: r.usage?.costUsd ?? null })
      // Every finished answer lands on the Outputs page of any open HUD, unless
      // the caller saves deliberately (a plan's save_output step does).
      if (save) {
        const row = saveReplyOutput({ prompt, text: r.text, lane, model: shownModel ?? lane })
        if (row) broadcast({ type: 'output_item', item: publicOutput(row) })
      }
      return { text: r.text, lane, model: shownModel, ms }
    } catch (err) {
      if (signal?.aborted) {
        emit(turn, 'cancelled', {})
        throw new Error('cancelled')
      }
      benchOnRefusal(lane, err)
      emit(turn, 'error', { message: String(err?.message ?? err) })
      throw err
    }
  }

  /** Puts something Hermes composed itself on the Outputs page. */
  function saveOutput({ title, content, prompt, from = 'hermes' }) {
    if (typeof content !== 'string' || !content.trim()) throw new Error('content is empty')
    const turn = `${from}-out-${Date.now().toString(36)}`
    emit(turn, 'output_saved', { title: title ?? null, from })
    const row = saveReplyOutput({ prompt: prompt || title || `From ${from}`, text: content, lane: from, model: from, title })
    broadcast({ type: 'output_item', item: publicOutput(row) })
    return row ? 1 : 0
  }

  /**
   * One Claude call that must answer with JSON matching `schema` (the Agent
   * SDK's structured output). No tools: this is for making plans, not doing work.
   */
  async function structured(prompt, schema, signal) {
    const ctrl = new AbortController()
    const stop = () => ctrl.abort()
    signal?.addEventListener('abort', stop, { once: true })
    const timer = setTimeout(stop, CLI_TIMEOUT_MS)
    try {
      const run = query({
        prompt,
        options: {
          systemPrompt: 'You produce structured output matching the given JSON schema. Use no tools.',
          cwd: workspace,
          tools: [],
          settingSources: [],
          model,
          effort,
          maxTurns: 4,
          persistSession: false,
          permissionMode: 'default',
          outputFormat: { type: 'json_schema', schema },
          canUseTool,
          abortController: ctrl,
        },
      })
      for await (const msg of run) {
        if (msg.type !== 'result') continue
        if (msg.subtype !== 'success') throw new Error(`the planner ended with ${msg.subtype}`)
        if (msg.structured_output) return msg.structured_output
        // Older SDK builds put the JSON in the text result instead.
        return JSON.parse(String(msg.result ?? '').replace(/^```(?:json)?\s*|\s*```$/g, ''))
      }
      throw new Error('the planner gave no answer')
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', stop)
    }
  }

  /**
   * Runs a machine tool (files, shell, web) and records it as a tool call in
   * the log and the Activity drawer. Resolves to the tool's text output.
   */
  async function recordTool({ name, input, from = 'plan' }, fn) {
    const turn = `${from}-tool-${Date.now().toString(36)}-${++seq}`
    const id = `${turn}-call`
    emit(turn, 'tool_use', { id, name, input })
    try {
      const text = await fn()
      emit(turn, 'tool_result', { tool_use_id: id, is_error: false, ...resultText(text) }, id)
      return text
    } catch (err) {
      emit(turn, 'tool_result', { tool_use_id: id, is_error: true, ...resultText(String(err?.message ?? err)) }, id)
      throw err
    }
  }

  /** Records one event (plan, step_status, handoff, image_generated …) under a turn. */
  const event = (turn, type, data, parent = null) => emit(turn, type, data, parent)

  return { run, saveOutput, structured, recordTool, event }
}
