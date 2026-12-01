import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readConfig, applyConfig } from '../bridge/config.mjs'
import { ruleRoute } from '../bridge/router.mjs'

function withFile(yaml, fn) {
  const dir = mkdtempSync(join(tmpdir(), 'monday-cfg-'))
  const file = join(dir, 'monday.config.yaml')
  writeFileSync(file, yaml)
  try {
    return fn(file)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('the example config parses cleanly', () => {
  const { env, warnings } = readConfig('monday.config.example.yaml')
  assert.deepEqual(warnings, [])
  assert.equal(env.MONDAY_LLAMA_CTX, '65536')
  assert.equal(env.MONDAY_LLAMA_IDLE_MS, '600000')
  assert.equal(env.GROQ_MODEL, 'llama-3.3-70b-versatile')
  assert.equal(JSON.parse(env.MONDAY_ROUTES)[0].lane, 'codex-cli')
})

test('the shell and .env.local win over the file', () => {
  withFile('lanes:\n  local:\n    model: from-file\n  claude:\n    effort: low\n', (file) => {
    const target = { MONDAY_LOCAL_MODEL: 'from-env' }
    assert.equal(applyConfig(file, target), 1)
    assert.equal(target.MONDAY_LOCAL_MODEL, 'from-env')
    assert.equal(target.JARVIS_EFFORT, 'low')
  })
})

test('keys are refused, bad rules and unknown sections are reported', () => {
  withFile(
    'lanes:\n  local:\n    model: gsk_abcdefghijklmnop1234\nroutes:\n  rules:\n    - match: code\n    - match: write\n      lane: codex-cli\nsecrets:\n  x: 1\n',
    (file) => {
      const { env, warnings } = readConfig(file)
      assert.equal(env.MONDAY_LOCAL_MODEL, undefined)
      assert.deepEqual(JSON.parse(env.MONDAY_ROUTES), [{ match: 'write', lane: 'codex-cli' }])
      assert.ok(warnings.some((w) => /looks like a key/.test(w)))
      assert.ok(warnings.some((w) => /need both "match" and "lane"/.test(w)))
      assert.ok(warnings.some((w) => /unknown section "secrets"/.test(w)))
    },
  )
  assert.deepEqual(readConfig('does-not-exist.yaml'), { env: {}, warnings: [] })
  withFile('lanes: [unclosed', (file) => assert.match(readConfig(file).warnings[0], /could not read/))
})

test('your route rules come before the built-in routing', () => {
  const env = { MONDAY_ROUTES: JSON.stringify([{ match: 'code, c++', lane: 'codex-cli' }]) }
  const lanes = new Set(['claude-cli', 'codex-cli', 'local'])
  // Built in, "translate" would go to the cheap lane; "code" sends it to Codex.
  const r = ruleRoute('translate this code to Python', lanes, env)
  assert.equal(r.lane, 'codex-cli')
  assert.match(r.reason, /your rule: "code"/)
  assert.equal(ruleRoute('learn c++', lanes, env).lane, 'codex-cli')
  assert.equal(ruleRoute('run the decoder', lanes, env).lane, 'claude-cli', 'whole words only')
  // A rule for a lane that is not set up is skipped.
  assert.equal(ruleRoute('fix my code', new Set(['claude-cli']), env).lane, 'claude-cli')
  assert.equal(ruleRoute('x'.repeat(50) + ' ' + 'y '.repeat(30), new Set(['claude-cli', 'antigravity']), { MONDAY_LONG_INPUT: '40' }).lane, 'antigravity')
})
