import { test } from 'node:test'
import assert from 'node:assert/strict'
import { complete } from '../bridge/models.mjs'

const ok = (text) => new Response(JSON.stringify({ choices: [{ message: { content: text } }] }), { status: 200 })

test('a rate-limited first key falls back to the second key once', async () => {
  const used = []
  const fetcher = async (_url, opts) => {
    used.push(opts.headers.authorization)
    return used.length === 1 ? new Response('slow down', { status: 429 }) : ok('from key two')
  }
  const env = { GROQ_API_KEY: 'one', GROQ_API_KEY_2: 'two' }
  const r = await complete({ provider: 'groq', model: 'openai/gpt-oss-120b', prompt: 'hi' }, env, fetcher)
  assert.equal(r.text, 'from key two')
  assert.deepEqual(used, ['Bearer one', 'Bearer two'])
})

test('OpenRouter refuses anything but a free model', async () => {
  await assert.rejects(
    complete({ provider: 'openrouter', model: 'anthropic/claude-opus-5', prompt: 'hi' }, { OPENROUTER_API_KEY: 'k' }, async () => assert.fail('must not call')),
    /only free OpenRouter models/,
  )
})

test('without a second key a refusal is reported as before', async () => {
  const fetcher = async () => new Response('nope', { status: 429 })
  await assert.rejects(
    complete({ provider: 'groq', model: 'openai/gpt-oss-120b', prompt: 'hi' }, { GROQ_API_KEY: 'one' }, fetcher),
    /429/,
  )
})
