import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { classifyLink, PARTIAL, createHandoffs, mimeOf } from '../bridge/handoffs.mjs'
import { openState } from '../bridge/state.mjs'
import { validatePlan } from '../bridge/plans.mjs'

test('only exact app chat links are recognised, and their kind', () => {
  assert.deepEqual(classifyLink('https://chatgpt.com/c/abc-123'), { app: 'chatgpt', kind: 'private', url: 'https://chatgpt.com/c/abc-123' })
  assert.equal(classifyLink('https://chatgpt.com/share/xyz').kind, 'share')
  assert.equal(classifyLink('https://gemini.google.com/app/1f2e').app, 'gemini')
  assert.equal(classifyLink('https://g.co/gemini/share/abc').kind, 'share')
  assert.equal(classifyLink('https://claude.ai/chat/0b1c').app, 'claude_web')
  assert.equal(classifyLink('https://www.canva.com/design/DAF1/edit').app, 'canva')
  for (const bad of ['https://chatgpt.com.evil.io/c/abc', 'http://chatgpt.com/c/abc', 'my password hunter2', 'https://example.com/c/abc', 'https://chatgpt.com/c/abc extra'])
    assert.equal(classifyLink(bad), null, bad)
})

test('partial downloads are skipped', () => {
  for (const n of ['photo.png.crdownload', 'x.part', 'a.tmp', '~$doc.docx', '.hidden', 'desktop.ini']) assert.ok(PARTIAL.test(n), n)
  for (const n of ['photo.png', 'report.pdf']) assert.ok(!PARTIAL.test(n), n)
  assert.equal(mimeOf('a.PNG'), 'image/png')
})

test('a plan handoff step must name a known app', () => {
  const v = validatePlan([{ id: 1, tool: 'handoff', inputs: { app: 'midjourney', prompt: 'x' }, expected: 'x', on_failure: 'stop' }])
  assert.match(v.errors.join(), /unknown app "midjourney"/)
})

function harness() {
  const frames = []
  const opened = []
  const copied = []
  const dl = mkdtempSync(join(tmpdir(), 'monday-dl-'))
  const h = createHandoffs({
    broadcast: (f) => frames.push(f),
    downloadsDir: dl,
    opener: (url) => opened.push(url),
    copier: async (t) => copied.push(t),
    clipboardWatch: false,
  })
  return { h, frames, opened, copied, dl }
}

test('a handoff copies the prompt, opens the app and waits; nothing is sent', async () => {
  await openState(':memory:')
  const { h, frames, opened, copied, dl } = harness()
  try {
    const made = await h.create({ app: 'chatgpt', prompt: 'A watercolour of Marine Drive at dusk' })
    assert.equal(made.status, 'waiting')
    assert.deepEqual(copied, ['A watercolour of Marine Drive at dusk'])
    assert.deepEqual(opened, ['https://chatgpt.com/'])
    assert.ok(frames.some((f) => f.type === 'toast' && /Paste it into ChatGPT/.test(f.text)))
    await assert.rejects(h.create({ app: 'midjourney', prompt: 'x' }), /unknown app/)

    // A copied or typed chat link attaches; a foreign link is refused.
    assert.equal(h.link(made.id, 'https://chatgpt.com/share/abc').chat_link_kind, 'share')
    assert.throws(() => h.link(made.id, 'https://evil.example/c/abc'), /not a ChatGPT/)

    // A pasted text answer goes to Outputs and closes the handoff.
    const done = h.result(made.id, 'Here is your caption.')
    assert.equal(done.status, 'done')
    assert.ok(frames.some((f) => f.type === 'output' && f.output.text === 'Here is your caption.' && f.output.lane === 'chatgpt'))
  } finally {
    rmSync(dl, { recursive: true, force: true })
  }
})

test('a file downloaded while a handoff waits is copied to outputs and linked', async () => {
  await openState(':memory:')
  const { h, frames, dl } = harness()
  try {
    const made = await h.create({ app: 'gemini', prompt: 'Logo for ONJI' })
    writeFileSync(join(dl, 'onji-logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]))
    const dest = h.importFile(join(dl, 'onji-logo.png'))
    assert.ok(dest && existsSync(dest))
    assert.deepEqual([...readFileSync(dest)], [0x89, 0x50, 0x4e, 0x47, 1, 2, 3])
    const out = frames.find((f) => f.type === 'output_file')
    assert.equal(out.file.type, 'image')
    assert.match(out.file.content, /^data:image\/png;base64,/)
    assert.equal(out.file.prompt, 'Logo for ONJI')
    const after = h.get(made.id)
    assert.equal(after.status, 'done')
    assert.equal(after.files[0].name, 'onji-logo.png')
    rmSync(dest)
    // With nothing waiting, downloads are left alone.
    writeFileSync(join(dl, 'other.pdf'), 'x')
    assert.equal(h.importFile(join(dl, 'other.pdf')), null)
  } finally {
    rmSync(dl, { recursive: true, force: true })
  }
})

test('the Downloads watcher picks up a finished download by itself', async () => {
  await openState(':memory:')
  const { h, frames, dl } = harness()
  try {
    await h.create({ app: 'canva', prompt: 'Poster' })
    await new Promise((r) => setTimeout(r, 200))
    writeFileSync(join(dl, 'poster.png.crdownload'), 'partial')
    writeFileSync(join(dl, 'poster.png'), Buffer.from([1, 2, 3, 4]))
    for (let i = 0; i < 40 && !frames.some((f) => f.type === 'output_file'); i++) await new Promise((r) => setTimeout(r, 200))
    const out = frames.filter((f) => f.type === 'output_file')
    assert.equal(out.length, 1)
    assert.equal(out[0].file.name, 'poster.png')
    rmSync(join(out[0].file.path ?? '', ''), { force: true })
  } finally {
    rmSync(dl, { recursive: true, force: true })
  }
})
