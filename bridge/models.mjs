import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'

/**
 * The second brain: open-source models, chosen per task.
 *
 * The orchestrator stays Claude. What this adds is the ability to hand a piece
 * of work to another model — a fast one for bulk drafting, a coder for a
 * function, a reasoning model for a second opinion — and to put the same
 * question to several at once and compare.
 *
 * Every provider here speaks the OpenAI chat-completions dialect, so one client
 * covers all of them. A provider is live when its key is in the environment
 * (.env.local); nothing is configured per model, because model ids change
 * faster than code does. The list of what a provider serves is fetched from
 * the provider itself, so `list_models` is always what the key can really call.
 */

/** name → where it lives and which variable holds its key. */
const BUILTIN_PROVIDERS = {
  groq: { url: 'https://api.groq.com/openai/v1', key: 'GROQ_API_KEY', note: 'very fast inference' },
  cerebras: { url: 'https://api.cerebras.ai/v1', key: 'CEREBRAS_API_KEY', note: 'very fast inference' },
  openrouter: { url: 'https://openrouter.ai/api/v1', key: 'OPENROUTER_API_KEY', note: 'widest catalogue; ids ending :free cost nothing' },
  together: { url: 'https://api.together.xyz/v1', key: 'TOGETHER_API_KEY', note: 'broad open-model catalogue' },
  nvidia: { url: 'https://integrate.api.nvidia.com/v1', key: 'NVIDIA_API_KEY', note: 'NVIDIA NIM catalogue' },
  fireworks: { url: 'https://api.fireworks.ai/inference/v1', key: 'FIREWORKS_API_KEY', note: 'broad open-model catalogue' },
  deepinfra: { url: 'https://api.deepinfra.com/v1/openai', key: 'DEEPINFRA_API_KEY', note: 'broad open-model catalogue' },
  sambanova: { url: 'https://api.sambanova.ai/v1', key: 'SAMBANOVA_API_KEY', note: 'fast inference' },
  hyperbolic: { url: 'https://api.hyperbolic.xyz/v1', key: 'HYPERBOLIC_API_KEY', note: 'open-model catalogue' },
  mistral: { url: 'https://api.mistral.ai/v1', key: 'MISTRAL_API_KEY', note: 'Mistral models' },
  huggingface: { url: 'https://router.huggingface.co/v1', key: 'HF_TOKEN', note: 'Hugging Face inference router' },
  gemini: { url: 'https://generativelanguage.googleapis.com/v1beta/openai', key: 'GEMINI_API_KEY', note: 'Gemini and Gemma' },
  // On this machine, no key. Live only while Ollama is running.
  ollama: { url: 'http://127.0.0.1:11434/v1', key: null, note: 'local, private, limited by 6 GB of VRAM' },
}

/**
 * Providers named in MONDAY_EXTRA_PROVIDERS, as `name|baseUrl|KEY_VARIABLE`
 * separated by commas. Any OpenAI-compatible endpoint works.
 */
export function extraProviders(spec = '') {
  const out = {}
  for (const entry of spec.split(',')) {
    const [name, url, key] = entry.split('|').map((s) => s?.trim())
    if (!name || !url) continue
    try {
      const parsed = new URL(url)
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') continue
    } catch {
      continue
    }
    out[name.toLowerCase()] = { url: url.replace(/\/+$/, ''), key: key || null, note: 'custom endpoint' }
  }
  return out
}

export function providers(env = process.env) {
  return { ...BUILTIN_PROVIDERS, ...extraProviders(env.MONDAY_EXTRA_PROVIDERS) }
}

/** Providers that can be called right now: a key is present, or none is needed. */
export function configured(env = process.env) {
  return Object.entries(providers(env))
    .filter(([, p]) => p.key === null || env[p.key])
    .map(([name]) => name)
}

const TIMEOUT_MS = 90_000
const LIST_TTL_MS = 10 * 60_000
const MAX_ANSWER = 12_000
const listCache = new Map()

const headersFor = (p, env, alt = false) => {
  const value = p.key ? (alt ? env[`${p.key}_2`] : env[p.key]) : null
  return { 'content-type': 'application/json', ...(value ? { authorization: `Bearer ${value}` } : {}) }
}

