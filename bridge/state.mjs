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
