import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isIP } from 'node:net'
import { blockedAddress, vetTarget } from './net.mjs'

/**
 * A real browser for plans (phase 5, Playwright): for pages that only show
 * their content after JavaScript runs, where the plain reader (read_url) sees
 * an empty shell.
 *
 * It drives the Chrome or Edge already installed (playwright-core, no browser
 * download), headless, in a fresh throwaway profile: none of your logins,
 * cookies or history. It only reads: it opens one page, waits for it to
 * settle, and returns its title, URL and visible text, plus a screenshot when
 * asked. Requests to this machine or the local network are blocked, page by
 * page and request by request, so a page cannot use it to reach the bridge.
 */

const LOCAL = process.env.LOCALAPPDATA ?? ''
const CANDIDATES = [
  join(LOCAL, 'Google', 'Chrome', 'Application', 'chrome.exe'),
  join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe'),
  join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'Google', 'Chrome', 'Application', 'chrome.exe'),
  join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
  join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
]

/** The browser to drive: MONDAY_BROWSER_PATH, then Chrome, then Edge. */
export function browserPath(env = process.env) {
  if (env.MONDAY_BROWSER_PATH && existsSync(env.MONDAY_BROWSER_PATH)) return env.MONDAY_BROWSER_PATH
  return CANDIDATES.find((p) => existsSync(p)) ?? null
}

const MAX_TEXT = 20_000
const TIMEOUT_MS = Number(process.env.MONDAY_BROWSE_TIMEOUT_MS) || 30_000

/** True for hosts a page must never reach through this browser. Exported for tests. */
export function hostBlocked(hostname) {
  const h = String(hostname ?? '').replace(/^\[|\]$/g, '').toLowerCase()
  if (!h || h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return true
  if (isIP(h)) return blockedAddress(h)
  return false
}

/**
 * Opens one page and returns { url, title, text, truncated, screenshot? }.
 * `screenshotPath` (optional) is where to save a full-page PNG.
 */
export async function browsePage(url, { screenshotPath = null, env = process.env } = {}) {
  vetTarget(url) // same rules as read_url: http(s) only, no local or private hosts
  const exe = browserPath(env)
  if (!exe) throw new Error('no Chrome or Edge found; set MONDAY_BROWSER_PATH')
  const { chromium } = await import('playwright-core')
  const profile = mkdtempSync(join(tmpdir(), 'monday-browse-'))
  let context
  try {
    context = await chromium.launchPersistentContext(profile, {
      executablePath: exe,
      headless: true,
      viewport: { width: 1280, height: 900 },
      acceptDownloads: false,
      javaScriptEnabled: true,
      args: ['--no-first-run', '--no-default-browser-check', '--disable-extensions'],
    })
    await context.route('**/*', (route) => {
      let host = ''
      try {
        host = new URL(route.request().url()).hostname
      } catch {
        return route.abort()
      }
      const scheme = route.request().url().split(':')[0]
      if (!['http', 'https', 'data', 'blob'].includes(scheme) || ((scheme === 'http' || scheme === 'https') && hostBlocked(host))) {
        return route.abort('blockedbyclient')
      }
      return route.continue()
    })
    const page = await context.newPage()
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: TIMEOUT_MS })
    // Let script-rendered content arrive, without waiting forever on pages that never go quiet.
    await page.waitForLoadState('networkidle', { timeout: 8_000 }).catch(() => {})
    const title = await page.title()
    const text = await page.evaluate(() => {
      const root = document.querySelector('main, article, [role="main"]') ?? document.body
      return (root?.innerText ?? '').replace(/\n{3,}/g, '\n\n').trim()
    })
    if (screenshotPath) await page.screenshot({ path: screenshotPath, fullPage: true })
    const truncated = text.length > MAX_TEXT
    return { url: page.url(), title, text: truncated ? text.slice(0, MAX_TEXT) : text, truncated, screenshot: screenshotPath }
  } finally {
    await context?.close().catch(() => {})
    rmSync(profile, { recursive: true, force: true })
  }
}
