import { test } from 'node:test'
import assert from 'node:assert/strict'
import { sseReader, hermesConfig, hermesIsBrain } from '../bridge/hermes.mjs'
import { ruleRoute, namedLane } from '../bridge/router.mjs'

const ALL = new Set(['claude-cli', 'local', 'codex-cli', 'antigravity', 'hermes'])
const HERMES = { HERMES_API_KEY: 'k' }

test('a model you name gets the turn', () => {
  assert.deepEqual(namedLane('Ask Codex to write a script that renames my photos'), { lane: 'codex-cli', said: 'Codex' })
  assert.equal(namedLane('use gemini to summarise this').lane, 'antigravity')
  assert.equal(namedLane('please use antigravity for this one').lane, 'antigravity')
  assert.equal(namedLane('let Claude check this argument').lane, 'claude-cli')
  assert.equal(namedLane('do it with the local model').lane, 'local')
  assert.equal(namedLane('use the open-source model').lane, 'local')
  assert.equal(namedLane('ask hermes what it remembers').lane, 'hermes')
  // Merely mentioning a model is not asking for it.
  assert.equal(namedLane('Is Gemini better than Claude at maths?'), null)
  assert.equal(namedLane('I read about Codex yesterday'), null)
})

test('with Hermes as the brain, ordinary turns go to Hermes', () => {
  const r = ruleRoute("what's a good way to start my pitch?", ALL, HERMES)
  assert.equal(r.lane, 'hermes')
  assert.equal(r.yours, true, 'no router model is asked on top')
  assert.equal(ruleRoute('summarise this paragraph for me', ALL, HERMES).lane, 'hermes')
})

test('code goes to Codex and anything current to Claude, without asking Hermes', () => {
  assert.equal(ruleRoute('Write me a PowerShell one-liner that counts the files in a folder', ALL, HERMES).lane, 'codex-cli')
  assert.equal(ruleRoute('why does this python script crash', ALL, HERMES).lane, 'codex-cli')
  assert.equal(ruleRoute("what's the weather in Pune right now", ALL, HERMES).lane, 'claude-cli')
  assert.equal(ruleRoute('any news about the ONJI competitors', ALL, HERMES).lane, 'claude-cli')
  assert.equal(ruleRoute('I feel stuck on my pitch, can we talk it through', ALL, HERMES).lane, 'hermes')
  // Without Codex installed, code stays with Hermes.
  assert.equal(ruleRoute('write a python script', new Set(['claude-cli', 'hermes']), HERMES).lane, 'hermes')
})

test('realistic requests land on the right lane', () => {
  const cases = [
    ['hey monday', 'hermes'], ['how was your day', 'hermes'], ['I feel stuck on my pitch', 'hermes'],
    ['explain recursion simply', 'hermes'], ['translate good morning into hindi', 'hermes'], ['tell me a joke', 'hermes'],
    ['draft an email to my client about the delay', 'claude-cli'], ['write a caption for my instagram post', 'hermes'],
    ['what did we talk about last time', 'hermes'], ['remember that I like dark mode', 'hermes'], ['what time is it', 'hermes'],
    ['make a plan to launch the app', 'hermes'], ['that was a terror of a day', 'hermes'], ['I made an error in my slides', 'hermes'],
    ['remind me to call Riya at 5', 'claude-cli'], ['what is on my calendar tomorrow', 'claude-cli'], ['read my latest email', 'claude-cli'],
    ['check my inbox', 'claude-cli'], ['open youtube', 'claude-cli'], ['open the downloads folder', 'claude-cli'],
    ['play some lofi music', 'claude-cli'], ['set the volume to 30', 'claude-cli'], ['take a screenshot', 'claude-cli'],
    ['what am I holding', 'claude-cli'], ['look at this', 'claude-cli'],
    ['who won the match yesterday', 'claude-cli'], ['what is the weather', 'claude-cli'], ['latest news on AI', 'claude-cli'],
    ['can you search for flights to goa', 'claude-cli'], ['what is the price of bitcoin', 'claude-cli'],
    ['what does this error mean: TypeError undefined', 'codex-cli'], ['fix the bug in my login page', 'codex-cli'],
    ['write a python script to rename files', 'codex-cli'], ['debug why npm install fails', 'codex-cli'],
    ['how do I center a div', 'codex-cli'], ['give me a sql query for top customers', 'codex-cli'],
    ['ask codex to review my code', 'codex-cli'], ['use gemini to summarise this pdf', 'antigravity'],
  ]
  const wrong = cases.filter(([t, want]) => ruleRoute(t, ALL, HERMES).lane !== want).map(([t, want]) => `${t} -> ${ruleRoute(t, ALL, HERMES).lane} (want ${want})`)
  assert.deepEqual(wrong, [])
})