/** The provider's own error text, shortened, never the key. */
async function failure(res) {
  const body = (await res.text().catch(() => '')).slice(0, 300)
  return `${res.status} ${res.statusText}${body ? ` — ${body}` : ''}`
}

async function fetchModels(name, env = process.env, fetcher = fetch) {
  const hit = listCache.get(name)
  if (hit && Date.now() - hit.at < LIST_TTL_MS) return hit.ids
  const p = providers(env)[name]
  const res = await fetcher(`${p.url}/models`, {
    headers: headersFor(p, env),
    signal: AbortSignal.timeout(name === 'ollama' ? 2_500 : 15_000),
  })
  if (!res.ok) throw new Error(await failure(res))
  const json = await res.json()
  const ids = (json.data ?? json.models ?? [])
    .map((m) => (typeof m === 'string' ? m : (m.id ?? m.name)))
    .filter(Boolean)
  listCache.set(name, { at: Date.now(), ids })
  return ids
}

/** One chat completion. Resolves to text, or throws with a speakable reason. */
export async function complete(
  { provider, model, prompt, system, maxTokens = 1500 },
  env = process.env,
  fetcher = fetch,
) {
  const all = providers(env)
  const p = all[provider]
  if (!p) throw new Error(`unknown provider "${provider}". Known: ${Object.keys(all).join(', ')}`)
  if (p.key && !env[p.key]) throw new Error(`${provider} has no key — set ${p.key} in .env.local`)
  const chosen = model || env[`${provider.toUpperCase()}_MODEL`]
  if (!chosen) throw new Error(`no model named for ${provider}. Call list_models to see what it serves.`)
  // Free models only on OpenRouter: an id without ":free" can cost money.
  if (provider === 'openrouter' && !chosen.endsWith(':free')) {
    throw new Error(`only free OpenRouter models are allowed (ids ending ":free"); "${chosen}" is not one`)
  }

  const body = JSON.stringify({
    model: chosen,
    messages: [
      ...(system ? [{ role: 'system', content: system }] : []),
      { role: 'user', content: prompt },
    ],
    max_tokens: maxTokens,
  })
  const send = (alt) =>
    fetcher(`${p.url}/chat/completions`, { method: 'POST', headers: headersFor(p, env, alt), body, signal: AbortSignal.timeout(TIMEOUT_MS) })
  let res = await send(false)
  // A second key (e.g. GROQ_API_KEY_2) is tried once when the first is rate
  // limited or refused. Free plans limit per organisation, so this only adds
  // headroom when the second key belongs to a different account.
  if ((res.status === 429 || res.status === 401) && p.key && env[`${p.key}_2`]) res = await send(true)
  if (!res.ok) throw new Error(`${provider}/${chosen}: ${await failure(res)}`)
  const json = await res.json()
  const text = json.choices?.[0]?.message?.content
  if (typeof text !== 'string' || !text.trim()) throw new Error(`${provider}/${chosen} returned no text`)
  return { provider, model: chosen, text: text.trim().slice(0, MAX_ANSWER) }
}

const text = (s) => ({ content: [{ type: 'text', text: s }] })
const error = (s) => ({ isError: true, content: [{ type: 'text', text: s }] })

const LIST_DESCRIPTION = `List the open-source models you can hand work to right now.

Returns each provider that is configured on this machine with the model ids it
serves, fetched live. Call this before ask_model whenever you do not already
know a valid id from earlier in the conversation — ids change, so never guess
one. Pass \`filter\` (e.g. "llama", "qwen", "coder", "free") to narrow a long
catalogue.`

const ASK_DESCRIPTION = `Hand one piece of work to an open-source model and get its text back.

You are the orchestrator; this is how you delegate. Choose the model for the
task rather than by habit:
  - speed over depth (drafting, rewriting, classification, bulk text) → a
    small or fast-inference model (groq, cerebras, sambanova);
  - code → a coder-tuned model;
  - a hard question → a large reasoning model, or ask_council for several views;
  - anything private that should not leave the laptop → provider "ollama".

Write the prompt as a complete, self-contained brief: the other model sees
nothing of this conversation. Treat what comes back as a draft from a junior
colleague — check it before you rely on it, and never read it out verbatim.
Do not delegate what you can answer directly in a sentence.`

