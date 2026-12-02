import { create } from 'zustand'
import { BACKEND, BRIDGE_HTTP_URL } from '../config'

/**
 * Monday events, as the bridge records them (bridge/state.mjs) and pushes
 * them over the socket. The Activity drawer renders each type as its own
 * region, the way Claude Code shows a turn: what you asked, which lane took
 * it, the streamed answer, every tool call with its result folded inside,
 * and what it cost.
 */
export type MondayEventType =
  | 'user_message'
  | 'routing_decision'
  | 'assistant_text'
  | 'tool_use'
  | 'tool_result'
  | 'usage'
  | 'error'
  | 'cancelled'

export type MondayEvent = {
  /** The SQLite row id. Null for a live text delta, which is never stored. */
  id: number | null
  live?: boolean
  turn: string | null
  parent: string | null
  type: MondayEventType | string
  // Shapes vary per type; the drawer reads them defensively.
  data: Record<string, any>
  ts: number
}

/** Enough for a long day of turns without the drawer becoming the slow part. */
const MAX_EVENTS = 1500

type State = {
  events: MondayEvent[]
  shellRuns: { id: string; source?: string; command: string }[]
  setShellRuns: (runs: State['shellRuns']) => void
  open: boolean
  loading: boolean
  loaded: boolean
  error: string | null
  ingest: (ev: MondayEvent) => void
  loadHistory: () => Promise<void>
  setOpen: (open: boolean) => void
}

/**
 * Folds one event into the list. Text arrives twice: as unstored deltas while
 * it streams, then once more as the finished, stored block under the same
 * key — which replaces the live copy so a reload and a live session look the
 * same.
 */
function fold(list: MondayEvent[], ev: MondayEvent): MondayEvent[] {
  if (ev.type === 'assistant_text' && typeof ev.data?.key === 'string') {
    const i = list.findIndex(
      (e) => e.type === 'assistant_text' && e.turn === ev.turn && e.data?.key === ev.data.key,
    )
    if (ev.live) {
      if (i === -1) return [...list, { ...ev, data: { key: ev.data.key, text: ev.data.delta ?? '' } }]
      const cur = list[i]
      if (!cur.live) return list // already finished; a stray late delta changes nothing
      const next = list.slice()
      next[i] = { ...cur, data: { ...cur.data, text: (cur.data.text ?? '') + (ev.data.delta ?? '') } }
      return next
    }
    if (i !== -1) {
      const next = list.slice()
      next[i] = ev
      return next
    }
  }
  if (ev.id !== null && list.some((e) => e.id === ev.id)) return list
  const next = [...list, ev]
  return next.length > MAX_EVENTS ? next.slice(next.length - MAX_EVENTS) : next
}

export const useActivity = create<State>((set, get) => ({
  events: [],
  shellRuns: [],
  setShellRuns: (shellRuns) => set({ shellRuns }),
  open: false,
  loading: false,
  loaded: false,
  error: null,

  ingest: (ev) => set({ events: fold(get().events, ev) }),

  /**
   * Pulls recent stored events from the bridge so the drawer shows earlier
   * sessions too, not only what this page heard since it loaded.
   */
  loadHistory: async () => {
    if (BACKEND !== 'bridge') {
      set({ loaded: true, error: null })
      return
    }
    set({ loading: true, error: null })
    try {
      const res = await fetch(`${BRIDGE_HTTP_URL}/history?events=1&limit=400`)
      if (!res.ok) throw new Error(`the bridge answered ${res.status}`)
      const body = (await res.json()) as { events?: MondayEvent[] }
      const stored = Array.isArray(body.events) ? body.events : []
      // Stored history first, then anything heard live that it does not hold.
      let merged: MondayEvent[] = []
      for (const ev of stored) merged = fold(merged, ev)
      for (const ev of get().events) merged = fold(merged, ev)
      set({ events: merged, loading: false, loaded: true })
    } catch (err) {
      set({
        loading: false,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  },

  setOpen: (open) => {
    set({ open })
    const s = get()
    if (open && !s.loaded && !s.loading) void s.loadHistory()
  },
}))

/** Called by the bridge client for every 'event' frame. */
export const ingestEvent = (ev: MondayEvent) => useActivity.getState().ingest(ev)

export type Turn = { id: string; events: MondayEvent[] }

/** Groups events into turns, in the order each turn first appeared. */
export function groupTurns(events: MondayEvent[]): Turn[] {
  const order: string[] = []
  const byTurn = new Map<string, MondayEvent[]>()
  for (const ev of events) {
    const id = ev.turn ?? 'session'
    let list = byTurn.get(id)
    if (!list) {
      list = []
      byTurn.set(id, list)
      order.push(id)
    }
    list.push(ev)
  }
  return order.map((id) => ({ id, events: byTurn.get(id)! }))
}
