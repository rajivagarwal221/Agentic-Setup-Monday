import { test } from 'node:test'
import assert from 'node:assert/strict'
import { openState, putMemory, listMemories, getMemory, listEpisodes, getEpisode, patchMemory } from '../bridge/state.mjs'
import {
  createBrain,
  memoryCommand,
  applyDigest,
  applyReflection,
  fade,
  ago,
  SECRET,
  digestPrompt,
  aboutThem,
} from '../bridge/brain.mjs'

const fresh = () => openState(':memory:')
const noLanes = async () => []

test('recall brings up related memories, rules and core facts, and the agent hears each once', async () => {
  await fresh()
  putMemory({ kind: 'rule', text: 'Keep answers to one sentence unless asked for more', importance: 5 })
  putMemory({ kind: 'fact', text: 'Is a third-year IT student in Mumbai', importance: 5 })
  putMemory({ kind: 'person', text: 'Riya designs the logos for ONJI', keywords: 'design, branding, logo', importance: 4 })
  putMemory({ kind: 'preference', text: 'Likes filter coffee', importance: 2 })
  const brain = createBrain({ timers: false, lanesFn: noLanes })

  const given = new Set()
  const first = brain.recall('can you help me with the new logo?', { given })
  assert.match(first.block, /Rule they set: Keep answers/)
  assert.match(first.block, /third-year IT student/)
  assert.match(first.block, /Riya designs the logos/)
  assert.doesNotMatch(first.block, /filter coffee/)

  // The agent's session keeps what it was told: nothing repeats.
  const again = brain.recall('the logo colours again', { given })
  assert.equal(again.block, '')

  // A stateless lane gets the rules and core every turn.
  const cheap = brain.recall('the logo colours again')
  assert.match(cheap.block, /Rule they set/)
  assert.ok(listMemories().find((m) => m.text.startsWith('Riya')).recalled >= 2)
})

test('recall matches word forms and keywords, not just exact words', async () => {
  await fresh()
  putMemory({ kind: 'project', text: 'Building Monday, a voice assistant', keywords: 'monday, agent, hud', importance: 4 })
  const brain = createBrain({ timers: false, lanesFn: noLanes })
  assert.match(brain.recall('how is my agent doing').block, /Building Monday/)
  assert.match(brain.recall('buildings').block, /Building Monday/)
  assert.equal(brain.recall('what is the capital of France').block, '')
})

test('the first turn hears the last conversation, but not this one', async () => {
  await fresh()
  const { putEpisode } = await import('../bridge/state.mjs')
  putEpisode({ session: 'old', summary: 'Planned the ONJI pitch deck; slides still owed.', started: Date.now() - 90_000_000, ended: Date.now() - 86_400_000 })
  const brain = createBrain({ timers: false, lanesFn: noLanes })
  const r = brain.recall('hello', { first: true, session: 'new' })
  assert.match(r.block, /Your last conversation, yesterday \w+: Planned the ONJI pitch deck/)
  assert.doesNotMatch(brain.recall('hello', { first: true, session: 'old' }).block, /pitch deck/)
})

test('"remember that" keeps it at once; secrets are refused', async () => {
  await fresh()
  const r = memoryCommand('Monday, remember that my sister Asha lives in Pune.', 's1')
  assert.equal(r.action, 'remembered')
  assert.equal(r.items[0].source, 'you')
  assert.equal(r.items[0].text, 'Their sister Asha lives in Pune')
  assert.equal(aboutThem("I'm moving our office and I want my team with me"), "They're moving their office and they want their team with them")
  assert.match(r.note, /stored/)

  const p = memoryCommand('remember I prefer TypeScript over JavaScript', 's1')
  assert.equal(p.items[0].kind, 'preference')

  const s = memoryCommand('remember my password is hunter22', 's1')
  assert.equal(s.action, 'refused')
  assert.equal(listMemories().length, 2)

  // Questions and recollections are not commands.
  assert.equal(memoryCommand('do you remember my sister?'), null)
  assert.equal(memoryCommand('remember when we met'), null)
  assert.equal(memoryCommand('what is the weather'), null)
})

