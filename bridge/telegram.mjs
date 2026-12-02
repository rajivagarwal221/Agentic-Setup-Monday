import { getMeta, setMeta } from './state.mjs'

/**
 * Monday tells you things on Telegram: decisions it needs from you, places
 * where you are required (a plan or an action waiting for your approval), the
 * outcome of work you approved, and project points worth discussing.
 *
 * It only ever writes to YOUR chat (TELEGRAM_CHAT_ID, or the first id in
 * TELEGRAM_ALLOWED_USERS, the same one Hermes answers). Replies go to Hermes
 * on @monday221bot, which can read these notices with its recent_notices tool.
 * Approving still happens on Monday's screen; a Telegram message never runs
 * anything.
 *
 * Settings (.env.local; the token is a secret): TELEGRAM_BOT_TOKEN,
 * TELEGRAM_CHAT_ID (optional), MONDAY_TELEGRAM_MAX_PER_DAY (default 40).
 */

const KINDS = {
  approval: 'Needs your approval',
  decision: 'Decision needed',
  update: 'Update',
  discussion: 'To discuss',
}
const SAME_TEXT_MS = 10 * 60_000
const KEEP = 20
const MAX_TEXT = 1500

export function telegramConfig(env = process.env) {
  const token = String(env.TELEGRAM_BOT_TOKEN ?? '').trim()
  const chat = String(env.TELEGRAM_CHAT_ID || String(env.TELEGRAM_ALLOWED_USERS ?? '').split(',')[0] || '').trim()
  if (!/^\d+:[\w-]{20,}$/.test(token) || !/^-?\d+$/.test(chat)) return null
  return { token, chat, maxPerDay: Number(env.MONDAY_TELEGRAM_MAX_PER_DAY) || 40 }
}

const today = (now) => new Date(now).toLocaleDateString('en-CA')

function readLog(now) {
  let log = { day: today(now), count: 0, recent: [] }
  try {
    const saved = JSON.parse(getMeta('telegram_notices') ?? 'null')
    if (saved && Array.isArray(saved.recent)) log = { ...saved, ...(saved.day === log.day ? {} : { day: log.day, count: 0 }) }
  } catch {
    /* nothing sent yet */
  }
  return log
}

/** The last notices Monday sent you, newest first. */
export function recentNotices(now = Date.now()) {
  return readLog(now).recent
}

/**
 * Sends one notice to your Telegram. Resolves { sent: true } or
 * { sent: false, reason } (not set up, a repeat, or today's limit);
 * throws only when Telegram itself refuses.
 */
export async function notify({ kind = 'update', text }, { env = process.env, fetcher = fetch, now = Date.now() } = {}) {
  const cfg = telegramConfig(env)
  if (!cfg) return { sent: false, reason: 'Telegram is not set up: run scripts/set-telegram.ps1' }
  const body = String(text ?? '').replace(/[ \t]+/g, ' ').trim().slice(0, MAX_TEXT)
  if (body.length < 2) return { sent: false, reason: 'nothing to say' }
  const label = KINDS[kind] ?? KINDS.update
  const log = readLog(now)
  if (log.recent.some((n) => n.text === body && now - n.at < SAME_TEXT_MS)) return { sent: false, reason: 'already sent' }
  if (log.count >= cfg.maxPerDay) return { sent: false, reason: `today's limit of ${cfg.maxPerDay} messages is used up` }
  const res = await fetcher(`https://api.telegram.org/bot${cfg.token}/sendMessage`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ chat_id: cfg.chat, text: `Monday · ${label}\n\n${body}`, disable_web_page_preview: true }),
    signal: AbortSignal.timeout(15_000),
  })
  const reply = await res.json().catch(() => ({}))
  if (!res.ok || reply.ok === false) throw new Error(`Telegram refused the message: ${reply.description ?? res.status}`)
  log.count += 1
  log.recent = [{ at: now, kind, text: body }, ...log.recent].slice(0, KEEP)
  setMeta('telegram_notices', JSON.stringify(log))
  return { sent: true }
}

/**
 * What a plan's change of state means for you, or null when it needs no
 * message. Exported for tests.
 */
export function planNotice(plan, before) {
  if (!plan?.id || plan.status === before) return null
  const task = String(plan.task ?? plan.summary ?? 'a task').replace(/\s+/g, ' ').trim().slice(0, 200)
  const steps = Array.isArray(plan.steps) ? plan.steps.length : 0
  switch (plan.status) {
    case 'draft':
      return { kind: 'approval', text: `A plan is waiting for you: "${task}" (${steps} step${steps === 1 ? '' : 's'}). Open Monday to review and approve it; nothing runs until you do.` }
    case 'paused':
      return { kind: 'decision', text: `The plan "${task}" paused and needs you to decide what happens next${plan.error ? `: ${plan.error}` : '.'}` }
    case 'failed':
      return { kind: 'update', text: `The plan "${task}" failed${plan.error ? `: ${plan.error}` : '.'}` }
    case 'done':
      return { kind: 'update', text: `The plan "${task}" finished (${steps} step${steps === 1 ? '' : 's'}).` }
    default:
      return null
  }
}
