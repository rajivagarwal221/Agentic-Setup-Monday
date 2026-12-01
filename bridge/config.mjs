import { existsSync, readFileSync } from 'node:fs'
import { parse } from 'yaml'

/**
 * monday.config.yaml: lanes, routes, handoffs and allowlists in one file
 * (brief section 4). Each setting becomes the environment variable the bridge
 * already reads, and only when that variable is not set already, so the shell
 * and .env.local still win. Secrets never go here: keys stay in .env.local,
 * and a key-looking value in this file is refused.
 *
 * See monday.config.example.yaml for every option.
 */

/** YAML path -> environment variable (and how to turn the value into text). */
const MAP = [
  ['lanes.claude.model', 'JARVIS_MODEL'],
  ['lanes.claude.effort', 'JARVIS_EFFORT'],
  ['lanes.local.model', 'MONDAY_LOCAL_MODEL'],
  ['lanes.local.ollama_url', 'MONDAY_OLLAMA_URL'],
  ['lanes.local.backend', 'MONDAY_LOCAL_BACKEND'],
  ['lanes.local.llama_model', 'MONDAY_LLAMA_MODEL'],
  ['lanes.local.llama_server', 'MONDAY_LLAMA_SERVER'],
  ['lanes.local.context', 'MONDAY_LLAMA_CTX'],
  ['lanes.local.threads', 'MONDAY_LLAMA_THREADS'],
  ['lanes.local.idle_ms', 'MONDAY_LLAMA_IDLE_MS'],
  ['lanes.router_model', 'MONDAY_ROUTER_MODEL'],
  ['lanes.free.provider', 'MONDAY_FREE_PROVIDER'],
  ['lanes.codex.model', 'MONDAY_CODEX_MODEL'],
  ['lanes.codex.path', 'MONDAY_CODEX_PATH'],
  ['lanes.antigravity.model', 'MONDAY_AGY_MODEL'],
  ['lanes.antigravity.path', 'MONDAY_AGY_PATH'],
  ['lanes.cli_timeout_ms', 'MONDAY_CLI_TIMEOUT_MS'],
  ['routes.long_input_chars', 'MONDAY_LONG_INPUT'],
  ['routes.rules', 'MONDAY_ROUTES', (v) => JSON.stringify(v)],
  ['handoffs.downloads_dir', 'MONDAY_DOWNLOADS_DIR'],
  ['handoffs.clipboard_watch', 'MONDAY_CLIPBOARD_WATCH', (v) => (v ? '1' : '0')],
  ['allowlists.shell', 'MONDAY_SHELL_ALLOW', (v) => [].concat(v).join(',')],
  ['allowlists.file_roots', 'MONDAY_FILE_ROOTS', (v) => [].concat(v).join(';')],
  ['allowlists.shell_timeout_ms', 'MONDAY_SHELL_TIMEOUT_MS'],
  ['brain.lane', 'MONDAY_BRAIN_LANE'],
  ['brain.idle_ms', 'MONDAY_BRAIN_IDLE_MS'],
  ['brain.opener', 'MONDAY_OPENER', (v) => (v ? '1' : '0')],
]

const at = (obj, path) => path.split('.').reduce((o, k) => (o && typeof o === 'object' ? o[k] : undefined), obj)

/** Values that look like a credential: a config file is no place for them. */
const SECRETISH = /^(sk-|gsk_|AIza|xox[bp]-|ghp_|hf_)[\w-]{10,}$/

/**
 * Reads the file and returns { env, warnings } without touching process.env.
 * Exported for tests.
 */
export function readConfig(file) {
  const warnings = []
  if (!existsSync(file)) return { env: {}, warnings }
  let doc
  try {
    doc = parse(readFileSync(file, 'utf8')) ?? {}
  } catch (err) {
    return { env: {}, warnings: [`could not read ${file}: ${err.message}`] }
  }
  if (typeof doc !== 'object' || Array.isArray(doc)) return { env: {}, warnings: [`${file} should be a mapping of sections`] }

  const env = {}
  for (const [path, name, encode = (v) => String(v)] of MAP) {
    const v = at(doc, path)
    if (v === undefined || v === null || v === '') continue
    const text = encode(v)
    if (SECRETISH.test(String(v))) {
      warnings.push(`${path} looks like a key; keys belong in .env.local, so it was ignored`)
      continue
    }
    env[name] = text
  }
  // <PROVIDER>_MODEL for the free lane, e.g. lanes.free: { provider: groq, model: llama-3.3-70b-versatile }
  const free = at(doc, 'lanes.free')
  if (free?.provider && free?.model) env[`${String(free.provider).toUpperCase()}_MODEL`] = String(free.model)

  // Routes must be { match, lane } pairs; anything else is dropped with a reason.
  const rules = at(doc, 'routes.rules')
  if (rules !== undefined && !Array.isArray(rules)) {
    warnings.push('routes.rules should be a list of { match, lane }')
    delete env.MONDAY_ROUTES
  } else if (Array.isArray(rules)) {
    const good = rules.filter((r) => r && typeof r.match === 'string' && typeof r.lane === 'string')
    if (good.length !== rules.length) warnings.push(`${rules.length - good.length} route rule(s) need both "match" and "lane"`)
    env.MONDAY_ROUTES = JSON.stringify(good)
  }

  const known = new Set(MAP.map(([p]) => p.split('.')[0]))
  for (const k of Object.keys(doc)) if (!known.has(k)) warnings.push(`unknown section "${k}" ignored`)
  return { env, warnings }
}

/** Applies the file to process.env where nothing set the variable already. */
export function applyConfig(file, target = process.env) {
  const { env, warnings } = readConfig(file)
  for (const w of warnings) console.warn(`[monday] monday.config.yaml: ${w}`)
  let applied = 0
  for (const [k, v] of Object.entries(env)) {
    if (target[k] === undefined || target[k] === '') {
      target[k] = v
      applied++
    }
  }
  return applied
}
