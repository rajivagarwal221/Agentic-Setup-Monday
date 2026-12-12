import { readFileSync } from 'node:fs'

export const conversation = readFileSync(new URL('../src/conversation.txt', import.meta.url), 'utf8')