test('"forget" removes what matches, "forget that" the newest, and never everything', async () => {
  await fresh()
  putMemory({ kind: 'person', text: 'Asha is their sister in Pune', importance: 4 })
  putMemory({ kind: 'fact', text: 'Drinks filter coffee every morning', importance: 2 })
  const r = memoryCommand('forget about my sister Asha')
  assert.equal(r.action, 'forgot')
  assert.equal(r.items.length, 1)
  assert.equal(listMemories().length, 1)

  const all = memoryCommand('forget everything')
  assert.equal(all.action, 'kept')
  assert.equal(listMemories().length, 1)

  const that = memoryCommand('forget that')
  assert.equal(that.items.length, 1)
  assert.equal(listMemories().length, 0)

  const none = memoryCommand('forget about cricket')
  assert.equal(none.items.length, 0)
  assert.match(none.note, /nothing/)
})

test('a long conversation summary is kept whole', async () => {
  await fresh()
  const summary = 'x'.repeat(500)
  applyDigest({ summary, topics: [], memories: [], outdated: [] }, { session: 'long', started: 1, turns: 1, known: [] })
  assert.equal(getEpisode('long').summary.length, 500)
})

test('a digest files new memories, updates and outdated ones, and the episode', async () => {
  await fresh()
  const old = putMemory({ kind: 'fact', text: 'Lives in Mumbai', importance: 4 })
  const stale = putMemory({ kind: 'project', text: 'Working on a Flutter app', importance: 3 })
  const dup = putMemory({ kind: 'person', text: 'Riya is their co-founder', importance: 3 })
  const r = applyDigest(
    {
      summary: 'Talked about moving to Pune and dropping the Flutter app.',
      topics: ['move', 'projects'],
      memories: [
        { kind: 'fact', text: 'Lives in Pune since November 2026', keywords: 'city, home', importance: 4, replaces: old.id },
        { kind: 'rule', text: 'Do not suggest paid tools without saying so', keywords: 'cost, money', importance: 5, replaces: 0 },
        { kind: 'person', text: 'Riya is their co-founder', keywords: '', importance: 4, replaces: 0 },
        { kind: 'fact', text: 'Their API key is sk-abcdefghijklmnop', keywords: '', importance: 5, replaces: 0 },
        { kind: 'nonsense', text: 'Has a cat named Biscuit', keywords: 'pet', importance: 9, replaces: 999 },
      ],
      outdated: [stale.id, 12345],
    },
    { session: 's1', started: Date.now() - 1000, turns: 6, known: [old, stale, dup] },
  )
  assert.equal(getMemory(old.id).text, 'Lives in Pune since November 2026')
  assert.equal(getMemory(stale.id), null)
  assert.equal(getMemory(dup.id).importance, 4, 'a repeated memory raises importance instead of doubling')
  assert.deepEqual(r.added.map((m) => m.text).sort(), ['Do not suggest paid tools without saying so', 'Has a cat named Biscuit'])
  const cat = r.added.find((m) => m.text.includes('Biscuit'))
  assert.equal(cat.kind, 'fact')
  assert.equal(cat.importance, 5)
  assert.ok(!listMemories().some((m) => SECRET.test(m.text)))
  assert.equal(getEpisode('s1').turns, 6)
  assert.match(listEpisodes()[0].summary, /Pune/)
})

test('a memory must come from what the person said, not the prompt or Monday', async () => {
  await fresh()
  const r = applyDigest(
    {
      summary: 'Monday raised the demo; they agreed to rehearse.',
      topics: [],
      memories: [
        { kind: 'person', text: 'Riya is their co-founder', keywords: 'ONJI', importance: 4, replaces: 0 },
        { kind: 'project', text: 'Rehearsing the client demo tonight', keywords: 'practice', importance: 4, replaces: 0 },
      ],
      outdated: [],
    },
    { session: 'g', started: 1, turns: 1, known: [], heard: 'yes, let us rehearse the demo tonight' },
  )
  assert.deepEqual(r.added.map((m) => m.text), ['Rehearsing the client demo tonight'])
  assert.deepEqual(r.dropped, ['Riya is their co-founder'])
})

