import { test } from 'node:test'
import assert from 'node:assert/strict'
import { complete, configured, extraProviders } from '../bridge/models.mjs'
import { decideTool } from '../bridge/policy.mjs'

const reply = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

test('a provider is configured only when its key is set', () => {
  assert.deepEqual(configured({}), ['ollama'])
  assert.deepEqual(configured({ GROQ_API_KEY: '' }), ['ollama'])
  assert.ok(configured({ GROQ_API_KEY: 'k' }).includes('groq'))
})

test('extra providers parse name|url|KEY and drop bad entries', () => {
  const got = extraProviders('mine|https://x.test/v1/|MINE_KEY, bad|ftp://x|K, nourl')
  assert.deepEqual(got, { mine: { url: 'https://x.test/v1', key: 'MINE_KEY', note: 'custom endpoint' } })
  assert.ok(configured({ MONDAY_EXTRA_PROVIDERS: 'mine|https://x.test/v1|MINE_KEY', MINE_KEY: 'k' }).includes('mine'))
})

test('complete sends the key as a bearer token and returns the text', async () => {
  let seen
  const fetcher = async (url, init) => {
    seen = { url, init }
    return reply({ choices: [{ message: { content: ' hello ' } }] })
  }
  const out = await complete(
    { provider: 'groq', model: 'some-model', prompt: 'hi', system: 'be brief' },
    { GROQ_API_KEY: 'secret' },
    fetcher,
  )
  assert.equal(out.text, 'hello')
  assert.equal(seen.url, 'https://api.groq.com/openai/v1/chat/completions')
  assert.equal(seen.init.headers.authorization, 'Bearer secret')
  const body = JSON.parse(seen.init.body)
  assert.equal(body.model, 'some-model')
  assert.deepEqual(body.messages.map((m) => m.role), ['system', 'user'])
})

test('complete refuses a missing key, a missing model and an unknown provider', async () => {
  const never = async () => assert.fail('must not reach the network')
  await assert.rejects(complete({ provider: 'groq', model: 'm', prompt: 'x' }, {}, never), /GROQ_API_KEY/)
  await assert.rejects(complete({ provider: 'groq', prompt: 'x' }, { GROQ_API_KEY: 'k' }, never), /list_models/)
  await assert.rejects(complete({ provider: 'nope', model: 'm', prompt: 'x' }, {}, never), /unknown provider/)
})

test('a provider error is reported without the key', async () => {
  const fetcher = async () => reply({ error: 'model not found' }, 404)
  await assert.rejects(
    complete({ provider: 'groq', model: 'gone', prompt: 'x' }, { GROQ_API_KEY: 'secret' }, fetcher),
    (err) => /404/.test(err.message) && !err.message.includes('secret'),
  )
})

test('the model and laptop servers are permitted in read-only mode', () => {
  assert.equal(decideTool('mcp__monday_models__ask_model'), true)
  assert.equal(decideTool('mcp__monday_models__ask_council'), true)
  assert.equal(decideTool('mcp__monday_laptop__list_apps'), true)
})
