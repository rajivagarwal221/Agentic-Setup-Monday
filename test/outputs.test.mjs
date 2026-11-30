import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { openState } from '../bridge/state.mjs'
import { saveOutput, saveReplyOutput, publicOutput, outputFile, deleteOutput, listOutputs, searchOutputs, patchOutput, titleFrom } from '../bridge/outputs.mjs'
import { OUTPUTS_DIR } from '../bridge/tools.mjs'

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

test('a reply is stored in SQLite and as a .md file, code if it has a fence', async () => {
  await openState(':memory:')
  const row = saveReplyOutput({ prompt: 'How?', text: '## Steps\nRun ```npm test```', lane: 'claude-cli', model: 'm' })
  try {
    assert.equal(row.type, 'code')
    assert.equal(row.title, 'Steps')
    assert.ok(row.file.startsWith(OUTPUTS_DIR) && row.file.endsWith('.md'))
    assert.equal(readFileSync(row.file, 'utf8'), '## Steps\nRun ```npm test```')
    const pub = publicOutput(row)
    assert.equal(pub.content, '## Steps\nRun ```npm test```')
    assert.equal(searchOutputs('npm test')[0].id, row.id)
    assert.equal(patchOutput(row.id, { notes: 'checked', file: 'C:/evil' }).notes, 'checked')
    assert.equal(listOutputs()[0].file, row.file, 'patch cannot move the file')
  } finally {
    deleteOutput(row.id)
  }
  assert.equal(existsSync(row.file), false)
  assert.equal(saveReplyOutput({ prompt: 'x', text: '   ' }), null)
})

test('an image arrives as a data URL, is kept as bytes, and is served by URL', async () => {
  await openState(':memory:')
  const row = saveOutput({ type: 'image', title: 'Logo', prompt: 'p', content: `data:image/png;base64,${PNG.toString('base64')}`, name: 'logo.png' })
  try {
    assert.deepEqual([...readFileSync(row.file)], [...PNG])
    assert.equal(publicOutput(row, 'http://127.0.0.1:8787').content, `http://127.0.0.1:8787/outputs/file/${row.id}`)
    assert.equal(outputFile(row.id).mime, 'image/png')
    assert.throws(() => saveOutput({ type: 'image', title: 'bad', content: 'javascript:alert(1)' }), /data: URL/)
  } finally {
    deleteOutput(row.id)
  }
})

test('a file already in data/outputs is recorded in place, not copied', async () => {
  await openState(':memory:')
  const dir = join(OUTPUTS_DIR, 'test-inplace')
  mkdirSync(dir, { recursive: true })
  const p = join(dir, 'download.png')
  writeFileSync(p, PNG)
  try {
    const row = saveOutput({ type: 'image', title: 'download.png', path: p, mime: 'image/png', name: 'download.png' })
    assert.equal(row.file, p)
    // A path outside data/outputs is not trusted as a location.
    assert.throws(() => saveOutput({ type: 'file', title: 'x', path: 'C:/Windows/win.ini' }), /data: URL/)
    deleteOutput(row.id)
    assert.equal(existsSync(p), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('importing the same output twice keeps one, with its id and date', async () => {
  await openState(':memory:')
  const o = { id: 'abc-123', type: 'text', title: 'Old note', prompt: 'p', content: 'kept', created: 1_700_000_000_000 }
  const a = saveOutput(o)
  const b = saveOutput(o)
  try {
    assert.equal(a.id, 'abc-123')
    assert.equal(a.created, 1_700_000_000_000)
    assert.equal(listOutputs().length, 1)
    assert.equal(b.file, a.file)
  } finally {
    deleteOutput('abc-123')
  }
})

test('titles come from the first meaningful line', () => {
  assert.equal(titleFrom('\n\n# Hello *world*'), 'Hello world')
  assert.equal(titleFrom(''), 'Untitled')
})
