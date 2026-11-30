import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  openState,
  startSession,
  endSession,
  logEvent,
  recentSessions,
  sessionEvents,
  resultText,
  MAX_RESULT_CHARS,
} from '../bridge/state.mjs'

test('events are recorded per session, in order, with ids and parsed data', async () => {
  assert.equal(await openState(':memory:'), true)
  const s = startSession({ lane: 'claude-cli', model: 'claude-test' })
  const a = logEvent(s, { turn: 't1', type: 'user_message', data: { text: 'hi' } })
  const b = logEvent(s, { turn: 't1', type: 'tool_use', data: { id: 'tu1', name: 'Read', input: {} } })
  const c = logEvent(s, { turn: 't1', parent: 'tu1', type: 'tool_result', data: { content: 'ok' } })
  assert.ok(a.id < b.id && b.id < c.id)

  const events = sessionEvents(s)
  assert.deepEqual(events.map((e) => e.type), ['user_message', 'tool_use', 'tool_result'])
  assert.equal(events[0].data.text, 'hi')
  assert.equal(events[2].parent, 'tu1')

  endSession(s)
  const [row] = recentSessions(5)
  assert.equal(row.id, s)
  assert.equal(row.events, 3)
  assert.ok(row.ended >= row.started)
})

test('sessionEvents with a limit returns the newest, oldest first', async () => {
  await openState(':memory:')
  const s = startSession({ lane: 'claude-cli', model: 'm' })
  for (let i = 0; i < 5; i++) logEvent(s, { type: 'assistant_text', data: { text: String(i) } })
  assert.deepEqual(sessionEvents(s, 2).map((e) => e.data.text), ['3', '4'])
})

test('tool results are flattened to text and clipped', () => {
  assert.deepEqual(resultText('short'), { content: 'short', truncated: false })
  assert.deepEqual(resultText([{ type: 'text', text: 'a' }, { type: 'image' }]), {
    content: 'a\n[image]',
    truncated: false,
  })
  const big = resultText('x'.repeat(MAX_RESULT_CHARS + 10))
  assert.equal(big.content.length, MAX_RESULT_CHARS)
  assert.equal(big.truncated, true)
})
