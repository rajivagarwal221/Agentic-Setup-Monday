import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { z } from 'zod'
import { actionRequest, actionTurn, findFiles, granted, parseSearch, toFunctions } from '../bridge/action-agent.mjs'

test('requests to do something go to the agent; eyes, mail and chat do not', () => {
  for (const t of [
    'play lofi on YouTube', 'Open Spotify', 'search for cheap flights to Goa', 'find my resume pdf',
    'Hey Monday, can you download the Node.js installer', "what's my battery", 'close Notepad', 'go to github.com',
    'Where is my AHAAR report?', 'where did I save the invoice', 'Do I have a PDF of my marksheet?',
  ]) assert.equal(actionRequest(t), true, t)
  for (const t of [
    'what do you see on the camera', 'take a screenshot', 'check my email', 'add a meeting to my calendar',
    'how are you', 'explain recursion', 'write a poem about rain', 'where is Mumbai', '',
  ]) assert.equal(actionRequest(t), false, t)
})

test('looking and opening run at once; changes ask first', () => {
  for (const [name, args] of [
    ['web_search', { query: 'x' }], ['play_media', { query: 'x' }], ['open_url', { url: 'https://a.b' }],
    ['open_app', { name: 'Notepad' }], ['run_shell', { command: 'git status' }], ['open_target', { target: 'https://a.b' }],
  ]) assert.equal(granted(name, args, {}), true, name)
  for (const [name, args] of [
    ['run_shell', { command: 'Remove-Item C:\\x' }], ['window_action', { window: 'w', action: 'click' }],
    ['close_app', { name: 'Notepad' }], ['chrome_click', { ref: '1' }], ['open_target', { target: 'C:\\x.exe' }],
  ]) assert.equal(granted(name, args, {}), false, name)
})

test('search results are read from the DuckDuckGo page', () => {
  const html = `<a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fnodejs.org%2Fen%2Fdownload&amp;rut=x">Node.js &amp; <b>Download</b></a>
  <a class="result__snippet" href="x">Get <b>Node.js</b> for Windows</a>
  <a rel="nofollow" class="result__a" href="https://duckduckgo.com/y.js?ad=1">Ad</a>`
  assert.deepEqual(parseSearch(html), [{ title: 'Node.js & Download', url: 'https://nodejs.org/en/download', snippet: 'Get Node.js for Windows' }])
})

test('files are found by the words in their name', async () => {
  const root = mkdtempSync(join(tmpdir(), 'monday-find-'))
  mkdirSync(join(root, 'Work', 'CV'), { recursive: true })
  mkdirSync(join(root, 'node_modules', 'x'), { recursive: true })
  writeFileSync(join(root, 'Work', 'CV', 'Rajiv Resume 2026.pdf'), '')
  writeFileSync(join(root, 'node_modules', 'x', 'resume.pdf'), '')
  const out = await findFiles('resume pdf', { roots: [root] })
  assert.match(out, /Rajiv Resume 2026\.pdf/)
  assert.doesNotMatch(out, /node_modules/)
  assert.match(await findFiles('nothing-like-this', { roots: [root] }), /^Nothing named like/)
})

const echo = {
  name: 'echo',
  description: 'Echo a word',
  inputSchema: { word: z.string() },
  handler: async ({ word }) => ({ content: [{ type: 'text', text: `echo:${word}` }] }),
}
const write = { ...echo, name: 'window_action', inputSchema: { window: z.string() } }

test('tool schemas become function definitions', () => {
  const [f] = toFunctions([echo])
  assert.equal(f.function.name, 'echo')
  assert.deepEqual(f.function.parameters.required, ['word'])
})

const scripted = (...replies) => {
  const seen = []
  const chat = async (body) => {
    seen.push(structuredClone(body.messages))
    return { choices: [{ message: replies.shift() }] }
  }
  return { chat, seen }
}
const call = (id, name, args) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } })

