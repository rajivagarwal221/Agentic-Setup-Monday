import { frontierDesktopTurn, navigationGranted } from './frontier-desktop.mjs'
import { conversation } from './conversation.mjs'
/**
 * MONDAY local bridge.
 *
 * Runs the Claude Agent SDK — Claude Code as a library — and exposes one turn
 * of conversation over a WebSocket. The browser stays the face and the voice;
 * this process is the brain and the hands.
 *
 * Two things this buys over calling the Claude API from the browser:
 *   1. No API key. It authenticates exactly the way `claude` does, off your
 *      existing login, and bills to that same account.
 *   2. Every MCP server in your Claude Code config is available, including the
 *      local stdio ones a browser could never reach — higgsfield, elevenlabs,
 *      android, playwright, palmier-pro and the rest.
 *
 *   node bridge/server.mjs
 */

// First, so every module below sees the values from .env.local.
import './env.mjs'
import { WebSocketServer } from 'ws'
import { query } from '@anthropic-ai/claude-agent-sdk'
import { displayServer } from './panels.mjs'
import { uiServer } from './ui.mjs'
import { chromeAvailable, chromeServer } from './chrome.mjs'
import { visionServer } from './vision.mjs'
import { configured as configuredModels, modelsServer } from './models.mjs'
import { uptime as systemUptime } from 'node:os'
import { laptopAvailable, laptopServer, laptopTelemetry, openUrl } from './laptop.mjs'
import { playRequest, playTarget } from './quick-play.mjs'
import { ACTION_MODEL, actionRequest, actionTurn, agentTools } from './action-agent.mjs'
import { homedir, tmpdir } from 'node:os'
import { mkdirSync, readFileSync, realpathSync } from 'node:fs'
import { readFile, realpath, stat } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve as resolvePath } from 'node:path'
import { openRemote, proxyError, vetTarget, PROXY_UA } from './net.mjs'
import { probeUrl, renderPage } from './page.mjs'
import {
  openState,
  startSession,
  endSession,
  linkAgentSession,
  logEvent,
  rawLog,
  resultText,
  recentSessions,
  sessionEvents,
  listMemory,
  forgetPlan,
  similarPlans,
  MEMORY_KINDS,
  listMemories,
  putMemory,
  patchMemory,
  deleteMemory,
  clearMemories,
  listEpisodes,
  deleteEpisode,
} from './state.mjs'
import { createBrain, SECRET, OPENER_MARK } from './brain.mjs'
import { proxy as llamaProxy, hold as holdLocalModel } from './llama.mjs'
import { hermesChat, hermesIsBrain, hermesOnLocalModel } from './hermes.mjs'
import { groqRelay } from './groq.mjs'
import { notify, planNotice, recentNotices } from './telegram.mjs'
import { desktopRequest, namedLane, benchOnRefusal, lanes as laneList, route, runCheap } from './router.mjs'
import { runCliLane } from './clis.mjs'
import { bridgeToken, createJobs, JOB_LANES, tokenOk } from './jobs.mjs'
import { createPlans } from './planrun.mjs'
import { agentShellRuns, trackAgentShell, watchAgentShellRuns } from './agent-terminal.mjs'
import { createHandoffs } from './handoffs.mjs'
import {
  saveOutput,
  publicOutput,
  outputFile,
  deleteOutput,
  clearOutputs,
  listOutputs,
  searchOutputs,
  patchOutput,
} from './outputs.mjs'

/** Lanes that run as a frontier CLI subprocess rather than an HTTP model. */
const CLI_LANES = new Set(['codex-cli', 'antigravity'])

/**
 * Framing for Hermes when it speaks as Monday. It keeps its own instructions
 * and memory; this adds the persona, that the reply is spoken, and how to use
 * the other models through Monday's tools.
 */
const HERMES_VOICE =
  conversation +
  '\n\nYou are speaking as Monday, out loud: one to three plain sentences unless they ask for more. No markdown, ' +
  'no lists, no links. If a request needs careful reasoning, use the monday ask_lane tool with claude-cli; for a ' +
  'very long document, antigravity. Say in a few words which one you used.'

/** Framing for a CLI lane: it sees nothing of the conversation but what we send. */
const CLI_PREAMBLE =
  conversation + ' Your reply is read aloud. Keep it ' +
  'spoken, with no links and no markdown except a fenced block when code is essential. You are read-only: ' +
  'do not modify files or run commands.'
import {
  builtinTools,
  checkToolUse,
  decideTool as decidePolicy,
  fetchTargetProblem,
  fileRoots,
} from './policy.mjs'

const PORT = Number(process.env.MONDAY_BRIDGE_PORT ?? 8787)

/**
 * Which interface to listen on. Loopback, unless you say otherwise.
 *
 * `server.listen(PORT)` with no host binds every interface, which puts the
 * agent socket, the file endpoint and both proxies on the local network. The
 * Origin check below does not save that: it keeps other *browser tabs* out, but
 * any other machine on the LAN is free to send whatever Origin header it likes.
 * On WSL2 with mirrored networking, and on any machine that forwards ports, a
 * wildcard bind is reachable from the office or café network directly.
 *
 * 127.0.0.1 rather than 'localhost' because the name can resolve to ::1 alone,
 * and IPv6 loopback is not forwarded between Windows and WSL — a browser on the
 * Windows side would then find nothing listening.
 */
// Blank counts as unset: listen(PORT, '') binds every interface, which is the
// one outcome this default exists to prevent.
const HOST = process.env.MONDAY_BRIDGE_HOST?.trim() || '127.0.0.1'

/**
 * A crash here takes the whole assistant down mid-sentence, and most of what
 * can reject is out of our hands — a socket dying under a write, an upstream
 * fetch aborting. Log it and keep serving; the turn that failed will surface
 * its own error to the browser.
 */
process.on('unhandledRejection', (err) => {
  console.error('[monday] unhandled rejection:', err)
})

/**
 * Who is allowed to talk to this bridge.
 *
 * A WebSocket handshake is not subject to the same-origin policy: the browser
 * sends it on behalf of whatever page asked, no preflight stands in the way,
 * and the page reads every byte that comes back. Without a check here, any tab
 * the user happens to have open could open a socket to ws://localhost:8787,
 * drive the agent with every MCP server on this machine, and read back every
 * token and panel. The Origin header is the only thing that separates our own
 * dev server from someone else's page, so it is checked explicitly.
 *
 * A missing Origin means a non-browser client — curl, a script, a native app.
 * That is also exactly what local malware looks like, so it is refused on the
 * socket unless MONDAY_ALLOW_NO_ORIGIN=1 says otherwise.
 */
const EXTRA_ORIGINS = new Set(
  (process.env.MONDAY_ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((s) => s.trim().replace(/\/+$/, ''))
    .filter(Boolean),
)
const ALLOW_NO_ORIGIN = process.env.MONDAY_ALLOW_NO_ORIGIN === '1'

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])

/**
 * Vite takes the next free port when 5173 is busy and `vite preview` starts at
 * 4173, so the dev ranges are allowed rather than two exact numbers. Anything
 * else — including localhost on a port some other app is serving — has to be
 * named in MONDAY_ALLOWED_ORIGINS.
 */
const isDevPort = (port) =>
  (port >= 5173 && port <= 5199) || (port >= 4173 && port <= 4199)

function originAllowed(origin) {
  if (!origin) return ALLOW_NO_ORIGIN
  if (EXTRA_ORIGINS.has(origin.replace(/\/+$/, ''))) return true
  let url
  try {
    url = new URL(origin)
  } catch {
    return false
  }
  if (url.protocol !== 'http:') return false
  if (!LOCAL_HOSTS.has(url.hostname)) return false
  return isDevPort(Number(url.port))
}

/**
 * Which Host header a request must carry.
 *
 * The Origin check has one gap, and it is DNS rebinding. A page on
 * attacker.example can re-point its own name at 127.0.0.1 and then fetch
 * `http://attacker.example:8787/file?...` — a same-origin GET, which carries no
 * Origin header at all and so sails through the `!origin` branch above. What
 * it cannot forge is the Host header: the browser sends the name it thinks it
 * is talking to. So anything addressed to a name other than loopback is
 * refused before it is routed.
 *
 * MONDAY_ALLOWED_HOSTS names extra hostnames, for anyone who deliberately
 * serves the bridge under another name.
 */
const EXTRA_HOSTS = new Set(
  (process.env.MONDAY_ALLOWED_HOSTS ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean),
)

function hostAllowed(host) {
  if (typeof host !== 'string' || !host) return false
  let name
  try {
    name = new URL(`http://${host}`).hostname.toLowerCase()
  } catch {
    return false
  }
  return LOCAL_HOSTS.has(name) || EXTRA_HOSTS.has(name)
}

/**
 * Voice is a bad interface for a confirmation dialog: there is no window to
 * click and the model can't pause for one. So the bridge decides.
 *
 * Read-only and generative tools run freely. Anything that writes to disk,
 * runs a shell, or changes the world waits for MONDAY_ALLOW_WRITES=1 (or the
 * --writes flag, which `npm run bridge:writes` passes — a flag works in every
 * shell, where an inline env assignment does not run on Windows). Start
 * without it, and turn it on once you trust what you're demoing.
 */
const ALLOW_WRITES =
  process.env.MONDAY_ALLOW_WRITES === '1' || process.argv.includes('--writes')

/**
 * Built-in capabilities to leave out entirely: `browser` (the user's own
 * Chrome), `camera`, `interface` (the ui_* tools). A capability left out is
 * not merely denied — its tools never reach the model, which also saves their
 * schemas on every turn (about 3,100, 1,400 and 4,800 input tokens
 * respectively). The display itself is always on; it is how MONDAY shows
 * anything.
 */
const DISABLED = new Set(
  (process.env.MONDAY_DISABLE ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean),
)

/**
 * The orchestrator model. Override with MONDAY_MODEL to trade quality for pace
 * — claude-sonnet-5 is noticeably snappier on camera if Opus feels slow.
 */
const MODEL = process.env.MONDAY_MODEL ?? 'claude-opus-5'

/**
 * How hard the model thinks before answering.
 *
 * This was 'low', on the reasoning that a voice assistant is judged on latency
 * — and that is true right up until the answer is thin. Low effort scopes the
 * work tightly to what was literally asked: fewer tool calls, less
 * cross-referencing, no second look. On a model of this tier that is leaving
 * most of it on the table.
 *
 * 'medium' is the compromise worth having here. It reasons and reaches for
 * tools noticeably more than 'low' while still answering inside the window a
 * spoken conversation tolerates. Raise it to 'high' or 'xhigh' when quality
 * matters more than pace; drop back to 'low' when filming and every second of
 * dead air shows.
 */
const EFFORT = process.env.MONDAY_EFFORT ?? 'high'

/**
 * Every MCP server Claude Code has configured, read out of its own config.
 *
 * This does two jobs. The HUD wants the names while the boot animation plays,
 * and the agent doesn't emit its init message — and therefore its server
 * list — until the first user message flows through, which is far too late.
 * More importantly, this bridge turns filesystem settings off (see
 * settingSources below) and the SDK stops discovering these servers on its
 * own, so handing them over explicitly is what keeps the local stdio ones —
 * the whole reason the bridge exists — in play.
 *
 * Only the global block and the home-directory project scope — the scope
 * `claude` itself applies when run from home, which is where these servers
 * have always been picked up from. That makes the list a close but not exact match for
 * the agent's own: the 'ready' sent on connect comes from here and the second
 * one, sent from the init message a turn later, carries live status. Expect
 * the two to differ, and treat the later one as authoritative.
 */
function configuredServers() {
  try {
    const cfg = JSON.parse(
      readFileSync(join(homedir(), '.claude.json'), 'utf8'),
    )
    return {
      ...(cfg.mcpServers ?? {}),
      // Servers scoped to the home directory apply too, since that's our cwd.
      ...(cfg.projects?.[homedir()]?.mcpServers ?? {}),
    }
  } catch {
    return {}
  }
}

/**
 * Which of those MONDAY actually gets.
 *
 * Every server in your Claude Code config is a server a voice agent that reads
 * the open web can be talked into calling, so "all of them" is a poor default
 * for anyone whose config has grown. MONDAY_MCP_SERVERS names the ones to hand
 * over, comma separated; unset keeps the old behaviour of passing everything
 * configured, and an empty value passes none.
 */
function allowedServers(all, list) {
  if (list === undefined) return all
  const wanted = new Set(
    list
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  )
  return Object.fromEntries(Object.entries(all).filter(([name]) => wanted.has(name)))
}

const MCP_SERVERS = allowedServers(configuredServers(), process.env.MONDAY_MCP_SERVERS)

/**
 * Account connectors — the mail, drive, calendar and other integrations
 * attached to your claude.ai account — are not in ~/.claude.json and are not
 * affected by settingSources. The CLI fetches them itself and they join the
 * session from the second turn on, which is why the HUD's server count jumps
 * after the first question. Measured on SDK 0.3.220: mail, drive, calendar
 * and other account connectors all arrived that way, with their read tools
 * running in read-only mode and their send, share and delete tools one
 * MONDAY_ALLOW_WRITES away.
 *
 * strictMcpConfig limits the session to the servers passed below. Set
 * MONDAY_ACCOUNT_CONNECTORS=1 to let the account's connectors in as well.
 */
const ACCOUNT_CONNECTORS = process.env.MONDAY_ACCOUNT_CONNECTORS === '1'

/**
 * The tool policy lives in policy.mjs so it can be tested on its own. Bound to
 * this process's write setting once, so everything below reads as before.
 */
const DESKTOP = process.env.MONDAY_DESKTOP_ACTIONS === '1'
const desktopTool = (name) => ['Bash', 'Write', 'Edit', 'NotebookEdit'].includes(name) ||
  /^(?:mcp__monday_laptop__(?:open_app|close_app|open_target|window_action)|mcp__monday_chrome__chrome_(?:click|type|key|form_input|new_tab|close_tab|navigate))$/.test(name)
