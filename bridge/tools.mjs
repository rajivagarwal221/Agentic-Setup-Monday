import { spawn } from 'node:child_process'
import { mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync, existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { vetTarget } from './net.mjs'
import { readPage } from './page.mjs'
import { browsePage } from './browser.mjs'

/**
 * Phase 5 tools a plan step can call directly, without a model:
 *
 *   list_dir   { path, glob? }          what is in a folder
 *   read_file  { path }                 a text file, up to 200 KB
 *   write_file { path, content }        a file under data/outputs/ only
 *   run_shell  { command, cwd? }        allowlisted read-only commands; anything
 *                                       else runs only if you tick "Allow" on
 *                                       the approval screen (step.confirmed)
 *   read_url   { url }                  a web page as text (SSRF-guarded fetch)
 *   browse_url { url, screenshot? }     the page in a real headless browser (your
 *                                       Chrome/Edge, empty profile), for pages
 *                                       built by JavaScript; screenshot: "yes"
 *                                       saves a full-page PNG to data/outputs
 *
 * Reads are limited to MONDAY_FILE_ROOTS (default: this project, Downloads,
 * Documents, Desktop, and the outputs folder) and never return secrets (.env,
 * keys, tokens). Nothing here deletes anything.
 */

const PROJECT = resolve(import.meta.dirname, '..')
export const OUTPUTS_DIR = resolve(process.env.MONDAY_DATA_DIR ?? join(PROJECT, 'data'), 'outputs')

/**
 * Today's folder name in data/outputs, in this machine's own time zone.
 * Not toISOString(): that is UTC, which filed anything saved before 5:30 am
 * IST under the previous day.
 */
export const dayFolder = (d = new Date()) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
const MAX_READ = 200_000
const MAX_LIST = 500
const MAX_SHELL_OUT = 20_000
const SHELL_TIMEOUT_MS = Number(process.env.MONDAY_SHELL_TIMEOUT_MS) || 60_000

export function fileRoots(env = process.env) {
  const home = homedir()
  const raw = env.MONDAY_FILE_ROOTS
    ? env.MONDAY_FILE_ROOTS.split(/[;,]/)
    : [PROJECT, join(home, 'Downloads'), join(home, 'Documents'), join(home, 'Desktop'), OUTPUTS_DIR]
  return raw.map((r) => r.trim()).filter(Boolean).map((r) => resolve(r.replace(/^~(?=$|[\\/])/, home)))
}

/** Files a plan must never read, wherever they are. */
const SECRET = /(^|[\\/])(\.env(\..*)?|.*\.pem|.*\.key|id_rsa.*|id_ed25519.*|credentials(\.json)?|bridge-token|oauth_creds\.json|.*\.kdbx)$/i

const inside = (root, p) => {
  const rel = relative(root, p)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

/** Resolves a path for reading, following links, and checks it is allowed. */
export function readablePath(p, env = process.env) {
  if (typeof p !== 'string' || !p.trim()) throw new Error('no path given')
  const full = resolve(PROJECT, p.trim().replace(/^~(?=$|[\\/])/, homedir()))
  const real = existsSync(full) ? realpathSync(full) : full
  const roots = fileRoots(env).map((r) => (existsSync(r) ? realpathSync(r) : r))
  if (!roots.some((r) => inside(r, real))) throw new Error(`${p} is outside the folders Monday may read (MONDAY_FILE_ROOTS)`)
  if (SECRET.test(real)) throw new Error(`${p} looks like a secret; Monday does not read those`)
  return real
}

/** Resolves a path for writing: always inside data/outputs. */
export function writablePath(p) {
  if (typeof p !== 'string' || !p.trim()) throw new Error('no path given')
  const full = resolve(OUTPUTS_DIR, p.trim().replace(/^[\\/]+/, ''))
  if (!inside(OUTPUTS_DIR, full) || full === OUTPUTS_DIR) throw new Error(`${p} is outside Monday's outputs folder (data/outputs)`)
  return full
}

/** Shell characters that chain, redirect or substitute: never auto-allowed. */
const META = /[;&|<>`\r\n]|\$\(|\$\{|@\(/

/**
 * Read-only commands that run without asking. Anything else needs your tick.
 * MONDAY_SHELL_ALLOW adds exact commands (comma separated).
 */
const ALLOW = [
  /^git (status|log|diff|show|branch|remote -v|rev-parse)( [\w./@^~:=-]+)*$/,
  /^(ls|dir|Get-ChildItem)( [\w./\\:*?"' -]+)?$/i,
  /^(node|npm|python|py|ollama|git|codex|agy|claude) (--version|-v|-V)$/,
  /^npm (test|run (lint|typecheck|build))$/,
  /^ollama (list|ps)$/,
  /^(where|where\.exe|Get-Command) [\w.-]+$/i,
  /^(Get-Date|whoami|hostname)$/i,
]

export function shellAllowed(command, env = process.env) {
  const c = String(command ?? '').trim()
  if (!c || META.test(c)) return false
  const extra = (env.MONDAY_SHELL_ALLOW ?? '').split(',').map((s) => s.trim()).filter(Boolean)
  return extra.includes(c) || ALLOW.some((re) => re.test(c))
}

/** Inputs per tool: true = required. */
export const TOOL_SPECS = {
  list_dir: { path: true, glob: false },
  read_file: { path: true },
  write_file: { path: true, content: true },
  run_shell: { command: true, cwd: false },
  read_url: { url: true },
  browse_url: { url: true, screenshot: false },
}

const hasRef = (v) => typeof v === 'string' && /<step\d+\.output>/.test(v)

/**
 * The checks that need the machine: paths inside the roots, a URL that is
 * not local, a command on the allowlist or ticked. Inputs filled from earlier
 * steps can only be checked when the step runs. Returns a problem or null.
 */
export function checkStep(step, env = process.env) {
  const i = step.inputs ?? {}
  try {
    if ((step.tool === 'list_dir' || step.tool === 'read_file') && !hasRef(i.path)) readablePath(i.path, env)
    if (step.tool === 'write_file' && !hasRef(i.path)) writablePath(i.path)
    if (step.tool === 'run_shell') {
      if (i.cwd && !hasRef(i.cwd)) readablePath(i.cwd, env)
      if (!hasRef(i.command) && !shellAllowed(i.command, env) && step.confirmed !== true)
        return `step ${step.id}: "${i.command}" is not on the allowlist; tick "Allow this command" to run it`
    }
    if ((step.tool === 'read_url' || step.tool === 'browse_url') && !hasRef(i.url)) vetTarget(i.url)
  } catch (err) {
    return `step ${step.id}: ${err?.message ?? err}`
  }
  return null
}

const globRe = (g) =>
  new RegExp(`^${g.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`, 'i')

/** Kills a process tree (Windows needs taskkill to reach the children). */
function killTree(child) {
  if (child.exitCode !== null) return
  if (process.platform === 'win32') spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }).on('error', () => {})
  else child.kill('SIGKILL')
}

function runShell(command, cwd, signal, onShellState) {
  if (signal?.aborted) return Promise.reject(new Error('aborted'))
  return new Promise((resolveRun, reject) => {
    const [exe, args] =
      process.platform === 'win32'
        ? ['powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command]]
        : ['sh', ['-c', command]]
    const child = spawn(exe, args, { cwd, windowsHide: true })
    let out = ''
    const take = (c) => {
      if (out.length < MAX_SHELL_OUT) out += c
    }
    child.stdout.setEncoding('utf8').on('data', take)
    child.stderr.setEncoding('utf8').on('data', take)
    const stop = () => killTree(child)
    const timer = setTimeout(stop, SHELL_TIMEOUT_MS)
    signal?.addEventListener('abort', stop, { once: true })
    child.on('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })
    child.once('spawn', () => onShellState?.(true))
    child.on('close', (code) => {
      onShellState?.(false)
      clearTimeout(timer)
      signal?.removeEventListener('abort', stop)
      if (signal?.aborted) return reject(new Error('aborted'))
      const text = out.length >= MAX_SHELL_OUT ? `${out.slice(0, MAX_SHELL_OUT)}\n[output clipped]` : out
      if (code !== 0) return reject(new Error(`exit ${code}${text.trim() ? `: ${text.trim().split('\n').slice(-3).join(' ')}` : ''}`))
      resolveRun(text.trim() || '(no output)')
    })
  })
}

/** Runs one tool step. Resolves to its text output; throws with a reason. */
export async function runTool(step, inputs, { signal, env = process.env, onShellState } = {}) {
  const problem = checkStep({ ...step, inputs }, env)
  if (problem) throw new Error(problem.replace(/^step \d+: /, ''))
  switch (step.tool) {
    case 'list_dir': {
      const dir = readablePath(inputs.path, env)
      if (!statSync(dir).isDirectory()) throw new Error(`${inputs.path} is not a folder`)
      const match = inputs.glob ? globRe(inputs.glob) : null
      const rows = readdirSync(dir, { withFileTypes: true })
        .filter((d) => !match || match.test(d.name))
        .slice(0, MAX_LIST)
        .map((d) => {
          const full = join(dir, d.name)
          let size = ''
          try {
            if (d.isFile()) size = ` (${statSync(full).size} bytes)`
          } catch {
            /* unreadable entry: list it without a size */
          }
          return `${d.isDirectory() ? '[dir] ' : ''}${full}${size}`
        })
      return rows.length ? rows.join('\n') : '(empty)'
    }
    case 'read_file': {
      const file = readablePath(inputs.path, env)
      const st = statSync(file)
      if (!st.isFile()) throw new Error(`${inputs.path} is not a file`)
      if (st.size > MAX_READ) throw new Error(`${inputs.path} is ${st.size} bytes; the limit is ${MAX_READ}`)
      const buf = readFileSync(file)
      if (buf.subarray(0, 8000).includes(0)) throw new Error(`${inputs.path} is not a text file`)
      return buf.toString('utf8')
    }
    case 'write_file': {
      const file = writablePath(inputs.path)
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, inputs.content, 'utf8')
      return `wrote ${file} (${Buffer.byteLength(inputs.content)} bytes)`
    }
    case 'run_shell': {
      const cwd = inputs.cwd ? readablePath(inputs.cwd, env) : PROJECT
      return runShell(inputs.command, cwd, signal, onShellState)
    }
    case 'read_url': {
      const page = await readPage(inputs.url)
      return `${page.title ? `# ${page.title}\n` : ''}${page.url}\n\n${page.text}${page.truncated ? '\n\n[page clipped]' : ''}`
    }
    case 'browse_url': {
      const wantShot = /^(yes|true|1)$/i.test(String(inputs.screenshot ?? '').trim())
      let shot = null
      if (wantShot) {
        const dir = join(OUTPUTS_DIR, dayFolder())
        mkdirSync(dir, { recursive: true })
        const host = (() => {
          try {
            return new URL(inputs.url).hostname.replace(/[^\w.-]/g, '_')
          } catch {
            return 'page'
          }
        })()
        shot = join(dir, `browse-${host}-${Date.now().toString(36)}.png`)
      }
      const page = await browsePage(inputs.url, { screenshotPath: shot, env })
      return [
        page.title ? `# ${page.title}` : '',
        page.url,
        shot ? `(screenshot saved: ${shot})` : '',
        '',
        page.text || '(the page shows no text)',
        page.truncated ? '\n[page clipped]' : '',
      ]
        .filter((x, i) => x || i === 3)
        .join('\n')
    }
    default:
      throw new Error(`no such tool ${step.tool}`)
  }
}
