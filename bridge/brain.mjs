import { lanes } from './router.mjs'
import { complete } from './models.mjs'
import { localBackend, chat as llamaChat } from './llama.mjs'
import { runCliLane } from './clis.mjs'
import {
  MEMORY_KINDS,
  memoryWords,
  putMemory,
  getMemory,
  patchMemory,
  deleteMemory,
  listMemories,
  markRecalled,
  putEpisode,
  getEpisode,
  listEpisodes,
  getMeta,
  setMeta,
} from './state.mjs'

/**
 * Monday's brain: what it knows about you, kept between conversations.
 *
 * A conversation used to start from nothing. Now four things happen:
 *
 *   recall    Before a lane answers, the few memories that bear on what you
 *             just said go into its context, with the rules you set and the
 *             handful of things that matter most. The agent's session keeps
 *             what it was told, so each memory reaches it once per
 *             conversation; the stateless lanes get theirs every turn.
 *   digest    After a few minutes of quiet, every ten exchanges, and when you
 *             close the HUD, the cheapest lane that can think reads the
 *             conversation and files what is worth keeping: people, projects,
 *             preferences, decisions, and every correction as a rule. Each
 *             conversation also gets a short summary, an episode.
 *   reflect   About once a day, while you are away, it merges duplicates,
 *             drops what is stale, re-weighs importance and notes patterns
 *             that only show across conversations. Small things nobody ever
 *             needed fade after sixty days on their own.
 *   commands  "Remember that …" and "forget …" act at once, before the lane
 *             answers, and the lane is told what was done so its reply is true.
 *
 * Everything lives in data/monday.db (memories, episodes) and is shown, edited
 * and deleted on the Memory page. Nothing that looks like a password, key or
 * card number is kept. All of it runs locally; the only model calls are the
 * digest and the reflection, on the cheapest lane available.
 */

const IDLE_MS = () => Number(process.env.MONDAY_BRAIN_IDLE_MS) || 180_000
const DIGEST_EVERY = 10
const REFLECT_EVERY_MS = 20 * 3600_000
const REFLECT_CHECK_MS = 30 * 60_000
const DECAY_MS = 60 * 24 * 3600_000
const MAX_BUFFER = 30

/** Text that must never become a memory: keys, card numbers, passwords. Exported for tests. */
export const SECRET =
  /\b(sk-[\w-]{10,}|gsk_[\w-]{10,}|AIza[\w-]{10,}|ghp_\w{10,}|hf_\w{10,}|xox[bp]-[\w-]{10,})|\b(?:\d[ -]?){13,19}\b|\b(password|passcode|pin|otp)\b\s*(is|was|:)/i

/** `text` without the sentences that look secret. Exported for tests. */
export function withoutSecrets(text) {
  return String(text ?? '')
    .split(/(?<=[.!?])\s+/)
    .filter((s) => !SECRET.test(s))
    .join(' ')
    .trim()
}

const clip = (s, n) => {
  const t = String(s ?? '')
  return t.length > n ? `${t.slice(0, n)}…` : t
}
const tidy = (s, max = 280) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, max)

/**
 * "my co-founder Riya" as Monday would write it down: "Their co-founder
 * Riya". Only the first person turns; everything else stays as you said it.
 * Exported for tests.
 */