test('a session where only Monday spoke is not filed', async () => {
  await fresh()
  const { OPENER_MARK } = await import('../bridge/brain.mjs')
  let calls = 0
  const brain = createBrain({ structured: async () => (calls++, { summary: 'x', topics: [], memories: [], outdated: [] }), timers: false, lanesFn: noLanes })
  brain.observe('o1', OPENER_MARK, 'Evening. Want to run through the demo?')
  assert.equal(await brain.close('o1'), null)
  assert.equal(calls, 0)
  assert.equal(listEpisodes().length, 0)
})

test('the brain digests after quiet or on close, through the cheapest thinker', async () => {
  await fresh()
  const seen = []
  const structured = async (prompt) => {
    seen.push(prompt)
    return { summary: 'Asked about a logo for ONJI.', topics: ['logo'], memories: [{ kind: 'project', text: 'Needs a new ONJI logo by Friday', keywords: 'design', importance: 4, replaces: 0 }], outdated: [] }
  }
  const events = []
  const brain = createBrain({ structured, timers: false, lanesFn: noLanes, record: (t, type, data) => events.push({ type, data }) })
  brain.observe('s9', 'I need a new logo for ONJI by Friday', 'Noted, sir.')
  const r = await brain.close('s9')
  assert.equal(r.added.length, 1)
  assert.match(seen[0], /User: I need a new logo/)
  assert.equal(events[0].type, 'memory')
  assert.equal(events[0].data.action, 'learned')
  assert.equal(events[0].data.lane, 'claude-cli')
  assert.equal(await brain.close('s9'), null, 'nothing left to file')
})

test('a free lane thinks before Claude does, and its chatter around the JSON is ignored', async () => {
  await fresh()
  const lanesFn = async () => [{ id: 'free', available: true, model: 'groq/llama-test' }]
  const fetcher = async () =>
    new Response(JSON.stringify({ choices: [{ message: { content: 'Sure! ```json\n{"summary":"Small talk.","topics":[],"memories":[],"outdated":[]}\n```' } }] }), { status: 200 })
  let claude = 0
  const brain = createBrain({ structured: async () => (claude++, {}), timers: false, lanesFn, fetcher, env: { GROQ_API_KEY: 'x' } })
  brain.observe('s2', 'hi', 'Hello.')
  const r = await brain.close('s2')
  assert.equal(claude, 0)
  assert.equal(r.added.length, 0)
  assert.equal(getEpisode('s2').summary, 'Small talk.')
})

test('memory filing can run on Gemini through Antigravity, with Claude behind it', async () => {
  await fresh()
  const lanesFn = async () => [{ id: 'antigravity', available: true, model: 'default' }]
  const calls = []
  const runCli = async (lane, prompt) => {
    calls.push({ lane, prompt })
    return { text: 'Here you go:\n{"summary":"Planned the demo.","topics":["demo"],"memories":[{"kind":"project","text":"Rehearsing the client demo on 3 December 2026","keywords":"practice","importance":4,"replaces":0}],"outdated":[]}' }
  }
  let claude = 0
  const brain = createBrain({ structured: async () => (claude++, { summary: 'x', topics: [], memories: [], outdated: [] }), timers: false, lanesFn, runCli, env: { MONDAY_BRAIN_LANE: 'antigravity' } })
  brain.observe('g1', 'I am rehearsing the client demo on 3 December', 'Good luck.')
  const r = await brain.close('g1')
  assert.equal(calls[0].lane, 'antigravity')
  assert.match(calls[0].prompt, /Answer with one JSON object only/)
  assert.equal(r.added[0].text, 'Rehearsing the client demo on 3 December 2026')
  assert.equal(claude, 0)

  // When Gemini fails, Claude files it instead of the conversation being lost.
  const broken = createBrain({ structured: async () => (claude++, { summary: 'Claude filed it.', topics: [], memories: [], outdated: [] }), timers: false, lanesFn, runCli: async () => { throw new Error('agy timed out') }, env: { MONDAY_BRAIN_LANE: 'antigravity' } })
  broken.observe('g2', 'hello there', 'Hello.')
  const r2 = await broken.close('g2')
  assert.equal(claude, 1)
  assert.equal(r2.episode.summary, 'Claude filed it.')
})

