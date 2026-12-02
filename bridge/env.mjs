/**
 * Loads .env.local and .env into process.env for the bridge.
 *
 * Imported first in server.mjs, because several modules read their settings at
 * import time. Values already present in the shell win, so a one-off
 * `MONDAY_MODEL=... npm run bridge` still overrides the file. Vite reads the
 * same file for the browser but only ever exposes VITE_-prefixed names, so
 * provider keys kept here stay on the server side.
 */

import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { applyConfig } from './config.mjs'

for (const name of ['.env.local', '.env']) {
  const file = fileURLToPath(new URL(`../${name}`, import.meta.url))
  if (!existsSync(file)) continue
  try {
    process.loadEnvFile(file)
  } catch (err) {
    console.warn(`[monday] could not read ${name}: ${err.message}`)
  }
}

// Then monday.config.yaml (lanes, routes, handoffs, allowlists), filling in only
// what the shell and the env files left unset. See bridge/config.mjs.
applyConfig(fileURLToPath(new URL('../monday.config.yaml', import.meta.url)))
