import { test } from 'node:test'
import assert from 'node:assert/strict'
import { groqRelay, keyOrder, modelOrder, resetKeys } from '../bridge/groq.mjs'

function fakeRes() {
  const r = { status: 0, out: '', headersSent: false }
  r.writeHead = (s) => ((r.status = s), (r.headersSent = true))
  r.write = (c) => (r.out += Buffer.from(c).toString())
  r.end = (c) => c && (r.out += String(c))
  return r
}
const req = { url: '/groq/v1/chat/completions', method: 'POST', headers: { 'content-type': 'application/json' } }
const env = { GROQ_API_KEY: 'one', GROQ_API_KEY_2: 'two' }

const big = Buffer.from(JSON.stringify({ model: 'openai/gpt-oss-120b', messages: [] }))

test('a rate-limited first key moves to the second, which is then preferred for a minute', async () => {
  resetKeys()
  const used = []
  const fetcher = async (_url, opts) => {
    used.push(`${JSON.parse(opts.body).model}|${opts.headers.authorization}`)
    return opts.headers.authorization === 'Bearer one' ? new Response('limit', { status: 429 }) : new Response('{"ok":1}', { status: 200 })
  }
  const res = fakeRes()
  await groqRelay(req, res, big, { env, fetcher })
  assert.equal(res.status, 200)
  assert.deepEqual(used, ['openai/gpt-oss-120b|Bearer one', 'openai/gpt-oss-120b|Bearer two'])
  const m = 'openai/gpt-oss-120b'
  assert.deepEqual(keyOrder(env, Date.now(), m).map(([n]) => n), ['GROQ_API_KEY_2', 'GROQ_API_KEY'])
  assert.deepEqual(keyOrder(env, Date.now() + 61_000, m).map(([n]) => n), ['GROQ_API_KEY', 'GROQ_API_KEY_2'])
})

test('120b used up on both keys: steps down to 20b before giving up', async () => {
  resetKeys()
  const used = []
  const fetcher = async (_url, opts) => {
    const model = JSON.parse(opts.body).model
    used.push(`${model}|${opts.headers.authorization}`)
    return model === 'openai/gpt-oss-120b' ? new Response('limit', { status: 429 }) : new Response('{"ok":1}', { status: 200 })
  }
  const res = fakeRes()
  await groqRelay(req, res, big, { env, fetcher })
  assert.equal(res.status, 200)
  assert.deepEqual(used, ['openai/gpt-oss-120b|Bearer one', 'openai/gpt-oss-120b|Bearer two', 'openai/gpt-oss-20b|Bearer one'])
})

test('everything limited: Hermes gets the 429 and falls back on its own', async () => {
  resetKeys()
  const res = fakeRes()
  let calls = 0
  await groqRelay(req, res, big, { env, fetcher: async () => (calls++, new Response('limit', { status: 429 })) })
  assert.equal(res.status, 429)
  assert.equal(calls, 4, '120b and 20b, on both keys')
})

test('after Groq, a free OpenRouter model; never a paid one', async () => {
  resetKeys()
  const used = []
  const fetcher = async (url, opts) => {
    used.push(`${url.startsWith('https://openrouter.ai') ? 'openrouter' : 'groq'}:${JSON.parse(opts.body).model}`)
    return url.startsWith('https://openrouter.ai') ? new Response('{"ok":1}', { status: 200 }) : new Response('limit', { status: 429 })
  }
  const res = fakeRes()
  await groqRelay(req, res, big, { env: { ...env, OPENROUTER_API_KEY: 'or' }, fetcher })
  assert.equal(res.status, 200)
  assert.equal(used.at(-1), 'openrouter:nvidia/nemotron-3.5-lightning:free')
  assert.equal(used.length, 5)
  const { openRouterFree } = await import('../bridge/groq.mjs')
  assert.equal(openRouterFree({ OPENROUTER_API_KEY: 'or', MONDAY_OPENROUTER_FREE_MODEL: 'anthropic/claude-opus-5' }), null)
})

test('the step-down can be switched off', async () => {
  assert.deepEqual(modelOrder('openai/gpt-oss-120b', {}), ['openai/gpt-oss-120b', 'openai/gpt-oss-20b'])
  assert.deepEqual(modelOrder('openai/gpt-oss-120b', { MONDAY_GROQ_STEP_DOWN: '' }), ['openai/gpt-oss-120b'])
})

test('no key: says so', async () => {
  resetKeys()
  const res = fakeRes()
  await groqRelay(req, res, Buffer.from('{}'), { env: {}, fetcher: async () => assert.fail('should not call Groq') })
  assert.equal(res.status, 503)
})
