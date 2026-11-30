import { create } from 'zustand'

/**
 * Handoffs as the bridge reports them (bridge/handoffs.mjs): a prompt opened
 * in ChatGPT, Gemini, Claude or Canva, waiting for you to finish it there.
 * The bridge owns the truth; the cards only send requests.
 */
export type Handoff = {
  id: string
  app: 'chatgpt' | 'claude_web' | 'gemini' | 'canva'
  label: string
  prompt: string
  from: string
  status: 'waiting' | 'done' | 'cancelled'
  chat_url: string | null
  chat_link_kind: 'private' | 'share' | null
  files: { name: string; path: string; mime: string; created: number }[]
  result: string | null
  note?: string
  created: number
  updated: number
}

export const HANDOFF_APPS: { id: Handoff['app']; label: string }[] = [
  { id: 'chatgpt', label: 'ChatGPT' },
  { id: 'gemini', label: 'Gemini' },
  { id: 'claude_web', label: 'Claude (web)' },
  { id: 'canva', label: 'Canva' },
]

type Watch = { clipboardPaused: boolean; watchingDownloads?: boolean; watchingClipboard?: boolean }

type State = {
  handoffs: Record<string, Handoff>
  watch: Watch
  upsert: (h: Handoff) => void
  replaceAll: (list: Handoff[], watch?: Watch) => void
  setWatch: (w: Partial<Watch>) => void
}

export const useHandoffs = create<State>((set, get) => ({
  handoffs: {},
  watch: { clipboardPaused: false },
  upsert: (h) => set({ handoffs: { ...get().handoffs, [h.id]: h } }),
  replaceAll: (list, watch) =>
    set({ handoffs: Object.fromEntries(list.map((h) => [h.id, h])), ...(watch ? { watch } : {}) }),
  setWatch: (w) => set({ watch: { ...get().watch, ...w } }),
}))

export const waitingHandoffs = (all: Record<string, Handoff>) =>
  Object.values(all)
    .filter((h) => h.status === 'waiting')
    .sort((a, b) => b.created - a.created)
