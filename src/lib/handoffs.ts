import { create } from 'zustand'

/**
 * Handoffs as the bridge reports them (bridge/handoffs.mjs): a prompt opened
 * in ChatGPT, Gemini, Claude or Canva, waiting for you to finish it there.
 * The bridge owns the truth; the cards only send requests.
 */
export type Handoff = {
  id: string
  app: 'chatgpt' | 'chatgpt_desktop' | 'claude_web' | 'gemini' | 'canva'
  label: string
  prompt: string
  from: string
  status: 'waiting' | 'done' | 'cancelled'
  chat_url: string | null
  chat_link_kind: 'private' | 'share' | null
  /** Every file that came back, oldest first; for an image job these are its versions. */
  files: { name: string; path: string; mime: string; source?: string; created: number }[]
  result: string | null
  /** 'image' for a phase 7 image job. */
  kind?: 'image' | 'general'
  /** Shared by the two jobs of "Create in both". */
  group?: string | null
  /** 'canva' while the image is being finished in Canva. */
  finishing?: string | null
  canva_url?: string | null
  note?: string
  created: number
  updated: number
}

export const HANDOFF_APPS: { id: Handoff['app']; label: string }[] = [
  { id: 'chatgpt', label: 'ChatGPT' },
  { id: 'chatgpt_desktop', label: 'ChatGPT app (pastes for you)' },
  { id: 'gemini', label: 'Gemini' },
  { id: 'claude_web', label: 'Claude (web)' },
  { id: 'canva', label: 'Canva' },
]

type Watch = { clipboardPaused: boolean; watchingDownloads?: boolean; watchingClipboard?: boolean }

type State = {
  handoffs: Record<string, Handoff>
  watch: Watch
  upsert: (h: Handoff) => void
  remove: (id: string) => void
  replaceAll: (list: Handoff[], watch?: Watch) => void
  setWatch: (w: Partial<Watch>) => void
}

export const useHandoffs = create<State>((set, get) => ({
  handoffs: {},
  watch: { clipboardPaused: false },
  upsert: (h) => set({ handoffs: { ...get().handoffs, [h.id]: h } }),
  remove: (id) => {
    const next = { ...get().handoffs }
    delete next[id]
    set({ handoffs: next })
  },
  replaceAll: (list, watch) =>
    set({ handoffs: Object.fromEntries(list.map((h) => [h.id, h])), ...(watch ? { watch } : {}) }),
  setWatch: (w) => set({ watch: { ...get().watch, ...w } }),
}))

export const waitingHandoffs = (all: Record<string, Handoff>) =>
  Object.values(all)
    .filter((h) => h.status === 'waiting')
    .sort((a, b) => b.created - a.created)
