import { getMeta, setMeta } from './state.mjs'

/**
 * Monday rings your phone (Twilio). One thing only: a call to YOUR number,
 * MONDAY_MY_PHONE, with a short spoken message. There is no way to give it
 * another number, so Hermes or a plan can never call anyone else.
 *
 * Twilio is paid after its trial credit, so calls are capped: at most
 * MONDAY_CALL_MAX_PER_DAY (default 5) a day and one every
 * MONDAY_CALL_GAP_MINUTES (default 10). The counts live in Monday's database,
 * so a restart does not reset them.
 *
 * Settings (.env.local; the token is a secret): TWILIO_ACCOUNT_SID,
 * TWILIO_AUTH_TOKEN, TWILIO_PHONE_NUMBER (the Twilio number that calls),
 * MONDAY_MY_PHONE (yours, e.g. +919876543210), MONDAY_CALL_VOICE (default
 * Polly.Brian, British, like Monday). scripts/set-twilio.ps1 sets them.
 */

const API = 'https://api.twilio.com/2010-04-01'
const E164 = /^\+[1-9]\d{7,14}$/
const MAX_MESSAGE = 400

export function phoneConfig(env = process.env) {
  const sid = env.TWILIO_ACCOUNT_SID
  const token = env.TWILIO_AUTH_TOKEN
  const from = String(env.TWILIO_PHONE_NUMBER ?? '').replace(/[\s-]/g, '')
  const to = String(env.MONDAY_MY_PHONE ?? '').replace(/[\s-]/g, '')
  if (!sid || !token || !E164.test(from) || !E164.test(to)) return null
  return {
    sid,
    token,
    from,
    to,
    voice: env.MONDAY_CALL_VOICE || 'Polly.Brian',
    maxPerDay: Number(env.MONDAY_CALL_MAX_PER_DAY) || 5,
    gapMs: (Number(env.MONDAY_CALL_GAP_MINUTES) || 10) * 60_000,
  }
}

const xml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

/** What Twilio says when you pick up: the message, a pause, then once more. Exported for tests. */
export function twiml(message, voice) {
  const say = `<Say voice="${xml(voice)}">${xml(message)}</Say>`
  return `<Response><Pause length="1"/>${say}<Pause length="2"/>${say}</Response>`
}

const today = (now) => new Date(now).toLocaleDateString('en-CA')

/**
 * Twilio's free-units trial refuses a call that carries its own words
 * ("Twiml=": "trial accounts have limited parameter access"). It does accept
 * a call whose words come from an address, so Monday then uses Twilio's own
 * public message twimlet, which reads out the text in its address.
 * Measured 2026-12-02. Exported for tests.
 */
export const TRIAL_REFUSAL = /limited parameter access|trial accounts/i
export function twimletUrl(message) {
  const q = new URLSearchParams()
  q.set('Message[0]', message)
  q.set('Message[1]', message)
  return `https://twimlets.com/message?${q.toString()}`
}

/** Calls left today and when the next one is allowed. Exported for tests. */
export function callBudget(cfg, now = Date.now()) {
  let log = { day: today(now), count: 0, last: 0 }
  try {
    const saved = JSON.parse(getMeta('phone_calls') ?? 'null')
    if (saved?.day === log.day) log = saved
    else if (saved?.last) log.last = saved.last
  } catch {
    /* first call ever */
  }
  return { log, left: Math.max(0, cfg.maxPerDay - log.count), nextAt: log.last + cfg.gapMs }
}

/**
 * Rings your phone and speaks `message`. Resolves { sid, status, left } or
 * throws with a sentence that says why not (not set up, limit reached, too
 * soon, or Twilio's own refusal).
 */
export async function callMe({ message }, { env = process.env, fetcher = fetch, now = Date.now() } = {}) {
  const cfg = phoneConfig(env)
  if (!cfg) throw new Error('phone calls are not set up: run scripts/set-twilio.ps1')
  const text = String(message ?? '').replace(/\s+/g, ' ').trim()
  if (text.length < 2) throw new Error('say what the call is for')
  if (text.length > MAX_MESSAGE) throw new Error(`keep the message under ${MAX_MESSAGE} characters; it is read aloud`)
  const budget = callBudget(cfg, now)
  if (budget.left <= 0) throw new Error(`the daily limit of ${cfg.maxPerDay} calls is used up; send a message instead`)
  if (now < budget.nextAt) {
    const mins = Math.ceil((budget.nextAt - now) / 60_000)
    throw new Error(`the last call was too recent; the next is allowed in ${mins} minute${mins === 1 ? '' : 's'}`)
  }
  const place = async (form) => {
    const r = await fetcher(`${API}/Accounts/${encodeURIComponent(cfg.sid)}/Calls.json`, {
      method: 'POST',
      headers: {
        authorization: `Basic ${Buffer.from(`${cfg.sid}:${cfg.token}`).toString('base64')}`,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ To: cfg.to, From: cfg.from, ...form }).toString(),
      signal: AbortSignal.timeout(20_000),
    })
    return { res: r, body: await r.json().catch(() => ({})) }
  }
  let { res, body } = await place({ Twiml: twiml(text, cfg.voice) })
  if (!res.ok && TRIAL_REFUSAL.test(String(body.message ?? ''))) ({ res, body } = await place({ Url: twimletUrl(text) }))
  if (!res.ok) throw new Error(`Twilio refused the call: ${body.message ?? res.status}`)
  const log = { day: today(now), count: budget.log.count + 1, last: now }
  setMeta('phone_calls', JSON.stringify(log))
  return { sid: body.sid ?? null, status: body.status ?? 'queued', left: cfg.maxPerDay - log.count }
}
