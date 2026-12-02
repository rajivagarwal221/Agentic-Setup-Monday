# Hermes + Monday

Hermes Agent is the front brain: you talk to it (terminal, phone, Telegram),
it remembers and learns, and it decides which model does each piece of work.
Monday runs that work on its lanes, records it, and shows it on screen.

```
Phone / Telegram ──> Hermes ──(its brain)──> Monday /v1 ──> llama-server (LFM3 1.7B, on this laptop)
                        │ MCP: list_lanes · ask_lane · recall_memory · …
                        ▼
                   Monday bridge ──> Claude · Codex · Antigravity · free API · local
                        └─> Activity drawer, data/monday.db, Outputs page
```

No Ollama: the model runs on llama.cpp's own server, which Monday's bridge
starts when Hermes or Monday first needs it and stops after ten idle minutes.
One copy of the model in memory serves both.

## Hermes as the HUD's brain

When `HERMES_API_KEY` is set in `.env.local`, what you say to Monday goes like this:

| You say | Who answers |
|---|---|
| Anything ordinary | Hermes, on the local model. It calls Claude, Codex, Antigravity or a free API itself (Monday's `ask_lane`) when the work needs one |
| "Ask Codex…", "use Gemini…", "let Claude…", "with the local model…" | That model, directly |
| The camera, the screen, your Chrome, the laptop, "show me…" | Claude's agent session, the only one with those tools |
| Very long input | Antigravity |
| A match for one of your `routes.rules` | Your lane, before everything else |

Set it up once: in Hermes's `.env` add `API_SERVER_ENABLED=true` and
`API_SERVER_KEY=<a long random string>`; put the same string in Monday's
`.env.local` as `HERMES_API_KEY`. Trim the API server's toolsets like the
others (`hermes tools disable --platform api_server …`). Monday starts the
gateway (`hermes gateway ensure`) the first time it needs Hermes, and the
same gateway serves Telegram. `MONDAY_BRAIN=claude` puts Claude back as the
default brain.

Measured on this laptop (CPU, 2026-12-01): a named Codex turn took 16 s, a
named Gemini turn 23 s, a Hermes turn about a minute when cold and 10 to 20 s
when warm. Everything running (local model, Hermes gateway, bridge) came to
about 3 GB of RAM, with no Ollama.

## A bigger open model for Hermes (Groq, free)

LFM3 1.7B on this CPU is too small to be a good brain (it answered a
question about a pitch with something about "brand visibility") and slow to
read Hermes's 5,700-token prompt. On Groq's free plan (checked 2026-12-01)
the text models are `openai/gpt-oss-120b`, `openai/gpt-oss-20b` and
`qwen/qwen3.8-27b`, each capped at 8,000 tokens a minute and 1,000 requests a
day. Only the gpt-oss models get prompt caching, and cached tokens do not
count toward the cap, so `openai/gpt-oss-120b` is the one for Hermes.

1. Create a key at console.groq.com (API Keys). Never paste it into a chat.
2. From the Monday folder: `powershell -ExecutionPolicy Bypass -File scripts\set-groq-key.ps1`.
   It checks the key, saves it to `.env.local` and Hermes's `.env`, switches
   Hermes to gpt-oss-120b with the local LFM3 as its fallback, restarts the
   gateway and runs `hermes fallback check --live`.
3. Restart Monday (`npm start`): the free lane then uses the same key.

Hermes reaches Groq through Monday's relay (`/groq/v1` on the bridge,
`bridge/groq.mjs`), because Hermes will not fall back between two keys on the
same URL. Each Hermes call is about 6,000 tokens against Groq's 8,000 a minute
per model per account, so the relay tries, in order: gpt-oss-120b on
`GROQ_API_KEY`, then `GROQ_API_KEY_2` (a second account), then gpt-oss-20b on
both, then a free OpenRouter model (`OPENROUTER_API_KEY`;
`nvidia/nemotron-3.5-lightning:free` by default, `MONDAY_OPENROUTER_FREE_MODEL`
to change it, and only ids ending `:free` are ever used). Only when all of
those are rate limited does Hermes fall back to the local LFM3. Measured
2026-12-01: four quick turns in a row answered in 1 to 2 s each on gpt-oss-120b.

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
| `recall_memory(topic)` | What Monday remembers about you that bears on a topic, with the rules you set |
| `remember(text, kind?)` | Store one fact about you in Monday's memory; it shows on the Memory page |
| `tell_me(kind, text)` | Messages you on Telegram: a decision only you can make, something waiting for your approval, an outcome, or a project point to discuss. Your chat only, at most 40 a day, repeats within 10 minutes dropped |
| `recent_notices()` | What Monday last told you on Telegram, so Hermes can follow up when you reply there |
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
3. Give Hermes Monday's local model as its brain (set up on 2026-12-01):

   - `data/llama/<build>/llama-server.exe`: the CPU build from
     [llama.cpp's releases](https://github.com/ggml-org/llama.cpp/releases)
     (b12898 here).
   - `data/models/LFM3-1.7B-Q4_K_M.gguf` from
     [LiquidAI/LFM3-1.7B-GGUF](https://huggingface.co/LiquidAI/LFM3-1.7B-GGUF).
   - In Hermes's `.env`: `MONDAY_BRIDGE_TOKEN=<contents of data/bridge-token>`.
   - Then:

     ```
     hermes config set model.provider custom
     hermes config set model.base_url http://127.0.0.1:8787/v1
     hermes config set model.default lfm3-1.7b
     hermes config set model.context_length 65536
     hermes config set model.api_key '${MONDAY_BRIDGE_TOKEN}'
     ```

   Keep Hermes's toolsets small. With all of them on, Hermes sends about
   10,800 tokens of instructions per request, which took about four minutes
   to read on this CPU, and the 1.7B model failed to call Monday's tools.
   With only `monday`, `memory`, `cronjob` and `clarify` it sends about 3,900
   tokens: the first reply took about a minute and later ones 10 to 20
   seconds, with tool calls working.

   ```
   hermes tools disable --platform cli web browser terminal file code_execution vision image_gen tts skills todo session_search connections delegation computer_use
   ```

   (and the same with `--platform telegram`). `hermes tools enable <name>`
   puts any of them back.
4. Add Monday to Hermes's `config.yaml` (documented as `~/.hermes/config.yaml`;
   on native Windows check where your install keeps it):

   ```yaml
   mcp_servers:
     monday:
       command: "node"
       args: ["C:/Users/araji/AI/Monday/bridge/mcp.mjs"]
       timeout: 600   # seconds; Claude and Codex jobs can take a few minutes
   ```

   Or: `hermes mcp add monday --command node --args C:/Users/araji/AI/Monday/bridge/mcp.mjs`.
   Then run `/reload mcp` in Hermes. The tools appear as
   `mcp__monday__ask_lane` and so on.
5. For your phone: create a bot with @BotFather (/newbot), get your numeric
   user ID from @userinfobot, then run `scripts\set-telegram.ps1`. It checks
   the token, allows only your ID, restarts the gateway and confirms Telegram
   connected. Hermes's fallbacks (Groq direct, free OpenRouter) work even when
   Monday is not running, so the bot still answers; Monday's tools need Monday.
6. Tell Hermes which lane does what, for example in its memory or a skill:
   "Coding goes to codex-cli. Long documents go to antigravity. Anything that
   needs the web or careful reasoning goes to claude-cli. Quick rewrites and
   summaries go to free."

Monday has to be running (`npm start`) for Hermes to use it, both for its
tools and for its brain at `/v1`; if it is not, Hermes cannot answer.
