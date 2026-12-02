import { trackAgentShell } from './agent-terminal.mjs'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { delimiter, join } from 'node:path'

/**
 * Frontier CLI lanes: Codex (ChatGPT login) and Antigravity (Google login).
 *
 * Each runs as a subprocess in its JSON event mode, read-only, in its own
 * folder under data/lanes/, with a timeout. Every stdout line is buffered
 * until it is complete JSON, handed to a small normalizer that turns it into
 * Monday's own events, and logged raw. Nothing here parses pretty output.
 *
 * Flags checked on this machine with --help (2026-11-30):
 *   codex-cli 0.172  exec --json --sandbox read-only --skip-git-repo-check
 *                    --ephemeral --ignore-user-config -C <dir> -   (prompt on stdin)
 *   agy 1.5.20       -p=<prompt> --output-format stream-json --mode plan
 *                    --print-timeout <n>s
 * Antigravity headless mode auto-denies shell commands it would need to ask
 * about, which is the read-only behaviour wanted here.
 */

const LANES_DIR = join(process.env.MONDAY_DATA_DIR ?? join(import.meta.dirname, '..', 'data'), 'lanes')
export const CLI_TIMEOUT_MS = Number(process.env.MONDAY_CLI_TIMEOUT_MS) || 180_000
/** Windows caps a command line near 32k characters; longer prompts go via a file. */
const MAX_ARG_PROMPT = 24_000

const LOCAL = process.env.LOCALAPPDATA ?? ''
const KNOWN = {
  codex: [join(LOCAL, 'Programs', 'OpenAI', 'Codex', 'bin', 'codex.exe')],
  agy: [join(LOCAL, 'agy', 'bin', 'agy.exe')],
}

/**
 * Finds a CLI: an explicit MONDAY_<NAME>_PATH, then PATH, then where its
 * Windows installer puts it (the bridge's PATH can predate an install).
 */
export function findCli(name, env = process.env) {
  const explicit = env[`MONDAY_${name.toUpperCase()}_PATH`]
  if (explicit && existsSync(explicit)) return explicit
  const exts = process.platform === 'win32' ? ['.exe', ''] : ['']
  for (const dir of String(env.PATH ?? env.Path ?? '').split(delimiter)) {
    if (!dir) continue
    for (const ext of exts) {
      const p = join(dir, name + ext)
      if (existsSync(p)) return p
    }
  }
  return (KNOWN[name] ?? []).find((p) => p && existsSync(p)) ?? null
}

/** Kills a process and its children; a CLI agent spawns helpers of its own. */
function killTree(child) {
  if (child.exitCode !== null || child.killed) return
  if (process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }).on('error', () => {})
  } else {
    child.kill('SIGKILL')
  }
}

const clip = (s, n = 4000) => {
  const text = typeof s === 'string' ? s : s == null ? '' : JSON.stringify(s)
  return { content: text.length > n ? text.slice(0, n) : text, truncated: text.length > n }
}

/* ------------------------------------------------------------ normalizers */

/**
 * Codex `exec --json`: thread.started, turn.started, item.started /
 * item.updated / item.completed (agent_message, reasoning, command_execution,
 * mcp_tool_call, web_search, file_change, …), turn.completed {usage},
 * turn.failed / error.
 */
export function normalizeCodex(ev, out) {
  switch (ev.type) {
    case 'item.started':
    case 'item.completed': {
      const item = ev.item ?? {}
      if (item.type === 'agent_message') {
        if (ev.type === 'item.completed' && item.text) out.text(item.text)
        return
      }
      if (item.type === 'reasoning') return
      const { id, type, status, aggregated_output, result, error, ...input } = item
      if (ev.type === 'item.started' || !out.seen(id)) out.toolUse(id, type, input)
      if (ev.type === 'item.completed')
        out.toolResult(id, clip(aggregated_output ?? result ?? error ?? status ?? ''), Boolean(error) || status === 'failed')
      return
    }
    case 'turn.completed':
      out.usage({ in: ev.usage?.input_tokens ?? null, out: ev.usage?.output_tokens ?? null, cacheRead: ev.usage?.cached_input_tokens ?? null })
      return
    case 'turn.failed':
    case 'error':
      out.error(String(ev.error?.message ?? ev.message ?? 'Codex reported an error'))
      return
  }
}

/**
 * Antigravity stream-json: init, step_update {step_index, state, step_type:
 * user_input | agent_response (text_delta) | tool (tool_name, tool_info)},
 * result {status, response, usage, error}.
 */
