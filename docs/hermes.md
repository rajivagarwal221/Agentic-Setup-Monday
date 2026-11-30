# Hermes + Monday

Hermes Agent is the front brain: you talk to it (terminal, phone, Telegram),
it remembers and learns, and it decides which model does each piece of work.
Monday runs that work on its lanes, records it, and shows it on screen.

```
Phone / Telegram ──> Hermes (brain: an Ollama cloud or free API model)
                        │ MCP: list_lanes · ask_lane · save_output
                        ▼
                   Monday bridge ──> Claude · Codex · Antigravity · free API · Ollama
                        └─> Activity drawer, data/monday.db, Outputs page
```

## What Monday gives Hermes

| Tool | What it does |
|---|---|
| `list_lanes` | Which lanes can run now, and why the others cannot |
| `ask_lane(lane, prompt)` | Runs one self-contained prompt on one lane, read-only, and returns the answer |
| `save_output(title, content, prompt)` | Puts something Hermes wrote on Monday's Outputs page |
| `propose_plan(task, steps?)` | Hands Monday a multi-step task. Monday's planner writes the steps (or Hermes gives its own); **you** approve it on Monday's screen. Hermes cannot run a plan |
| `plan_status(id)` | Each step's state and output so far |
| `recall_plans(task)` | Plans that finished cleanly before for a similar task, with their steps |
| `search_outputs(query)` | Search everything on the Outputs page (stored by the bridge in SQLite and `data/outputs/`) |
| `handoff(app, prompt, image?)` | Opens ChatGPT (web or the desktop app, which Monday pastes into without pressing Enter), Gemini, Claude (web) or Canva with the prompt copied; **you** paste it and press Enter. Downloads and copied chat links come back to Outputs. `image: true` makes it an image job with versions |

Lanes: `claude-cli` (Claude plan), `codex-cli` (ChatGPT plan), `antigravity`
(Gemini on your Google plan), `free` (a free-tier API key), `local` (Ollama).
Every lane runs read-only for Hermes jobs. Answers are saved to Outputs
automatically when a Monday screen is open; they are always in `data/monday.db`.

A lane that answers 402 (payment), 401/403 (key refused) or 429 (rate limit)
is paused automatically, for an hour or ten minutes, so work stops going there.

## Set up

1. Start Monday once (`npm start`). This creates `data/bridge-token`, the
   secret the MCP server uses to reach the bridge. Never commit or share it.
2. Install Hermes with the PowerShell command from its
   [Windows guide](https://hermes-agent.nousresearch.com/docs/user-guide/windows-native).
3. Give Hermes a brain. For a light laptop, an Ollama cloud model
   (`ollama signin`) or a free API key. Check
   [ollama.com/pricing](https://ollama.com/pricing): some cloud models need
   paid credits (Monday saw `402 Payment Required` from `glm-5.3-flash:cloud`
   on the free plan on 2026-11-30).
4. Add Monday to Hermes's `config.yaml` (documented as `~/.hermes/config.yaml`;
   on native Windows check where your install keeps it):

   ```yaml
   mcp_servers:
     monday:
       command: "node"
       args: ["C:/Users/araji/AI/Monday/bridge/mcp.mjs"]
       timeout: 600   # seconds; Claude and Codex jobs can take a few minutes
   ```

   Then run `/reload mcp` in Hermes. The tools appear as
   `mcp__monday__ask_lane` and so on.
5. For your phone: create a Telegram bot with BotFather, put its token in
   Hermes's settings (not in chat, not in this repo), and run `hermes gateway`.
6. Tell Hermes which lane does what, for example in its memory or a skill:
   "Coding goes to codex-cli. Long documents go to antigravity. Anything that
   needs the web or careful reasoning goes to claude-cli. Quick rewrites and
   summaries go to free."

Monday has to be running (`npm start`) for Hermes to use it; if it is not,
the tools say so.
