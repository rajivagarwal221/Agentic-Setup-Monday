import { test } from 'node:test'
import assert from 'node:assert/strict'
import { openState, sessionEvents, recentSessions } from '../bridge/state.mjs'
import { createJobs, tokenOk } from '../bridge/jobs.mjs'
import { listOutputs, deleteOutput } from '../bridge/outputs.mjs'

test('the job token is compared exactly', () => {
  const t = 'a'.repeat(48)
  assert.equal(tokenOk(t, t), true)
  assert.equal(tokenOk('a'.repeat(47), t), false)
  assert.equal(tokenOk(undefined, t), false)
  assert.equal(tokenOk(t, null), false)
})

/** A stand-in for the Agent SDK's query(): streams text, one tool call, a result. */
function fakeQuery(seen) {
  return ({ prompt, options }) => {
    seen.push({ prompt, options })
    return (async function* () {
      yield { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Four' } } }
      yield { type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: 'a.md' } }] } }
      yield { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'file text' }] } }
      yield { type: 'result', subtype: 'success', result: 'Four.', usage: { input_tokens: 10, output_tokens: 2 }, total_cost_usd: 0.01 }
    })()
  }
}

test('a Claude job runs read-only, is recorded, broadcast and saved as an output', async () => {
  await openState(':memory:')
  const seen = []
  const frames = []
  const jobs = createJobs({
    query: fakeQuery(seen),
    model: 'claude-test',
    effort: 'low',
    workspace: '.',
    tools: ['Read'],
    hooks: {},
    canUseTool: async () => ({ behavior: 'deny' }),
    broadcast: (f) => (frames.push(f), 1),
  })
  const r = await jobs.run({ lane: 'claude-cli', prompt: 'What is 2+2?' })
  assert.equal(r.text, 'Four.')
  assert.equal(r.lane, 'claude-cli')
  assert.equal(seen[0].options.persistSession, false)
  assert.deepEqual(seen[0].options.tools, ['Read'])

  const types = frames.filter((f) => f.type === 'event').map((f) => f.event.type)
  assert.deepEqual(types, ['user_message', 'routing_decision', 'assistant_text', 'tool_use', 'tool_result', 'assistant_text', 'usage'])
  const out = frames.find((f) => f.type === 'output_item')
  assert.equal(out.item.content, 'Four.')
  assert.equal(listOutputs()[0].text, 'Four.')
  deleteOutput(out.item.id)

  const [session] = recentSessions(1)
  assert.equal(session.lane, 'hermes')
  const stored = sessionEvents(session.id).map((e) => e.type)
  assert.ok(stored.includes('tool_result') && stored.includes('usage'))
  assert.equal(sessionEvents(session.id)[0].data.from, 'hermes')
})

test('unknown lanes and empty prompts are refused before anything runs', async () => {
  await openState(':memory:')
  const jobs = createJobs({ query: () => assert.fail('must not run'), model: 'm', broadcast: () => 0 })
  await assert.rejects(jobs.run({ lane: 'gpt-9', prompt: 'x' }), /unknown lane/)
  await assert.rejects(jobs.run({ lane: 'claude-cli', prompt: '  ' }), /empty/)
})

test('save_output stores the output even with no HUD open, and shows it on any that are', async () => {
  await openState(':memory:')
  const frames = []
  const jobs = createJobs({ query: () => {}, model: 'm', broadcast: (f) => (frames.push(f), 0) })
  assert.equal(jobs.saveOutput({ title: 'Notes', content: '# hi' }), 1)
  const row = listOutputs()[0]
  assert.equal(row.title, 'Notes')
  assert.equal(frames[1].item.id, row.id)
  deleteOutput(row.id)
  assert.throws(() => jobs.saveOutput({ content: '' }), /empty/)
})
