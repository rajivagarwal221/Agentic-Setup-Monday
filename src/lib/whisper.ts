/**
 * Speech to text, entirely in the browser (phase 9).
 *
 * Whisper through transformers.js — the same ONNX runtime Kokoro already uses
 * for speech out — on WebGPU when the browser has it (your RTX 3050 does the
 * work) and WASM on the CPU when it does not. No key, no cloud, nothing you
 * say leaves the laptop. The cost is a one-time model download (about 80 MB
 * for the default whisper-base.en), cached by the browser afterwards, and
 * fetched during boot so the first question is not waiting on it.
 *
 * It slots into the same voice-activity pipeline as ElevenLabs Scribe: the
 * VAD cuts your speech into segments, each segment comes here, the text goes
 * on exactly as Scribe's would.
 */

import { WHISPER_LANGUAGE, WHISPER_MODEL } from '../config'

type Transcriber = (
  audio: Float32Array,
  opts?: Record<string, unknown>,
) => Promise<{ text?: string } | { text?: string }[]>

let pipe: Transcriber | null = null
let loading: Promise<Transcriber | null> | null = null
let failed = false
let progress = 0
export let device: 'webgpu' | 'wasm' | '' = ''
export let lastError = ''

export const loadProgress = () => progress
export const isReady = () => pipe !== null
export const isUnavailable = () => failed

/** Whisper hears at 16 kHz, mono. */
const RATE = 16_000

/**
 * Loads the model once. Tries WebGPU first, then the CPU. Resolves to null
 * (and latches) if neither works, so the caller can fall back.
 */
export function load(): Promise<Transcriber | null> {
  if (pipe) return Promise.resolve(pipe)
  if (failed) return Promise.resolve(null)
  if (loading) return loading
  loading = (async () => {
    const { pipeline } = await import('@huggingface/transformers')
    const onProgress = (p: { status?: string; progress?: number }) => {
      if (p.status === 'progress' && typeof p.progress === 'number') progress = Math.min(0.99, p.progress / 100)
    }
    const hasGpu = typeof navigator !== 'undefined' && 'gpu' in navigator
    const attempts: { device: 'webgpu' | 'wasm'; dtype: Record<string, string> | string }[] = [
      ...(hasGpu ? [{ device: 'webgpu' as const, dtype: { encoder_model: 'fp32', decoder_model_merged: 'q4' } }] : []),
      { device: 'wasm', dtype: 'q8' },
    ]
    for (const a of attempts) {
      try {
        const p = (await pipeline('automatic-speech-recognition', WHISPER_MODEL, {
          device: a.device,
          dtype: a.dtype as never,
          progress_callback: onProgress,
        })) as unknown as Transcriber
        pipe = p
        device = a.device
        progress = 1
        return p
      } catch (err) {
        lastError = String((err as Error)?.message ?? err)
        console.warn(`[monday] Whisper on ${a.device} failed: ${lastError}`)
      }
    }
    failed = true
    return null
  })()
  return loading
}

/**
 * Mixes channels down to mono and resamples to 16 kHz by linear
 * interpolation. Plenty for speech, and exported for tests.
 */
export function toMono16k(channels: Float32Array[], rate: number): Float32Array {
  if (channels.length === 0) return new Float32Array(0)
  const len = channels[0].length
  const mono = new Float32Array(len)
  for (const ch of channels) for (let i = 0; i < len; i++) mono[i] += ch[i] / channels.length
  if (rate === RATE) return mono
  const out = new Float32Array(Math.max(1, Math.round((len * RATE) / rate)))
  const step = rate / RATE
  for (let i = 0; i < out.length; i++) {
    const x = i * step
    const j = Math.floor(x)
    const f = x - j
    out[i] = (mono[j] ?? 0) * (1 - f) + (mono[j + 1] ?? mono[j] ?? 0) * f
  }
  return out
}

/** Decodes a recorded segment (webm/opus from the VAD) into 16 kHz mono samples. */
async function decode(blob: Blob): Promise<Float32Array> {
  const ctx = new AudioContext()
  try {
    const buf = await ctx.decodeAudioData(await blob.arrayBuffer())
    const channels = Array.from({ length: buf.numberOfChannels }, (_, i) => buf.getChannelData(i))
    return toMono16k(channels, buf.sampleRate)
  } finally {
    void ctx.close()
  }
}

/**
 * One segment to text. Throws when Whisper is unavailable, so the caller
 * reports it like any other transcription failure.
 */
export async function transcribe(blob: Blob): Promise<string> {
  const p = await load()
  if (!p) throw new Error(`Whisper is unavailable: ${lastError || 'it could not start'}`)
  const audio = await decode(blob)
  if (audio.length < RATE * 0.25) return '' // under a quarter of a second: nothing said
  const multilingual = !/\.en$/.test(WHISPER_MODEL)
  const out = await p(audio, {
    ...(multilingual ? { task: 'transcribe', ...(WHISPER_LANGUAGE ? { language: WHISPER_LANGUAGE } : {}) } : {}),
    chunk_length_s: 30,
  })
  const text = Array.isArray(out) ? out.map((o) => o.text ?? '').join(' ') : (out.text ?? '')
  // Whisper's habit on silence or noise: a bracketed tag or a stock phrase.
  return /^\s*[[(].*[\])]\s*$/.test(text) ? '' : text.trim()
}