test('a failed digest keeps the conversation for the next try', async () => {
  await fresh()
  let fail = true
  const structured = async () => {
    if (fail) throw new Error('down')
    return { summary: 'ok', topics: [], memories: [], outdated: [] }
  }
  const brain = createBrain({ structured, timers: false, lanesFn: noLanes })
  brain.observe('s3', 'q', 'a')
  assert.equal(await brain.digest('s3'), null)
  fail = false
  assert.ok(await brain.digest('s3'))
})

test('reflection merges, drops within limits, protects rules and your own, and notes patterns', async () => {
  await fresh()
  const a = putMemory({ kind: 'preference', text: 'Likes TypeScript', importance: 3 })
  const b = putMemory({ kind: 'preference', text: 'Prefers TS to JS', importance: 4, source: 'you' })
  const rule = putMemory({ kind: 'rule', text: 'Answer briefly', importance: 5 })
  const mine = putMemory({ kind: 'fact', text: 'Has a dog', importance: 2, source: 'you' })
  const junk = putMemory({ kind: 'fact', text: 'Asked about the weather once', importance: 1 })
  for (let i = 0; i < 4; i++) putMemory({ kind: 'fact', text: `Filler memory number ${i} about topic ${i}`, importance: 3 })
  const r = applyReflection({
    merge: [{ ids: [a.id, b.id], kind: 'preference', text: 'Prefers TypeScript to JavaScript', keywords: 'ts, js', importance: 3 }],
    drop: [rule.id, mine.id, junk.id],
    importance: [{ id: getMemory(rule.id).id, importance: 4 }],
    patterns: [{ text: 'Usually works late at night', keywords: 'schedule, night', importance: 3 }],
  })
  assert.equal(r.merged, 1)
  const kept = getMemory(b.id)
  assert.equal(kept.text, 'Prefers TypeScript to JavaScript')
  assert.equal(kept.source, 'you')
  assert.equal(kept.importance, 4)
  assert.equal(getMemory(a.id), null)
  assert.ok(getMemory(rule.id))
  assert.ok(getMemory(mine.id))
  assert.equal(getMemory(junk.id), null)
  assert.equal(r.patterns[0].kind, 'pattern')
  assert.equal(r.patterns[0].source, 'reflection')
})

test('small unused memories fade after sixty days; rules and yours never do', async () => {
  await fresh()
  const old = putMemory({ kind: 'fact', text: 'Once mentioned a film', importance: 1 })
  const rule = putMemory({ kind: 'rule', text: 'Never say sorry', importance: 2 })
  const used = putMemory({ kind: 'fact', text: 'Watches cricket', importance: 2 })
  patchMemory(used.id, {})
  const { markRecalled } = await import('../bridge/state.mjs')
  markRecalled([used.id])
  const later = Date.now() + 61 * 24 * 3600_000
  assert.equal(fade(later), 1)
  assert.equal(getMemory(old.id), null)
  assert.ok(getMemory(rule.id))
  assert.ok(getMemory(used.id))
})

test('a forced reflection runs and is recorded; an unforced one waits a day', async () => {
  await fresh()
  for (let i = 0; i < 6; i++) putMemory({ kind: 'fact', text: `Thing ${i} worth knowing about item${i}`, importance: 3 })
  let calls = 0
  const brain = createBrain({
    structured: async () => (calls++, { merge: [], drop: [], importance: [], patterns: [] }),
    timers: false,
    lanesFn: noLanes,
  })
  const r = await brain.reflect({ force: true })
  assert.equal(r.merged, 0)
  assert.ok(brain.lastReflection())
  assert.equal(await brain.reflect(), null)
  assert.equal(calls, 1)
})

