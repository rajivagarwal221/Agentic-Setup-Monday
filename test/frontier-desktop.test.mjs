import assert from 'node:assert/strict'
import { test } from 'node:test'
import { frontierDesktopTurn } from '../bridge/frontier-desktop.mjs'
import { route, ruleRoute } from '../bridge/router.mjs'

test('computer requests preserve the selected lane, including restricted lanes', async () => {
  const env = { PATH: '', MONDAY_DESKTOP_ACTIONS: '1' }
  const fetcher = async () => { throw new Error('offline') }
  for (const override of ['claude-cli', 'antigravity', 'codex-cli', 'hermes', 'local', 'free']) {
    const decision = await route('Open Calculator', { override, env, fetcher })
    assert.equal(decision.lane, override)
  }
})

test('the CLI desktop bridge rejects other lanes before requesting approval', async () => {
  for (const lane of ['local', 'hermes', 'free']) {
    await assert.rejects(frontierDesktopTurn({ lane }), /no desktop access/)
  }
})

for (const lane of ['codex-cli', 'antigravity']) {
  test(lane + ' executes only an approved command and receives its result', async () => {
    const action = { tool: 'run_shell', args: { command: 'echo monday-desktop-test' } }
    let calls = 0
    const run = async (chosen, prompt) => {
      assert.equal(chosen, lane)
      if (calls++ === 0) return { text: '```json\n' + JSON.stringify(action) + '\n```' }
      assert.match(prompt, /"result":"monday-desktop-test"/)
      return { text: 'Command completed.' }
    }
    const approve = async (name, args) => {
      assert.equal(name, action.tool)
      assert.deepEqual(args, action.args)
      return true
    }
    const reply = await frontierDesktopTurn({ lane, prompt: 'Run the test command.', run, approve })
    assert.equal(reply.text, 'Command completed.')
    calls = 0
    await assert.rejects(frontierDesktopTurn({ lane, prompt: 'Run it.', run, approve: async () => false }), /declined/)
    assert.equal(calls, 1)
  })
}

test('Auto chooses a frontier model for each task independently', async () => {
  const env = { PATH: '', MONDAY_DESKTOP_ACTIONS: '1' }
  const fetcher = async () => { throw new Error('offline') }
  for (const [task, expected] of [['Open my Chrome tab', 'antigravity'], ['Run git status', 'codex-cli']]) {
    assert.equal((await route(task, { override: 'auto', env, fetcher })).lane, expected)
  }
  const available = new Set(['claude-cli', 'antigravity', 'codex-cli'])
  assert.equal(ruleRoute('Debug this function', available, env).lane, 'codex-cli')
  assert.equal(ruleRoute('Summarize the web page', available, env).lane, 'antigravity')
})