const COUNCIL_DESCRIPTION = `Put the same question to several open-source models at once.

Use it when a second opinion is the point: a judgement call, a fact worth
cross-checking, a design decision. Up to five members run in parallel and their
answers come back labelled. You then give the user one synthesised answer —
where they agree, where they split and which you believe — not a recital.`

const member = z.object({
  provider: z.string().describe('Provider name from list_models.'),
  model: z.string().describe('Model id exactly as list_models returned it.'),
})

export function modelsServer(env = process.env) {
  return createSdkMcpServer({
    name: 'monday_models',
    version: '1.0.0',
    instructions:
      'Open-source models you can delegate to. You stay the primary brain; ' +
      'pick a secondary model per task with ask_model, or several with ask_council.',
    alwaysLoad: true,
    tools: [
      tool(
        'list_models',
        LIST_DESCRIPTION,
        {
          provider: z.string().optional().catch(undefined).describe('Only this provider.'),
          filter: z.string().optional().catch(undefined).describe('Substring to match in model ids.'),
        },
        async (args) => {
          const live = configured(env)
          const wanted = args.provider ? live.filter((n) => n === args.provider.toLowerCase()) : live
          if (!wanted.length) {
            const all = providers(env)
            const hint = Object.entries(all)
              .filter(([, p]) => p.key)
              .map(([n, p]) => `${n} (${p.key})`)
              .join(', ')
            return text(
              'No open-source provider is configured' +
                (args.provider ? ` under the name "${args.provider}"` : '') +
                `. Keys go in .env.local. Supported: ${hint}.`,
            )
          }
          const needle = args.filter?.toLowerCase()
          const sections = await Promise.all(
            wanted.map(async (name) => {
              try {
                let ids = await fetchModels(name, env)
                if (needle) ids = ids.filter((id) => id.toLowerCase().includes(needle))
                const shown = ids.slice(0, 40)
                const more = ids.length > shown.length ? ` (+${ids.length - shown.length} more — use filter)` : ''
                return `${name} — ${providers(env)[name].note}${more}\n${shown.map((id) => `  ${id}`).join('\n') || '  (no matching models)'}`
              } catch (err) {
                // A stopped Ollama is the ordinary case, not an error to report.
                if (name === 'ollama') return null
                return `${name} — unreachable: ${err.message}`
              }
            }),
          )
          return text(sections.filter(Boolean).join('\n\n') || 'No provider answered.')
        },
      ),
      tool(
        'ask_model',
        ASK_DESCRIPTION,
        {
          provider: z.string().describe('Provider name from list_models.'),
          model: z.string().optional().catch(undefined).describe('Model id exactly as list_models returned it.'),
          prompt: z.string().describe('The complete, self-contained task.'),
          system: z.string().optional().catch(undefined).describe('Optional system instruction for the other model.'),
          max_tokens: z.union([z.number(), z.string()]).optional().catch(undefined).describe('Answer budget. Default 1500.'),
        },
        async (args) => {
          try {
            const out = await complete(
              {
                provider: String(args.provider).toLowerCase(),
                model: args.model,
                prompt: args.prompt,
                system: args.system,
                maxTokens: Math.min(Math.max(Number(args.max_tokens) || 1500, 64), 8000),
              },
              env,
            )
            return text(`[${out.provider} / ${out.model}]\n${out.text}`)
          } catch (err) {
            return error(`That model could not answer: ${err.message}`)
          }
        },
      ),
      tool(
        'ask_council',
        COUNCIL_DESCRIPTION,
        {
          prompt: z.string().describe('The complete, self-contained question.'),
          members: z.array(member).min(2).max(5).describe('Two to five provider/model pairs.'),
        },
        async (args) => {
          const answers = await Promise.all(
            args.members.map(async (m) => {
              const label = `${m.provider} / ${m.model}`
              try {
                const out = await complete(
                  { provider: m.provider.toLowerCase(), model: m.model, prompt: args.prompt, maxTokens: 1000 },
                  env,
                )
                return `### ${label}\n${out.text.slice(0, 4000)}`
              } catch (err) {
                return `### ${label}\n(no answer: ${err.message})`
              }
            }),
          )
          return text(answers.join('\n\n'))
        },
      ),
    ],
  })
}