test("Monday's own hands stay with Claude; named models and your rules still win", () => {
  assert.equal(ruleRoute('show me the camera', ALL, HERMES).lane, 'claude-cli')
  assert.equal(ruleRoute('take a screenshot of my screen', ALL, HERMES).lane, 'claude-cli')
  assert.equal(ruleRoute('open my inbox in chrome', ALL, HERMES).lane, 'claude-cli')
  assert.equal(ruleRoute('ask codex to fix this regex', ALL, HERMES).lane, 'codex-cli')
  const rules = { ...HERMES, MONDAY_ROUTES: JSON.stringify([{ match: 'translate', lane: 'local' }]) }
  assert.equal(ruleRoute('translate this into Hindi', ALL, rules).lane, 'local')
})

test('Hermes as the brain can be switched off, and needs its key', () => {
  assert.equal(hermesConfig({}), null)
  assert.equal(hermesIsBrain({}), false)
  assert.equal(hermesIsBrain({ ...HERMES, MONDAY_BRAIN: 'claude' }), false)
  assert.equal(ruleRoute("what's a good way to start my pitch?", ALL, { ...HERMES, MONDAY_BRAIN: 'claude' }).lane, 'claude-cli')
  // A named lane that is not available falls through to the usual rules.
  assert.equal(ruleRoute('ask codex to fix this', new Set(['claude-cli']), {}).lane, 'claude-cli')
})

test('every turn of one conversation goes to the same Hermes session', async () => {
  const { hermesChat } = await import('../bridge/hermes.mjs')
  const seen = []
  const fetcher = async (url, opts) => {
    if (url.endsWith('/v1/models')) return new Response('{}', { status: 200 })
    seen.push(opts.headers['x-hermes-session-id'])
    const body = 'data: {"choices":[{"delta":{"content":"Hi."}}]}\n\ndata: [DONE]\n\n'
    return new Response(body, { status: 200 })
  }
  const env = { HERMES_API_KEY: 'k', HERMES_API_URL: 'http://127.0.0.1:9' }
  const a = await hermesChat({ messages: [{ role: 'user', content: 'hi' }], session: 'monday-s1' }, env, fetcher)
  await hermesChat({ messages: [{ role: 'user', content: 'again' }], session: 'monday-s1' }, env, fetcher)
  assert.equal(a.text, 'Hi.')
  assert.deepEqual(seen, ['monday-s1', 'monday-s1'])
})

test("the local model is held for Hermes only when it is Hermes's main model", async () => {
  const { hermesOnLocalModel } = await import('../bridge/hermes.mjs')
  const { mkdtempSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = mkdtempSync(join(tmpdir(), 'hermes-cfg-'))
  const local = join(dir, 'local.yaml')
  const groq = join(dir, 'groq.yaml')
  writeFileSync(local, 'model:\n  base_url: "http://127.0.0.1:8787/v1"\n')
  writeFileSync(groq, 'model:\n  base_url: "http://127.0.0.1:8787/groq/v1"\n')
  assert.equal(hermesOnLocalModel({}, local), true)
  assert.equal(hermesOnLocalModel({}, groq), false)
  assert.equal(hermesOnLocalModel({}, join(dir, 'missing.yaml')), false)
})

test('markdown symbols never reach the voice', async () => {
  const { speakable } = await import('../bridge/hermes.mjs')
  assert.equal(speakable('**Sure** — run `Get-Date` and # done'), 'Sure — run Get-Date and  done')
  assert.equal(speakable('``'), '')
})

test("Hermes's stream: text, tool progress and keep-alives, split across chunks", () => {
  const got = { text: '', tools: [], ticks: 0 }
  const feed = sseReader({ delta: (d) => (got.text += d), tool: (t) => got.tools.push(`${t.name}:${t.status}`), tick: () => got.ticks++ })
  feed('data: {"choices":[{"delta":{"role":"assistant"}}]}\n\n: keepalive\n\n')
  feed('event: hermes.tool.progress\ndata: {"tool":"mcp__monday__ask_lane","toolCallId":"t1","status":"running"}\n\n')
  feed('event: hermes.tool.progress\ndata: {"tool":"mcp__monday__ask_lane","toolCallId":"t1","status":"completed"}\n\ndata: {"choices":[{"delta":{"content":"Codex wrote "}}]}\n')
  feed('\ndata: {"choices":[{"delta":{"content":"it."}}]}\r\n\r\ndata: [DONE]\n\n')
  assert.equal(got.text, 'Codex wrote it.')
  assert.deepEqual(got.tools, ['mcp__monday__ask_lane:running', 'mcp__monday__ask_lane:completed'])
  assert.equal(got.ticks, 1)
})
