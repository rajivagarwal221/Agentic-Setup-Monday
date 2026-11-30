import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ruleRoute, route, runCheap, forgetLanes } from '../bridge/router.mjs'

const both = new Set(['claude-cli', 'local', 'free'])
const claudeOnly = new Set(['claude-cli'])

test('rules keep tool, web and code work on Claude', () => {
  for (const t of ['what is the weather in Mumbai', 'open my Downloads folder', 'fix this bug in my function', 'latest AI news'])
    assert.equal(ruleRoute(t, both).lane, 'claude-cli', t)
})

test('rules send plain language work to the cheapest lane', () => {
  assert.equal(ruleRoute('translate good morning into Hindi', both).lane, 'local')
  assert.equal(ruleRoute('rephrase: we will be late', new Set(['claude-cli', 'free'])).lane, 'free')
  assert.equal(ruleRoute('thanks', both).lane, 'local')
})

test('with no cheap lane everything goes to Claude, and says why', () => {
  const r = ruleRoute('summarise this paragraph for me', claudeOnly)
  assert.equal(r.lane, 'claude-cli')
  assert.match(r.reason, /none is set up/)
})

test('attached context and code blocks stay on Claude', () => {
  assert.equal(ruleRoute('Context (notes):\nsummarise', both).lane, 'claude-cli')
  assert.equal(ruleRoute('translate ```x```', both).lane, 'claude-cli')
})

// A fake Ollama: one pulled model, a router that answers with `routed`, and a
// chat endpoint for the cheap lane.
function fakeOllama({ models = ['qwen2.5:3b'], routed = { lane: 'local', reason: 'simple' }, reply = 'Bonjour, sir.' } = {}) {
  const calls = []
  const fetcher = async (url, opts = {}) => {
    calls.push(url)
    const json = (b) => new Response(JSON.stringify(b), { status: 200, headers: { 'content-type': 'application/json' } })
    if (url.endsWith('/api/tags')) return json({ models: models.map((name) => ({ name })) })
    if (url.endsWith('/api/chat')) return json({ message: { content: JSON.stringify(routed) } })
    if (url.endsWith('/chat/completions')) {
      if (opts.signal?.aborted) throw new Error('aborted')
      return json({ choices: [{ message: { content: reply } }] })
    }
    return new Response('nope', { status: 404 })
  }
  return { fetcher, calls }
}

test('the local router decides when there is a real choice', async () => {
  forgetLanes()
  const { fetcher } = fakeOllama()
  const d = await route('translate hello into French', { fetcher, env: { PATH: '' } })
  assert.equal(d.lane, 'local')
  assert.equal(d.by, 'ollama')
  assert.equal(d.model, 'qwen2.5:3b')
})

test('a router answer naming an unavailable lane falls back to the rules', async () => {
  forgetLanes()
  const { fetcher } = fakeOllama({ routed: { lane: 'codex-cli', reason: 'x' } })
  const d = await route('translate hello into French', { fetcher, env: { PATH: '' } })
  assert.equal(d.by, 'rules')
  assert.equal(d.lane, 'local')
})

test('the router is not asked about work the rules already give Claude', async () => {
  forgetLanes()
  const { fetcher, calls } = fakeOllama()
  const d = await route('search the web for flights', { fetcher, env: { PATH: '' } })
  assert.equal(d.lane, 'claude-cli')
  assert.ok(!calls.some((u) => u.endsWith('/api/chat')))
})

test('an override wins when available and falls back to Claude when not', async () => {
  forgetLanes()
  const { fetcher } = fakeOllama()
  assert.equal((await route('anything', { override: 'local', fetcher, env: { PATH: '' } })).lane, 'local')
  forgetLanes()
  const none = fakeOllama({ models: [] })
  const d = await route('anything', { override: 'local', fetcher: none.fetcher, env: { PATH: '' } })
  assert.equal(d.lane, 'claude-cli')
  assert.match(d.reason, /unavailable/)
})

test('a cheap turn passes recent exchanges and returns the text', async () => {
  let body
  const fetcher = async (url, opts) => {
    body = JSON.parse(opts.body)
    return new Response(JSON.stringify({ choices: [{ message: { content: 'Oui.' } }] }), { status: 200 })
  }
  const r = await runCheap({ lane: 'local', model: 'qwen2.5:3b' }, 'and in French?', [{ q: 'say yes', a: 'Yes, sir.' }], { fetcher, env: {} })
  assert.equal(r.text, 'Oui.')
  assert.match(body.messages.at(-1).content, /User: say yes\nMonday: Yes, sir\./)
})

test('a lane that asks for payment is paused, then comes back', async () => {
  const { benchOnRefusal } = await import('../bridge/router.mjs')
  forgetLanes()
  const { fetcher } = fakeOllama({ models: ['glm-5.3-flash:cloud'] })
  const before = await route('translate hello into French', { fetcher, env: { PATH: '' } })
  assert.equal(before.lane, 'local')
  assert.equal(benchOnRefusal('local', new Error('ollama/glm: 402 Payment Required')), true)
  const after = await route('translate hello into French', { fetcher, env: { PATH: '' } })
  assert.notEqual(after.lane, 'local')
  assert.equal(benchOnRefusal('local', new Error('connection refused')), false)
  forgetLanes()
  assert.equal((await route('translate hello into French', { fetcher, env: { PATH: '' } })).lane, 'local')
})
