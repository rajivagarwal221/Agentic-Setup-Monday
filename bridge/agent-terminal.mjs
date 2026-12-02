import { randomUUID } from 'node:crypto'

const active = new Map()
let changed = () => {}
export const agentShellRuns = () => [...active.values()]
export const watchAgentShellRuns = (listener) => { changed = listener }

export function trackAgentShell(source) {
  const prefix = randomUUID()
  const commands = new Map()
  const running = new Set()

  function start(id, command) {
    if (!id || typeof command !== 'string' || !command.trim() || running.has(id)) return
    running.add(id)
    const key = `${prefix}:${id}`
    active.set(key, { id: key, source, command })
    changed()
  }

  function finish(id) {
    commands.delete(id)
    if (!running.delete(id)) return
    active.delete(`${prefix}:${id}`)
    changed()
  }

  function close() {
    commands.clear()
    if (!running.size) return
    for (const id of running) active.delete(`${prefix}:${id}`)
    running.clear()
    changed()
  }

  return {
    start,
    finish,
    codex(event) {
      const item = event.item
      if (item?.type !== 'command_execution') return
      if (event.type === 'item.started') start(item.id, item.command)
      if (event.type === 'item.completed') finish(item.id)
    },
    claude(message) {
      if (message.type === 'assistant') {
        for (const block of message.message?.content ?? []) {
          if (block.type === 'tool_use' && block.name === 'Bash' && typeof block.input?.command === 'string') {
            commands.set(block.id, block.input.command)
          }
        }
      } else if (message.type === 'tool_progress' && message.tool_name === 'Bash') {
        start(message.tool_use_id, commands.get(message.tool_use_id))
      } else if (message.type === 'user') {
        const content = message.message?.content
        for (const block of Array.isArray(content) ? content : []) {
          if (block.type === 'tool_result') finish(block.tool_use_id)
        }
      } else if (message.type === 'result') {
        close()
      }
    },
    close,
  }
}