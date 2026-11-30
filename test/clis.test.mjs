import { test } from 'node:test'
import assert from 'node:assert/strict'
import { normalizeCodex, normalizeAgy } from '../bridge/clis.mjs'
import { ruleRoute, LONG_INPUT } from '../bridge/router.mjs'

/** Collects what a normalizer reports, the way runCliLane's callbacks do. */
function sink() {
  const got = { deltas: [], texts: [], final: null, uses: [], results: [], usage: null, error: null }
  const seen = new Set()
  return {
    got,
    out: {
      seen: (id) => seen.has(id),
      delta: (t) => got.deltas.push(t),
      text: (t) => got.texts.push(t),
      final: (t) => (got.final = t),
      toolUse: (id, name, input) => {
        seen.add(id)
        got.uses.push({ id, name, input })
      },
      toolResult: (id, res, isError) => got.results.push({ id, ...res, isError }),
      usage: (u) => (got.usage = u),
      error: (m) => (got.error = m),
    },
  }
}

// Lines captured from `codex exec --json` (codex-cli 0.172) on 2026-11-30.
test('codex: agent message and usage', () => {
  const { got, out } = sink()
  for (const line of [
    '{"type":"thread.started","thread_id":"01a22b42"}',
    '{"type":"turn.started"}',
    '{"type":"item.completed","item":{"id":"item_0","type":"agent_message","text":"lane ok"}}',
    '{"type":"turn.completed","usage":{"input_tokens":32460,"cached_input_tokens":15488,"output_tokens":6}}',
  ])
    normalizeCodex(JSON.parse(line), out)
  assert.deepEqual(got.texts, ['lane ok'])
  assert.deepEqual(got.usage, { in: 32460, out: 6, cacheRead: 15488 })
})

test('codex: a command becomes a tool call with its output', () => {
  const { got, out } = sink()
  normalizeCodex({ type: 'item.started', item: { id: 'i1', type: 'command_execution', command: 'dir', status: 'in_progress' } }, out)
  normalizeCodex({ type: 'item.completed', item: { id: 'i1', type: 'command_execution', command: 'dir', aggregated_output: 'a.txt', exit_code: 0, status: 'completed' } }, out)
  assert.equal(got.uses.length, 1)
  assert.equal(got.uses[0].name, 'command_execution')
  assert.equal(got.uses[0].input.command, 'dir')
  assert.deepEqual(got.results[0], { id: 'i1', content: 'a.txt', truncated: false, isError: false })
})

test('codex: a failed turn reports its error', () => {
  const { got, out } = sink()
  normalizeCodex({ type: 'turn.failed', error: { message: 'usage limit reached' } }, out)
  assert.equal(got.error, 'usage limit reached')
})

// Lines captured from `agy -p … --output-format stream-json` (agy 1.5.20).
test('antigravity: streamed text, a denied tool, and the final result', () => {
  const { got, out } = sink()
  for (const ev of [
    { event: 'step_update', step_update: { step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'lane ok' } },
    { event: 'step_update', step_update: { step_index: 4, state: 'ACTIVE', step_type: 'tool', tool_name: 'run_command', tool_info: { name: 'run_command', parameters: { CommandLine: 'Get-ChildItem' } } } },
    { event: 'step_update', step_update: { step_index: 4, state: 'ERROR', step_type: 'tool', tool_name: 'run_command', tool_info: { name: 'run_command', parameters: { CommandLine: 'Get-ChildItem' }, error: { type: 'TOOL_ERROR', message: 'user denied permission' } } } },
    { event: 'result', result: { status: 'SUCCESS', response: 'lane ok\n', usage: { input_tokens: 13288, output_tokens: 576, cache_read_tokens: 0 } } },
  ])
    normalizeAgy(ev, out)
  assert.deepEqual(got.deltas, ['lane ok'])
  assert.equal(got.uses.length, 1)
  assert.deepEqual(got.uses[0], { id: 'step-4', name: 'run_command', input: { CommandLine: 'Get-ChildItem' } })
  assert.equal(got.results[0].isError, true)
  assert.match(got.results[0].content, /denied/)
  assert.equal(got.final, 'lane ok\n')
  assert.deepEqual(got.usage, { in: 13288, out: 576, cacheRead: 0 })
})

test('antigravity: an error result is reported', () => {
  const { got, out } = sink()
  normalizeAgy({ event: 'result', result: { status: 'ERROR', error: 'bad input', usage: {} } }, out)
  assert.equal(got.error, 'bad input')
})

test('very long input goes to Antigravity when it is installed', () => {
  const long = 'x '.repeat(LONG_INPUT)
  assert.equal(ruleRoute(long, new Set(['claude-cli', 'antigravity'])).lane, 'antigravity')
  assert.equal(ruleRoute(long, new Set(['claude-cli'])).lane, 'claude-cli')
})