export function normalizeAgy(ev, out) {
  if (ev.event === 'step_update') {
    const s = ev.step_update ?? {}
    if (s.step_type === 'agent_response' && s.text_delta) out.delta(s.text_delta)
    if (s.step_type === 'tool') {
      const id = `step-${s.step_index}`
      if (!out.seen(id)) out.toolUse(id, s.tool_name ?? s.tool_info?.name ?? 'tool', s.tool_info?.parameters ?? {})
      if (s.state === 'DONE' || s.state === 'ERROR') {
        const err = s.tool_info?.error
        out.toolResult(id, clip(err?.message ?? s.tool_info?.result ?? s.state), s.state === 'ERROR')
      }
    }
    return
  }
  if (ev.event === 'result') {
    const r = ev.result ?? {}
    if (r.status !== 'SUCCESS') out.error(String(r.error ?? `Antigravity ended with ${r.status}`))
    else if (r.response) out.final(r.response)
    out.usage({ in: r.usage?.input_tokens ?? null, out: r.usage?.output_tokens ?? null, cacheRead: r.usage?.cache_read_tokens ?? null })
  }
}

/* ----------------------------------------------------------------- runner */

/**
 * Runs one prompt on a CLI lane. `on` receives Monday-shaped callbacks:
 * delta(text), toolUse(id, name, input), toolResult(id, {content, truncated},
 * isError), usage(data), raw(event). Resolves { text, usage } or throws.
 */
export function runCliLane(lane, prompt, { signal, on = {}, env = process.env, timeoutMs = CLI_TIMEOUT_MS } = {}) {
  const tool = lane === 'codex-cli' ? 'codex' : lane === 'antigravity' ? 'agy' : null
  if (!tool) return Promise.reject(new Error(`no CLI for lane ${lane}`))
  const exe = findCli(tool, env)
  if (!exe) return Promise.reject(new Error(`${tool} is not installed`))

  const cwd = join(LANES_DIR, lane)
  mkdirSync(cwd, { recursive: true })

  let args
  let stdin = null
  if (tool === 'codex') {
    args = ['exec', '--json', '--sandbox', 'read-only', '--skip-git-repo-check', '--ephemeral', '--ignore-user-config', '-C', cwd]
    if (env.MONDAY_CODEX_MODEL) args.push('-m', env.MONDAY_CODEX_MODEL)
    args.push('-')
    stdin = prompt
  } else {
    let ask = prompt
    if (prompt.length > MAX_ARG_PROMPT) {
      writeFileSync(join(cwd, 'request.md'), prompt, 'utf8')
      ask = 'Read request.md in the current folder (a relative path) and answer it. Do nothing else.'
    }
    args = [`-p=${ask}`, '--output-format', 'stream-json', '--mode', 'plan', '--print-timeout', `${Math.ceil(timeoutMs / 1000)}s`]
    if (env.MONDAY_AGY_MODEL) args.push('--model', env.MONDAY_AGY_MODEL)
  }

  return new Promise((resolve, reject) => {
    const child = spawn(exe, args, { cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    let streamed = ''
    let finalText = ''
    let usage = null
    let failure = null
    const seen = new Set()
    let buf = ''
    let stderr = ''
    let settled = false

    const out = {
      seen: (id) => seen.has(id),
      delta: (t) => {
        streamed += t
        on.delta?.(t)
      },
      text: (t) => {
        // Codex delivers whole messages; several in one turn are joined.
        const piece = (streamed ? '\n\n' : '') + t
        streamed += piece
        on.delta?.(piece)
      },
      final: (t) => {
        finalText = t
      },
      toolUse: (id, name, input) => {
        seen.add(id)
        on.toolUse?.(id, name, input)
      },
      toolResult: (id, res, isError) => on.toolResult?.(id, res, isError),
      usage: (u) => {
        usage = u
      },
      error: (m) => {
        failure = m
      },
    }
    const normalize = tool === 'codex' ? normalizeCodex : normalizeAgy
    const shell = tool === 'codex' ? trackAgentShell('Codex') : null

    const finish = (err) => {
      if (settled) return
      settled = true
      shell?.close()
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      if (err) reject(err)
      else resolve({ text: (finalText || streamed).trim(), usage })
    }
    const onAbort = () => {
      killTree(child)
      finish(new Error('aborted'))
    }
    const timer = setTimeout(() => {
      killTree(child)
      finish(new Error(`${tool} timed out after ${Math.round(timeoutMs / 1000)}s`))
    }, timeoutMs)
    if (signal?.aborted) return onAbort()
    signal?.addEventListener('abort', onAbort, { once: true })

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      buf += chunk
      let nl
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim()
        buf = buf.slice(nl + 1)
        if (!line.startsWith('{')) continue
        let ev
        try {
          ev = JSON.parse(line)
        } catch {
          continue // not a whole JSON object; never guess at partial output
        }
        shell?.codex(ev)
        on.raw?.(ev)
        try {
          normalize(ev, out)
        } catch {
          /* one odd event must not end the turn */
        }
      }
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (c) => {
      stderr = (stderr + c).slice(-2000)
    })
    child.on('error', (err) => finish(err))
    child.on('close', (code) => {
      if (failure) return finish(new Error(failure))
      const text = (finalText || streamed).trim()
      if (!text) return finish(new Error(`${tool} gave no answer (exit ${code})${stderr ? `: ${stderr.trim().split('\n').pop()}` : ''}`))
      finish(null)
    })

    if (stdin !== null) child.stdin.end(stdin, 'utf8')
    else child.stdin.end()
  })
}
