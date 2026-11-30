import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { classifyLink, PARTIAL, createHandoffs, mimeOf } from '../bridge/handoffs.mjs'
import { openState } from '../bridge/state.mjs'
import { validatePlan } from '../bridge/plans.mjs'
import { listOutputs, deleteOutput } from '../bridge/outputs.mjs'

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

    // A pasted text answer is stored as an output, shown, and closes the handoff.
    const done = h.result(made.id, 'Here is your caption.')
    assert.equal(done.status, 'done')
    const item = frames.find((f) => f.type === 'output_item')?.item
    assert.equal(item.content, 'Here is your caption.')
    assert.equal(item.lane, 'chatgpt')
    assert.equal(listOutputs()[0].text, 'Here is your caption.')
    deleteOutput(item.id)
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
    // Stored in place as an output; the HUD gets a link, not the bytes.
    const out = frames.find((f) => f.type === 'output_item').item
    assert.equal(out.type, 'image')
    assert.equal(out.content, `/outputs/file/${out.id}`)
    assert.equal(out.prompt, 'Logo for ONJI')
    assert.equal(listOutputs()[0].file, dest)
    const after = h.get(made.id)
    assert.equal(after.status, 'done')
    assert.equal(after.files[0].name, 'onji-logo.png')
    deleteOutput(out.id)
    assert.equal(existsSync(dest), false)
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
    for (let i = 0; i < 40 && !frames.some((f) => f.type === 'output_item'); i++) await new Promise((r) => setTimeout(r, 200))
    const out = frames.filter((f) => f.type === 'output_item')
    assert.equal(out.length, 1)
    assert.equal(out[0].item.name, 'poster.png')
    deleteOutput(out[0].item.id)
  } finally {
    rmSync(dl, { recursive: true, force: true })
  }
})

test('the ChatGPT app handoff pastes (never Enter), and falls back to the browser when it cannot', async () => {
  await openState(':memory:')
  for (const pastes of [true, false]) {
    const frames = []
    const opened = []
    const pasted = []
    const dl = mkdtempSync(join(tmpdir(), 'monday-desk-'))
    try {
      const h = createHandoffs({
        broadcast: (f) => frames.push(f),
        downloadsDir: dl,
        opener: (u) => opened.push(u),
        copier: async () => {},
        paster: async (app) => (pasted.push(app), pastes),
        watchers: false,
      })
      const made = await h.create({ app: 'chatgpt_desktop', prompt: 'Draft a reply' })
      assert.deepEqual(pasted, ['ChatGPT'])
      if (pastes) {
        assert.deepEqual(opened, [], 'nothing opened when the app took the paste')
        assert.ok(frames.some((f) => f.type === 'toast' && /press Enter there/.test(f.text)))
      } else {
        assert.deepEqual(opened, ['https://chatgpt.com/'])
        assert.match(made.note, /opened in the browser instead/)
      }
      // A copied chatgpt.com link belongs to the desktop handoff too.
      assert.equal(h.link(made.id, 'https://chatgpt.com/c/abc').chat_link_kind, 'private')
    } finally {
      rmSync(dl, { recursive: true, force: true })
    }
  }
})
