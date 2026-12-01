import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { llamaConfig, llamaArgs, localBackend, proxy } from '../bridge/llama.mjs'

function fakeData() {
  const data = mkdtempSync(join(tmpdir(), 'monday-llama-'))
  mkdirSync(join(data, 'llama', 'b1'), { recursive: true })
  writeFileSync(join(data, 'llama', 'b1', 'llama-server.exe'), '')
  mkdirSync(join(data, 'models'))
  writeFileSync(join(data, 'models', 'LFM3-1.7B-Q4_K_M.gguf'), '')
  return data
}

test('finds llama-server and the model under data/ on its own', () => {
  const data = fakeData()
  const cfg = llamaConfig({}, data)
  assert.match(cfg.exe, /llama-server\.exe$/)
  assert.match(cfg.model, /LFM3-1\.7B-Q4_K_M\.gguf$/)
  assert.equal(cfg.alias, 'lfm3-1.7b')
  assert.equal(cfg.port, 8790)
  assert.equal(cfg.ctx, 65536)
  assert.equal(cfg.idleMs, 600_000)
  assert.equal(llamaConfig({ MONDAY_LLAMA_CTX: '8192', MONDAY_LLAMA_PORT: '9000' }, data).ctx, 8192)
})

test('no server or no model means no local model', () => {
  const empty = mkdtempSync(join(tmpdir(), 'monday-llama-'))
  assert.equal(llamaConfig({}, empty), null)
})

test('the command line binds to this machine, one slot, no web page, no thinking by default', () => {
  const cfg = llamaConfig({}, fakeData())
  const args = llamaArgs(cfg, 'secret')
  const at = (flag) => args[args.indexOf(flag) + 1]
  assert.equal(at('--host'), '127.0.0.1')
  assert.equal(at('-np'), '1')
  assert.equal(at('-c'), '65536')
  assert.equal(at('--api-key'), 'secret')
  assert.equal(at('-ctk'), 'q8_0')
  assert.deepEqual(JSON.parse(at('--chat-template-kwargs')), { enable_thinking: false })
  assert.ok(args.includes('--no-ui'))
  assert.ok(!args.includes('-t'), 'threads are left to llama.cpp unless set')
})

test('Ollama only when asked for, or when nothing is set up', () => {
  assert.equal(localBackend({ MONDAY_LOCAL_BACKEND: 'ollama' }), 'ollama')
  // The test data dir is empty, so there is no llama.cpp model to use.
  assert.equal(localBackend({}), 'ollama')
})

test('the /v1 endpoint says plainly when no model is set up', async () => {
  let status = 0
  let body = ''
  const res = { writeHead: (s) => (status = s), end: (b) => (body = b), headersSent: false }
  await proxy({ url: '/v1/models', method: 'GET', headers: {} }, res, {})
  assert.equal(status, 503)
  assert.match(JSON.parse(body).error.message, /no local model/)
})