test('dates are read from what the digest wrote', async () => {
  const { dateIn, dueSoon } = await import('../bridge/brain.mjs')
  const dec4 = new Date(2026, 11, 4).getTime()
  assert.equal(dateIn('Preparing the ONJI pitch deck for Friday 4 December 2026.'), dec4)
  assert.equal(dateIn('Investor meeting on December 4, 2026'), dec4)
  assert.equal(dateIn('due 2026-12-04'), dec4)
  assert.equal(dateIn('Prefers TypeScript'), null)
  const now = new Date(2026, 11, 1, 20).getTime()
  const rows = [
    { text: 'Pitch on 4 December 2026' },
    { text: 'Exam on 20 December 2026' },
    { text: 'Shipped v1 on 1 November 2026' },
    { text: 'Demo day on 2 December 2026' },
  ]
  assert.deepEqual(dueSoon(rows, now).map((r) => r.text), ['Demo day on 2 December 2026', 'Pitch on 4 December 2026'])
})

test('Monday speaks first only when something is open or coming up, and not every time', async () => {
  await fresh()
  const { openerPlan } = await import('../bridge/brain.mjs')
  const { putEpisode, setMeta } = await import('../bridge/state.mjs')
  const now = new Date(2026, 11, 1, 20).getTime()
  assert.equal(openerPlan({ session: 'new', now, env: {} }), null, 'nothing remembered: stay quiet')

  putMemory({ kind: 'project', text: 'Preparing the ONJI pitch deck for Friday 4 December 2026', importance: 4 })
  const plan = openerPlan({ session: 'new', now, env: {} })
  assert.match(plan.instruction, /Monday speaks first/)
  assert.match(plan.instruction, /Coming up: Preparing the ONJI pitch deck/)
  assert.deepEqual(plan.due, ['Preparing the ONJI pitch deck for Friday 4 December 2026'])

  putEpisode({ session: 'old', summary: 'Drafted the opening slide; the market slide is still owed.', started: now - 90_000_000, ended: now - 86_400_000 })
  assert.match(openerPlan({ session: 'new', now, env: {} }).instruction, /last conversation, yesterday \w+: Drafted the opening slide/)

  // Once every four hours at most.
  setMeta('last_opener', now - 3600_000)
  assert.equal(openerPlan({ session: 'new', now, env: {} }), null)
  setMeta('last_opener', now - 5 * 3600_000)
  assert.ok(openerPlan({ session: 'new', now, env: {} }))

  // And it can be switched off.
  assert.equal(openerPlan({ session: 'new', now, env: { MONDAY_OPENER: '0' } }), null)
})

test('an old conversation alone is not a reason to speak first', async () => {
  await fresh()
  const { openerPlan } = await import('../bridge/brain.mjs')
  const { putEpisode } = await import('../bridge/state.mjs')
  const now = Date.now()
  putEpisode({ session: 'old', summary: 'Talked about the weather.', started: now - 40 * 86_400_000, ended: now - 30 * 86_400_000 })
  assert.equal(openerPlan({ session: 'new', now, env: {} }), null)
})

test('times read the way you would say them', () => {
  const now = new Date(2026, 11, 1, 20, 0).getTime()
  assert.equal(ago(now - 5 * 60_000, now), '5 minutes ago')
  assert.equal(ago(new Date(2026, 11, 1, 9, 0).getTime(), now), 'this morning')
  assert.equal(ago(new Date(2026, 10, 30, 19, 0).getTime(), now), 'yesterday evening')
  assert.equal(ago(new Date(2026, 10, 10, 19, 0).getTime(), now), 'on 10 November')
})

