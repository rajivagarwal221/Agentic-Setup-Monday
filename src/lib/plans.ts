import { create } from 'zustand'

/**
 * Plans as the bridge reports them (bridge/planrun.mjs). The bridge owns the
 * truth; this mirrors it for the approval screen, which only ever sends
 * requests (edit, run, next, decide, cancel) and redraws from what comes back.
 */
export type PlanStep = {
  id: number
  tool: string
  inputs: Record<string, string>
  expected?: string
  verify?: { type: string; text?: string; n?: number }
  on_failure?: string
  /** Ticked on the approval screen to let a command off the allowlist run. */
  confirmed?: boolean
}

export type StepResult = {
  state: 'pending' | 'running' | 'done' | 'failed' | 'skipped' | 'cancelled'
  attempts?: number
  output?: string
  reason?: string
  ms?: number
}

export type Plan = {
  id: string
  task: string
  summary: string
  from: string
  status: 'drafting' | 'asking' | 'draft' | 'running' | 'paused' | 'waiting' | 'done' | 'failed' | 'cancelled'
  /** Up to five questions the planner asked before planning (status 'asking'). */
  questions?: string[]
  steps: PlanStep[]
  validation: { ok: boolean; errors: string[]; todos: { step: number; field: string; question: string }[] }
  results: Record<string, StepResult>
  mode: 'all' | 'step'
  error: string | null
  /** Phase 8: the remembered plan this one came from or learned from. */
  basedOn?: { id: number; task: string; score: number; reused: boolean; count: number } | null
  /** The memory id it was saved under once it finished cleanly. */
  remembered?: number | null
  created: number
  updated: number
}

/** A plan kept in memory (bridge/state.mjs plan_memory). */
export type MemoryItem = { id: number; task: string; summary: string | null; steps: PlanStep[]; uses: number; created: number; updated: number }

export const PLAN_TOOL_NAMES = [
  'run_claude',
  'run_codex',
  'run_antigravity',
  'run_free',
  'run_local',
  'save_output',
  'list_dir',
  'read_file',
  'write_file',
  'run_shell',
  'read_url',
  'browse_url',
  'handoff',
] as const

/** Each tool's inputs, main one first; mirrors TOOL_INPUTS in bridge/plans.mjs. */
export const TOOL_FIELDS: Record<string, string[]> = {
  run_claude: ['prompt', 'context'],
  run_codex: ['prompt', 'context'],
  run_antigravity: ['prompt', 'context'],
  run_free: ['prompt', 'context'],
  run_local: ['prompt', 'context'],
  save_output: ['content', 'title'],
  list_dir: ['path', 'glob'],
  read_file: ['path'],
  write_file: ['path', 'content'],
  run_shell: ['command', 'cwd'],
  read_url: ['url'],
  browse_url: ['url', 'screenshot'],
  handoff: ['prompt', 'app'],
}
export const ON_FAILURE = ['stop', 'retry_once_then_ask', 'skip', 'ask'] as const

type State = {
  plans: Record<string, Plan>
  openId: string | null
  error: string | null
  upsert: (p: Plan) => void
  replaceAll: (list: Plan[]) => void
  open: (id: string | null) => void
  setError: (e: string | null) => void
  memory: MemoryItem[] | null
  setMemory: (m: MemoryItem[]) => void
}

export const usePlans = create<State>((set, get) => ({
  plans: {},
  openId: null,
  error: null,
  upsert: (p) => {
    const isNew = !get().plans[p.id]
    set({ plans: { ...get().plans, [p.id]: p } })
    // A plan that just started drafting, or just arrived for approval, comes
    // to the front: that is the moment it needs you.
    if (isNew && (p.status === 'drafting' || p.status === 'draft' || p.status === 'asking')) set({ openId: p.id, error: null })
  },
  replaceAll: (list) => set({ plans: Object.fromEntries(list.map((p) => [p.id, p])) }),
  open: (openId) => set({ openId, error: null }),
  setError: (error) => set({ error }),
  memory: null,
  setMemory: (memory) => set({ memory }),
}))

/** Plans that need a decision from you. */
export const awaiting = (plans: Record<string, Plan>) =>
  Object.values(plans).filter((p) => p.status === 'draft' || p.status === 'paused' || p.status === 'waiting' || p.status === 'asking')