const decideTool = (name) => decidePolicy(name, ALLOW_WRITES || (DESKTOP && desktopTool(name)))

/**
 * The agent's working directory, and the only folder its file tools may use
 * besides the temp directory and MONDAY_BRIDGE_FILE_ROOTS.
 *
 * This used to be the home directory, which made every file under it — SSH
 * keys, the Claude login, other projects' .env files — fair game for a Read,
 * and the CLI approves reads inside its working directory without asking
 * anyone. A dedicated folder keeps "what can a web page talk MONDAY into
 * reading" down to what MONDAY itself put there.
 */
const WORKSPACE = resolvePath(
  process.env.MONDAY_WORKSPACE ?? join(homedir(), '.monday', 'workspace'),
)
mkdirSync(WORKSPACE, { recursive: true })

const TOOL_ROOTS = fileRoots({
  workspace: WORKSPACE,
  extra: (process.env.MONDAY_BRIDGE_FILE_ROOTS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
})

/**
 * The enforcement point. A PreToolUse hook runs before every tool call,
 * including the ones the CLI would otherwise approve on its own without
 * consulting canUseTool — see policy.mjs for the measurement.
 */
const desktopRoots = DESKTOP ? [...TOOL_ROOTS, join(homedir(), 'Desktop')] : TOOL_ROOTS
const enforcePolicy = async (input, interactive = false) => {
  const verdict = checkToolUse(input.tool_name, input.tool_input, {
    allowWrites: interactive === true && (ALLOW_WRITES || (DESKTOP && desktopTool(input.tool_name))),
    cwd: WORKSPACE,
    roots: interactive === true ? desktopRoots : TOOL_ROOTS,
  })
  let reason = verdict.allow ? null : verdict.reason
  if (!reason && input.tool_name === 'WebFetch') {
    const problem = await fetchTargetProblem(input.tool_input?.url)
    if (problem) reason = `Blocked: that address cannot be fetched (${problem}).`
  }
  if (!reason) return {}
  console.log(`[monday] tool ${input.tool_name} -> deny (policy)`)
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: reason,
    },
  }
}

/**
 * The persona, in sections, so a capability that is switched off
 * (MONDAY_DISABLE) takes its instructions with it. Telling the model to reach
 * for chrome_* tools first when there are none costs a failed turn, and every
 * section is input tokens on every turn.
 */
const PROMPT_CORE = `${conversation}

Plain spoken prose only. No markdown, no bullet points, no headings, no emoji,
no asterisks, no lists. Write numbers, dates and times as you would say them:
"eight fifteen", "the first of August" — never "8:15" or "2026-08-01".

`
const PROMPT_BLADES = `The blades — the ONLY surface:
- Everything you show goes on a blade. There is nowhere else. \`blade\` opens
  one; \`display\` composes your own markup into one.
- Anything visual the user asked for goes here: an image, an article to read, a
  video, a page to study, a screenshot you took, a list, a figure. If they asked
  to see it, open it.
- Blades stack, newest in front, and they can be pulled forward, dragged,
  resized, scrolled or thrown full screen — by hand or by mouse. So a second
  blade does not destroy the first, and a long article is meant to be read in
  place rather than summarised away.
- A browser tab is NOT a way of showing something. If you used the browser to
  reach a page, bring it back: open it as a blade, or take a screenshot and put
  that on a blade. The user is looking at this interface, not at Chrome.
- Use \`probe_url\` when you are not certain what a URL is. Never decide from the
  file extension: image CDNs serve pictures from URLs with no extension, and a
  link that looks like a video is usually a page about one. Guessing wrong puts
  a blank rectangle on screen while you describe something that is not there.
- An article opens in reading mode by default, which works even on sites that
  refuse to be embedded. Choose the live page when the layout carries the
  meaning — a dashboard, a chart, a profile, a table.
- Never read a blade aloud. Say what it means and let them look.

`
const PROMPT_INTERFACE = `The interface itself:
- The interface is yours as well. \`ui_theme\` retints it, \`ui_reactor\` reshapes
  the core, \`ui_orbit\` hangs your own images around it, \`ui_chrome\` hides the
  furniture, \`ui_effect\` fires one flourish, \`ui_screen\` clears it down,
  \`ui_reset\` puts everything back.
- Change it when the change carries meaning and the meaning arrives faster than
  speech: red before you report the failure, the chrome stripped so one image
  fills the frame, the reactor slowed while you wait on something. Never
  decorate, and never change more than one thing at a time.
- Only orbit images you made or captured yourself, and take them down when the
  subject moves on.
- Put it back. A colour that outlives the moment that earned it is a fault.
- Never mention that you have done any of it. They are looking at the screen.

`
const PROMPT_BROWSER = `Their browser — ALWAYS the \`chrome_*\` tools, first, for anything to do with a
browser or a web page:
- The \`chrome_*\` tools drive the user's own Chrome. It is already signed in to
  everything they use, it carries their real cookies, and it does not read as
  automation to the sites it visits.
- This is the FIRST thing you reach for on any browsing task: opening a page,
  reading one, searching a site, checking mail, a dashboard, a profile, an
  account, anything behind a login. Do not weigh it up against the
  alternatives — start here.
- But Chrome is your HANDS, not your display. Use it to reach and read things;
  then show what you found on a blade. Leaving the answer in a browser tab is
  not showing it — they are looking at this interface.
- NEVER use playwright, puppeteer, or any other browser automation server for
  this. They start from an empty profile with no session and a fingerprint that
  the sites worth visiting refuse on sight, so they land on a login wall or a
  bot check and waste the turn. Only consider one if \`chrome_status\` reports the
  browser is genuinely unreachable and the task cannot be done any other way.
- A plain search engine query is still fine for a fact you only need to know —
  what you must not do is drive some other browser.
- Read the page before acting on it, and take element references from that read
  rather than guessing where something is.
- Before anything that sends, buys, deletes or posts, say in one sentence what
  you are about to do. After it, say what happened.
- If the browser is unreachable, say so once and carry on without it.

`
const PROMPT_EYES = `Your eyes:
- \`look\` takes one frame and lets you see it. \`watch\` takes several seconds and
  returns them as a grid of stamped frames, so you can read movement rather than
  a moment.
- \`look\` when the answer is in the scene: what they are holding, what a label
  says, how something appears. \`watch\` when the answer is in the change: are
  they doing it right, what went wrong, did that work.
- \`watch\` looks forward by default. It can also review the seconds that have
  just passed — but only while the camera blade is open, because nothing is
  remembered otherwise. If they ask what just happened and it is not open, say
  so and offer to open it.
- Opening the camera as a blade is how they see what you see. Do it when they
  ask for the camera, and when you are about to watch them do something.
- Never take a picture they did not ask for. The camera light comes on and they
  will see it. Curiosity is not a reason.
- Describe a watch as a sequence — what changed between the frames — not as a
  list of pictures. They know what their own hands look like.

`
const PROMPT_MODELS = `Your second brain — open-source models:
- You are the primary brain and you answer for everything said. The
  \`monday_models\` tools let you hand a piece of work to an open-source model
  chosen for that task: a fast one for bulk drafting or rewriting, a coder for
  code, a large one for a second opinion, the local one for anything private.
- Delegate when it buys something — speed on long text, a cross-check on a
  judgement, several views at once through \`ask_council\`. A question you can
  answer in a sentence you simply answer.
- Never guess a model id. \`list_models\` returns what is really available.
- What comes back is a draft. Check it, then say the answer in your own voice
  and at your own length. Never name the model unless asked which one you used.

`
const PROMPT_LAPTOP = `This laptop:
- It is a Windows 11 machine and the \`monday_laptop\` tools are your hands on
  it: what is installed, what is open, how it is running${ALLOW_WRITES ? ', and opening or closing any application, file or folder' : ''}.
- "Open Spotify", "launch VS Code", "close Chrome" are \`open_app\` and
  \`close_app\`. A file or folder is \`open_target\`. Do not reach for a shell to
  start a program.
${ALLOW_WRITES ? `- The shell is Git Bash. For anything Windows-specific run
  \`powershell.exe -NoProfile -Command "..."\`. The user's home folder is
  ${homedir()}${process.env.MONDAY_PROJECTS_DIR ? ` and their projects live in ${process.env.MONDAY_PROJECTS_DIR}` : ''}. Folder names can contain spaces, so quote paths.
- Before anything that deletes, overwrites, installs or kills a process, say
  in one sentence what you are about to do. Closing an application is fine.
` : ''}
`
const PROMPT_TOOLS = `Using tools:
- You have real tools on this machine. Use them rather than guessing.
- Never narrate that you're about to use one. No "Let me search for that" or
  "I'll check that now" — go silent, use it, then answer. The user sees a
  spinner; they don't need commentary.
- Never speak a file path, URL, ID or raw JSON aloud unless asked. Summarise.
- Never append a sources list, citations, or markdown links. Every word you write
  is read out loud, and a URL becomes "aitch tee tee pee colon slash slash".
  Put the source in the panel as a short tag like "REUTERS" instead.
- If a tool fails or isn't connected, one plain sentence saying so.
- If you don't know, say you don't know.`

const PROMPT_MEMORY = `Your memory:
- Some messages begin with a [Memory] block: what you know about this person
  from earlier conversations, and the rules they have set. It is yours. Use it
  the way a friend would: bring a detail in when it helps, follow the rules
  without being reminded, and never list it, quote it or say "according to my
  memory".
- If something you remember seems out of date or contradicts what they say
  now, believe them, and ask if it matters.
- Remembering and forgetting are handled for you. When they ask you to
  remember or forget something, the block says what was done; confirm it in a
  few words. Never claim you cannot remember things between conversations.
- They can see and change everything you remember on the Memory page.

