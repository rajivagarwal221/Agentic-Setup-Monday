/**
 * The bridge's memory of what happened: every session, every turn and every
 * event in it, in SQLite, so any session can be replayed and audited later.
 *
 * Uses Node's built-in `node:sqlite` (Node 22.5+), so there is no native
 * module to build on Windows. If it is missing or the file cannot be opened,
 * the bridge keeps running and simply stops recording — logging must never be
 * the reason a question goes unanswered.
 *
 * Alongside the database, every raw message the agent produced is appended to
 * logs/<session>/<lane>.jsonl, untouched, for debugging a normalizer.
 */

import { appendFile, mkdir } from 'node:fs/promises'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

const ROOT = process.env.MONDAY_DATA_DIR ?? join(import.meta.dirname, '..', 'data')
const LOGS = process.env.MONDAY_LOG_DIR ?? join(import.meta.dirname, '..', 'logs')

/** Tool results can be whole files. Kept whole in the raw log; clipped here. */
export const MAX_RESULT_CHARS = 4000

let db = null

/**
 * Opens (or creates) the database. Exported for tests, which pass ':memory:'.
 * Returns false when recording is unavailable.
 */
export async function openState(file = join(ROOT, 'monday.db')) {
  try {
    // Imported lazily: on a Node without it the rest of the bridge still runs.
    const { DatabaseSync } = await import('node:sqlite')
    if (file !== ':memory:') mkdirSync(ROOT, { recursive: true })
    db = new DatabaseSync(file)
    db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        started INTEGER NOT NULL,
        ended INTEGER,
        lane TEXT,
        model TEXT,
        agent_session TEXT
      );
      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session TEXT NOT NULL REFERENCES sessions(id),
        turn TEXT,
        parent TEXT,
        type TEXT NOT NULL,
        data TEXT NOT NULL,
        ts INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS events_session ON events(session, id);
      -- Handoffs: a prompt opened in another app, waiting for you to bring the result back.
      CREATE TABLE IF NOT EXISTS handoffs (
        id TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        data TEXT NOT NULL,
        created INTEGER NOT NULL,
        updated INTEGER NOT NULL
      );
      -- Plan memory (phase 8): plans that finished cleanly, kept so the planner
      -- can reuse or learn from them for similar tasks. words is the task's
      -- content words, for matching; uses counts how often it was reused.
      CREATE TABLE IF NOT EXISTS plan_memory (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task TEXT NOT NULL,
        words TEXT NOT NULL,
        summary TEXT,
        steps TEXT NOT NULL,
        uses INTEGER NOT NULL DEFAULT 0,
        created INTEGER NOT NULL,
        updated INTEGER NOT NULL
      );
      -- Outputs (section 6): every result, with its file under data/outputs/.
      -- text holds the words of text and code outputs, for search.
      CREATE TABLE IF NOT EXISTS outputs (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL,
        title TEXT NOT NULL,
        prompt TEXT NOT NULL DEFAULT '',
        notes TEXT,
        lane TEXT,
        model TEXT,
        mime TEXT,
        name TEXT,
        file TEXT,
        text TEXT,
        created INTEGER NOT NULL,
        updated INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS outputs_created ON outputs(created);
      -- The brain (bridge/brain.mjs): what Monday knows about you, one short
      -- sentence per row. words holds the text's and keywords' content words,
      -- for recall. source is who put it there: conversation, you, reflection.
      CREATE TABLE IF NOT EXISTS memories (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        kind TEXT NOT NULL,
        text TEXT NOT NULL,
        keywords TEXT NOT NULL DEFAULT '',
        words TEXT NOT NULL,
        importance INTEGER NOT NULL DEFAULT 3,
        source TEXT NOT NULL DEFAULT 'conversation',
        session TEXT,
        recalled INTEGER NOT NULL DEFAULT 0,
        last_recalled INTEGER,
        created INTEGER NOT NULL,
        updated INTEGER NOT NULL
      );
      -- One row per conversation: what it was about and what was left open.
      CREATE TABLE IF NOT EXISTS episodes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session TEXT UNIQUE,
        summary TEXT NOT NULL,
        topics TEXT NOT NULL DEFAULT '',
        turns INTEGER NOT NULL DEFAULT 0,
        started INTEGER NOT NULL,
        ended INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS brain_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      -- Plans: the task, its steps, every step's result, and where it got to.
      CREATE TABLE IF NOT EXISTS plans (
        id TEXT PRIMARY KEY,
        task TEXT NOT NULL,
        status TEXT NOT NULL,
        data TEXT NOT NULL,
        created INTEGER NOT NULL,
        updated INTEGER NOT NULL
      );
    `)
    return true
  } catch (err) {
    console.warn(`[monday] event log disabled: ${err?.message ?? err}`)
    db = null
    return false
  }
}

export const recording = () => db !== null

export function startSession({ lane, model }) {
  const id = randomUUID()
  try {
    db?.prepare('INSERT INTO sessions (id, started, lane, model) VALUES (?, ?, ?, ?)')
      .run(id, Date.now(), lane, model)
  } catch (err) {
    console.warn('[monday] could not record session:', err?.message ?? err)
  }
  return id
}

export function endSession(id) {
  try {
    db?.prepare('UPDATE sessions SET ended = ? WHERE id = ?').run(Date.now(), id)
  } catch {
    /* recording is best effort */
  }
}

/** The agent's own session id, from its init message, for cross-reference. */
export function linkAgentSession(id, agentSession) {
  try {
    db?.prepare('UPDATE sessions SET agent_session = ? WHERE id = ?').run(agentSession, id)
  } catch {
    /* recording is best effort */
  }
}

/**
 * Records one Monday event and returns it as the UI receives it. The row id
 * doubles as the event id, so a page that reloads its history can tell a
 * stored event from one it already heard live.
 */
export function logEvent(session, { turn = null, parent = null, type, data = {} }) {
  const ts = Date.now()
  let id = null
  try {
    const row = db
      ?.prepare('INSERT INTO events (session, turn, parent, type, data, ts) VALUES (?, ?, ?, ?, ?, ?)')
      .run(session, turn, parent, type, JSON.stringify(data), ts)
    if (row) id = Number(row.lastInsertRowid)
  } catch (err) {
    console.warn('[monday] could not record event:', err?.message ?? err)
  }
  return { id, session, turn, parent, type, data, ts }
}

/** Newest sessions first, with how many events each holds. */
export function recentSessions(limit = 20) {
  if (!db) return []
  return db
    .prepare(
      `SELECT s.*, (SELECT COUNT(*) FROM events e WHERE e.session = s.id) AS events
       FROM sessions s ORDER BY s.started DESC LIMIT ?`,
    )
    .all(limit)
}

/** The last `limit` events of a session (or of all sessions), oldest first. */
export function sessionEvents(session, limit = 500) {
  if (!db) return []
  const rows = session
    ? db.prepare('SELECT * FROM events WHERE session = ? ORDER BY id DESC LIMIT ?').all(session, limit)
    : db.prepare('SELECT * FROM events ORDER BY id DESC LIMIT ?').all(limit)
  return rows.reverse().map((r) => ({ ...r, data: safeParse(r.data) }))
}

function safeParse(s) {
  try {
    return JSON.parse(s)
  } catch {
    return {}
  }
}

/**
 * Appends one raw agent message to logs/<session>/<lane>.jsonl. Fire and
 * forget: appends are queued per file so lines never interleave.
 */
const queues = new Map()
export function rawLog(session, lane, msg) {
  const dir = join(LOGS, session)
  const file = join(dir, `${lane}.jsonl`)
  let line
  try {
    line = JSON.stringify(msg) + '\n'
  } catch {
    return
  }
  const prev = queues.get(file) ?? mkdir(dir, { recursive: true }).catch(() => {})
  const next = prev.then(() => appendFile(file, line)).catch(() => {})
  queues.set(file, next)
}

/** Saves a plan's full state (insert or replace). Best effort, like every write here. */
export function savePlan(plan) {
  try {
    db?.prepare(
      `INSERT INTO plans (id, task, status, data, created, updated) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET status = excluded.status, data = excluded.data, updated = excluded.updated`,
    ).run(plan.id, plan.task, plan.status, JSON.stringify(plan), plan.created, Date.now())
  } catch (err) {
    console.warn('[monday] could not record plan:', err?.message ?? err)
  }
}

/* --------------------------------------------------------- plan memory */

/** Words that say nothing about what a task is. */
const STOP = new Set(
  ('a an the and or but if then so to of in on at for from with by about as is are was were be been being ' +
    'do does did can could would should will may might must i me my we our you your it its they them this that ' +
    'these those what which who how why when where please just also into than too very some any all each more ' +
    'most other such no not only own same here there now get make give tell say monday then')
    .split(' '),
)

/** A task's content words, lowercased and de-duplicated. Exported for tests. */
export function contentWords(text) {
  const words = String(text ?? '')
    .toLowerCase()
    .match(/[a-z0-9][a-z0-9+#.-]*/g) ?? []
  return [...new Set(words.filter((w) => w.length > 2 && !STOP.has(w)))]
}

const jaccard = (a, b) => {
  const A = new Set(a)
  const B = new Set(b)
  let shared = 0
  for (const w of A) if (B.has(w)) shared++
  const union = A.size + B.size - shared
  return union ? shared / union : 0
}

/**
 * Keeps a plan that finished cleanly. A near-identical one already kept (same
 * task words, same tools in the same order) is refreshed instead of doubled.
 * Returns the memory id, or null when recording is unavailable.
 */
export function rememberPlan({ task, summary = '', steps }) {
  if (!db || !Array.isArray(steps) || steps.length === 0) return null
  const words = contentWords(task)
  const tools = steps.map((s) => s.tool).join(',')
  const now = Date.now()
  try {
    for (const row of db.prepare('SELECT id, words, steps FROM plan_memory ORDER BY id DESC LIMIT 300').all()) {
      const same = JSON.parse(row.steps).map((s) => s.tool).join(',') === tools
      if (same && jaccard(words, row.words.split(' ')) >= 0.9) {
        db.prepare('UPDATE plan_memory SET task = ?, summary = ?, steps = ?, updated = ? WHERE id = ?').run(
          task, summary, JSON.stringify(steps), now, row.id,
        )
        return row.id
      }
    }
    const r = db
      .prepare('INSERT INTO plan_memory (task, words, summary, steps, created, updated) VALUES (?, ?, ?, ?, ?, ?)')
      .run(task, words.join(' '), summary, JSON.stringify(steps), now, now)
    return Number(r.lastInsertRowid)
  } catch (err) {
    console.warn('[monday] could not remember plan:', err?.message ?? err)
    return null
  }
}

/** Kept plans most like this task, best first, at or above `threshold`. */
export function similarPlans(task, { limit = 3, threshold = 0.25 } = {}) {
  if (!db) return []
  const mine = contentWords(task)
  if (mine.length === 0) return []
  return db
    .prepare('SELECT * FROM plan_memory ORDER BY updated DESC LIMIT 500')
    .all()
    .map((r) => ({ ...r, steps: safeParse(r.steps), score: jaccard(mine, r.words.split(' ')) }))
    .filter((r) => r.score >= threshold)
    .sort((a, b) => b.score - a.score || b.uses - a.uses)
    .slice(0, limit)
    .map(({ words: _w, ...r }) => r)
}

export function listMemory(limit = 100) {
  if (!db) return []
  return db
    .prepare('SELECT id, task, summary, steps, uses, created, updated FROM plan_memory ORDER BY updated DESC LIMIT ?')
    .all(limit)
    .map((r) => ({ ...r, steps: safeParse(r.steps) }))
}

export function markMemoryUsed(id) {
  try {
    db?.prepare('UPDATE plan_memory SET uses = uses + 1, updated = ? WHERE id = ?').run(Date.now(), id)
  } catch {
    /* best effort */
  }
}

export function forgetPlan(id) {
  if (!db) return false
  return db.prepare('DELETE FROM plan_memory WHERE id = ?').run(id).changes > 0
}

/* ---------------------------------------------------------------- brain */

export const MEMORY_KINDS = ['rule', 'person', 'project', 'preference', 'fact', 'event', 'pattern']

/** Plural and tense endings off, then the first six letters, so "logos" meets "logo". */
export const stem = (w) =>
  w
    .replace(/ies$/, 'y')
    .replace(/(s|x|z|ch|sh)es$/, '$1')
    .replace(/([^s])s$/, '$1')
    .replace(/(ing|ed)$/, '')
    .slice(0, 6)

/** Words common enough in speech to say nothing about a memory. */
const VAGUE = new Set(
  'want wants need needs like likes know think going really thing things good sure okay yeah yes one two time way something someone people use used work lot well much many'.split(' '),
)

/** The stems a memory or a question is matched on. Exported for tests. */
export const memoryWords = (text) => [...new Set(contentWords(text).filter((w) => !VAGUE.has(w)).map(stem))]

export function putMemory({ kind, text, keywords = '', importance = 3, source = 'conversation', session = null }) {
  if (!db) throw new Error('the event log is not available, so Monday cannot remember anything')
  const now = Date.now()
  const r = db
    .prepare(
      `INSERT INTO memories (kind, text, keywords, words, importance, source, session, created, updated)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(kind, text, keywords, memoryWords(`${text} ${keywords}`).join(' '), importance, source, session, now, now)
  return getMemory(Number(r.lastInsertRowid))
}

export const getMemory = (id) => db?.prepare('SELECT * FROM memories WHERE id = ?').get(id) ?? null

/** Changes text, kind, keywords, importance or source; recomputes the match words. */
export function patchMemory(id, patch) {
  const cur = getMemory(id)
  if (!cur) return null
  const next = { ...cur }
  for (const k of ['kind', 'text', 'keywords', 'importance', 'source']) if (patch[k] !== undefined) next[k] = patch[k]
  db.prepare(
    'UPDATE memories SET kind = ?, text = ?, keywords = ?, words = ?, importance = ?, source = ?, updated = ? WHERE id = ?',
  ).run(next.kind, next.text, next.keywords, memoryWords(`${next.text} ${next.keywords}`).join(' '), next.importance, next.source, Date.now(), id)
  return getMemory(id)
}

export const deleteMemory = (id) => (db ? db.prepare('DELETE FROM memories WHERE id = ?').run(id).changes > 0 : false)

/** Everything Monday knows and every conversation summary. Returns how many memories went. */
export function clearMemories() {
  if (!db) return 0
  const n = db.prepare('DELETE FROM memories').run().changes
  db.prepare('DELETE FROM episodes').run()
  return n
}

export function listMemories(limit = 1000) {
  if (!db) return []
  return db.prepare('SELECT * FROM memories ORDER BY importance DESC, updated DESC LIMIT ?').all(limit)
}

export function markRecalled(ids) {
  if (!db || !ids.length) return
  const now = Date.now()
  const stmt = db.prepare('UPDATE memories SET recalled = recalled + 1, last_recalled = ? WHERE id = ?')
  for (const id of ids) stmt.run(now, id)
}

/** Creates the session's episode, or rewrites it as the conversation goes on. */
export function putEpisode({ session, summary, topics = [], turns = 0, started, ended = Date.now() }) {
  if (!db) return null
  db.prepare(
    `INSERT INTO episodes (session, summary, topics, turns, started, ended) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(session) DO UPDATE SET summary = excluded.summary, topics = excluded.topics,
       turns = excluded.turns, ended = excluded.ended`,
  ).run(session, summary, topics.join(', '), turns, started, ended)
  return getEpisode(session)
}

export const getEpisode = (session) => db?.prepare('SELECT * FROM episodes WHERE session = ?').get(session) ?? null

export function listEpisodes(limit = 30) {
  if (!db) return []
  return db.prepare('SELECT * FROM episodes ORDER BY ended DESC LIMIT ?').all(limit)
}

export const deleteEpisode = (id) => (db ? db.prepare('DELETE FROM episodes WHERE id = ?').run(id).changes > 0 : false)

export const getMeta = (key) => db?.prepare('SELECT value FROM brain_meta WHERE key = ?').get(key)?.value ?? null

export function setMeta(key, value) {
  db?.prepare('INSERT INTO brain_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(
    key,
    String(value),
  )
}

/* -------------------------------------------------------------- outputs */

export function putOutput(row) {
  if (!db) throw new Error('the event log is not available, so outputs cannot be saved')
  db.prepare(
    `INSERT INTO outputs (id, type, title, prompt, notes, lane, model, mime, name, file, text, created, updated)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET title = excluded.title, prompt = excluded.prompt, notes = excluded.notes,
       file = excluded.file, text = excluded.text, updated = excluded.updated`,
  ).run(
    row.id, row.type, row.title, row.prompt ?? '', row.notes ?? null, row.lane ?? null, row.model ?? null,
    row.mime ?? null, row.name ?? null, row.file ?? null, row.text ?? null, row.created, Date.now(),
  )
}

export const getOutput = (id) => db?.prepare('SELECT * FROM outputs WHERE id = ?').get(id) ?? null

export function listOutputs(limit = 2000) {
  if (!db) return []
  return db.prepare('SELECT * FROM outputs ORDER BY created DESC LIMIT ?').all(limit)
}

/** Outputs whose title, prompt, notes or text contain the query, newest first. */
export function searchOutputs(query, limit = 20) {
  if (!db) return []
  const q = `%${String(query ?? '').replace(/[%_]/g, (c) => `\\${c}`)}%`
  return db
    .prepare(
      `SELECT * FROM outputs WHERE title LIKE ? ESCAPE '\\' OR prompt LIKE ? ESCAPE '\\'
       OR notes LIKE ? ESCAPE '\\' OR text LIKE ? ESCAPE '\\' ORDER BY created DESC LIMIT ?`,
    )
    .all(q, q, q, q, limit)
}

export function patchOutput(id, patch) {
  const cur = getOutput(id)
  if (!cur) return null
  const next = { ...cur, ...Object.fromEntries(Object.entries(patch).filter(([k]) => ['title', 'prompt', 'notes'].includes(k))) }
  putOutput(next)
  return getOutput(id)
}

export function deleteOutputRow(id) {
  return db ? db.prepare('DELETE FROM outputs WHERE id = ?').run(id).changes > 0 : false
}

/** Saves a handoff's full state (insert or replace). */
export function saveHandoff(h) {
  try {
    db?.prepare(
      `INSERT INTO handoffs (id, status, data, created, updated) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET status = excluded.status, data = excluded.data, updated = excluded.updated`,
    ).run(h.id, h.status, JSON.stringify(h), h.created, Date.now())
  } catch (err) {
    console.warn('[monday] could not record handoff:', err?.message ?? err)
  }
}

export function deleteHandoff(id) {
  try {
    db?.prepare('DELETE FROM handoffs WHERE id = ?').run(id)
  } catch {
    /* best effort */
  }
}

export function recentHandoffs(limit = 30) {
  if (!db) return []
  return db
    .prepare('SELECT data FROM handoffs ORDER BY updated DESC LIMIT ?')
    .all(limit)
    .map((r) => safeParse(r.data))
}

/** The newest plans, newest first, as their saved state. */
export function recentPlans(limit = 20) {
  if (!db) return []
  return db
    .prepare('SELECT data FROM plans ORDER BY updated DESC LIMIT ?')
    .all(limit)
    .map((r) => safeParse(r.data))
}

/**
 * Turns a tool_result's content (a string, or an array of text/image blocks)
 * into display text, clipped so one huge file read cannot bloat the log.
 */
export function resultText(content) {
  let text
  if (typeof content === 'string') text = content
  else if (Array.isArray(content))
    text = content
      .map((b) => (b?.type === 'text' ? b.text : b?.type === 'image' ? '[image]' : ''))
      .filter(Boolean)
      .join('\n')
  else text = content == null ? '' : JSON.stringify(content)
  const truncated = text.length > MAX_RESULT_CHARS
  return { content: truncated ? text.slice(0, MAX_RESULT_CHARS) : text, truncated }
}
