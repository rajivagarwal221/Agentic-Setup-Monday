import assert from 'node:assert/strict'
import { test } from 'node:test'
import { keptResults } from '../bridge/planrun.mjs'

const snap = (steps) => new Map(steps.map((s) => [s.id, JSON.stringify(s)]))

test('editing a paused plan reruns the edited step and every step that reads it', () => {
  const steps = [
    { id: 1, tool: 'read_url', inputs: { url: 'https://a.example' } },
    { id: 2, tool: 'run_claude', inputs: { prompt: 'Summarise', context: '<step1.output>' } },
    { id: 3, tool: 'save_output', inputs: { title: 'Notes', content: '<step2.output>' } },
    { id: 4, tool: 'read_url', inputs: { url: 'https://b.example' } },
  ]
  const results = { 1: { state: 'done', output: 'A' }, 2: { state: 'done', output: 'S' }, 3: { state: 'failed' }, 4: { state: 'done', output: 'B' } }
  const before = snap(steps)
  const edited = steps.map((s) => (s.id === 1 ? { ...s, inputs: { url: 'https://c.example' } } : s))
  assert.deepEqual(Object.keys(keptResults(edited, results, before)), ['4'])
  // Nothing edited: finished steps keep their results; unfinished ones still go.
  assert.deepEqual(Object.keys(keptResults(steps, results, before)), ['1', '2', '4'])
})
