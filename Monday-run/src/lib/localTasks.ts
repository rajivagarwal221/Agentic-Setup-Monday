const prefix = 'monday.task.v1.'

/** One key per task so independent tabs can add tasks without overwriting each other. */
export function localTaskCommand(prompt: string, storage: Storage): string | null {
  const command = prompt.trim().replace(/[.!?]+$/, '')
  const add = /^add (?:a )?task\s*[: ]\s*(.+)$/i.exec(command)
  if (add) {
    const title = add[1].trim()
    storage.setItem(prefix + crypto.randomUUID(), title)
    return `Added “${title}” to your tasks.`
  }
  const complete = /^complete task\s*[: ]\s*(.+)$/i.exec(command)
  if (!complete && !/^(?:list|show) (?:my )?(?:open )?tasks$/i.test(command)) return null
  const tasks: { key: string; title: string }[] = []
  for (let index = 0; index < storage.length; index++) {
    const key = storage.key(index)
    if (key?.startsWith(prefix)) {
      const title = storage.getItem(key)
      if (title) tasks.push({ key, title })
    }
  }
  tasks.sort((a, b) => a.title.localeCompare(b.title) || a.key.localeCompare(b.key))
  if (!complete) return tasks.length ? tasks.map(task => '• ' + task.title).join('\n') : 'Your task list is empty.'
  const task = tasks.find(item => item.title.toLowerCase() === complete[1].trim().toLowerCase())
  if (!task) return 'I could not find an open task with that title.'
  storage.removeItem(task.key)
  return `Completed “${task.title}”.`
}
