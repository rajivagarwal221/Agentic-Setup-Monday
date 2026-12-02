import { test } from 'node:test'
import assert from 'node:assert/strict'
import { openState } from '../bridge/state.mjs'
import { notify, planNotice, recentNotices, telegramConfig } from '../bridge/telegram.mjs'

const env = { TELEGRAM_BOT_TOKEN: '123456:ABCdefGHIjklMNOpqrSTUvwxYZ01', TELEGRAM_ALLOWED_USERS: '8049547689,111' }

function telegram(ok = true) {
  const sent = []
  const fetcher = async (url, opts) => {
    sent.push({ url, body: JSON.parse(opts.body) })
    return new Response(JSON.stringify(ok ? { ok: true } : { ok: false, description: 'Forbidden: bot was blocked by the user' }), { status: ok ? 200 : 403 })
  }
  return { sent, fetcher }
}

test('writes only to your chat, labelled with what it is', async () => {
  await openState(':memory:')
  const t = telegram()
  const r = await notify({ kind: 'decision', text: 'Ship the pitch deck tonight or tomorrow?' }, { env, fetcher: t.fetcher, now: 1 })
  assert.equal(r.sent, true)
  assert.equal(t.sent[0].body.chat_id, '8049547689')
  assert.match(t.sent[0].url, /bot123456:ABC.*\/sendMessage$/)
  assert.match(t.sent[0].body.text, /^Monday · Decision needed\n\nShip the pitch deck/)
  assert.equal(recentNotices(1)[0].kind, 'decision')
})

test('a repeat within 10 minutes is dropped, and there is a daily limit', async () => {
  await openState(':memory:')
  const t = telegram()
  const small = { ...env, MONDAY_TELEGRAM_MAX_PER_DAY: '2' }
  await notify({ text: 'same' }, { env: small, fetcher: t.fetcher, now: 1000 })
  assert.equal((await notify({ text: 'same' }, { env: small, fetcher: t.fetcher, now: 2000 })).reason, 'already sent')
  await notify({ text: 'other' }, { env: small, fetcher: t.fetcher, now: 3000 })
  assert.match((await notify({ text: 'third' }, { env: small, fetcher: t.fetcher, now: 4000 })).reason, /limit of 2/)
  assert.equal(t.sent.length, 2)
})

test('not set up means no message and no error; a refusal is reported', async () => {
  await openState(':memory:')
  assert.equal(telegramConfig({}), null)
  assert.equal((await notify({ text: 'hi' }, { env: {}, fetcher: async () => assert.fail('must not send') })).sent, false)
  await assert.rejects(notify({ text: 'hi' }, { env, fetcher: telegram(false).fetcher, now: 1 }), /blocked by the user/)
})

test('plans: waiting for approval, paused, failed and done each say so once', () => {
  const plan = { id: 'p1', task: 'Deploy the site', steps: [{}, {}], status: 'draft' }
  assert.equal(planNotice(plan, 'drafting').kind, 'approval')
  assert.match(planNotice(plan, 'drafting').text, /waiting for you: "Deploy the site" \(2 steps\)/)
  assert.equal(planNotice(plan, 'draft'), null, 'no repeat for the same state')
  assert.equal(planNotice({ ...plan, status: 'paused', error: 'step 2 failed' }, 'running').kind, 'decision')
  assert.equal(planNotice({ ...plan, status: 'done' }, 'running').kind, 'update')
  assert.equal(planNotice({ ...plan, status: 'running' }, 'draft'), null)
})
