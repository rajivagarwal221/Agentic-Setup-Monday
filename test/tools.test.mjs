import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { shellAllowed, readablePath, writablePath, checkStep, runTool, OUTPUTS_DIR } from '../bridge/tools.mjs'
import { validatePlan } from '../bridge/plans.mjs'
import { createPlans } from '../bridge/planrun.mjs'
import { openState } from '../bridge/state.mjs'

test('read-only commands are allowed; chaining and changes are not', () => {
  for (const c of ['git status', 'git log --oneline -5', 'git diff HEAD~1', 'dir', 'Get-ChildItem C:\\Users', 'node --version', 'npm test', 'ollama list'])
    assert.equal(shellAllowed(c), true, c)
  for (const c of ['git status; Remove-Item x', 'git push', 'Remove-Item notes.txt', 'npm install left-pad', 'dir | Out-File a', 'echo $(whoami)', 'git log > out.txt'])
    assert.equal(shellAllowed(c), false, c)
  assert.equal(shellAllowed('make docs', { MONDAY_SHELL_ALLOW: 'make docs' }), true)
})

test('reads stay inside the allowed folders and never return secrets', () => {
  const dir = mkdtempSync(join(tmpdir(), 'monday-roots-'))
  const env = { MONDAY_FILE_ROOTS: dir }
  try {
    writeFileSync(join(dir, 'notes.md'), 'hello')
    writeFileSync(join(dir, '.env'), 'KEY=x')
    assert.ok(readablePath(join(dir, 'notes.md'), env).endsWith('notes.md'))
    assert.throws(() => readablePath(join(dir, '.env'), env), /secret/)
    assert.throws(() => readablePath(join(dir, '..', 'elsewhere.txt'), env), /outside/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('writes only land in the outputs folder', () => {
  assert.ok(writablePath('reports/a.md').startsWith(OUTPUTS_DIR))
  assert.throws(() => writablePath('../../bridge/server.mjs'), /outside/)
  assert.throws(() => writablePath('C:\\Windows\\x.txt'), /outside/)
})

test('a shell step off the allowlist needs the tick, and the validator says so', () => {
  const step = { id: 1, tool: 'run_shell', inputs: { command: 'Remove-Item old.log' }, expected: 'x', on_failure: 'stop' }
  assert.match(checkStep(step), /not on the allowlist/)
  assert.equal(checkStep({ ...step, confirmed: true }), null)
  const v = validatePlan([step], checkStep)
  assert.equal(v.ok, false)
  assert.match(v.errors.join(), /Allow this command/)
})

test('tools run: list, read, write and an allowlisted command', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'monday-tools-'))
  const env = { MONDAY_FILE_ROOTS: dir }
  try {
    writeFileSync(join(dir, 'a.txt'), 'alpha')
    writeFileSync(join(dir, 'b.pdf'), 'x')
    const listed = await runTool({ id: 1, tool: 'list_dir' }, { path: dir, glob: '*.txt' }, { env })
    assert.match(listed, /a\.txt/)
    assert.doesNotMatch(listed, /b\.pdf/)
    assert.equal(await runTool({ id: 2, tool: 'read_file' }, { path: join(dir, 'a.txt') }, { env }), 'alpha')
    const name = `test-${Date.now()}.md`
    await runTool({ id: 3, tool: 'write_file' }, { path: name, content: '# hi' })
    assert.equal(readFileSync(join(OUTPUTS_DIR, name), 'utf8'), '# hi')
    rmSync(join(OUTPUTS_DIR, name))
    assert.match(await runTool({ id: 4, tool: 'run_shell' }, { command: 'node --version' }), /^v\d+/)
    await assert.rejects(runTool({ id: 5, tool: 'run_shell' }, { command: 'git push' }), /allowlist/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('plans from the planner or Hermes never arrive with a command pre-allowed', async () => {
  await openState(':memory:')
  const jobs = { run: async () => ({ text: 'ok' }), saveOutput: () => 1, recordTool: async (_m, fn) => fn() }
  const plans = createPlans({ jobs, broadcast: () => {}, claudeModel: 'm' })
  const p = plans.propose({
    task: 't',
    steps: [{ id: 1, tool: 'run_shell', inputs: { command: 'Remove-Item old.log' }, expected: 'x', on_failure: 'stop', confirmed: true }],
  })
  assert.equal(p.steps[0].confirmed, undefined)
  assert.equal(p.validation.ok, false)
  // Ticked by the person on the approval screen, it passes.
  const ticked = plans.update(p.id, [{ ...p.steps[0], confirmed: true }])
  assert.equal(ticked.validation.ok, true)
})

test('output folders use the local date, not UTC', async () => {
  const { dayFolder } = await import('../bridge/tools.mjs')
  const d = new Date(2026, 11, 1, 1, 30) // 01:30 local time on 1 December
  assert.equal(dayFolder(d), '2026-12-01')
})

test('the browser tool never reaches this machine or the local network', async () => {
  const { hostBlocked } = await import('../bridge/browser.mjs')
  for (const h of ['localhost', 'api.localhost', '127.0.0.1', '10.1.2.3', '192.168.0.10', '169.254.1.1', '[::1]', 'nas.local'])
    assert.equal(hostBlocked(h), true, h)
  for (const h of ['example.com', 'en.wikipedia.org', '8.8.8.8']) assert.equal(hostBlocked(h), false, h)
  assert.match(checkStep({ id: 1, tool: 'browse_url', inputs: { url: 'http://127.0.0.1:8787/health' } }), /blocked host/)
  assert.equal(checkStep({ id: 1, tool: 'browse_url', inputs: { url: 'https://example.com' } }), null)
})
