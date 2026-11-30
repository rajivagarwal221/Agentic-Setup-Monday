import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHandoffs } from '../bridge/handoffs.mjs'
import { openState } from '../bridge/state.mjs'

function harness() {
  const frames = []
  const opened = []
  const dl = mkdtempSync(join(tmpdir(), 'monday-img-'))
  const h = createHandoffs({
    broadcast: (f) => frames.push(f),
    downloadsDir: dl,
    opener: (url) => opened.push(url),
    copier: async () => {},
    watchers: false,
  })
  const kept = []
  const done = () => {
    for (const p of kept) rmSync(p, { force: true })
    rmSync(dl, { recursive: true, force: true })
  }
  return { h, frames, opened, dl, kept, done }
}

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

test('an image job takes only images; a PDF goes to a general handoff instead', async () => {
  await openState(':memory:')
  const t = harness()
  try {
    const general = await t.h.create({ app: 'chatgpt', prompt: 'Write a brochure' })
    const image = await t.h.create({ app: 'gemini', prompt: 'A logo', kind: 'image' })
    writeFileSync(join(t.dl, 'brochure.pdf'), 'pdf')
    writeFileSync(join(t.dl, 'logo.png'), PNG)
    t.kept.push(t.h.importFile(join(t.dl, 'brochure.pdf')))
    t.kept.push(t.h.importFile(join(t.dl, 'logo.png')))
    assert.equal(t.h.get(general.id).files[0].name, 'brochure.pdf')
    assert.equal(t.h.get(image.id).files[0].name, 'logo.png')
    assert.equal(t.h.get(image.id).files[0].source, 'gemini')
    // Done with an image but no chat link: nudged to add one.
    assert.ok(t.frames.some((f) => f.type === 'toast' && /Add the chat link\?/.test(f.text)))
  } finally {
    t.done()
  }
})

test('pasted images attach; non-images are refused on an image job', async () => {
  await openState(':memory:')
  const t = harness()
  try {
    const job = await t.h.create({ app: 'chatgpt', prompt: 'Poster', kind: 'image' })
    const after = t.h.attachData(job.id, 'shot.png', `data:image/png;base64,${PNG.toString('base64')}`)
    assert.equal(after.status, 'done')
    assert.equal(after.files[0].source, 'paste')
    t.kept.push(after.files[0].path)
    assert.ok(existsSync(after.files[0].path))
    assert.throws(() => t.h.attachData(job.id, 'notes.txt', 'data:text/plain;base64,aGk='), /only takes images/)
    assert.throws(() => t.h.attachData(job.id, 'x.png', 'javascript:alert(1)'), /not a file/)
  } finally {
    t.done()
  }
})

test('a version can move to the right job, and Canva finishing adds a Canva version', async () => {
  await openState(':memory:')
  const t = harness()
  try {
    const a = await t.h.create({ app: 'chatgpt', prompt: 'Cat', kind: 'image', group: 'g1' })
    const b = await t.h.create({ app: 'gemini', prompt: 'Cat', kind: 'image', group: 'g1' })
    writeFileSync(join(t.dl, 'cat.png'), PNG)
    t.kept.push(t.h.importFile(join(t.dl, 'cat.png')))
    // One of the pair got it; move it to the other, as you would if the guess was wrong.
    const [holder, other] = t.h.get(a.id).files.length ? [a, b] : [b, a]
    assert.equal(t.h.get(holder.id).files.length, 1)
    t.h.moveFile(holder.id, 0, other.id)
    assert.equal(t.h.get(other.id).files[0].name, 'cat.png')
    assert.equal(t.h.get(holder.id).status, 'waiting')

    // Finishing in Canva: the next download belongs to that job, even with another one waiting.
    await t.h.finishInCanva(other.id)
    assert.equal(t.h.get(other.id).finishing, 'canva')
    assert.equal(t.opened.at(-1), 'https://www.canva.com/')
    writeFileSync(join(t.dl, 'cat-final.png'), PNG)
    t.kept.push(t.h.importFile(join(t.dl, 'cat-final.png')))
    const done = t.h.get(other.id)
    assert.equal(done.files.length, 2)
    assert.equal(done.files[1].source, 'canva')
    assert.equal(done.finishing, null)
  } finally {
    t.done()
  }
})

test('re-run makes a new job with the same prompt; delete forgets the job only', async () => {
  await openState(':memory:')
  const t = harness()
  try {
    const job = await t.h.create({ app: 'chatgpt', prompt: 'Sunset', kind: 'image' })
    const again = await t.h.rerun(job.id)
    assert.notEqual(again.id, job.id)
    assert.equal(again.prompt, 'Sunset')
    assert.equal(again.kind, 'image')
    assert.equal(t.h.remove(job.id), true)
    assert.throws(() => t.h.get(job.id), /no handoff/)
    assert.ok(t.frames.some((f) => f.type === 'handoff_removed' && f.id === job.id))
  } finally {
    t.done()
  }
})

test("a job's file is served only from inside the outputs folder", async () => {
  await openState(':memory:')
  const t = harness()
  try {
    const job = await t.h.create({ app: 'gemini', prompt: 'Tree', kind: 'image' })
    const after = t.h.attachData(job.id, 'tree.png', `data:image/png;base64,${PNG.toString('base64')}`)
    t.kept.push(after.files[0].path)
    assert.equal(t.h.filePath(job.id, 0).mime, 'image/png')
    assert.throws(() => t.h.filePath(job.id, 5), /no such file/)
  } finally {
    t.done()
  }
})
