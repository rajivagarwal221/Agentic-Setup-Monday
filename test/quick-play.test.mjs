import assert from 'node:assert/strict'
import { test } from 'node:test'
import { firstVideo, playRequest, playTarget } from '../bridge/quick-play.mjs'

test('clear play requests are caught with what and where', () => {
  const cases = [
    ['play lofi hip hop on YouTube', { query: 'lofi hip hop', service: 'YouTube', mode: 'play' }],
    ['Hey Monday, can you play Arijit Singh songs on Spotify please', { query: 'Arijit Singh songs', service: 'Spotify', mode: 'play' }],
    ['play Kesariya', { query: 'Kesariya', service: 'YouTube', mode: 'play' }],
    ['Open YouTube and play the Dune 2 trailer', { query: 'the Dune 2 trailer', service: 'YouTube', mode: 'play' }],
    ['open youtube and search for react tutorials', { query: 'react tutorials', service: 'YouTube', mode: 'search' }],
    ['search YouTube for chess openings', { query: 'chess openings', service: 'YouTube', mode: 'search' }],
    ['find interstellar soundtrack on yt', { query: 'interstellar soundtrack', service: 'YouTube', mode: 'search' }],
    ['put on "Blinding Lights".', { query: 'Blinding Lights', service: 'YouTube', mode: 'play' }],
  ]
  for (const [text, want] of cases) assert.deepEqual(playRequest(text), want, text)
})

test('vague or non-media requests go through normal routing', () => {
  for (const text of [
    'play it', 'play something', 'play music', 'play a game with me', 'play chess', 'play the role of a teacher',
    "play devil's advocate", 'play the guitar riff from earlier', 'what does play mean', 'how do I play this on YouTube?',
    'open youtube', 'Search for flights to Delhi', '',
  ]) assert.equal(playRequest(text), null, text)
})

const page = (html, ok = true) => async () => ({ ok, text: async () => html })

test('the first ordinary video is picked, skipping ads and Shorts', async () => {
  const html = '"adSlotRenderer":{"videoId":"AAAAAAAAAAA"},"reelItemRenderer":{"videoId":"BBBBBBBBBBB"},"videoRenderer":{"videoId":"dQw4w9WgXcQ","x":1}'
  assert.equal(await firstVideo('x', { fetcher: page(html) }), 'dQw4w9WgXcQ')
  assert.equal(await firstVideo('x', { fetcher: page('nothing here') }), null)
  assert.equal(await firstVideo('x', { fetcher: page('', false) }), null)
  assert.equal(await firstVideo('x', { fetcher: async () => { throw new Error('offline') } }), null)
})

test('play opens the video, and falls back to the results page', async () => {
  const hit = await playTarget({ query: 'lofi', service: 'YouTube', mode: 'play' }, { fetcher: page('"videoRenderer":{"videoId":"dQw4w9WgXcQ"') })
  assert.equal(hit.url, 'https://www.youtube.com/watch?v=dQw4w9WgXcQ')
  assert.match(hit.say, /^Playing lofi on YouTube/)
  const miss = await playTarget({ query: 'lo fi & chill', service: 'YouTube', mode: 'play' }, { fetcher: page('') })
  assert.equal(miss.url, 'https://www.youtube.com/results?search_query=lo%20fi%20%26%20chill')
  const spotify = await playTarget({ query: 'Arijit Singh', service: 'Spotify', mode: 'play' })
  assert.equal(spotify.url, 'https://open.spotify.com/search/Arijit%20Singh')
})