test('the digest prompt lists what is known by id and asks for rules from corrections', () => {
  const p = digestPrompt('User: no, shorter\nMonday: Very good.', [{ id: 7, kind: 'rule', importance: 5, source: 'conversation', text: 'Be brief' }], null)
  assert.match(p, /#7 \[rule, importance 5\] Be brief/)
  assert.match(p, /becomes kind "rule"/)
  assert.match(p, /User: no, shorter/)
})

test('a digest never deletes or rewrites rules and what you set; an update to yours is filed beside it', async () => {
  await fresh()
  const rule = putMemory({ kind: 'rule', text: 'Never suggest paid tools', importance: 5 })
  const mine = putMemory({ kind: 'fact', text: 'Lives in Pune', importance: 4, source: 'you' })
  const learned = putMemory({ kind: 'rule', text: 'Keep answers short', importance: 4 })
  const r = applyDigest(
    {
      summary: 'Talked about moving.',
      topics: [],
      memories: [
        { kind: 'fact', text: 'Lives in Mumbai now', keywords: 'city, moved', importance: 4, replaces: mine.id },
        { kind: 'fact', text: 'Keep answers under three sentences', keywords: 'length', importance: 4, replaces: learned.id },
      ],
      outdated: [rule.id, mine.id],
    },
    { session: 'p1', started: Date.now(), turns: 2, known: [rule, mine, learned] },
  )
  assert.equal(getMemory(rule.id).text, 'Never suggest paid tools')
  assert.equal(getMemory(mine.id).text, 'Lives in Pune', 'your own words are kept')
  assert.ok(r.added.some((m) => m.text === 'Lives in Mumbai now'), 'the update is filed as a new memory')
  assert.equal(getMemory(learned.id).text, 'Keep answers under three sentences')
  assert.equal(getMemory(learned.id).kind, 'rule', 'an updated rule stays a rule')
  assert.equal(r.removed.length, 0)
})

test('a summary drops sentences that look secret, and topic names are kept whole', async () => {
  await fresh()
  const r = applyDigest(
    {
      summary: 'Set up the Groq key. The key is gsk_abcdefghijklmnop1234. Next step is testing the HUD.',
      topics: ['Groq setup', 'HUD testing', 'gsk_abcdefghijklmnop1234'],
      memories: [],
      outdated: [],
    },
    { session: 'p2', started: Date.now(), turns: 1, known: [] },
  )
  assert.equal(r.episode.summary, 'Set up the Groq key. Next step is testing the HUD.')
  assert.equal(String(r.episode.topics), 'Groq setup, HUD testing')
})

test('every rule reaches each turn, and an edited memory reaches the agent again', async () => {
  await fresh()
  for (let i = 0; i < 14; i++) putMemory({ kind: 'rule', text: `House rule number ${i} for answers`, importance: 4 })
  const brain = createBrain({ timers: false, lanesFn: noLanes })
  const given = new Set()
  const first = brain.recall('hello', { given })
  assert.equal((first.block.match(/Rule they set/g) ?? []).length, 14)
  assert.equal(brain.recall('hello', { given }).block, '')
  const r0 = listMemories().find((m) => m.text === 'House rule number 0 for answers')
  await new Promise((r) => setTimeout(r, 5))
  patchMemory(r0.id, { text: 'House rule number 0, now edited' })
  const again = brain.recall('hello', { given })
  assert.match(again.block, /House rule number 0, now edited/)
  assert.equal((again.block.match(/Rule they set/g) ?? []).length, 1)
})

test('forgetting everything drops what was waiting and voids a digest already running', async () => {
  await fresh()
  let release
  const gate = new Promise((r) => (release = r))
  const structured = async () => {
    await gate
    return { summary: 'Talked about the dog.', topics: [], memories: [{ kind: 'fact', text: 'Has a dog named Bruno', keywords: 'pet', importance: 3, replaces: 0 }], outdated: [] }
  }
  const brain = createBrain({ structured, timers: false, lanesFn: noLanes })
  brain.observe('f1', 'My dog Bruno is three', 'Nice.')
  const running = brain.close('f1')
  brain.observe('f2', 'My cat is called Tom', 'Cute.')
  brain.forgetAll()
  release()
  assert.equal(await running, null)
  assert.equal(listMemories().length, 0)
  assert.equal(await brain.close('f2'), null, 'the waiting conversation was dropped')
})