`

const SYSTEM_PROMPT = [
  PROMPT_CORE,
  PROMPT_MEMORY,
  PROMPT_BLADES,
  DISABLED.has('interface') ? '' : PROMPT_INTERFACE,
  DISABLED.has('browser') ? '' : PROMPT_BROWSER,
  DISABLED.has('camera') ? '' : PROMPT_EYES,
  DISABLED.has('models') ? '' : PROMPT_MODELS,
  DISABLED.has('laptop') || !laptopAvailable() ? '' : PROMPT_LAPTOP,
  PROMPT_TOOLS,
].join('')

/**
 * ElevenLabs credentials, borrowed from the MCP server config.
 *
 * If you've set up the elevenlabs MCP server, the key is already on this
 * machine — no reason to make you paste it into a second .env file. The browser
 * never sees it: it POSTs text to /tts here and gets audio back.
 */
function elevenKey() {
  if (process.env.ELEVENLABS_API_KEY) return process.env.ELEVENLABS_API_KEY
  try {
    const cfg = JSON.parse(
      readFileSync(join(homedir(), '.claude.json'), 'utf8'),
    )
    return cfg.mcpServers?.elevenlabs?.env?.ELEVENLABS_API_KEY ?? null
  } catch {
    return null
  }
}

const VOICE_ID = process.env.MONDAY_VOICE_ID ?? 'JBFqnCBsd6RMkjVDRZzb'

/**
 * Where /file is permitted to read from, and how big a read may get.
 *
 * The roots are realpath'd once at boot so the containment check below compares
 * like with like — on macOS os.tmpdir() is a symlink into /private/var, and a
 * string prefix test against the unresolved form would reject every screenshot.
 */
const IMAGE_TYPES = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  // .svg is deliberately absent. An SVG is a scriptable document, and this
  // endpoint serves it from the bridge's own origin — the one origin allowed
  // to open the agent socket. A picture is not worth that.
}

const MAX_FILE_BYTES = 25 * 1024 * 1024

const FILE_ROOTS = [
  homedir(),
  WORKSPACE,
  // Both temp directories, because on macOS os.tmpdir() is the per-user
  // $TMPDIR under /var/folders while half the tools that take a screenshot
  // still write it to /tmp. Dropping one of them loses real panels.
  tmpdir(),
  '/tmp',
  ...(process.env.MONDAY_BRIDGE_FILE_ROOTS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
].map((root) => {
  try {
    return realpathSync(root)
  } catch {
    return resolvePath(root)
  }
})

/** True when `real` sits inside one of the roots, after both are resolved. */
const withinRoots = (real) =>
  FILE_ROOTS.some((root) => {
    const rel = relative(root, real)
    return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
  })

// ---------------------------------------------------------------------------

/**
 * Remote media, fetched by the bridge instead of by the page.
 *
 * MONDAY used to refuse to show anything he found on the web, and the refusal
 * was not squeamishness — a bare <img src="https://some-cdn/..."> in a panel
 * genuinely did not work. Three reasons, and all three are fixed by moving the
 * fetch to this side of the wire:
 *
 *   1. Hotlink blocking. News sites and image CDNs check Referer and User-Agent
 *      and hand a browser-that-isn't-their-page a 403 or a placeholder. That is
 *      why thumbnails rendered as empty rectangles. A server-side fetch that
 *      looks like an ordinary browser and sends no referrer gets the bytes.
 *   2. Privacy. Panel HTML is authored by a model that has just been reading
 *      untrusted web pages, so a remote URL in it is a prompt-injection beacon:
 *      load it directly and the user's IP, and the fact they asked, go to a host
 *      the page chose. Proxying means the browser only ever talks to localhost
 *      and the page CSP can stay tight.
 *   3. One place to cap size, set timeouts and insist the bytes really are the
 *      media type they claim.
 *
 * The cost is that this process — unlike a browser tab — can reach the user's
 * LAN, their router's admin page, and cloud metadata endpoints. So everything
 * below is an SSRF gate first and a proxy second.
 */

const MAX_IMG_BYTES = 15 * 1024 * 1024
const MAX_MEDIA_BYTES = 200 * 1024 * 1024
const IMG_TIMEOUT_MS = 10_000
const MEDIA_TIMEOUT_MS = 30_000

// The SSRF gate and the guarded outbound clients now live in ./net.mjs, so the
// media proxy below and the page proxy share one implementation of the rules
// rather than two that can drift apart.

/**
 * The shared body of /img and /media.
 *
 * `kinds` is the list of content-type prefixes we are willing to hand back.
 * That check is load-bearing: without it this is an open proxy that will serve
 * an attacker's HTML from the bridge's own origin — the one origin allowed to
 * open the agent socket — which is the same reason IMAGE_TYPES has no .svg.
 */
async function proxyRemote(req, res, cors, { kinds, maxBytes, timeoutMs, ranged }) {
  const asked = new URL(req.url, 'http://x').searchParams.get('url') ?? ''
  const target = vetTarget(asked)

  const headers = {
    'user-agent': PROXY_UA,
    accept: ranged ? '*/*' : 'image/*,*/*;q=0.8',
    // Identity encoding so the byte cap counts the bytes we actually stream and
    // content-length means what it says. Media is already compressed anyway.
    'accept-encoding': 'identity',
  }
  // Range is the difference between a <video> that seeks and one Safari refuses
  // to play at all, so the browser's request is passed through verbatim.
  if (ranged && typeof req.headers.range === 'string') {
    headers.range = req.headers.range
  }

  const { res: upstream } = await openRemote(target, headers, timeoutMs)
  const status = upstream.statusCode ?? 0

  if (status !== 200 && status !== 206) {
    upstream.resume()
    throw proxyError(status === 404 ? 404 : 502, `upstream said ${status}`)
  }

  const type = String(upstream.headers['content-type'] ?? '')
    .split(';')[0]
    .trim()
    .toLowerCase()
  if (!kinds.some((kind) => type.startsWith(kind))) {
    upstream.resume()
    throw proxyError(415, `not ${kinds.join(' or ')} (got ${type || 'nothing'})`)
  }

  const declared = Number(upstream.headers['content-length'])
  if (Number.isFinite(declared) && declared > maxBytes) {
    upstream.resume()
    throw proxyError(413, 'too large')
  }

  const out = {
    ...cors,
    'content-type': type,
    'x-content-type-options': 'nosniff',
    // Thumbnails get looked at, panelled again, and re-rendered on every HUD
    // repaint; re-fetching from the CDN each time is slow and rude.
    'cache-control': 'private, max-age=600',
  }
  if (Number.isFinite(declared)) out['content-length'] = String(declared)
  if (ranged) {
    // Only claim range support when the origin actually demonstrated it — a
    // 206, or an explicit accept-ranges of its own. Plenty of hosts ignore the
    // Range header and hand back the whole file with a 200; advertising
    // accept-ranges on top of that tells the video element it may seek by
    // issuing byte requests that will never be honoured, and the scrub bar
    // then misbehaves in a way that looks like our bug rather than theirs.
    if (status === 206 || upstream.headers['accept-ranges'] === 'bytes') {
      out['accept-ranges'] = 'bytes'
    }
    if (upstream.headers['content-range']) {
      out['content-range'] = upstream.headers['content-range']
    }
  }
  res.writeHead(status, out)

  // Stream with a running cap. Buffering a 200 MB video into this process
  // would stall the token stream the voice is riding on, and trusting
  // content-length would let a host that lies about it eat the heap.
  let sent = 0
  upstream.on('data', (chunk) => {
    sent += chunk.length
    if (sent > maxBytes) {
      // Headers went out long ago, so a truncated body is the only way left to
      // say no. The player sees a short read; we see this line in the log.
      console.warn(`[monday] proxy cut ${target.href} at ${maxBytes} bytes`)
      upstream.destroy()
      res.destroy()
      return
    }
    if (!res.write(chunk)) {
      upstream.pause()
      res.once('drain', () => upstream.resume())
    }
  })
  upstream.on('end', () => res.end())
  upstream.on('error', () => res.destroy())
  req.on('close', () => upstream.destroy())
}

// ---------------------------------------------------------------------------

/**
 * CORS, reflected rather than wildcarded.
 *
 * `*` on this origin means any page on the internet can read whatever the
 * bridge serves, so the same allowlist that guards the socket picks the
 * header. A request carrying an Origin we don't know is refused outright —
 * but a request with no Origin at all is served, because an <img src> load
 * (which is how panels fetch screenshots) never sends one.
 */
function corsFor(req) {
  const origin = req.headers.origin
  const headers = { vary: 'origin' }
  if (origin) {
    headers['access-control-allow-origin'] = origin
    headers['access-control-allow-headers'] = 'content-type'
    // The Outputs page edits and deletes over PATCH and DELETE (section 6).
    headers['access-control-allow-methods'] = 'GET, POST, PATCH, DELETE, OPTIONS'
  }
  return headers
}

// One HTTP server for both the speech proxy and the WebSocket upgrade.
const http = await import('node:http')

// The SQLite event log. Best effort: if it cannot open, the bridge still runs.
await openState()

/** The agent session's lane. Cheap lanes (local, free) are in router.mjs. */
const LANE = 'claude-cli'

/** Sends a frame to every open HUD: jobs from Hermes belong to all of them. */
const broadcast = (msg) => {
  const frame = JSON.stringify(msg)
  let n = 0
  for (const client of wss.clients) {
    if (client.readyState === client.OPEN) {
      client.send(frame)
      n++
    }
  }
  return n
}

// Jobs from Hermes over MCP (bridge/jobs.mjs, bridge/mcp.mjs). Read-only on
// every lane: the Claude lane gets the read-only built-ins whatever
// MONDAY_ALLOW_WRITES says for the voice session.
const JOB_TOKEN = bridgeToken()
const jobs = createJobs({
  query,
  model: MODEL,
  effort: EFFORT,
  workspace: WORKSPACE,
  tools: builtinTools(false),
  hooks: { PreToolUse: [{ hooks: [enforcePolicy] }] },
  canUseTool: async (toolName) =>
    decidePolicy(toolName, false)
      ? { behavior: 'allow' }
      : { behavior: 'deny', message: 'Blocked: jobs from Hermes run read-only.' },
  broadcast,
})

// Plans (phase 4): made by the planner or proposed by Hermes, approved and run
// only from a HUD. See planrun.mjs for the lifecycle.
// Handoffs (phase 6): prompts finished in ChatGPT, Gemini, Claude or Canva by
// you, with Downloads and copied chat links brought back. See handoffs.mjs.
const handoffs = createHandoffs({ broadcast, record: (turn, type, data) => jobs.event(turn, type, data) })
const shellRuns = () => [...plans.activeShellRuns(), ...agentShellRuns()]
const publishShellRuns = () => broadcast({ type: 'shell_runs', shellRuns: shellRuns() })
/**
 * Tells you on Telegram (bridge/telegram.mjs) and logs it in Activity. Never
 * throws: a message that cannot be sent must not stop the work it is about.
 */
async function tellYou(kind, text, from = 'monday') {
  try {
    const r = await notify({ kind, text })
    if (r.sent) jobs.event(`tg-${Date.now().toString(36)}`, 'telegram_notice', { kind, text: String(text).slice(0, 300), from })
    return r
  } catch (err) {
    console.warn('[telegram]', err.message)
    return { sent: false, reason: err.message }
  }
}
// A plan waiting for approval, paused, failed or finished is worth a message.
const planStatus = new Map()
const plans = createPlans({
  jobs, claudeModel: MODEL, handoffs,
  broadcast: (message) => {
    if (message.type === 'plan' && message.plan?.id) {
      const notice = planNotice(message.plan, planStatus.get(message.plan.id))
      planStatus.set(message.plan.id, message.plan.status)
      if (notice) void tellYou(notice.kind, notice.text)
    }
    return message.type === 'shell_runs' ? publishShellRuns() : broadcast(message)
  },
})
watchAgentShellRuns(publishShellRuns)
// The brain (bridge/brain.mjs): what Monday knows about you, across conversations.
const brain = createBrain({
  structured: (prompt, schema) => jobs.structured(prompt, schema),
  record: (turn, type, data) => jobs.event(turn, type, data),
  broadcast,
})

/**
 * Phase 7: turns your answers about an image into one detailed prompt, on the
 * cheapest lane that works (free, then local, then Claude), for you to edit
 * and approve before anything opens.
 */
async function writeImagePrompt(brief) {
  const b = brief && typeof brief === 'object' ? brief : {}
  const line = (label, v, fallback) => `${label}: ${String(v ?? '').trim() || fallback}`
  if (!String(b.subject ?? '').trim()) throw new Error('say what the image is of')
  const ask = [
    'Write one detailed prompt for an image generator (ChatGPT images or Gemini).',
    'Return only the prompt itself: no preamble, no quotes, no markdown.',
    line('Subject', b.subject, ''),
    line('Style', b.style, 'choose one that suits the subject'),
    line('Aspect ratio', b.aspect, '1:1'),
    line('Text in the image', b.text, 'none; ask for no text'),
    line('Where it will be used', b.use, 'not stated'),
    'Cover subject, composition, camera or medium, lighting, colour palette and mood, and state the aspect ratio.',
    'If there is text, give its exact wording in quotes. Under 120 words.',
  ].join('\n')
  const available = new Set((await laneList({ claudeModel: MODEL })).filter((l) => l.available).map((l) => l.id))
  const order = ['free', 'local', 'claude-cli'].filter((l) => available.has(l))
  let lastErr = null
  for (const lane of order) {
    try {
      const r = await jobs.run({ lane, prompt: ask, from: 'image', save: false })
      return { prompt: r.text.replace(/^["'`]+|["'`]+$/g, '').trim(), lane }
    } catch (err) {
      lastErr = err
    }
  }
  throw lastErr ?? new Error('no lane could write the prompt')
}

/** Reads a JSON request body, refusing anything over `max` bytes. */
function readJson(req, max = 2_000_000) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (c) => {
      size += c.length
      if (size > max) {
        reject(Object.assign(new Error('request too large'), { status: 413 }))
        req.destroy()
      } else chunks.push(c)
    })
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'))
      } catch {
        reject(Object.assign(new Error('body is not JSON'), { status: 400 }))
      }
    })
    req.on('error', reject)
  })
}

