import { test } from 'node:test'
import assert from 'node:assert/strict'
import { openState } from '../bridge/state.mjs'
import { callMe, phoneConfig, twiml } from '../bridge/phone.mjs'

const env = {
  TWILIO_ACCOUNT_SID: 'AC123',
  TWILIO_AUTH_TOKEN: 'secret',
  TWILIO_PHONE_NUMBER: '+1 555 010 0000',
  MONDAY_MY_PHONE: '+919876543210',
}

function twilio(status = 201, body = { sid: 'CA1', status: 'queued' }) {
  const calls = []
  const fetcher = async (url, opts) => {
    calls.push({ url, opts, form: new URLSearchParams(opts.body) })
    return new Response(JSON.stringify(body), { status })
  }
  return { calls, fetcher }
}

test('calls only your own number, from the Twilio number, saying the message', async () => {
  await openState(':memory:')
  const t = twilio()
  const r = await callMe({ message: 'Your pitch is in 30 minutes.' }, { env, fetcher: t.fetcher, now: Date.parse('2026-12-02T10:00:00') })
  assert.equal(r.sid, 'CA1')
  assert.equal(t.calls.length, 1)
  assert.match(t.calls[0].url, /\/Accounts\/AC123\/Calls\.json$/)
  assert.equal(t.calls[0].form.get('To'), '+919876543210')
  assert.equal(t.calls[0].form.get('From'), '+15550100000')
  assert.match(t.calls[0].form.get('Twiml'), /Your pitch is in 30 minutes\./)
  assert.equal(t.calls[0].opts.headers.authorization, `Basic ${Buffer.from('AC123:secret').toString('base64')}`)
})

test('there is no way to pass another number', async () => {
  await openState(':memory:')
  const t = twilio()
  await callMe({ message: 'hi', to: '+12025550123' }, { env, fetcher: t.fetcher, now: Date.parse('2026-12-02T10:00:00') })
  assert.equal(t.calls[0].form.get('To'), '+919876543210')
})

test('one call every 10 minutes, five a day, kept across restarts', async () => {
  await openState(':memory:')
  const t = twilio()
  const at = (h, m) => Date.parse(`2026-12-02T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00`)
  await callMe({ message: 'one' }, { env, fetcher: t.fetcher, now: at(9, 0) })
  await assert.rejects(callMe({ message: 'too soon' }, { env, fetcher: t.fetcher, now: at(9, 5) }), /next is allowed in 5 minutes/)
  for (const h of [10, 11, 12, 13]) await callMe({ message: 'again' }, { env, fetcher: t.fetcher, now: at(h, 0) })
  await assert.rejects(callMe({ message: 'sixth' }, { env, fetcher: t.fetcher, now: at(15, 0) }), /daily limit of 5/)
  assert.equal(t.calls.length, 5)
  // A new day starts a new count.
  await callMe({ message: 'tomorrow' }, { env, fetcher: t.fetcher, now: Date.parse('2026-12-03T09:00:00') })
  assert.equal(t.calls.length, 6)
})

test("a refusal from Twilio is reported and does not use up a call", async () => {
  await openState(':memory:')
  const bad = twilio(400, { message: 'The number +919876543210 is unverified. Trial accounts may only make calls to verified numbers.' })
  await assert.rejects(callMe({ message: 'hi' }, { env, fetcher: bad.fetcher, now: Date.parse('2026-12-02T10:00:00') }), /unverified/)
  const ok = twilio()
  await callMe({ message: 'hi' }, { env, fetcher: ok.fetcher, now: Date.parse('2026-12-02T10:01:00') })
  assert.equal(ok.calls.length, 1)
})

test('not set up, or a bad number, means no call at all', async () => {
  assert.equal(phoneConfig({}), null)
  assert.equal(phoneConfig({ ...env, MONDAY_MY_PHONE: '9876543210' }), null, 'numbers must include the country code')
  await assert.rejects(callMe({ message: 'hi' }, { env: {}, fetcher: async () => assert.fail('must not call') }), /not set up/)
})

test("on Twilio's free trial, the message goes by address instead, and the call still counts once", async () => {
  await openState(':memory:')
  const sent = []
  const fetcher = async (_url, opts) => {
    const form = new URLSearchParams(opts.body)
    sent.push(form.has('Twiml') ? 'twiml' : 'url')
    return form.has('Twiml')
      ? new Response(JSON.stringify({ message: 'Invalid or disallowed parameters provided - trial accounts have limited parameter access' }), { status: 400 })
      : new Response(JSON.stringify({ sid: 'CA2', status: 'queued' }), { status: 201 })
  }
  const r = await callMe({ message: 'Pitch in 30 minutes' }, { env, fetcher, now: Date.parse('2026-12-02T10:00:00') })
  assert.deepEqual(sent, ['twiml', 'url'])
  assert.equal(r.left, 4)
  const { twimletUrl } = await import('../bridge/phone.mjs')
  assert.match(twimletUrl('Pitch & go'), /^https:\/\/twimlets\.com\/message\?Message%5B0%5D=Pitch\+%26\+go&Message%5B1%5D=/)
})

test('the spoken message is escaped and said twice', () => {
  const x = twiml('Tea & <toast>', 'Polly.Brian')
  assert.equal((x.match(/Tea &amp; &lt;toast&gt;/g) ?? []).length, 2)
  assert.match(x, /voice="Polly\.Brian"/)
})