test('the agent calls tools, feeds back results and answers', async () => {
  const { chat, seen } = scripted(
    { role: 'assistant', content: '', tool_calls: [call('c1', 'echo', { word: 'hi' })] },
    { role: 'assistant', content: 'Done: hi.' },
  )
  const events = []
  const r = await actionTurn({ prompt: 'run the echo tool with hi', tools: [echo], chat, env: {}, approve: async () => true, onTool: (p, t) => events.push([p, t.name ?? t.content]) })
  assert.equal(r.text, 'Done: hi.')
  assert.equal(r.steps, 1)
  const toolMsg = seen[1].at(-1)
  assert.deepEqual([toolMsg.role, toolMsg.content], ['tool', 'echo:hi'])
  assert.deepEqual(events, [['start', 'echo'], ['end', 'echo:hi']])
})

test('a step without standing permission asks; a no is told to the model and not asked again', async () => {
  let asks = 0
  const { chat, seen } = scripted(
    { role: 'assistant', content: '', tool_calls: [call('c1', 'window_action', { window: 'Notepad' })] },
    { role: 'assistant', content: '', tool_calls: [call('c2', 'window_action', { window: 'Notepad 2' })] },
    { role: 'assistant', content: 'Okay, I left it.' },
  )
  const r = await actionTurn({ prompt: 'type', tools: [write], chat, env: {}, approve: async () => (asks++, false) })
  assert.equal(r.text, 'Okay, I left it.')
  assert.equal(asks, 1)
  assert.match(seen[1].at(-1).content, /^ERROR: The user declined this step/)
  assert.match(seen[2].at(-1).content, /^ERROR: The user declined this step/)
})

test('a request to find something does not get the tools that open things', async () => {
  const opener = { ...echo, name: 'open_target' }
  const offered = []
  const chat = async (body) => {
    offered.push(body.tools.map((t) => t.function.name))
    return { choices: [{ message: { role: 'assistant', content: 'ok' } }] }
  }
  await actionTurn({ prompt: 'find my resume', tools: [echo, opener], chat, env: {} })
  await actionTurn({ prompt: 'find my resume and open it', tools: [echo, opener], chat, env: {} })
  assert.deepEqual(offered, [['echo'], ['echo', 'open_target']])
})

test('asked only to find, a command that changes something is refused without asking', async () => {
  const shell = { ...echo, name: 'run_shell', inputSchema: { command: z.string() } }
  let asked = 0
  const { chat, seen } = scripted(
    { role: 'assistant', content: '', tool_calls: [call('c1', 'run_shell', { command: 'start "" "C:\\x.pdf"' })] },
    { role: 'assistant', content: 'It is at C:\\x.pdf.' },
  )
  const r = await actionTurn({ prompt: 'find my resume', tools: [shell], chat, env: {}, approve: async () => (asked++, true) })
  assert.equal(r.text, 'It is at C:\\x.pdf.')
  assert.equal(asked, 0)
  assert.match(seen[1].at(-1).content, /^ERROR: The user asked only to find or check/)
})

test('bad arguments and unknown tools come back to the model as errors', async () => {
  const { chat, seen } = scripted(
    { role: 'assistant', content: '', tool_calls: [call('c1', 'nope', {}), call('c2', 'echo', { word: 5 })] },
    { role: 'assistant', content: 'Could not.' },
  )
  const r = await actionTurn({ prompt: 'x', tools: [echo], chat, env: {} })
  assert.equal(r.text, 'Could not.')
  const [a, b] = seen[1].slice(-2)
  assert.match(a.content, /^ERROR: There is no tool called nope/)
  assert.match(b.content, /^ERROR: Bad arguments/)
})

test('a model that never stops calling tools is cut off', async () => {
  const chat = async () => ({ choices: [{ message: { role: 'assistant', content: '', tool_calls: [call('c', 'echo', { word: 'a' })] } }] })
  await assert.rejects(actionTurn({ prompt: 'x', tools: [echo], chat, env: {}, approve: async () => true }), /stopped after 10 steps/)
})
