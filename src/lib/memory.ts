import { create } from 'zustand'
import { BACKEND, BRIDGE_HTTP_URL } from '../config'

/**
 * The Memory page's store: what Monday knows about you (bridge/brain.mjs),
 * read and changed over the bridge's /brain routes. Nothing is kept in the
 * browser; the bridge's SQLite file is the one copy.
 */

export type MemoryKind = 'rule' | 'person' | 'project' | 'preference' | 'fact' | 'event' | 'pattern'

export type Memory = {
  id: number
  kind: MemoryKind
  text: string
  keywords: string
  importance: number
  /** Who put it there: conversation, you, reflection or hermes. */
  source: string
  recalled: number
  last_recalled: number | null
  created: number
  updated: number
}

export type Episode = {
  id: number
  session: string | null
  summary: string
  topics: string
  turns: number
  started: number
  ended: number
}

type Patch = Partial<Pick<Memory, 'text' | 'kind' | 'importance'>>

type State = {
  open: boolean
  memories: Memory[]
  episodes: Episode[]
  lastReflection: number | null
  loading: boolean
  loaded: boolean
  error: string | null
  /** The action in flight ('add', 'reflect', 'clear', or a memory id), so its button can say so. */
  busy: string | null
  notice: string | null
  setOpen: (open: boolean) => void
  load: () => Promise<void>
  add: (text: string, kind: MemoryKind) => Promise<boolean>
  patch: (id: number, patch: Patch) => Promise<boolean>
  remove: (id: number) => Promise<void>
  removeEpisode: (id: number) => Promise<void>
  clearAll: () => Promise<void>
  reflect: () => Promise<void>
}

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${BRIDGE_HTTP_URL}${path}`, {
    ...init,
    headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
  })
  const body = (await res.json().catch(() => ({}))) as T & { error?: string }
  if (!res.ok) throw new Error(body.error ?? `the bridge answered ${res.status}`)
  return body
}

const message = (err: unknown) => String((err as Error)?.message ?? err)

export const useBrain = create<State>((set, get) => {
  /** Runs one change, then reloads; errors show on the page instead of vanishing. */
  const act = async (busy: string, fn: () => Promise<void>) => {
    set({ busy, error: null })
    try {
      await fn()
      await get().load()
      return true
    } catch (err) {
      set({ error: message(err) })
      return false
    } finally {
      set({ busy: null })
    }
  }

  return {
    open: false,
    memories: [],
    episodes: [],
    lastReflection: null,
    loading: false,
    loaded: false,
    error: null,
    busy: null,
    notice: null,

    setOpen: (open) => {
      set({ open, notice: null })
      if (open) void get().load()
    },

    load: async () => {
      if (BACKEND !== 'bridge') return
      set({ loading: true })
      try {
        const r = await api<{ memories: Memory[]; episodes: Episode[]; lastReflection: number | null }>('/brain')
        set({ memories: r.memories, episodes: r.episodes, lastReflection: r.lastReflection, loaded: true, error: null })
      } catch (err) {
        set({ error: message(err) })
      } finally {
        set({ loading: false })
      }
    },

    add: (text, kind) =>
      act('add', async () => {
        await api('/brain', { method: 'POST', body: JSON.stringify({ text, kind, importance: 4 }) })
      }),

    patch: (id, patch) =>
      act(String(id), async () => {
        await api(`/brain/${id}`, { method: 'PATCH', body: JSON.stringify(patch) })
      }),

    remove: async (id) => {
      await act(String(id), async () => {
        await api(`/brain/${id}`, { method: 'DELETE' })
      })
    },

    removeEpisode: async (id) => {
      await act(`e${id}`, async () => {
        await api(`/brain/episodes/${id}`, { method: 'DELETE' })
      })
    },

    clearAll: async () => {
      await act('clear', async () => {
        const r = await api<{ deleted: number }>('/brain', { method: 'DELETE' })
        set({ notice: `Forgot ${r.deleted} ${r.deleted === 1 ? 'memory' : 'memories'} and every conversation summary.` })
      })
    },

    reflect: async () => {
      await act('reflect', async () => {
        const { result: r } = await api<{
          result: { merged: number; dropped: number; reweighed: number; patterns: Memory[]; faded: number } | null
        }>('/brain/reflect', { method: 'POST' })
        set({
          notice: r
            ? `Tidied: ${r.merged} merged, ${r.dropped + r.faded} dropped, ${r.reweighed} re-weighed, ${r.patterns.length} new ${r.patterns.length === 1 ? 'pattern' : 'patterns'}.`
            : 'Already tidying; try again in a moment.',
        })
      })
    },
  }
})
