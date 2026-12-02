/**
 * "Play X", answered at once.
 *
 * Measured 2026-12-02: "play lofi on YouTube" went to the full agent session
 * (it says "youtube"), and "open YouTube and play lofi" went to a CLI lane
 * that needs up to eight model calls with approvals in between. Both were
 * slow, and the CLI lane often gave up. Playing something needs no model:
 * the words say what to play and where, so the bridge opens it directly.
 *
 * Only clear requests are caught. Anything vague ("play it", "play a game",
 * "play the role of …") returns null and goes through normal routing.
 */

const SERVICES = { youtube: 'YouTube', yt: 'YouTube', 'you tube': 'YouTube', spotify: 'Spotify' }
const SERVICE = '(youtube|you tube|yt|spotify)'

/** Courtesy and wake words in front of the request. */
const LEAD =
  /^(?:(?:hey|ok|okay|yo)\s+)?(?:monday[,!.]?\s+)?(?:(?:please|just|now)\s+|(?:can|could|would|will) you\s+(?:please\s+)?|let'?s\s+)*/i
const TAIL = /\s*(?:for me|please|now|right now)?\s*[.!?]*$/i

/** Nothing to search for: the agent has to work out what "it" is. */
const VAGUE = /^(?:it|that|this|something|anything|some ?thing|me|again|along)$/i

/** Not media, said with a bare "play": a game, a role, an instrument, or too general. */
const NOT_MEDIA =
  /^(?:it|that|this|something|anything|music|some music|a song|songs?|a video|videos?|me|again|along|with\b.*|(?:the|a) role\b.*|(?:a |the )?games?\b.*|chess\b.*|devil'?s advocate.*|(?:the )?(?:guitar|piano|drums|violin)\b.*|dumb|dead|fair|safe)$/i

const clean = (s) => s.replace(/^["“'‘]+|["”'’]+$/g, '').trim()

/**
 * What to play and where, or null. `mode` is 'play' (open the first video)
 * or 'search' (open the results page). Exported for tests.
 */
export function playRequest(text) {
  const t = String(text ?? '').trim().replace(LEAD, '').replace(TAIL, '').trim()
  if (!t || t.length > 200) return null
  let m, query, service, mode
  if ((m = new RegExp(`^(?:open|go to|launch|start|bring up)\\s+${SERVICE}\\s*(?:and|&|then|,)\\s*(?:then\\s+)?(play|put on|search(?: for)?|find|look up)\\s+(.+)$`, 'i').exec(t))) {
    ;[, service, , query] = m
    mode = /^(?:play|put on)/i.test(m[2]) ? 'play' : 'search'
  } else if ((m = new RegExp(`^(?:search|look up|find)\\s+${SERVICE}\\s+for\\s+(.+)$`, 'i').exec(t))) {
    ;[, service, query] = m
    mode = 'search'
  } else if ((m = new RegExp(`^(?:search(?: for)?|look up|find)\\s+(.+?)\\s+(?:on|in)\\s+${SERVICE}$`, 'i').exec(t))) {
    ;[, query, service] = m
    mode = 'search'
  } else if ((m = new RegExp(`^(?:play|put on|start playing)\\s+(.+?)(?:\\s+(?:on|in|from|using|via)\\s+${SERVICE})?$`, 'i').exec(t))) {
    ;[, query, service] = m
    mode = 'play'
  } else return null
  query = clean(query)
  if (!query || VAGUE.test(query)) return null
  // "play chess" is a game; "play chess on YouTube" or "search … for chess" is not.
  if (mode === 'play' && !service && NOT_MEDIA.test(query)) return null
  return { query, service: SERVICES[(service ?? 'youtube').toLowerCase()], mode }
}

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36'

/**
 * The first ordinary video for a search, from YouTube's own results page, or
 * null. One request with a short timeout: if YouTube is slow, opening the
 * results page is still a good answer.
 */
export async function firstVideo(query, { fetcher = fetch, timeoutMs = 3_000 } = {}) {
  try {
    const res = await fetcher(`https://www.youtube.com/results?search_query=${encodeURIComponent(query)}`, {
      headers: { 'user-agent': UA, 'accept-language': 'en' },
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!res.ok) return null
    const html = await res.text()
    // videoRenderer is an ordinary result; ads and Shorts use other renderers.
    const m = /"videoRenderer":\{"videoId":"([\w-]{11})"/.exec(html)
    return m ? m[1] : null
  } catch {
    return null
  }
}

/** The URL to open for a request, and what Monday says about it. */
export async function playTarget(req, opts = {}) {
  const q = encodeURIComponent(req.query)
  if (req.service === 'Spotify') {
    return { url: `https://open.spotify.com/search/${q}`, say: `Opened Spotify search for ${req.query}.` }
  }
  if (req.mode === 'play') {
    const id = await firstVideo(req.query, opts)
    if (id) return { url: `https://www.youtube.com/watch?v=${id}`, say: `Playing ${req.query} on YouTube.` }
  }
  return { url: `https://www.youtube.com/results?search_query=${q}`, say: `Opened YouTube results for ${req.query}.` }
}