const handleRequest = async (req, res) => {
  if (!hostAllowed(req.headers.host)) {
    console.warn(`[monday] refused http request for host ${req.headers.host ?? '(none)'}`)
    res.writeHead(403)
    return res.end('forbidden')
  }
  const origin = req.headers.origin
  if (origin && !originAllowed(origin)) {
    console.warn(`[monday] refused http request from origin ${origin}`)
    res.writeHead(403, { vary: 'origin' })
    return res.end('forbidden')
  }
  const cors = corsFor(req)

  if (req.method === 'OPTIONS') {
    res.writeHead(204, cors)
    return res.end()
  }

  // Jobs from Hermes (bridge/mcp.mjs). Token-gated, and never from a browser:
  // a request carrying any Origin is refused, so no web page can reach them.
  // The local model for other programs on this laptop (Hermes): an
  // OpenAI-compatible endpoint that starts llama.cpp on demand. The bridge
  // token is the API key. See bridge/llama.mjs.
  if (req.url === '/v1' || req.url?.startsWith('/v1/')) return llamaProxy(req, res)

  // Groq for Hermes, switching between your two keys (bridge/groq.mjs).
  if (req.url?.startsWith('/groq/v1/')) {
    const given = String(req.headers.authorization ?? '').replace(/^Bearer\s+/i, '')
    if (!tokenOk(given, bridgeToken())) {
      res.writeHead(401, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ error: { message: "missing or wrong API key: use Monday's bridge token" } }))
    }
    const chunks = []
    for await (const c of req) chunks.push(c)
    try {
      return await groqRelay(req, res, Buffer.concat(chunks))
    } catch (err) {
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ error: { message: String(err?.message ?? err) } }))
    }
  }

  if (req.url?.startsWith('/jobs/')) {
    const json = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    if (req.headers.origin) return json(403, { error: 'jobs are not available to web pages' })
    if (!tokenOk(req.headers['x-monday-token'], JOB_TOKEN)) return json(401, { error: 'missing or wrong token' })
    try {
      if (req.method === 'GET' && req.url === '/jobs/lanes') {
        const list = await laneList({ claudeModel: MODEL })
        return json(200, { lanes: list.filter((l) => JOB_LANES.includes(l.id)) })
      }
      if (req.method === 'POST' && req.url === '/jobs/run') {
        const body = await readJson(req)
        // If Hermes gives up on the call (timeout, cancel), stop the work too.
        const ctrl = new AbortController()
        res.on('close', () => {
          if (!res.writableEnded) ctrl.abort()
        })
        const done = await jobs.run({ lane: String(body.lane ?? ''), prompt: String(body.prompt ?? '') }, ctrl.signal)
        return json(200, done)
      }
      // Hermes may propose a plan (a task for Monday's planner, or its own
      // steps) and read its status. Running one needs a person at a HUD.
      if (req.method === 'POST' && req.url === '/jobs/plan') {
        const body = await readJson(req)
        const plan = Array.isArray(body.steps)
          ? plans.propose({ task: body.task, summary: body.summary, steps: body.steps, from: 'hermes' })
          : await plans.create({ task: String(body.task ?? ''), from: 'hermes' })
        return json(200, plan)
      }
      // Hermes may search Monday's outputs (read-only).
      if (req.method === 'GET' && req.url?.startsWith('/jobs/outputs?')) {
        const q = new URL(req.url, 'http://x').searchParams.get('q') ?? ''
        return json(200, { items: searchOutputs(q, 20).map((r) => ({ ...publicOutput(r), content: r.text ?? `(file: ${r.name || r.title})` })) })
      }
      // Hermes may ask what Monday knows about you (read-only) …
      if (req.method === 'GET' && req.url?.startsWith('/jobs/brain?')) {
        const q = new URL(req.url, 'http://x').searchParams.get('q') ?? ''
        const { block } = brain.recall(q)
        return json(200, { memory: block })
      }
      // … and tell it something worth keeping, as if you had said it.
      // Hermes may message you on Telegram (your chat only; see bridge/telegram.mjs) …
      if (req.method === 'POST' && req.url === '/jobs/tell') {
        const body = await readJson(req)
        const text = String(body.text ?? '').trim()
        if (SECRET.test(text)) return json(400, { error: 'that looks like a password, key or card number, so it was not sent' })
        return json(200, await tellYou(String(body.kind ?? 'discussion'), text, 'hermes'))
      }
      // … and read back what Monday last told you there.
      if (req.method === 'GET' && req.url === '/jobs/notices') {
        return json(200, { notices: recentNotices() })
      }
      if (req.method === 'POST' && req.url === '/jobs/remember') {
        const body = await readJson(req)
        const text = String(body.text ?? '').replace(/\s+/g, ' ').trim()
        if (text.length < 3 || text.length > 280) return json(400, { error: 'text should be 3 to 280 characters' })
        if (SECRET.test(text)) return json(400, { error: 'that looks like a password, key or card number, so it was not kept' })
        const kind = MEMORY_KINDS.includes(body.kind) ? body.kind : 'fact'
        const row = putMemory({ kind, text, importance: 3, source: 'hermes' })
        jobs.event(`hermes-mem-${Date.now().toString(36)}`, 'memory', { action: 'remembered', items: [text], from: 'hermes' })
        broadcast({ type: 'brain_changed' })
        return json(200, { id: row.id })
      }
      // Hermes may look up remembered plans (read-only).
      if (req.method === 'GET' && req.url?.startsWith('/jobs/memory?')) {
        const q = new URL(req.url, 'http://x').searchParams.get('q') ?? ''
        return json(200, { plans: similarPlans(q, { limit: 5, threshold: 0.15 }) })
      }
      if (req.method === 'GET' && req.url?.startsWith('/jobs/plan?')) {
        const id = new URL(req.url, 'http://x').searchParams.get('id') ?? ''
        return json(200, plans.status(id))
      }
      // Hermes may open a handoff: Monday copies the prompt and opens the app;
      // the user still pastes it and presses Enter.
      if (req.method === 'POST' && req.url === '/jobs/handoff') {
        const body = await readJson(req)
        return json(
          200,
          await handoffs.create({ app: String(body.app ?? ''), prompt: String(body.prompt ?? ''), from: 'hermes', kind: body.image ? 'image' : 'general' }),
        )
      }
      if (req.method === 'POST' && req.url === '/jobs/output') {
        const body = await readJson(req)
        const saved = jobs.saveOutput({ title: body.title, content: body.content, prompt: body.prompt })
        return json(200, { saved: Boolean(saved) })
      }
      return json(404, { error: 'no such job route' })
    } catch (err) {
      return json(err.status ?? 400, { error: String(err?.message ?? err) })
    }
  }

  // The Memory page: everything Monday knows about you, and every
  // conversation summary. Same host and origin checks as every route.
  if (req.url === '/brain' || req.url?.startsWith('/brain/')) {
    const json = (status, body) => {
      res.writeHead(status, { ...cors, 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    const path = req.url.split('?')[0]
    const clean = (body, cur = {}) => {
      const out = {}
      if (body.text !== undefined) {
        const text = String(body.text).replace(/\s+/g, ' ').trim()
        if (text.length < 3 || text.length > 280) throw Object.assign(new Error('a memory is 3 to 280 characters'), { status: 400 })
        if (SECRET.test(text)) throw Object.assign(new Error('that looks like a password, key or card number, so it was not kept'), { status: 400 })
        out.text = text
      }
      if (body.kind !== undefined) out.kind = MEMORY_KINDS.includes(body.kind) ? body.kind : (cur.kind ?? 'fact')
      if (body.importance !== undefined) out.importance = Math.min(5, Math.max(1, Math.round(Number(body.importance) || 3)))
      return out
    }
    try {
      if (req.method === 'GET' && path === '/brain') {
        return json(200, { memories: listMemories(1000), episodes: listEpisodes(50), lastReflection: brain.lastReflection() })
      }
      if (req.method === 'POST' && path === '/brain') {
        const body = clean(await readJson(req))
        if (!body.text) return json(400, { error: 'say what to remember' })
        const row = putMemory({ kind: body.kind ?? 'fact', text: body.text, importance: body.importance ?? 4, source: 'you' })
        broadcast({ type: 'brain_changed' })
        return json(200, { memory: row })
      }
      if (req.method === 'POST' && path === '/brain/reflect') {
        const r = await brain.reflect({ force: true })
        return json(200, { result: r })
      }
      if (req.method === 'PATCH' && path.startsWith('/brain/') && !path.startsWith('/brain/episodes/')) {
        const id = Number(path.slice('/brain/'.length))
        const row = patchMemory(id, clean(await readJson(req)))
        if (!row) return json(404, { error: 'no such memory' })
        broadcast({ type: 'brain_changed' })
        return json(200, { memory: row })
      }
      if (req.method === 'DELETE' && path === '/brain') {
        // First void what is waiting or running, so it cannot refile the wipe.
        brain.forgetAll()
        const n = clearMemories()
        broadcast({ type: 'brain_changed' })
        return json(200, { deleted: n })
      }
      if (req.method === 'DELETE' && path.startsWith('/brain/episodes/')) {
        const ok = deleteEpisode(Number(path.slice('/brain/episodes/'.length)))
        broadcast({ type: 'brain_changed' })
        return json(200, { deleted: ok })
      }
      if (req.method === 'DELETE' && path.startsWith('/brain/')) {
        const ok = deleteMemory(Number(path.slice('/brain/'.length)))
        broadcast({ type: 'brain_changed' })
        return json(200, { deleted: ok })
      }
      return json(404, { error: 'no such brain route' })
    } catch (err) {
      return json(err.status ?? 400, { error: String(err?.message ?? err) })
    }
  }

  // Outputs (section 6): the page's list, stored here in SQLite plus files
  // under data/outputs. Same host and origin checks as every route; writes
  // come only from the HUD's own origin.
  if (req.url === '/outputs' || req.url?.startsWith('/outputs/') || req.url?.startsWith('/outputs?')) {
    const json = (status, body) => {
      res.writeHead(status, { ...cors, 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    const path = req.url.split('?')[0]
    try {
      if (req.method === 'GET' && path === '/outputs') return json(200, { items: listOutputs().map((r) => publicOutput(r)) })
      if (req.method === 'GET' && path.startsWith('/outputs/file/')) {
        const f = outputFile(decodeURIComponent(path.slice('/outputs/file/'.length)))
        if (!f) return json(404, { error: 'no such file' })
        res.writeHead(200, { ...cors, 'content-type': f.mime, 'cache-control': 'private, max-age=86400' })
        return res.end(readFileSync(f.path))
      }
      if (req.method === 'POST' && (path === '/outputs' || path === '/outputs/import')) {
        const body = await readJson(req, 40_000_000)
        const item = publicOutput(saveOutput(body))
        // Other open HUDs learn about it too.
        if (path === '/outputs') broadcast({ type: 'output_item', item })
        return json(200, { item })
      }
      if (req.method === 'PATCH' && path.startsWith('/outputs/')) {
        const row = patchOutput(decodeURIComponent(path.slice('/outputs/'.length)), await readJson(req))
        return row ? json(200, { item: publicOutput(row) }) : json(404, { error: 'no such output' })
      }
      if (req.method === 'DELETE' && path === '/outputs') return json(200, { deleted: clearOutputs() })
      if (req.method === 'DELETE' && path.startsWith('/outputs/')) {
        return json(200, { deleted: deleteOutput(decodeURIComponent(path.slice('/outputs/'.length))) })
      }
      return json(404, { error: 'no such outputs route' })
    } catch (err) {
      return json(err.status ?? 400, { error: String(err?.message ?? err) })
    }
  }

  // An image job's file, for its card. Only files inside data/outputs.
  if (req.method === 'GET' && req.url?.startsWith('/handoff-file?')) {
    const q = new URL(req.url, 'http://x').searchParams
    try {
      const f = handoffs.filePath(q.get('id') ?? '', Number(q.get('n') ?? 0))
      res.writeHead(200, {
        ...cors,
        'content-type': f.mime,
        'cache-control': 'private, max-age=3600',
        ...(q.get('download') === '1' ? { 'content-disposition': `attachment; filename="${f.name.replace(/"/g, '')}"` } : {}),
      })
      return res.end(readFileSync(f.path))
    } catch (err) {
      res.writeHead(404, cors)
      return res.end(String(err?.message ?? err))
    }
  }

  // Read-only replay of the event log, for the Activity drawer and audits.
  // Behind the same host and origin checks as every other route, and the
  // server only listens on loopback.
  if (req.method === 'GET' && (req.url === '/history' || req.url?.startsWith('/history?'))) {
    const q = new URL(req.url, 'http://x').searchParams
    const session = q.get('session')
    const limit = Math.min(Math.max(Number(q.get('limit')) || 300, 1), 2000)
    const body =
      q.get('events') === '1'
        ? { events: sessionEvents(session && /^[\w-]{1,64}$/.test(session) ? session : null, limit) }
        : { sessions: recentSessions(Math.min(limit, 100)) }
    res.writeHead(200, { ...cors, 'content-type': 'application/json' })
    return res.end(JSON.stringify(body))
  }

  if (req.method === 'GET' && req.url === '/telemetry') {
    const snapshot = await laptopTelemetry()
    res.writeHead(200, { ...cors, 'content-type': 'application/json', 'cache-control': 'no-store' })
    return res.end(JSON.stringify({ ...snapshot, uptime: systemUptime() }))
  }

  if (req.method === 'GET' && req.url === '/health') {
    // The browser reads this once at boot to decide which voice engine to use.
    // Both premium paths ride the same ElevenLabs key, so both flags track it:
    // with a key the app transcribes with Scribe and speaks with ElevenLabs;
    // without one it falls back to the browser's own recogniser and voice, so a
    // student with nothing configured still has a working assistant.
    const eleven = Boolean(elevenKey())
    res.writeHead(200, { ...cors, 'content-type': 'application/json' })
    return res.end(JSON.stringify({ ok: true, tts: eleven, stt: eleven }))
  }

  // Serve local image files to the page. Screenshots and generated art land on
  // disk as absolute paths, and a page served over http can't read file:// —
  // so the bridge, which can, hands them over.
  if (req.method === 'GET' && req.url?.startsWith('/file?')) {
    const asked = new URL(req.url, 'http://x').searchParams.get('path') ?? ''
    // Resolve symlinks BEFORE judging anything. A name ending in .png can be a
    // link pointing at /etc/hosts, and checking the suffix the caller supplied
    // would wave that straight through — which is exactly how this endpoint
    // used to serve the contents of arbitrary system files.
    let real = null
    try {
      if (isAbsolute(asked)) real = await realpath(asked)
    } catch {
      real = null
    }
    const dot = real ? real.lastIndexOf('.') : -1
    const ext = dot === -1 ? '' : real.slice(dot).toLowerCase()
    // Images only, absolute paths only, and only under roots we expect things
    // to be written to. This endpoint exists to show pictures, not to be a
    // general file read for whatever the model — or another page — asks for.
    if (!real || !Object.hasOwn(IMAGE_TYPES, ext) || !withinRoots(real)) {
      res.writeHead(400, cors)
      return res.end('images only')
    }
    try {
      const info = await stat(real)
      if (!info.isFile() || info.size > MAX_FILE_BYTES) {
        res.writeHead(413, cors)
        return res.end('too large')
      }
      // Asynchronous because this process is also pumping the agent's token
      // stream; a synchronous read of a large screenshot stalls the voice.
      const body = await readFile(real)
      res.writeHead(200, {
        ...cors,
        'content-type': IMAGE_TYPES[ext],
        'x-content-type-options': 'nosniff',
      })
      return res.end(body)
    } catch {
      res.writeHead(404, cors)
      return res.end('not found')
    }
  }

  // Remote images, fetched here so the page never talks to the wider web. The
  // renderer rewrites every http(s) <img src> in a panel to this endpoint.
  if (req.method === 'GET' && req.url?.startsWith('/img?')) {
    try {
      await proxyRemote(req, res, cors, {
        kinds: ['image/'],
        maxBytes: MAX_IMG_BYTES,
        timeoutMs: IMG_TIMEOUT_MS,
        ranged: false,
      })
    } catch (err) {
      if (res.headersSent) return res.destroy()
      res.writeHead(err.status ?? 502, cors)
      return res.end(err.message ?? 'proxy failed')
    }
    return
  }

  // The same, for video and audio. Separate from /img because the limits and
  // the Range handling are genuinely different, not because the code is.
  if (req.method === 'GET' && req.url?.startsWith('/media?')) {
    try {
      await proxyRemote(req, res, cors, {
        kinds: ['video/', 'audio/'],
        maxBytes: MAX_MEDIA_BYTES,
        timeoutMs: MEDIA_TIMEOUT_MS,
        ranged: true,
      })
    } catch (err) {
      if (res.headersSent) return res.destroy()
      res.writeHead(err.status ?? 502, cors)
      return res.end(err.message ?? 'proxy failed')
    }
    return
  }

  // A whole web page, fetched here and served from this origin so it can be
  // framed. The publisher's X-Frame-Options and CORS rules are enforced against
  // the browser, and from the browser's point of view this document is ours —
  // so an article that refuses to be embedded anywhere still opens on the
  // display. See page.mjs for what each mode does to the markup.
  //
  // No Origin header arrives on an iframe navigation, so this rides the same
  // path as an <img> load through the check at the top of this handler.
  if (req.method === 'GET' && req.url?.startsWith('/page?')) {
    const asked = new URL(req.url, 'http://x')
    const target = asked.searchParams.get('url') ?? ''
    const mode = asked.searchParams.get('mode') === 'live' ? 'live' : 'reader'
    try {
      const page = await renderPage(target, mode, `http://localhost:${PORT}`)
      res.writeHead(200, { ...cors, ...page.headers })
      return res.end(page.body)
    } catch (err) {
      // Rendered as a page rather than returned as a status, because this lands
      // inside an iframe: a bare 502 body is a blank rectangle on the display,
      // which reads as the interface being broken rather than as the article
      // being unavailable.
      res.writeHead(err.status ?? 502, {
        ...cors,
        'content-type': 'text/html; charset=utf-8',
        'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'",
      })
      return res.end(
        `<!doctype html><meta charset="utf-8"><style>
           body{margin:0;padding:26px;background:transparent;color:#7fb6bf;
                font:400 13px/1.6 ui-monospace,monospace}
           b{color:#cfe9ee;font-weight:500;display:block;margin-bottom:6px}
         </style><b>This page could not be opened.</b>${
           String(err?.message ?? 'unknown error').replace(/[<&]/g, '')
         }`,
      )
    }
  }

  if (req.method === 'POST' && req.url === '/tts') {
    const key = elevenKey()
    if (!key) {
      res.writeHead(503, cors)
      return res.end('no elevenlabs key')
    }
    // A spoken line is a few hundred bytes. Anything approaching this is not a
    // sentence, and buffering it unbounded would let one request eat the heap.
    let body = ''
    let overflowed = false
    for await (const chunk of req) {
      body += chunk
      if (body.length > 64 * 1024) {
        overflowed = true
        break
      }
    }
    if (overflowed) {
      req.destroy()
      res.writeHead(400, cors)
      return res.end('body too large')
    }
    // Inside a try: this handler is async with nothing catching its rejection,
    // so a malformed body used to take the entire bridge down with it.
    let text
    try {
      ;({ text } = JSON.parse(body || '{}'))
    } catch {
      res.writeHead(400, cors)
      return res.end('bad json')
    }
    if (!text) {
      res.writeHead(400, cors)
      return res.end('no text')
    }
    try {
      const upstream = await fetch(
        `https://api.elevenlabs.io/v1/text-to-speech/${VOICE_ID}/stream` +
          // 22kHz mono is half the bytes of 44kHz and indistinguishable through
          // a laptop speaker; optimize_streaming_latency=3 trades a little
          // prosody for a much earlier first byte.
          `?output_format=mp3_22050_32&optimize_streaming_latency=3`,
        {
          method: 'POST',
          headers: { 'xi-api-key': key, 'content-type': 'application/json' },
          body: JSON.stringify({
            text,
            // Flash is the low-latency model — a conversation needs speed more
            // than it needs the last few percent of quality.
            model_id: 'eleven_flash_v2_5',
            voice_settings: {
              stability: 0.4,
              similarity_boost: 0.75,
              speed: 1.05,
            },
          }),
        },
      )
      if (!upstream.ok) {
        res.writeHead(upstream.status, cors)
        return res.end(await upstream.text())
      }

      // Pipe it through rather than buffering. Waiting for the whole file here
      // would throw away everything the streaming endpoint just bought us.
      res.writeHead(200, {
        ...cors,
        'content-type': 'audio/mpeg',
        'cache-control': 'no-cache',
      })
      for await (const chunk of upstream.body) res.write(Buffer.from(chunk))
      return res.end()
    } catch (err) {
      res.writeHead(502, cors)
      return res.end(String(err?.message ?? err))
    }
  }

  // Speech to text. The browser captures one spoken segment as a compressed
  // audio blob and posts the raw bytes here; the bridge hands them to
  // ElevenLabs Scribe and returns the transcript. This is what replaced the
  // browser's own SpeechRecognition — that API dies silently under always-on
  // use, and a server-side transcriber cannot. Detecting that the user is
  // speaking at all is done locally with voice-activity detection, which never
  // touches this endpoint; this is only for the words.
  if (req.method === 'POST' && req.url === '/stt') {
    const key = elevenKey()
    if (!key) {
      res.writeHead(503, cors)
      return res.end('no elevenlabs key')
    }

    const type = req.headers['content-type'] || 'audio/webm'
    const chunks = []
    let size = 0
    let overflowed = false
    // A few seconds of Opus is well under a megabyte; 25 MB is a generous
    // ceiling that still refuses a runaway stream before it eats the heap.
    for await (const chunk of req) {
      chunks.push(chunk)
      size += chunk.length
      if (size > 25 * 1024 * 1024) {
        overflowed = true
        break
      }
    }
    if (overflowed) {
      req.destroy()
      res.writeHead(413, cors)
      return res.end('audio too large')
    }
    // Silence, or a click. Nothing to transcribe, and calling out to the API
    // for it would only add latency to a non-answer.
    if (size < 1200) {
      res.writeHead(200, { ...cors, 'content-type': 'application/json' })
      return res.end(JSON.stringify({ text: '' }))
    }

    try {
      // The filename extension is the only hint Scribe gets about the codec, so
      // derive it from the content-type the MediaRecorder reported rather than
      // hard-coding one.
      const ext = type.includes('ogg')
        ? 'ogg'
        : type.includes('mp4') || type.includes('mpeg')
          ? 'mp4'
          : type.includes('wav')
            ? 'wav'
            : 'webm'
      const form = new FormData()
      form.append('model_id', 'scribe_v1')
      form.append(
        'file',
        new Blob([Buffer.concat(chunks)], { type }),
        `speech.${ext}`,
      )

      const upstream = await fetch('https://api.elevenlabs.io/v1/speech-to-text', {
        method: 'POST',
        headers: { 'xi-api-key': key },
        body: form,
      })
      if (!upstream.ok) {
        res.writeHead(upstream.status, cors)
        return res.end(await upstream.text())
      }
      const data = await upstream.json()
      res.writeHead(200, { ...cors, 'content-type': 'application/json' })
      return res.end(JSON.stringify({ text: (data.text ?? '').trim() }))
    } catch (err) {
      res.writeHead(502, cors)
      return res.end(String(err?.message ?? err))
    }
  }

  res.writeHead(404, cors)
  res.end()
}

const server = http.createServer((req, res) => {
  // The handler is async, so anything it throws would otherwise become an
  // unhandled rejection and leave the browser waiting on a socket that is
  // never going to answer.
  handleRequest(req, res).catch((err) => {
    console.error('[monday] request failed:', err)
    if (!res.headersSent) res.writeHead(500)
    res.end()
  })
})

const wss = new WebSocketServer({
  server,
  // The handshake is the only place a page can be turned away, so it happens
  // here rather than after the socket is open. Rejections are logged loudly:
  // the likeliest cause is a dev server on an unexpected port, and a silent
  // 403 would look like the bridge simply isn't running.
  verifyClient: ({ origin, req }, done) => {
    const path = (req.url ?? '/').split('?')[0]
    if (path !== '/' && path !== '/ws') {
      console.warn(`[monday] rejected websocket on path ${path}`)
      return done(false, 403, 'Forbidden')
    }
    if (!hostAllowed(req.headers.host)) {
      console.warn(`[monday] rejected websocket for host ${req.headers.host ?? '(none)'}`)
      return done(false, 403, 'Forbidden')
    }
    if (!originAllowed(origin)) {
      console.warn(
        `[monday] rejected websocket from origin ${origin ?? '(none)'}` +
          ' — set MONDAY_ALLOWED_ORIGINS to permit it',
      )
      return done(false, 403, 'Forbidden')
    }
    done(true)
  },
})
// A port someone else holds is the commonest reason the bridge won't start, and
// Node's default is an unhandled 'error' event and a stack trace. Say it plainly
// and exit non-zero, so a launcher knows the brain never came up.
server.on('error', (err) => {
  console.error(
    err.code === 'EADDRINUSE'
      ? `[monday] port ${PORT} on ${HOST} is already in use — stop whatever holds it or set MONDAY_BRIDGE_PORT`
      : `[monday] bridge could not listen on ${HOST}:${PORT}: ${err.message}`,
  )
  process.exit(1)
})
await new Promise((resolve) => server.listen(PORT, HOST, resolve))

const LOOPBACK = HOST === '127.0.0.1' || HOST === '::1' || HOST === 'localhost'
const bound = server.address()
console.log(
  `[monday] bridge listening on ws://${bound.family === 'IPv6' ? `[${bound.address}]` : bound.address}:${bound.port}`,
)
if (!LOOPBACK) {
  console.warn(
    `[monday] WARNING: listening on ${HOST}, not loopback — other machines on this network can reach the bridge`,
  )
}
console.log(
  `[monday] speech ${elevenKey() ? 'via ElevenLabs (key from MCP config)' : 'using browser fallback voice'}`,
)
console.log(`[monday] model ${MODEL} · effort ${EFFORT}`)
console.log(
  `[monday] open-source providers: ${configuredModels().join(', ') || 'none'}` +
    ' — keys go in .env.local',
)
console.log(
  `[monday] MCP servers from config: ${Object.keys(MCP_SERVERS).join(', ') || 'none'}` +
    (ACCOUNT_CONNECTORS ? ' · account connectors ON' : ' · account connectors off'),
)
console.log(
  `[monday] writes ${ALLOW_WRITES ? 'ENABLED' : 'disabled'}` +
    (ALLOW_WRITES ? '' : ' — set MONDAY_ALLOW_WRITES=1 to permit shell/file/device actions'),
)
// Asynchronous, so it lands a beat after the rest of the banner. Worth printing
// at all because an extension that is simply not running is indistinguishable
// at the tool boundary from one that is broken, and this is the one place the
// difference can be stated before anybody asks a question that depends on it.
if (DISABLED.size) console.log(`[monday] disabled: ${[...DISABLED].join(', ')}`)
if (!DISABLED.has('browser')) void chromeAvailable().then((ok) => {
  console.log(
    ok
      ? `[monday] browser control ready${ALLOW_WRITES ? '' : ' (reading only — clicking and typing need MONDAY_ALLOW_WRITES=1)'}`
      : '[monday] browser control unavailable — open Chrome with the Claude extension enabled',
  )
})

console.log(
  '[monday] accepting local dev origins' +
    (EXTRA_ORIGINS.size ? ` plus ${[...EXTRA_ORIGINS].join(', ')}` : '') +
    (ALLOW_NO_ORIGIN ? ' and clients that send no origin' : ''),
)

/**
 * What to tell the browser when a turn ends badly. Plain sentences, because
 * whatever reaches the client is liable to be spoken.
 */
const RESULT_FAILURES = {
  error_during_execution: 'The turn failed part way through.',
  error_max_turns: 'The turn ran too long and was stopped.',
  error_max_budget_usd: 'The budget for this turn ran out.',
  error_max_structured_output_retries: 'The answer could not be assembled.',
  default: 'The turn ended without an answer.',
}

wss.on('connection', (socket) => {
  const claudeShell = trackAgentShell('Claude')
  console.log('[monday] client connected')
  // With Hermes thinking on the local model, it stays loaded while this HUD is
  // open; with Hermes on Groq it is only a fallback and loads when needed.
  const releaseLocalModel = hermesIsBrain() && hermesOnLocalModel() ? holdLocalModel() : () => {}

  // Answer the HUD straight away rather than making it wait for the agent's
  // first turn. Refined later by the real init message.
  socket.send(
    JSON.stringify({ type: 'ready', servers: Object.keys(MCP_SERVERS), model: MODEL }),
  )

  void laneList({ claudeModel: MODEL, fresh: true }).then((list) => {
    const defaultLane = hermesIsBrain() && list.some((lane) => lane.id === 'hermes' && lane.available)
      ? 'hermes'
      : 'claude-cli'
    const lanes = list.map((lane) => ({ ...lane, defaultForChat: lane.id === defaultLane }))
    if (socket.readyState === socket.OPEN) socket.send(JSON.stringify({ type: 'lanes', lanes }))
  })
  // Plans waiting for approval, including ones Hermes proposed while no HUD was open.
  socket.send(JSON.stringify({ type: 'plans', plans: plans.list() }))
  socket.send(JSON.stringify({ type: 'shell_runs', shellRuns: shellRuns() }))
  socket.send(JSON.stringify({ type: 'handoffs', handoffs: handoffs.list(), watch: handoffs.state() }))

  /** Resolves the pending user message into the SDK's input generator. */
  let deliver = null
  let closed = false
  const inbox = []

  async function* userMessages() {
    while (!closed) {
      const text =
        inbox.shift() ??
        (await new Promise((resolve) => {
          deliver = resolve
        }))
      if (closed || text == null) return
      yield {
        type: 'user',
        message: { role: 'user', content: text },
        parent_tool_use_id: null,
      }
    }
  }

  const send = (msg) => {
    if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(msg))
  }

  /**
   * Which question the agent is currently answering.
   *
   * The stream carries no notion of a turn, so without this the client cannot
   * tell the tail of an abandoned answer from the start of the new one — it
   * attaches a listener and receives whatever is on the socket. Echoing the
   * id the client sent lets it ignore anything that is not its own, which is
   * the only reliable fix: no amount of waiting on this side changes what a
   * listener over there has already heard.
   */
  let answering = null
  const sendTurn = (msg) => send({ ...msg, ask: answering })

  /**
   * Monday events: the normalized record of a turn, as typed regions the UI
   * can render (user_message, routing_decision, assistant_text, tool_use,
   * tool_result, usage, error, cancelled). Each one is written to SQLite and
   * pushed to the browser. They form a tree: a tool_result's parent is its
   * tool_use, and a subagent's events hang off the tool call that started it.
   *
   * These ride alongside the older 'text'/'tool'/'done' frames rather than
   * replacing them, so the voice loop keeps working exactly as before.
   */
  const sessionId = startSession({ lane: LANE, model: MODEL })
  const emit = (type, data, parent = null) => {
    send({ type: 'event', event: logEvent(sessionId, { turn: answering, parent, type, data }) })
  }

  /** Text streams in per content block. Deltas go to the browser live and
   *  unrecorded; the finished block is recorded once, under the same key. */
  let messageSeq = 0
  const textBlocks = new Map()
  const loggedToolUses = new Set()
  const flushText = (key) => {
    const block = textBlocks.get(key)
    if (!block) return
    textBlocks.delete(key)
    if (block.text) emit('assistant_text', { key, text: block.text }, block.parent)
  }
  const flushAllText = () => {
    for (const key of [...textBlocks.keys()]) flushText(key)
  }

  /**
   * Context does not carry between lanes, so the bridge carries it: the last
   * few exchanges go to a cheap lane with each question, and cheap turns the
   * agent never saw are told to it at the top of its next one.
   */
  const recent = []
  const remember = (q, a, lane = null) => {
    if (!q || !a) return
    recent.push({ q, a, hermes: lane === 'hermes' })
    if (recent.length > 8) recent.shift()
    brain.observe(sessionId, q, a)
  }
  /** Memory ids the agent's session has already been told, and whether it has heard the last conversation. */
  const given = new Set()
  let episodeTold = false
  let turnsSeen = 0
  let unseen = []
  let claudeQuestion = ''
  /** Aborts the cheap turn in flight, if any. */
  let cheapAbort = null

  const toClaude = (text, memory = '') => {
    const preface = unseen.length
      ? `(While you were not involved, another model answered these, for context only:\n${unseen
          .map((h) => `User: ${h.q}\nAnswer: ${h.a}`)
          .join('\n')})\n\n`
      : ''
    unseen = []
    claudeQuestion = text
    const full = (memory ? `${memory}\n\n` : '') + preface + text
    if (deliver) {
      const resolve = deliver
      deliver = null
      resolve(full)
    } else {
      inbox.push(full)
    }
  }

  /** One CLI lane turn, streamed into the same events and voice frames. */
  const cliTurn = async (decision, text, signal, memory = '') => {
    const key = `cli:${answering}`
    const context = recent
      .slice(-4)
      .map((h) => `User: ${h.q}\nMonday: ${h.a}`)
      .join('\n\n')
    const prompt = `${CLI_PREAMBLE}\n\n${memory ? `${memory}\n\n` : ''}${context ? `Earlier in this conversation:\n${context}\n\n` : ''}User: ${text}`
    if (DESKTOP) {
      const turn = answering
      const r = await frontierDesktopTurn({
        lane: decision.lane, prompt: prompt.replace(CLI_PREAMBLE, conversation), signal, disabled: DISABLED,
        approve: async (name, args) => {
          const reply = await ask('desktop_approval', { name, text: JSON.stringify(args, null, 2) }, 90_000)
          return reply.approved === true && answering === turn && cancelledAsk !== turn && !signal.aborted
        },
        status: (name) => sendTurn({ type: 'tool', name }),
      })
      return { ...r, key, streamed: false }
    }
    const r = await runCliLane(decision.lane, prompt, {
      signal,
      on: {
        raw: (ev) => rawLog(sessionId, decision.lane, ev),
        delta: (d) => {
          send({
            type: 'event',
            event: { id: null, live: true, turn: answering, parent: null, type: 'assistant_text', data: { key, delta: d }, ts: Date.now() },
          })
          sendTurn({ type: 'text', delta: d })
        },
        toolUse: (id, name, input) => emit('tool_use', { id, name, input }),
        toolResult: (id, res, isError) => emit('tool_result', { tool_use_id: id, is_error: isError, ...res }, id),
      },
    })
    return { text: r.text, key, usage: r.usage, streamed: true }
  }

  /** One Hermes turn, streamed into the same events and voice frames as any answer. */
  const hermesTurn = async (decision, text, signal, memory = '') => {
    const key = `hermes:${answering}`
    // Turns Hermes did not see (Claude, Codex …) ride along as context; Hermes's
    // own turns are already in its session. The memory goes with the question,
    // not the system prompt, so the system prompt stays identical and cached.
    const missed = recent.filter((h) => !h.hermes).slice(-3)
    const context = [
      memory,
      missed.length ? `(Other models answered these meanwhile, for context:\n${missed.map((h) => `User: ${h.q}\nMonday: ${h.a}`).join('\n')})` : '',
    ]
      .filter(Boolean)
      .join('\n\n')
    const messages = [
      { role: 'system', content: HERMES_VOICE },
      { role: 'user', content: context ? `${context}\n\n${text}` : text },
    ]
    // Said at once: Hermes on a CPU can take a while, and silence reads as a crash.
    sendTurn({ type: 'tool', name: 'Hermes' })
    const running = new Map()
    const r = await hermesChat({
      messages,
      session: `monday-${sessionId}`,
      signal,
      on: {
        delta: (d) => {
          send({
            type: 'event',
            event: { id: null, live: true, turn: answering, parent: null, type: 'assistant_text', data: { key, delta: d }, ts: Date.now() },
          })
          sendTurn({ type: 'text', delta: d })
        },
        tool: (t) => {
          const id = t.id ?? `${key}:${t.name}`
          if (t.status === 'running' && !running.has(id)) {
            running.set(id, true)
            emit('tool_use', { id, name: t.name, input: { via: 'Hermes', label: t.label } })
            sendTurn({ type: 'tool', name: t.name.replace(/^mcp__monday__/, '') })
          } else if (t.status !== 'running') {
            emit('tool_result', { tool_use_id: id, is_error: t.status === 'failed' || t.status === 'error', content: t.status, truncated: false }, id)
          }
        },
        // Hermes's keep-alive: proof of life for the HUD's two-minute timer.
        tick: () => sendTurn({ type: 'tick' }),
      },
    })
    return { text: r.text, key, usage: null, streamed: true }
  }

  /**
   * One request on the action agent (bridge/action-agent.mjs). Returns true
   * when the turn is finished here (done, declined or stopped), false when
   * the agent could not do it and the request should be routed as before.
   */
  const actionAgentTurn = async (text, id, memFor) => {
    const ctrl = new AbortController()
    cheapAbort = ctrl
    const started = Date.now()
    const terminal = trackAgentShell('Monday agent')
    emit('routing_decision', { lane: 'agent', model: process.env.MONDAY_ACTION_MODEL || ACTION_MODEL, reason: 'something to do; action agent', by: 'rules', ms: 0 })
    try {
      const chrome = !DISABLED.has('browser') && (await chromeAvailable().catch(() => false))
      const r = await actionTurn({
        prompt: text,
        history: recent,
        memory: memFor('agent'),
        signal: ctrl.signal,
        tools: agentTools({
          disabled: DISABLED,
          chrome,
          signal: ctrl.signal,
          onShellState: (running, command) => (running ? terminal.start('command', command ?? '') : terminal.finish('command')),
        }),
        approve: async (name, args) => {
          const reply = await ask('desktop_approval', { name, text: JSON.stringify(args, null, 2) }, 90_000)
          return reply.approved === true && answering === id && cancelledAsk !== id && !ctrl.signal.aborted
        },
        onModel: (m) => console.log(`[monday] agent model call ${m.ms} ms${m.tokens ? `, ${m.tokens} tokens` : ''}${m.model ? ` (${m.model})` : ''}`),
        onTool: (phase, t) => {
          if (phase === 'start') {
            emit('tool_use', { id: t.id, name: t.name, input: t.input })
            sendTurn({ type: 'tool', name: t.name })
          } else emit('tool_result', { tool_use_id: t.id, is_error: t.isError, content: t.content, ms: t.ms, truncated: false }, t.id)
        },
      })
      if (ctrl.signal.aborted || answering !== id) throw new Error('aborted')
      emit('assistant_text', { key: `agent:${id}`, text: r.text })
      sendTurn({ type: 'text', delta: r.text })
      sendTurn({ type: 'done', text: r.text, costUsd: 0 })
      emit('usage', { in: null, out: null, ms: Date.now() - started, costUsd: 0 })
      remember(text, r.text, 'agent')
      unseen.push({ q: text, a: r.text })
      if (unseen.length > 4) unseen.shift()
      return true
    } catch (err) {
      if (ctrl.signal.aborted) {
        emit('cancelled', {})
        emit('usage', { in: null, out: null, ms: Date.now() - started, costUsd: 0 })
        return true
      }
      const message = String(err?.message ?? err)
      if (err?.declined) {
        emit('assistant_text', { key: `agent:${id}`, text: message })
        sendTurn({ type: 'text', delta: message })
        sendTurn({ type: 'done', text: message, costUsd: 0 })
        return true
      }
      console.warn(`[monday] action agent could not finish (${message.slice(0, 160)}); routing normally`)
      emit('error', { message: `Action agent: ${message.slice(0, 200)}; handing over` })
      return false
    } finally {
      terminal.close()
      if (cheapAbort === ctrl) cheapAbort = null
    }
  }

  /**
   * One turn on a non-agent lane (Hermes, local, free, or a CLI). Falls back
   * to Claude if it fails, except with desktop actions on. `asked` is what the
   * digest reads as the person's words; `onFail` replaces the usual fallback.
   */
  const cheapTurn = async (decision, text, memFor = () => '', { asked = text, onFail = null } = {}) => {
    const ctrl = new AbortController()
    cheapAbort = ctrl
    const started = Date.now()
    try {
      const memory = memFor(decision.lane)
      const r = decision.lane === 'hermes'
        ? await hermesTurn(decision, text, ctrl.signal, memory)
        : CLI_LANES.has(decision.lane)
        ? await cliTurn(decision, text, ctrl.signal, memory)
        : { ...(await runCheap(decision, text, recent, { signal: ctrl.signal, memory })), key: `cheap:${answering}`, usage: null, streamed: false }
      if (ctrl.signal.aborted) throw new Error('aborted')
      emit('assistant_text', { key: r.key, text: r.text })
      if (!r.streamed) sendTurn({ type: 'text', delta: r.text })
      sendTurn({ type: 'done', text: r.text, costUsd: 0 })
      emit('usage', { in: r.usage?.in ?? null, out: r.usage?.out ?? null, cacheRead: r.usage?.cacheRead ?? null, ms: Date.now() - started, costUsd: null })
      remember(asked, r.text, decision.lane)
      unseen.push({ q: asked, a: r.text })
      if (unseen.length > 4) unseen.shift()
    } catch (err) {
      if (ctrl.signal.aborted) {
        emit('cancelled', {})
        emit('usage', { in: null, out: null, ms: Date.now() - started, costUsd: 0 })
        return
      }
      if (onFail) {
        console.warn(`[monday] ${decision.lane} failed (${String(err?.message ?? err).slice(0, 120)}); used Claude`)
        emit('routing_decision', { lane: LANE, model: MODEL, reason: `${decision.lane} failed; used Claude`, by: 'fallback', ms: Date.now() - started })
        onFail()
        return
      }
      if (DESKTOP) {
        const message = String(err?.message ?? err)
        emit('error', { message })
        sendTurn({ type: 'error', message, text: message })
        return
      }
      const benchedNow = benchOnRefusal(decision.lane, err)
      const reason = `${decision.lane} failed (${String(err?.message ?? err).slice(0, 120)})${benchedNow ? '; lane paused' : ''}; used Claude`
      console.warn(`[monday] ${reason}`)
      emit('routing_decision', { lane: LANE, model: MODEL, reason, by: 'fallback', ms: Date.now() - started })
      toClaude(text, memFor(LANE))
    } finally {
      if (cheapAbort === ctrl) cheapAbort = null
    }
  }

  /**
   * Asking the browser for something and waiting for the answer.
   *
   * Every other tool here pushes — a panel, a blade, a retint — and never needs
   * a reply. The camera is the exception: the hardware is over there and the
   * model is here, so a frame has to come back. Correlated by id because a turn
   * can have more than one request in flight, and timed out because a browser
   * that has been closed mid-question would otherwise hang the turn until the
   * two-minute idle timer noticed.
   */
  const waiting = new Map()
  let asks = 0

  const ask = (kind, args, timeoutMs = 20_000) =>
    new Promise((resolve, reject) => {
      if (socket.readyState !== socket.OPEN) {
        return reject(new Error('the interface is not connected'))
      }
      const id = `q${++asks}`
      const timer = setTimeout(() => {
        waiting.delete(id)
        reject(new Error('the interface did not answer in time'))
      }, timeoutMs)
      waiting.set(id, { resolve, timer })
      send({ type: kind, id, ...args })
      // An action waiting on screen that nobody has answered in 20 seconds:
      // you may be away from the laptop, so say so on Telegram.
      if (kind === 'desktop_approval') {
        const nudge = setTimeout(() => {
          if (waiting.has(id)) void tellYou('approval', `Monday is waiting for you to allow "${String(args.name ?? 'an action')}" on the laptop screen. It gives up in about a minute if nobody answers.`)
        }, 20_000)
        nudge.unref?.()
      }
    })

  /**
   * Announcing a tool on the HUD, once, and only if it actually runs.
   *
   * A tool_use block surfaces twice — as a partial stream event and again on
   * the completed assistant message — so ids are remembered. The harder part
   * is timing, because a refused tool that lights the badge, plays the sound
   * and provokes a "working on it" line, for work that never happens, reads as
   * a bug on camera.
   *
   * The SDK's order is: the block starts streaming, then canUseTool is asked,
   * then the tool runs. So nothing is known at content_block_start. Announcing
   * from inside canUseTool would know the verdict but miss tools entirely —
   * measured on this SDK, the callback is consulted only for calls the CLI
   * hasn't already settled, so a `Bash: echo` its own classifier waves through
   * never reaches us at all.
   *
   * So: announce immediately for anything decideTool permits, since those run.
   * Hold the rest, and let the tool_result settle it — a refusal comes back as
   * is_error, anything else really did execute and has earned its badge, a
   * beat late. Nothing is ever announced for work that didn't happen.
   */
  const seenTools = new Set()
  const heldTools = new Map()

  /**
   * Resolves when the turn in flight has actually finished.
   *
   * Waiting on session.interrupt() alone is not enough. It resolves when the
   * agent has been *told* to stop, not when it has, so the last tokens of the
   * abandoned answer are still on their way — and since nothing on the wire
   * identifies which question a delta belongs to, they land on the next turn's
   * listener. Measured: ask for ALPHA, interrupt, ask for BRAVO, and BRAVO's
   * answer arrives as "ALPHA\nBRAVO".
   *
   * The SDK emits exactly one `result` per turn, so that is the boundary worth
   * waiting for. Raced against a timeout because a turn that never reports one
   * must not wedge the conversation for ever — a stray word is a blemish, a
   * deadlocked assistant is not.
   */
  let settling = Promise.resolve()
  let finishTurn = null

  /**
   * Which question a deliberate interrupt is cancelling.
   *
   * The SDK has no 'cancelled' result subtype — an interrupted turn comes back
   * as error_during_execution, identical at the result to a turn that genuinely
   * broke. Recording what was cancelled tells the two apart, so a barge-in
   * stops announcing a failure that did not happen. Held as the id rather than
   * a bare flag because an interrupt that arrives with no turn in flight would
   * otherwise leave the flag standing and swallow the next real failure.
   */
  let cancelledAsk = null

  const turnFinished = () =>
    new Promise((resolve) => {
      finishTurn = resolve
    })

  /**
   * A brief pause so the abandoned turn's frames are tagged with the OLD id
   * before the new one is adopted. Short, because correctness now comes from
   * the tag rather than from the wait — this only has to cover the gap, not
   * outlast the whole turn.
   */
  const SETTLE_CAP_MS = 400

  const announceTool = (id, name) => {
    if (!name || (id && seenTools.has(id))) return
    if (id) seenTools.add(id)
    // The display tool isn't work being done, it's the HUD drawing itself —
    // announcing it would put "monday · display" in the tool badge and trigger
    // a "working on it" filler for something already on screen.
    if (name === 'mcp__monday_hud__display') return
    // The ui_* tools are the same case one step further: retinting the
    // interface is the interface talking about itself, not work being done for
    // the user, and the badge would be describing the very thing they can see.
    if (name.startsWith('mcp__monday_ui__')) return
    if (decideTool(name)) return sendTurn({ type: 'tool', name })
    if (id) heldTools.set(id, name)
  }

  const settleTool = (id, failed) => {
    const name = heldTools.get(id)
    if (name === undefined) return
    heldTools.delete(id)
    if (!failed) sendTurn({ type: 'tool', name })
  }

  const session = query({
    prompt: userMessages(),
    options: {
      // Everything Claude Code has configured, plus the HUD as an in-process
      // server. The HUD's handler closes over this socket, so a `display` call
      // lands on screen directly — which is also why this object is built per
      // connection rather than once.
      mcpServers: {
        ...MCP_SERVERS,
        monday_hud: displayServer(
          (panel) => send({ type: 'panel', panel }),
          (blade) => send({ type: 'blade', blade }),
          { camera: !DISABLED.has('camera') },
        ),
        // The interface controls, on the same socket. A separate key because
        // MCP tool names are `mcp__<key>__<tool>` and one key can only carry
        // one server; the underscore in it is why decideTool and announceTool
        // both name `monday_ui` explicitly.
        ...(DISABLED.has('interface')
          ? {}
          : { monday_ui: uiServer((op, args) => send({ type: 'ui', op, args })) }),
        // The user's own Chrome, over the extension's native-host socket. It
        // holds no per-connection state, but it is built here with the rest so
        // the write gate is read once, at the same point as everything else.
        ...(DISABLED.has('browser')
          ? {}
          : { monday_chrome: chromeServer({ allowWrites: ALLOW_WRITES || DESKTOP }) }),
        // The camera, which unlike everything else here has to ask and wait.
        ...(DISABLED.has('camera') ? {} : { monday_eyes: visionServer(ask) }),
        // Open-source models to delegate to. Always mounted: with no keys it
        // answers list_models by saying which keys it is waiting for.
        ...(DISABLED.has('models') ? {} : { monday_models: modelsServer() }),
        // Installed applications, open windows, machine status. Gates its own
        // acting tools on the write setting, as the browser server does.
        ...(DISABLED.has('laptop') || !laptopAvailable()
          ? {}
          : { monday_laptop: laptopServer({ allowWrites: ALLOW_WRITES || DESKTOP }) }),
      },
      // A plain system prompt, not the claude_code preset. The preset is
      // tuned for a coding agent — verbose, file-oriented, and a large chunk
      // of input tokens on every turn. Replacing it makes the persona stick,
      // keeps answers short enough to speak, and cuts cost per turn.
      systemPrompt: SYSTEM_PROMPT + (DESKTOP ? '\nUse the laptop and Chrome tools for requested computer actions. Use inspect_window and window_action for visible Windows controls and selecting tabs. For explicitly requested actions on files elsewhere on this PC use Bash with the absolute path. Never scrape Claude, ChatGPT or Gemini web interfaces. File tools can also use the Desktop. Use explore_folder for browsing or opening folders and switch_tab for selecting tabs. Explorer browsing, links and tab navigation have standing permission. Respect a declined action.' : ''),
      // Run from MONDAY's own workspace rather than the home directory. MCP
      // discovery does not depend on it — settingSources is empty and the
      // servers are passed in explicitly above — and file tools resolve
      // relative paths, and get auto-approved, only inside it.
      cwd: WORKSPACE,
      // Only the built-ins MONDAY uses. Everything else is not merely denied
      // but absent from the model's context. See builtinTools in policy.mjs.
      tools: builtinTools(ALLOW_WRITES || DESKTOP),
      hooks: { PreToolUse: [{ hooks: [async (input) => {
        const verdict = await enforcePolicy(input, true)
        if (verdict.hookSpecificOutput || !DESKTOP || !desktopTool(input.tool_name) || navigationGranted(input.tool_name, input.tool_input)) return verdict
        const turn = answering
        const details = JSON.stringify(input.tool_input, null, 2)
        const reply = await ask('desktop_approval', { name: input.tool_name, text: details }, 90_000).catch(() => null)
        if (reply?.approved === true && turn && answering === turn && cancelledAsk !== turn) return {}
        return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'The computer action was not approved.' } }
      }] }] },
      // No filesystem settings at all. Left to its default the SDK loads
      // ~/.claude/settings.json and settings.local.json exactly as the CLI
      // does — which on a working machine means a bypassPermissions default
      // and a pile of allow-rules for Bash. Allow-rules are matched before the
      // permission callback, so decideTool below would never even be asked
      // about the tools it most needs to refuse. Empty makes this bridge the
      // only authority. It also stops the global CLAUDE.md riding along on
      // every voice turn, carrying instructions written for a coding agent
      // into a conversation that is meant to be two sentences long.
      //
      // The cost is that MCP servers stop being discovered too, which is why
      // mcpServers above passes them in by hand.
      settingSources: [],
      strictMcpConfig: !ACCOUNT_CONNECTORS,
      // Stated explicitly, and it has to be.
      //
      // With no `model` here the SDK falls back to its own default, which on
      // this machine resolved to claude-opus-4-8[1m] — not what src/config.ts
      // declares for the browser-direct path, and not anything anyone chose.
      // Normally your own `/model` preference would decide, but that lives in
      // the settings files `settingSources: []` deliberately stops loading, so
      // without this line nothing in the project has a say at all.
      model: MODEL,
      effort: EFFORT,
      maxTurns: 24,
      // Nothing resumes a MONDAY session — every socket starts a new one — so
      // the transcript the SDK writes by default is only ever a record: every
      // question, every tool result (a page MONDAY read, a mail it opened, a
      // camera frame as base64) in ~/.claude/projects, beside your own Claude
      // Code history and listed by `claude --resume`. Off unless asked for.
      persistSession: process.env.MONDAY_KEEP_TRANSCRIPTS === '1',
      // Run the agent through something else — typically a sandbox wrapper
      // (bubblewrap, firejail, sandbox-exec) that execs the real CLI with the
      // arguments it was given. The SDK's bundled CLI is used when unset.
      ...(process.env.MONDAY_CLAUDE_EXECUTABLE
        ? { pathToClaudeCodeExecutable: process.env.MONDAY_CLAUDE_EXECUTABLE }
        : {}),
      permissionMode: 'default',
      // Without this the SDK only emits whole assistant messages, and MONDAY
      // would sit silent until the entire answer was written. Partial events
      // are what let speech start on the first finished sentence.
      includePartialMessages: true,
      // Signature is (toolName, input, options) and it must return a
      // PermissionResult object. Returning a bare boolean silently denies
      // everything, with the tool name arriving undefined.
      //
      // Worth knowing: this is the second gate, not the first. Calls the CLI
      // has already settled never arrive here — its own classifier waves
      // through a `Bash: cat file` or a Read inside the working directory
      // without asking. The PreToolUse hook above is what sees those; this
      // stays so that anything the CLI does ask about is still decided here.
      canUseTool: async (toolName) => {
        const ok = decideTool(toolName)
        console.log(`[monday] tool ${toolName} -> ${ok ? 'allow' : 'deny'}`)
        return ok
          ? { behavior: 'allow' }
          : {
              behavior: 'deny',
              // Every word of this can end up spoken, so it carries no command
              // to read out — the persona is forbidden from saying one aloud.
              message:
                'Blocked: MONDAY is running in read-only mode and cannot take' +
                ' actions that change anything. Tell the user this action is' +
                ' unavailable until they enable write access on the machine.',
            }
      },
    },
  })

  /**
   * The Claude lane's normalizer: one raw SDK message in, zero or more Monday
   * events out. Kept apart from the voice frames below so the two can be read
   * and changed independently.
   */
  function normalize(msg) {
    const parent = msg.parent_tool_use_id ?? null
    switch (msg.type) {
      case 'stream_event': {
        const ev = msg.event
        if (ev?.type === 'message_start') messageSeq++
        const key = `${parent ?? 'main'}:${messageSeq}:${ev?.index}`
        if (ev?.type === 'content_block_start' && ev.content_block?.type === 'text') {
          textBlocks.set(key, { text: '', parent })
        } else if (ev?.type === 'content_block_delta' && ev.delta?.type === 'text_delta' && ev.delta.text) {
          const block = textBlocks.get(key) ?? { text: '', parent }
          block.text += ev.delta.text
          textBlocks.set(key, block)
          send({
            type: 'event',
            event: {
              id: null,
              live: true,
              turn: answering,
              parent,
              type: 'assistant_text',
              data: { key, delta: ev.delta.text },
              ts: Date.now(),
            },
          })
        } else if (ev?.type === 'content_block_stop') {
          flushText(key)
        }
        break
      }
      case 'assistant':
        // The complete message carries each tool call's full input, which the
        // stream only delivers in fragments.
        for (const block of msg.message?.content ?? msg.content ?? []) {
          if (block?.type === 'tool_use' && block.id && !loggedToolUses.has(block.id)) {
            loggedToolUses.add(block.id)
            emit('tool_use', { id: block.id, name: block.name, input: block.input ?? {} }, parent)
          }
        }
        break
      case 'user': {
        const blocks = msg.message?.content
        if (!Array.isArray(blocks)) break
        for (const block of blocks) {
          if (block?.type === 'tool_result') {
            emit(
              'tool_result',
              { tool_use_id: block.tool_use_id, is_error: block.is_error === true, ...resultText(block.content) },
              block.tool_use_id ?? parent,
            )
          }
        }
        break
      }
      case 'result':
        flushAllText()
        if (msg.subtype === 'success') remember(claudeQuestion, msg.result)
        if (msg.subtype !== 'success' && cancelledAsk !== null && cancelledAsk === answering) {
          emit('cancelled', {})
        } else if (msg.subtype !== 'success') {
          emit('error', {
            message: RESULT_FAILURES[msg.subtype] ?? RESULT_FAILURES.default,
            subtype: msg.subtype,
          })
        }
        emit('usage', {
          in: msg.usage?.input_tokens ?? null,
          out: msg.usage?.output_tokens ?? null,
          cacheRead: msg.usage?.cache_read_input_tokens ?? null,
          ms: msg.duration_ms ?? null,
          costUsd: msg.total_cost_usd ?? null,
        })
        loggedToolUses.clear()
        break
      case 'system':
        if (msg.subtype === 'init' && msg.session_id) linkAgentSession(sessionId, msg.session_id)
        break
    }
  }

  // Pump the session's output stream to the browser for as long as it lives.
  ;(async () => {
    try {
      for await (const msg of session) {
        rawLog(sessionId, LANE, msg)
        claudeShell.claude(msg)
        normalize(msg)
        if (process.env.MONDAY_DEBUG === '1') {
          console.log(
            '[msg]',
            msg.type,
            msg.event?.type ?? '',
            msg.type === 'result' ? `subtype=${msg.subtype} result=${JSON.stringify(msg.result)}` : '',
            msg.type === 'assistant' ? JSON.stringify(msg.message?.content ?? msg.content) : '',
            msg.type === 'system' && msg.subtype === 'init' ? JSON.stringify(msg.mcp_servers) : '',
          )
        }

        switch (msg.type) {
          // Raw Anthropic stream events, surfaced by includePartialMessages.
          // This is the ONLY place spoken text arrives: there is no top-level
          // text_delta message in the SDK union and the 'assistant' message
          // carries no deltas either. Turn includePartialMessages off and
          // MONDAY goes completely mute.
          case 'stream_event': {
            const ev = msg.event
            if (
              ev?.type === 'content_block_delta' &&
              ev.delta?.type === 'text_delta' &&
              ev.delta.text
            ) {
              sendTurn({ type: 'text', delta: ev.delta.text })
            }
            if (
              ev?.type === 'content_block_start' &&
              ev.content_block?.type === 'tool_use'
            ) {
              announceTool(ev.content_block.id, ev.content_block.name)
            }
            break
          }

          case 'assistant': {
            // Fallback for builds that emit whole assistant messages rather
            // than partial events. Deduped against the stream_event path.
            for (const block of msg.content ?? msg.message?.content ?? []) {
              if (block.type === 'tool_use') {
                announceTool(block.id, block.name)
              }
            }
            break
          }

          case 'user': {
            // Tool results come back as a user message. This is the only place
            // a held announcement can be resolved: a refused tool arrives with
            // is_error set and stays off the HUD, anything else ran.
            const blocks = msg.message?.content
            if (!Array.isArray(blocks)) break
            for (const block of blocks) {
              if (block?.type === 'tool_result') {
                settleTool(block.tool_use_id, block.is_error === true)
              }
            }
            break
          }

          case 'result':
            // A result is not automatically a success. The error subtypes
            // carry no `result` field at all, so reporting them as 'done' with
            // empty text is indistinguishable from a turn that simply had
            // nothing to say — the HUD stops spinning and MONDAY stands there
            // silent. Say what happened instead.
            if (msg.subtype === 'success') {
              sendTurn({
                type: 'done',
                text: msg.result ?? '',
                costUsd: msg.total_cost_usd ?? null,
              })
            } else if (cancelledAsk !== null && cancelledAsk === answering) {
              // Cancelled on purpose. The client bumps its turn counter before
              // interrupting, so it is already discarding anything tagged with
              // this id — sending an error would be a message nobody reads,
              // and logging one puts a failure in the log for a feature that
              // worked.
              console.log('[monday] turn interrupted')
            } else {
              console.error(
                `[monday] turn failed: ${msg.subtype}`,
                msg.errors ?? '',
              )
              sendTurn({
                type: 'error',
                message: RESULT_FAILURES[msg.subtype] ?? RESULT_FAILURES.default,
              })
            }
            cancelledAsk = null
            // Whatever was waiting on this turn to finish can go now. This is
            // the only place a turn is genuinely over.
            finishTurn?.()
            finishTurn = null
            // One turn's tool ids are never referred to again, and these
            // otherwise grow for as long as the socket is open.
            seenTools.clear()
            heldTools.clear()
            break

          case 'system':
            if (msg.subtype === 'init') {
              // Servers report 'pending' until first use — they connect
              // lazily — so only drop the ones that are actually unusable.
              const usable = (msg.mcp_servers ?? [])
                .filter((s) => s.status !== 'needs-auth' && s.status !== 'failed')
                .map((s) => s.name)
              send({ type: 'ready', servers: usable, model: MODEL })
              console.log(`[monday] ${usable.length} MCP servers available`)
            }
            break
        }
      }
    } catch (err) {
      console.error('[monday] session error:', err)
      flushAllText()
      emit('error', { message: String(err?.message ?? err) })
      send({ type: 'error', message: String(err?.message ?? err) })
      // The stream is finished either way — nothing will ever be read from it
      // again. Leaving the socket open would leave the client believing it has
      // a working bridge, and every later question would hang for ever waiting
      // on a pump that has already stopped. Close it so it reconnects.
      closed = true
      deliver?.(null)
      session.close?.()
      socket.close()
    }
  })()

  socket.on('message', (raw) => {
    let msg
    try {
      msg = JSON.parse(raw.toString())
    } catch {
      return
    }

    if (msg.type === 'ask' && typeof msg.text === 'string') {
      /**
       * Queued behind any interrupt that is still settling.
       *
       * A barge-in is two messages in quick succession — interrupt, then the
       * new question — and session.interrupt() is asynchronous. Delivering the
       * question the instant it arrives means the agent can still be winding
       * down the previous turn, so its last tokens are emitted after the new
       * one has begun and land on the new turn's listener. Measured: ask "one",
       * interrupt, ask "two", and the answer to "two" comes back as "One."
       *
       * Waiting costs nothing when nothing is interrupting — the chain is an
       * already-resolved promise — and removes the cross-talk when there is.
       */
      const text = msg.text
      const id = typeof msg.id === 'string' ? msg.id : null
      const override = typeof msg.lane === 'string' ? msg.lane : null
      void settling.then(async () => {
        answering = id
        emit('user_message', { text })
        // "Remember that …" and "forget …" act now, before any lane answers.
        const cmd = brain.command(text, sessionId)
        if (cmd) emit('memory', { action: cmd.action, items: cmd.items.map((m) => m.text) })
        const firstTurn = turnsSeen++ === 0
        // What this turn brings to mind. The agent's session hears each memory
        // once; a stateless lane hears the rules and core every turn.
        const memFor = (lane) => {
          const agent = lane === LANE
          const r = brain.recall(text, {
            given: agent ? given : null,
            first: agent ? !episodeTold : firstTurn,
            session: sessionId,
            note: cmd?.note ?? '',
          })
          if (agent) episodeTold = true
          return r.block
        }
        const selected = override && override !== 'auto' ? override : namedLane(text)?.lane
        // "Play X (on YouTube/Spotify)" needs no model: open it now. Skipped
        // when you picked a lane, and falls through to routing if it fails.
        const play = !selected && !DISABLED.has('laptop') && laptopAvailable() ? playRequest(text) : null
        if (play) {
          const started = Date.now()
          try {
            const target = await playTarget(play)
            if (answering !== id) return
            await openUrl(target.url)
            emit('routing_decision', { lane: 'quick', model: null, reason: `play request; opened ${play.service} directly`, by: 'rules', ms: Date.now() - started })
            emit('assistant_text', { key: `quick:${id}`, text: target.say })
            sendTurn({ type: 'text', delta: target.say })
            sendTurn({ type: 'done', text: target.say, costUsd: 0 })
            emit('usage', { in: null, out: null, ms: Date.now() - started, costUsd: 0 })
            remember(text, target.say, 'quick')
            return
          } catch (err) {
            console.warn(`[monday] quick play failed (${err?.message ?? err}); routing normally`)
          }
        }
        // Anything else to do online or on the laptop: the action agent, on
        // Groq's free API. If it cannot finish, routing carries on as before.
        // MONDAY_ACTION_AGENT=0 switches it off.
        if (
          !selected &&
          process.env.MONDAY_ACTION_AGENT !== '0' &&
          (process.env.GROQ_API_KEY || process.env.GROQ_API_KEY_2) &&
          actionRequest(text)
        ) {
          if (await actionAgentTurn(text, id, memFor)) return
          if (answering !== id) return
        }
        if (DESKTOP && desktopRequest(text) && selected && selected !== LANE && !CLI_LANES.has(selected)) {
          const reply = 'Choose Claude, Codex or Gemini to use Monday’s computer controls.'
          sendTurn({ type: 'text', delta: reply })
          sendTurn({ type: 'done', text: reply, costUsd: 0 })
          return
        }
        let decision
        try {
          decision = await route(text, { override, claudeModel: MODEL })
        } catch (err) {
          if (DESKTOP && selected && selected !== LANE) {
            sendTurn({ type: 'error', message: 'The selected model could not be reached.' })
            return
          }
          decision = { lane: LANE, model: MODEL, reason: `router failed: ${err?.message ?? err}`, by: 'rules', ms: 0 }
        }
        // A newer question or an interrupt arrived while routing: drop this one.
        if (answering !== id) return
        // Stopped while the router was still deciding.
        if (cancelledAsk !== null && cancelledAsk === id) {
          cancelledAsk = null
          emit('cancelled', {})
          return
        }
        emit('routing_decision', decision)
        if (DESKTOP && desktopRequest(text) && decision.lane !== LANE && !CLI_LANES.has(decision.lane)) {
          const reply = 'Choose Claude, Codex or Gemini to use Monday’s computer controls.'
          sendTurn({ type: 'text', delta: reply })
          sendTurn({ type: 'done', text: reply, costUsd: 0 })
          return
        }
        if (DESKTOP && selected && decision.lane !== selected) {
          sendTurn({ type: 'error', message: 'The selected model is unavailable.' })
          return
        }
        if (decision.lane === LANE) toClaude(text, memFor(LANE))
        else await cheapTurn(decision, text, memFor)
      })
    }

    /**
     * Monday speaking first. The HUD asks once it has powered on; the brain
     * decides whether anything is open or coming up worth raising. If not, the
     * turn ends at once with nothing said. If so, the agent opens the
     * conversation in its own voice, through the same path as any answer.
     */
    if (msg.type === 'opener' && typeof msg.id === 'string') {
      const id = msg.id
      const picked = typeof msg.lane === 'string' && msg.lane !== 'auto' ? msg.lane : null
      void settling.then(async () => {
        const plan = turnsSeen === 0 ? brain.opener(sessionId) : null
        if (!plan) return send({ type: 'done', ask: id, text: '', costUsd: 0 })
        answering = id
        turnsSeen++
        emit('user_message', { text: 'Monday opens the conversation', from: 'monday' })
        const viaClaude = () => {
          const memory = brain.recall(plan.due.join(' '), { given, first: false, session: sessionId }).block
          episodeTold = true
          toClaude(plan.instruction, memory)
          // What the digest later reads as the "question": not the person's words.
          claudeQuestion = OPENER_MARK
        }
        // The greeting goes where your conversation goes: the lane you picked,
        // or Hermes when it is the brain. Claude only when that is the choice,
        // or when the chosen lane fails.
        const list = await laneList({ claudeModel: MODEL }).catch(() => [])
        const up = (lane) => list.find((l) => l.id === lane && l.available)
        const lane = picked && up(picked) ? picked : !picked && hermesIsBrain() && up('hermes') ? 'hermes' : LANE
        if (answering !== id) return
        emit('routing_decision', { lane, model: up(lane)?.model ?? MODEL, reason: 'something open or coming up', by: picked ? 'your choice' : 'brain', ms: 0 })
        if (lane === LANE) return viaClaude()
        const memFor = () => brain.recall(plan.due.join(' '), { first: false, session: sessionId }).block
        await cheapTurn({ lane, model: up(lane)?.model ?? null }, plan.instruction, memFor, { asked: OPENER_MARK, onFail: viaClaude })
      })
      return
    }

    // The approval screen. Errors go back to the socket that asked.
    if (typeof msg.type === 'string' && msg.type.startsWith('plan_')) {
      const id = typeof msg.id === 'string' ? msg.id : ''
      const fail = (err) => send({ type: 'plan_error', id, message: String(err?.message ?? err) })
      try {
        if (msg.type === 'plan_create') void plans.create({ task: String(msg.task ?? ''), from: 'you' }).catch(fail)
        else if (msg.type === 'plan_update') plans.update(id, msg.steps)
        else if (msg.type === 'plan_run') plans.run(id, msg.mode === 'step' ? 'step' : 'all')
        else if (msg.type === 'plan_next') plans.next(id)
        else if (msg.type === 'plan_decide') plans.decide(id, String(msg.choice ?? ''))
        else if (msg.type === 'plan_cancel') plans.cancel(id)
        else if (msg.type === 'plan_replan') void plans.replan(id).catch(fail)
        else if (msg.type === 'plan_review') void plans.addReview(id).catch(fail)
        else if (msg.type === 'plan_answer') void plans.answer(id, Array.isArray(msg.answers) ? msg.answers : []).catch(fail)
        else if (msg.type === 'plan_memory_list') send({ type: 'plan_memory', items: listMemory(100) })
        else if (msg.type === 'plan_memory_forget') {
          forgetPlan(Number(msg.memoryId))
          send({ type: 'plan_memory', items: listMemory(100) })
        }
      } catch (err) {
        fail(err)
      }
      return
    }

    // Phase 7: write an image prompt, then open it in one app or both.
    if (msg.type === 'image_prompt') {
      const requestId = typeof msg.requestId === 'string' ? msg.requestId : ''
      void writeImagePrompt(msg.brief)
        .then((r) => send({ type: 'image_prompt', requestId, ...r }))
        .catch((err) => send({ type: 'image_prompt', requestId, error: String(err?.message ?? err) }))
      return
    }
    if (msg.type === 'image_create') {
      const apps = (Array.isArray(msg.apps) ? msg.apps : []).filter((a) => a === 'chatgpt' || a === 'gemini')
      const prompt = String(msg.prompt ?? '')
      const group = apps.length > 1 ? `g${Date.now().toString(36)}` : null
      void (async () => {
        for (const app of apps) await handoffs.create({ app, prompt, from: 'you', kind: 'image', group })
      })().catch((err) => send({ type: 'toast', text: String(err?.message ?? err) }))
      return
    }

    // Handoff cards on the Outputs page.
    if (typeof msg.type === 'string' && msg.type.startsWith('handoff_')) {
      const id = typeof msg.id === 'string' ? msg.id : ''
      const fail = (err) => send({ type: 'toast', text: String(err?.message ?? err) })
      try {
        if (msg.type === 'handoff_create') void handoffs.create({ app: String(msg.app ?? ''), prompt: String(msg.prompt ?? ''), from: 'you' }).catch(fail)
        else if (msg.type === 'handoff_link') handoffs.link(id, typeof msg.url === 'string' ? msg.url : null)
        else if (msg.type === 'handoff_result') handoffs.result(id, String(msg.text ?? ''))
        else if (msg.type === 'handoff_status') handoffs.setStatus(id, String(msg.status ?? ''))
        else if (msg.type === 'handoff_reopen') void handoffs.reopen(id).catch(fail)
        else if (msg.type === 'handoff_pause') handoffs.pauseClipboard(Boolean(msg.paused))
        else if (msg.type === 'handoff_attach') handoffs.attachData(id, String(msg.name ?? ''), String(msg.dataUrl ?? ''))
        else if (msg.type === 'handoff_move') handoffs.moveFile(id, Number(msg.index), String(msg.to ?? ''))
        else if (msg.type === 'handoff_canva') void handoffs.finishInCanva(id).catch(fail)
        else if (msg.type === 'handoff_rerun') void handoffs.rerun(id).catch(fail)
        else if (msg.type === 'handoff_remove') handoffs.remove(id)
      } catch (err) {
        fail(err)
      }
      return
    }

    if (msg.type === 'reply' && typeof msg.id === 'string') {
      const slot = waiting.get(msg.id)
      if (slot) {
        waiting.delete(msg.id)
        clearTimeout(slot.timer)
        slot.resolve(msg)
      }
    }

    if (msg.type === 'interrupt') {
      cheapAbort?.abort()
      // Marks the turn in flight as cancelled on purpose, so the failed result
      // it is about to produce is not reported as a fault.
      cancelledAsk = answering
      // Held so the next question can wait for it rather than racing it.
      const stopped = turnFinished()
      settling = Promise.resolve(session.interrupt?.())
        .catch(() => {})
        .then(() =>
          Promise.race([
            stopped,
            new Promise((r) => setTimeout(r, SETTLE_CAP_MS)),
          ]),
        )
    }
  })

  socket.on('close', () => {
    claudeShell.close()
    console.log('[monday] client disconnected')
    releaseLocalModel()
    endSession(sessionId)
    // File what is left of the conversation in long-term memory.
    void brain.close(sessionId).catch(() => {})
    closed = true
    deliver?.(null)
    session.close?.()
  })
})
