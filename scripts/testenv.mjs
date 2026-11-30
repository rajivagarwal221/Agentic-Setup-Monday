/**
 * Loaded before every test file (npm test): keeps tests out of your real
 * data/ and logs/ folders by pointing the bridge at a throwaway directory.
 */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'monday-test-data-'))
process.env.MONDAY_DATA_DIR = dir
process.env.MONDAY_LOG_DIR = join(dir, 'logs')
