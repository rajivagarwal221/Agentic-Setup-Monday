import { create } from 'zustand'

/**
 * Lanes as the bridge reports them (bridge/router.mjs), the one you picked in
 * the composer, and the last routing decision, for the chip above the chat box
 * and for labelling saved Outputs with the lane that really answered.
 */
export type Lane = {
  id: string
  label: string
  model: string | null
  available: boolean
  defaultForChat?: boolean
  why: string
}

export type Route = { lane: string; model: string | null; reason: string; by: string }

const KEY = 'monday.lane'

/** Your pick survives a reload. Browser storage can throw; it is a nicety. */
function readChoice(): string {
  try {
    return localStorage.getItem(KEY) || 'auto'
  } catch {
    return 'auto'
  }
}

type State = {
  lanes: Lane[]
  choice: string
  last: Route | null
  setLanes: (lanes: Lane[]) => void
  setChoice: (choice: string) => void
  setLast: (route: Route) => void
}

export const useLanes = create<State>((set) => ({
  lanes: [],
  choice: readChoice(),
  last: null,
  setLanes: (lanes) => set({ lanes }),
  setChoice: (choice) => {
    try {
      localStorage.setItem(KEY, choice)
    } catch {
      /* per-viewer convenience only */
    }
    set({ choice })
  },
  setLast: (last) => set({ last }),
}))