export function aboutThem(said) {
  const swaps = [
    [/\bI am\b/gi, 'they are'],
    [/\bI'm\b/gi, "they're"],
    [/\bI've\b/gi, "they've"],
    [/\bI'd\b/gi, "they'd"],
    [/\bI'll\b/gi, "they'll"],
    [/\bI was\b/gi, 'they were'],
    [/\bI\b/g, 'they'],
    [/\bmyself\b/gi, 'themselves'],
    [/\bmine\b/gi, 'theirs'],
    [/\bmy\b/gi, 'their'],
    [/\bme\b/gi, 'them'],
    [/\bour\b/gi, 'their'],
    [/\bwe\b/gi, 'they'],
  ]
  let t = String(said)
  for (const [re, to] of swaps) t = t.replace(re, to)
  return t.charAt(0).toUpperCase() + t.slice(1)
}

const overlap = (a, b) => {
  const B = new Set(b)
  let n = 0
  for (const w of new Set(a)) if (B.has(w)) n++
  return n
}
const alike = (a, b) => {
  const A = new Set(a)
  const B = new Set(b)
  const shared = overlap(A, B)
  const union = A.size + B.size - shared
  return union ? shared / union : 0
}
const wordsOf = (m) => m.words.split(' ').filter(Boolean)

/** "earlier today", "yesterday evening", "on Tuesday", "on 3 November". Exported for tests. */
export function ago(ts, now = Date.now()) {
  const d = new Date(ts)
  const n = new Date(now)
  const mins = Math.round((now - ts) / 60_000)
  if (mins < 60) return mins <= 1 ? 'a moment ago' : `${mins} minutes ago`
  const part = d.getHours() < 12 ? 'morning' : d.getHours() < 17 ? 'afternoon' : 'evening'
  const day = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime()
  const days = Math.round((day(n) - day(d)) / 86_400_000)
  if (days === 0) return `this ${part}`
  if (days === 1) return `yesterday ${part}`
  if (days < 7) return `on ${d.toLocaleDateString('en-GB', { weekday: 'long' })}`
  return `on ${d.toLocaleDateString('en-GB', { day: 'numeric', month: 'long' })}`
}

/** Memories that bear on `text`, best first, without marking them recalled. */
function related(text, all, limit) {
  const q = memoryWords(text)
  if (!q.length) return []
  return all
    .map((m) => {
      const w = wordsOf(m)
      const shared = overlap(q, w)
      return { m, score: shared ? shared / Math.sqrt(w.length || 1) + m.importance * 0.05 : 0 }
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((x) => x.m)
}

/** JSON out of a model's text: fences and chatter around it are dropped. */
function parseJson(text) {
  const s = String(text ?? '')
  const a = s.indexOf('{')
  const b = s.lastIndexOf('}')
  if (a === -1 || b <= a) throw new Error('the model did not answer with JSON')
  return JSON.parse(s.slice(a, b + 1))
}

const KINDS_HEARD = MEMORY_KINDS.filter((k) => k !== 'pattern')

/**
 * The local model's standing instruction. A small model (LFM3 1.7B) given only
 * "answer with JSON" returned no memories at all from a conversation Claude
 * found three in; told plainly what counts, it found all three. Measured
 * 2026-12-01 on LFM3-1.7B-Q4_K_M.
 */
const LOCAL_SYSTEM =
  'You extract long-term memories about the user from a conversation. Every fact the user states about their life, ' +
  'work, people, plans or preferences is a memory. Every correction of how the assistant behaves is a memory of kind ' +
  '"rule". Never write the same fact twice. An empty list is only right for pure small talk. Answer with the JSON object only.'

export const DIGEST_SCHEMA = {
  type: 'object',
  properties: {
    summary: { type: 'string' },
    topics: { type: 'array', items: { type: 'string' }, maxItems: 6 },
    memories: {
      type: 'array',
      maxItems: 12,
      items: {
        type: 'object',
        properties: {
          kind: { type: 'string', enum: KINDS_HEARD },
          text: { type: 'string' },
          keywords: { type: 'string' },
          importance: { type: 'integer', minimum: 1, maximum: 5 },
          replaces: { type: 'integer', description: 'id of the remembered item this updates, or 0' },
        },
        required: ['kind', 'text', 'keywords', 'importance', 'replaces'],
        additionalProperties: false,
      },
    },
    outdated: { type: 'array', items: { type: 'integer' } },
  },
  required: ['summary', 'topics', 'memories', 'outdated'],
  additionalProperties: false,
}

export const REFLECT_SCHEMA = {
  type: 'object',
  properties: {
    merge: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          ids: { type: 'array', items: { type: 'integer' } },
          kind: { type: 'string', enum: MEMORY_KINDS },
          text: { type: 'string' },
          keywords: { type: 'string' },
          importance: { type: 'integer', minimum: 1, maximum: 5 },
        },
        required: ['ids', 'kind', 'text', 'keywords', 'importance'],
        additionalProperties: false,
      },
    },
    drop: { type: 'array', items: { type: 'integer' } },
    importance: {
      type: 'array',
      items: {
        type: 'object',
        properties: { id: { type: 'integer' }, importance: { type: 'integer', minimum: 1, maximum: 5 } },
        required: ['id', 'importance'],
        additionalProperties: false,
      },
    },
    patterns: {
      type: 'array',
      maxItems: 3,
      items: {
        type: 'object',
        properties: {
          text: { type: 'string' },
          keywords: { type: 'string' },
          importance: { type: 'integer', minimum: 1, maximum: 5 },
        },
        required: ['text', 'keywords', 'importance'],
        additionalProperties: false,
      },
    },
  },
  required: ['merge', 'drop', 'importance', 'patterns'],
  additionalProperties: false,
}

const line = (m) => `#${m.id} [${m.kind}, importance ${m.importance}${m.source === 'you' ? ', set by them' : ''}] ${m.text}`

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december']

/**
 * The first date written in a memory ("Friday 4 December 2026", "December 4,
 * 2026", "2026-12-04"), as local midnight, or null. The digest writes dates
 * as dates, never "tomorrow", which is what makes this possible. Exported for tests.
 */
export function dateIn(text) {
  const t = String(text ?? '').toLowerCase()
  let m = /\b(\d{4})-(\d{2})-(\d{2})\b/.exec(t)
  if (m) return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime()
  const mon = `(${MONTHS.join('|')})`
  m = new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+${mon}\\s+(\\d{4})\\b`).exec(t)
  if (m) return new Date(Number(m[3]), MONTHS.indexOf(m[2]), Number(m[1])).getTime()
  m = new RegExp(`\\b${mon}\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s+(\\d{4})\\b`).exec(t)
  if (m) return new Date(Number(m[3]), MONTHS.indexOf(m[1]), Number(m[2])).getTime()
  return null
}

/** Memories whose date falls between today and a week from now, soonest first. Exported for tests. */
export function dueSoon(memories, now = Date.now(), days = 7) {
  const today = new Date(now)
  const start = new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime()
  const end = start + days * 86_400_000
  return memories
    .map((m) => ({ m, at: dateIn(m.text) }))
    .filter((x) => x.at !== null && x.at >= start && x.at <= end)
    .sort((a, b) => a.at - b.at)
    .map((x) => x.m)
}

/** What the bridge records as the "question" of a turn Monday opened itself. */
export const OPENER_MARK = '(Monday opened the conversation)'

const OPENER_GAP_MS = 4 * 3600_000
const OPENER_LOOKBACK_MS = 14 * 86_400_000

/**
 * Whether Monday should speak first when you switch it on, and what it should
 * have in mind. Null means stay quiet: nothing open, nothing due, or it already
 * opened a conversation in the last four hours (a friend who greets you every
 * time you walk past is not a friend). Exported for tests.
 */
export function openerPlan({ session = null, now = Date.now(), env = process.env } = {}) {
  if (/^(0|off|false|no)$/i.test(String(env.MONDAY_OPENER ?? ''))) return null
  if (now - Number(getMeta('last_opener') ?? 0) < OPENER_GAP_MS) return null
  const last = listEpisodes(3).find((e) => e.session !== session && now - e.ended < OPENER_LOOKBACK_MS) ?? null
  const due = dueSoon(listMemories(1000), now)
  if (!last && !due.length) return null
  const lines = [
    '[Monday speaks first. They have just switched you on and have not said anything yet.',
    'Greet them in one or two short spoken sentences, the way a friend who remembers would.',
    'If something below is open or coming up, bring up the one that matters most and offer one concrete next step, as your one question.',
    'Do not list things, do not mention memory or notes, and ask at most one question.]',
  ]
  if (due.length) lines.push(`Coming up: ${due.slice(0, 3).map((m) => m.text).join(' / ')}`)
  if (last) lines.push(`Your last conversation, ${ago(last.ended, now)}: ${last.summary}`)
  lines.push(`It is ${new Date(now).toLocaleString('en-GB', { weekday: 'long', hour: 'numeric', minute: '2-digit' })} now.`)
  return { instruction: lines.join('\n'), due: due.map((m) => m.text), last: last?.summary ?? null }
}

/** The digest prompt. Exported for tests. */
export function digestPrompt(transcript, known, previous, today = new Date()) {
  return `You are the long-term memory of Monday, a personal voice assistant that talks with one person. Below is part of a conversation between them. Decide what is worth remembering about this person for future conversations, the way a thoughtful friend would.

Keep:
- who they are: their work, studies and situation
- people in their life and work: names, roles, how they relate to them
- projects, goals, plans, deadlines and decisions
- preferences, likes, dislikes, habits and routines
- how they want Monday to behave. Any correction or complaint ("no, I meant", "don't do that", "too long", "stop asking") becomes kind "rule", written as an instruction to Monday (for example "Stop suggesting paid tools").

Skip:
- small talk and one-off questions with no lasting meaning (a definition, the weather, a quick sum)
- anything Monday said that the person did not confirm
- passwords, keys, card or account numbers and other secrets
- guesses: only what the person said or clearly showed

Write each memory as one short sentence that still makes sense months from now. Leave out the subject when it is clearly them (for example "Prefers tea to coffee", "Meera is their manager"). Write dates as dates, never "tomorrow". keywords: three to eight words someone might use later when this memory matters, including names and related words that are not in the sentence. importance: 5 central to who they are, or a rule they set; 4 an active project, a person close to them or a strong preference; 3 useful context; 2 minor; 1 trivia. A conversation usually yields between zero and five memories, and zero is a fine answer. replaces is 0 for a new memory.

Already remembered, possibly related. Do not repeat these. If the conversation updates or corrects one, return the new version with replaces set to its id. If it shows one is no longer true and nothing replaces it, put its id in outdated.
${known.length ? known.map(line).join('\n') : '(nothing related yet)'}

summary: two or three sentences on what the conversation was about and anything left open or promised, written for Monday to read before the next conversation.${previous ? `\nEarlier in this same conversation it was summarised as: "${previous.summary}". Write the summary for the whole conversation.` : ''}

Today is ${today.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })}.

Conversation:
${transcript}`
}

/** The reflection prompt. Exported for tests. */
export function reflectPrompt(memories, episodes) {
  return `You are the long-term memory of Monday, a personal voice assistant that talks with one person. Below is everything Monday remembers about them, and summaries of recent conversations. Tidy it the way memory settles overnight.

- merge: memories that say the same thing or belong together become one better sentence. List all their ids.
- drop: memories that are trivial, covered by another memory, or plainly no longer true. Never drop a rule or anything set by them. When unsure, keep it.
- importance: change a memory's importance when the conversations show it matters more or less than marked.
- patterns: at most three new observations that only show across several memories or conversations: habits, recurring needs, what they usually want from Monday, when they tend to work. Each must be supported by at least two items below. Do not restate anything already listed.

Return empty lists when nothing needs changing.

Memories:
${memories.map(line).join('\n')}

Recent conversations:
${episodes.length ? episodes.map((e) => `- ${new Date(e.ended).toLocaleDateString('en-GB')}: ${e.summary}`).join('\n') : '(none yet)'}`
}

/**
 * Files a digest's answer: new memories, updates, outdated ones removed, and
 * the episode. Validates everything the model sent. Exported for tests.
 */
export function applyDigest(out, { session, started, turns, known, heard = null }) {
  const knownIds = new Set(known.map((m) => m.id))
  const result = { added: [], updated: [], removed: [], episode: null, dropped: [] }
  const all = listMemories(1000)
  // Grounding: a memory must share at least one word with what the person
  // actually said. Measured 2026-12-01: the local model filed the prompt's own
  // examples ("Riya is their co-founder") and Monday's own lines as facts
  // about you from a conversation in which you said nothing.
  const said = heard === null ? null : new Set(memoryWords(heard))
  for (const raw of Array.isArray(out?.memories) ? out.memories : []) {
    const text = tidy(raw?.text)
    if (text.length < 3 || SECRET.test(text) || SECRET.test(String(raw?.keywords ?? ''))) continue
    if (said && !memoryWords(text).some((w) => said.has(w))) {
      result.dropped.push(text)
      continue
    }
    const kind = KINDS_HEARD.includes(raw?.kind) ? raw.kind : 'fact'
    const importance = Math.min(5, Math.max(1, Math.round(Number(raw?.importance) || 3)))
    const keywords = tidy(raw?.keywords).slice(0, 160)
    const replaces = Number(raw?.replaces)
    const cur = replaces && knownIds.has(replaces) ? getMemory(replaces) : null
    // What you set yourself is never rewritten by a model: an update to it is
    // filed as a new memory beside it. A rule stays a rule when updated.
    if (cur && cur.source !== 'you') {
      result.updated.push(
        patchMemory(replaces, { kind: cur.kind === 'rule' ? 'rule' : kind, text, keywords, importance: Math.max(importance, cur.importance) }),
      )
      continue
    }
    // A model that ignores "do not repeat these" still must not double a memory.
    const w = memoryWords(`${text} ${keywords}`)
    const twin = all.find((m) => m.text.toLowerCase() === text.toLowerCase() || (m.kind === kind && alike(w, wordsOf(m)) >= 0.8))
    if (twin) {
      if (importance > twin.importance) result.updated.push(patchMemory(twin.id, { importance }))
      continue
    }
    const m = putMemory({ kind, text, keywords, importance, source: 'conversation', session })
    all.push(m)
    result.added.push(m)
  }
  for (const id of Array.isArray(out?.outdated) ? out.outdated : []) {
    const m = knownIds.has(Number(id)) ? getMemory(Number(id)) : null
    // Rules and what you set are never deleted by a digest, as in reflection.
    if (!m || m.kind === 'rule' || m.source === 'you') continue
    if (!result.updated.some((u) => u?.id === m.id) && deleteMemory(m.id)) result.removed.push(m)
  }
  // A summary is read back into every later conversation, so a sentence that
  // looks like a password, key or card number is left out of it.
  const summary = withoutSecrets(tidy(out?.summary, 900))
  if (summary) {
    // Not .map(tidy): map passes the index as tidy's length limit, which cut
    // the first topic to nothing and the second to one letter.
    const topics = (Array.isArray(out?.topics) ? out.topics : [])
      .map((t) => tidy(t, 60))
      .filter((t) => t && !SECRET.test(t))
      .slice(0, 6)
    result.episode = putEpisode({ session, summary, topics, turns, started })
  }
  result.updated = result.updated.filter(Boolean)
  return result
}

/** Files a reflection's answer. Rules and what you set are never dropped. Exported for tests. */
export function applyReflection(out) {
  const result = { merged: 0, dropped: 0, reweighed: 0, patterns: [] }
  const touched = new Set()
  for (const g of Array.isArray(out?.merge) ? out.merge : []) {
    const ids = [...new Set((g?.ids ?? []).map(Number))].filter((id) => !touched.has(id) && getMemory(id))
    const text = tidy(g?.text)
    if (ids.length < 2 || text.length < 3 || SECRET.test(text)) continue
    const rows = ids.map(getMemory)
    const keep = rows.find((r) => r.source === 'you') ?? rows[0]
    patchMemory(keep.id, {
      text,
      kind: MEMORY_KINDS.includes(g.kind) ? g.kind : keep.kind,
      keywords: tidy(g.keywords).slice(0, 160),
      importance: Math.max(...rows.map((r) => r.importance), Math.min(5, Math.max(1, Number(g.importance) || 3))),
      source: rows.some((r) => r.source === 'you') ? 'you' : keep.source,
    })
    for (const r of rows) {
      touched.add(r.id)
      if (r.id !== keep.id) deleteMemory(r.id)
    }
    result.merged++
  }
  const total = listMemories(2000).length
  const cap = Math.max(3, Math.floor(total / 4))
  for (const id of Array.isArray(out?.drop) ? out.drop : []) {
    if (result.dropped >= cap) break
    const m = getMemory(Number(id))
    if (!m || touched.has(m.id) || m.kind === 'rule' || m.source === 'you') continue
    deleteMemory(m.id)
    touched.add(m.id)
    result.dropped++
  }
  for (const x of Array.isArray(out?.importance) ? out.importance : []) {
    const m = getMemory(Number(x?.id))
    const v = Math.min(5, Math.max(1, Math.round(Number(x?.importance))))
    if (!m || touched.has(m.id) || !v || v === m.importance) continue
    patchMemory(m.id, { importance: v })
    result.reweighed++
  }
  const all = listMemories(2000)
  for (const p of (Array.isArray(out?.patterns) ? out.patterns : []).slice(0, 3)) {
    const text = tidy(p?.text)
    if (text.length < 3 || SECRET.test(text)) continue
    const w = memoryWords(`${text} ${p.keywords ?? ''}`)
    if (all.some((m) => alike(w, wordsOf(m)) >= 0.7)) continue
    const m = putMemory({
      kind: 'pattern',
      text,
      keywords: tidy(p.keywords).slice(0, 160),
      importance: Math.min(5, Math.max(1, Number(p.importance) || 3)),
      source: 'reflection',
    })
    all.push(m)
    result.patterns.push(m)
  }
  return result
}

/** Small things nobody ever needed fade: importance 1 or 2, never recalled, sixty days old. */
export function fade(now = Date.now()) {
  let n = 0
  for (const m of listMemories(5000)) {
    if (m.importance <= 2 && m.recalled === 0 && m.source !== 'you' && m.kind !== 'rule' && now - m.created > DECAY_MS) {
      if (deleteMemory(m.id)) n++
    }
  }
  return n
}

const REMEMBER = /^(?:please\s+)?(?:remember|don'?t forget|keep in mind|make a note)(?:\s+that)?[,:]?\s+(?!when\b|what\b|who\b|where\b|how\b|if\b)(.{3,}?)[.!]?$/i
const FORGET = /^(?:please\s+)?forget\s+(?:about\s+)?(.+?)[.!]?$/i

/**
 * "Remember that …" and "forget …", acted on at once. Returns null when the
 * text is not one, otherwise { action, items, note } where note tells the lane
 * what was done. Exported for tests.
 */
export function memoryCommand(text, session = null, now = Date.now()) {
  const t = String(text ?? '')
    .trim()
    .replace(/^(?:(?:hey|ok|okay)\s+)?monday[,!.]?\s+/i, '')
  if (t.endsWith('?')) return null
  let m = REMEMBER.exec(t)
  if (m) {
    const body = tidy(m[1])
    if (SECRET.test(body)) {
      return { action: 'refused', items: [], note: 'They asked you to remember something that looks like a password, key or card number. It was NOT kept; say so in a few words.' }
    }
    const kind = /\b(i (?:prefer|like|love|hate|don'?t like|can'?t stand)|always|never)\b/i.test(body) ? 'preference' : 'fact'
    const row = putMemory({ kind, text: aboutThem(body), importance: 4, source: 'you', session })
    return { action: 'remembered', items: [row], note: `You have just stored this in long-term memory: "${body}". Acknowledge it in a few words.` }
  }
  m = FORGET.exec(t)
  if (!m) return null
  const what = m[1].trim()
  if (/^(everything|all of it|all that|it all)$/i.test(what)) {
    return { action: 'kept', items: [], note: 'They asked you to forget everything. Nothing was deleted: wiping all memory is done on the Memory page, with a confirmation. Tell them that in one sentence.' }
  }
  let victims = []
  if (/^(that|it|this|what i (?:just )?said)$/i.test(what)) {
    const newest = listMemories(5000).sort((a, b) => b.created - a.created)[0]
    if (newest && now - newest.created < 15 * 60_000) victims = [newest]
  } else {
    const q = memoryWords(what)
    victims = q.length
      ? listMemories(5000)
          .map((r) => ({ r, shared: overlap(q, wordsOf(r)) }))
          .filter((x) => x.shared >= 1 && x.shared / q.length >= 0.5)
          .sort((a, b) => b.shared - a.shared)
          .slice(0, 3)
          .map((x) => x.r)
      : []
  }
  for (const v of victims) deleteMemory(v.id)
  return {
    action: 'forgot',
    items: victims,
    note: victims.length
      ? `You have just deleted from long-term memory: ${victims.map((v) => `"${v.text}"`).join('; ')}. Confirm in a few words.`
      : 'They asked you to forget something, but nothing in long-term memory matched. Say so in one sentence.',
  }
}

/**
 * The brain. `structured(prompt, schema)` is the Claude structured-output call
 * (jobs.structured), used when no cheaper lane can think. `record(turn, type,
 * data)` writes an Activity event; `broadcast(msg)` reaches every open HUD.
 */
export function createBrain({
  structured = null,
  record = () => {},
  broadcast = () => {},
  env = process.env,
  fetcher = fetch,
  lanesFn = lanes,
  runCli = runCliLane,
  timers = true,
} = {}) {
  const buffers = new Map()
  let reflecting = false
  let lastActivity = 0
  /** Bumped by forgetAll: work started before a wipe must not write after it. */
  let generation = 0

  const changed = () => broadcast({ type: 'brain_changed' })
  const note = (type, data) => record(`brain-${Date.now().toString(36)}`, type, data)

  /** One model call that must answer with JSON. Cheapest lane first, Claude last. */
  async function think(prompt, schema) {
    const choice = String(env.MONDAY_BRAIN_LANE || 'auto').toLowerCase()
    if (choice !== 'claude-cli') {
      const list = await lanesFn({ env, fetcher }).catch(() => [])
      const pick = (id) => list.find((l) => l.id === id && l.available)
      const lane = choice === 'auto' ? (pick('local') ?? pick('free')) : pick(choice)
      if (lane?.id === 'antigravity' || lane?.id === 'codex-cli') {
        // Gemini (through Antigravity) or Codex: one read-only CLI run that
        // must answer with the JSON object alone.
        try {
          const r = await runCli(
            lane.id,
            `${prompt}\n\nAnswer with one JSON object only, no prose and no code fence, matching this JSON schema:\n${JSON.stringify(schema)}`,
            { env },
          )
          return { out: parseJson(r.text), lane: lane.id }
        } catch (err) {
          console.warn(`[monday] brain: ${lane.id} could not think (${String(err?.message ?? err).slice(0, 120)}); using Claude`)
        }
      } else if (lane?.id === 'local' && localBackend(env) === 'llama') {
        try {
          // Grammar-constrained: the model can only produce JSON matching the schema.
          const r = await llamaChat(
            { system: LOCAL_SYSTEM, prompt, maxTokens: 1500, schema },
            env,
          )
          return { out: parseJson(r.text), lane: 'local' }
        } catch (err) {
          console.warn(`[monday] brain: the local model could not think (${String(err?.message ?? err).slice(0, 120)})`)
          if (choice !== 'auto') throw err
        }
      } else if (lane) {
        try {
          const [provider, model] =
            lane.id === 'local' ? ['ollama', lane.model] : [String(lane.model).split('/')[0], String(lane.model).split('/').slice(1).join('/')]
          const r = await complete(
            {
              provider,
              model,
              system: `Answer with one JSON object only, no prose and no code fence, matching this JSON schema:\n${JSON.stringify(schema)}`,
              prompt,
              maxTokens: 1500,
            },
            env,
            fetcher,
          )
          return { out: parseJson(r.text), lane: lane.id }
        } catch (err) {
          console.warn(`[monday] brain: ${lane.id} could not think (${String(err?.message ?? err).slice(0, 120)})`)
          if (choice !== 'auto') throw err
        }
      } else if (choice !== 'auto') {
        console.warn(`[monday] brain: MONDAY_BRAIN_LANE is ${choice}, which is not available right now; using Claude`)
      }
    }
    if (!structured) throw new Error('no lane can think right now')
    return { out: await structured(prompt, schema), lane: 'claude-cli' }
  }

  /**
   * What goes in front of a turn. `given` (a Set of memory ids) is for the
   * agent's session, which keeps what it was told: each memory goes in once.
   * Stateless lanes pass none and get the rules and core every turn.
   * `first` adds the last conversation's summary; `note` reports a command.
   */
  function recall(text, { given = null, first = false, session = null, note: said = '' } = {}) {
    lastActivity = Date.now()
    let all
    try {
      all = listMemories(1000)
    } catch {
      return { block: '', ids: [] }
    }
    // Keyed by id and last edit, so a memory edited on the Memory page (or a
    // new one that reuses a cleared id) reaches the agent's session again.
    const seenKey = (m) => `${m.id}@${m.updated ?? m.created ?? 0}`
    const fresh = (m) => !given || !given.has(seenKey(m))
    // Every rule, every turn: a rule left out is a rule broken.
    const rules = all.filter((m) => m.kind === 'rule')
    const core = all.filter((m) => m.kind !== 'rule' && m.importance >= 5).slice(0, 6)
    const rest = all.filter((m) => m.kind !== 'rule' && m.importance < 5)
    const chosen = [...rules, ...core, ...related(text, rest, 6)].filter(fresh)
    let last = null
    if (first) last = listEpisodes(3).find((e) => e.session !== session) ?? null
    if (!chosen.length && !last && !said) return { block: '', ids: [] }
    const ids = chosen.map((m) => m.id)
    markRecalled(ids)
    for (const m of chosen) given?.add(seenKey(m))
    const lines = chosen.map((m) => `- ${m.kind === 'rule' ? 'Rule they set: ' : ''}${m.text}`)
    const block = [
      '[Memory, from earlier conversations with this person. Use it the way a friend would: only when it helps, without listing it or announcing that you remember.]',
      ...lines,
      last ? `Your last conversation, ${ago(last.ended)}: ${last.summary}` : '',
      said ? `Just now: ${said}` : '',
      '[End of memory]',
    ]
      .filter(Boolean)
      .join('\n')
    return { block, ids }
  }

  /** "Remember …" / "forget …": acts now, records it, and returns the note for the lane. */
  function command(text, session) {
    let r
    try {
      r = memoryCommand(text, session)
    } catch (err) {
      console.warn('[monday] brain command failed:', err?.message ?? err)
      return null
    }
    if (!r) return null
    if (r.items.length) changed()
    return r
  }

  /** Hands one finished exchange to the brain. */
  function observe(session, q, a) {
    if (!q || !a) return
    lastActivity = Date.now()
    const b = buffers.get(session) ?? { turns: [], started: Date.now(), total: 0, timer: null, busy: false }
    buffers.set(session, b)
    b.turns.push({ q, a })
    b.total++
    if (b.turns.length > MAX_BUFFER) b.turns.splice(0, b.turns.length - MAX_BUFFER)
    clearTimeout(b.timer)
    if (b.turns.length >= DIGEST_EVERY) void digest(session)
    else if (timers) {
      b.timer = setTimeout(() => void digest(session), IDLE_MS())
      b.timer.unref?.()
    }
  }

  /** Reads what was said since the last digest and files it. */
  async function digest(session) {
    const b = buffers.get(session)
    if (!b || !b.turns.length || b.busy) return null
    clearTimeout(b.timer)
    b.busy = true
    const turns = b.turns.splice(0)
    // Only what the person said can teach Monday anything about them. A
    // session where Monday spoke first and nobody answered is not filed.
    const heard = turns
      .filter((t) => t.q !== OPENER_MARK)
      .map((t) => t.q)
      .join(' ')
    if (!heard.trim()) {
      b.busy = false
      return null
    }
    const gen = generation
    try {
      const transcript = turns
        .map((t) => (t.q === OPENER_MARK ? `Monday (speaking first): ${clip(t.a, 1500)}` : `User: ${clip(t.q, 1500)}\nMonday: ${clip(t.a, 1500)}`))
        .join('\n\n')
      const known = related(heard, listMemories(1000), 30)
      const { out, lane } = await think(digestPrompt(transcript, known, getEpisode(session)), DIGEST_SCHEMA)
      // Everything was forgotten while the model was reading: file nothing.
      if (gen !== generation) return null
      const r = applyDigest(out, { session, started: b.started, turns: b.total, known, heard })
      note('memory', {
        action: 'learned',
        lane,
        added: r.added.map((m) => m.text),
        updated: r.updated.map((m) => m.text),
        removed: r.removed.map((m) => m.text),
        summary: r.episode?.summary ?? null,
      })
      changed()
      return r
    } catch (err) {
      console.warn('[monday] brain could not digest the conversation:', err?.message ?? err)
      if (gen !== generation) return null
      // Try again with the next digest, without growing forever.
      const room = MAX_BUFFER - b.turns.length
      if (room > 0) b.turns.unshift(...turns.slice(-room))
      return null
    } finally {
      b.busy = false
    }
  }

  /** The conversation is over: file what is left of it. */
  async function close(session) {
    const b = buffers.get(session)
    if (!b) return null
    clearTimeout(b.timer)
    const r = await digest(session)
    if (!b.turns.length) buffers.delete(session)
    return r
  }

  /**
   * Settles memory, at most about once a day and only while you are away,
   * unless `force` (the Memory page's button).
   */
  async function reflect({ force = false } = {}) {
    if (reflecting) return null
    const now = Date.now()
    const faded = fade(now)
    const last = Number(getMeta('last_reflection') ?? 0)
    const memories = listMemories(400)
    if (!force) {
      if (now - last < REFLECT_EVERY_MS) return null
      if (now - lastActivity < 5 * 60_000) return null
      if (memories.filter((m) => m.updated > last).length < 5) return null
    }
    if (memories.length < 3) {
      setMeta('last_reflection', now)
      return { merged: 0, dropped: 0, reweighed: 0, patterns: [], faded }
    }
    reflecting = true
    const gen = generation
    try {
      const { out, lane } = await think(reflectPrompt(memories, listEpisodes(10)), REFLECT_SCHEMA)
      if (gen !== generation) return null
      const r = { ...applyReflection(out), faded }
      setMeta('last_reflection', now)
      note('memory', { action: 'reflected', lane, merged: r.merged, dropped: r.dropped + faded, reweighed: r.reweighed, patterns: r.patterns.map((m) => m.text) })
      changed()
      return r
    } finally {
      reflecting = false
    }
  }

  if (timers) {
    const t = setInterval(() => void reflect().catch((err) => console.warn('[monday] brain reflection failed:', err?.message ?? err)), REFLECT_CHECK_MS)
    t.unref?.()
  }

  /**
   * Forget everything: the stored memories are cleared by the caller; this
   * drops what was waiting to be filed and voids any digest or reflection
   * already running, so nothing said before the wipe comes back after it.
   */
  function forgetAll() {
    generation++
    for (const b of buffers.values()) clearTimeout(b.timer)
    buffers.clear()
  }

  const lastReflection = () => Number(getMeta('last_reflection') ?? 0) || null

  /** The opener for a new conversation, or null; marks the time when there is one. */
  function opener(session) {
    let plan = null
    try {
      plan = openerPlan({ session, env })
    } catch (err) {
      console.warn('[monday] brain opener failed:', err?.message ?? err)
    }
    if (plan) setMeta('last_opener', Date.now())
    return plan
  }

  return { recall, command, observe, digest, close, reflect, think, lastReflection, opener, forgetAll }
}
