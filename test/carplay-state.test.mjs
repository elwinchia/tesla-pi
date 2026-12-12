// node --test test/*.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseMedia, mergeNavi, redact, createCarplayState, MSG, MEDIA, SHORTCUTS } from '../carplay-state.js'

const media = (subtype, obj) => {
  const body = Buffer.from(JSON.stringify(obj) + '\0', 'utf8')
  const b = Buffer.alloc(4 + body.length)
  b.writeUInt32LE(subtype, 0)
  body.copy(b, 4)
  return b
}

function setup() {
  const logs = []
  const states = []
  let t = 1000
  const s = createCarplayState({
    log: (level, evt, f) => logs.push({ evt, ...f }),
    onChange: (st) => states.push(st),
    now: () => t,
  })
  return { s, logs, states, tick: (ms) => { t += ms } }
}

test('parseMedia reads the subtype and NUL-terminated JSON', () => {
  const m = parseMedia(media(200, { NaviStatus: 1 }))
  assert.equal(m.subtype, 200)
  assert.deepEqual(m.json, { NaviStatus: 1 })
  assert.equal(parseMedia(Buffer.alloc(2)), null)
  const bin = Buffer.from([201, 0, 0, 0, 0x89, 0x50])
  assert.equal(parseMedia(bin).json, null)
})

test('navigation packets merge, and NaviStatus 0 ends guidance', () => {
  let n = mergeNavi(null, { NaviStatus: 1, NaviDestinationName: 'Somewhere', NaviAPPName: 'Maps' }, 1)
  n = mergeNavi(n, { NaviManeuverType: 2, NaviTurnSide: 1, NaviRoadName: 'Jalan Satu', NaviRemainDistance: 400 }, 2)
  n = mergeNavi(n, { NaviRemainDistance: 350 }, 3)   // a distance tick
  assert.equal(n.maneuver, 2)
  assert.equal(n.roadName, 'Jalan Satu')
  assert.equal(n.distanceToTurnM, 350)
  assert.equal(n.destination, 'Somewhere')
  assert.equal(n.updatedAt, 3)
  assert.equal(mergeNavi(n, { NaviStatus: 0 }, 4), null)
})

test('unknown navigation keys are kept, not dropped', () => {
  const n = mergeNavi(null, { NaviStatus: 1, NaviLaneGuide: [1, 2] }, 1)
  assert.deepEqual(n.extra, { NaviLaneGuide: [1, 2] })
})

test('redact keeps numbers and hides every string', () => {
  assert.deepEqual(redact({ a: 1, b: 'Jalan', c: { d: 'x' }, e: true }), { a: 1, b: '<str:5>', c: { d: '<str:1>' }, e: true })
})

test('a navigation session flows to the page and the log never holds the road', () => {
  const { s, logs, states } = setup()
  s.onRaw(MSG.MEDIA, media(MEDIA.NAVI, { NaviStatus: 1, NaviDestinationName: 'Home Street 5', NaviAPPName: 'Maps' }))
  s.onRaw(MSG.MEDIA, media(MEDIA.NAVI, { NaviManeuverType: 1, NaviRoadName: 'Secret Road', NaviRemainDistance: 120 }))
  assert.equal(states.at(-1).nav.roadName, 'Secret Road')
  assert.ok(logs.some((l) => l.evt === 'navi_started'))
  const text = JSON.stringify(logs)
  assert.ok(!text.includes('Secret Road') && !text.includes('Home Street'), 'no names in the journal')
  s.onRaw(MSG.MEDIA, media(MEDIA.NAVI, { NaviStatus: 0 }))
  assert.equal(states.at(-1).nav, null)
  assert.ok(logs.some((l) => l.evt === 'navi_ended'))
})

test('call status: ringing → active → idle clears it, and the caller is not logged', () => {
  const { s, logs, states } = setup()
  s.onRaw(MSG.MEDIA, media(MEDIA.CALL, { CallStatus: 2, CallDirection: 1, CallName: 'Alex', CallNumber: '0123' }))
  assert.equal(states.at(-1).call.status, 'ringing')
  assert.equal(states.at(-1).call.direction, 'incoming')
  s.onRaw(MSG.MEDIA, media(MEDIA.CALL, { CallStatus: 4 }))
  assert.equal(states.at(-1).call.status, 'active')
  s.onRaw(MSG.MEDIA, media(MEDIA.CALL, { CallStatus: 0 }))
  assert.equal(states.at(-1).call, null)
  const text = JSON.stringify(logs)
  assert.ok(!text.includes('Alex') && !text.includes('0123'))
})

test('track and cover subtypes are left to handleMedia', () => {
  const { s, states, logs } = setup()
  s.onRaw(MSG.MEDIA, media(MEDIA.DATA, { MediaSongName: 'x' }))
  assert.equal(states.length, 0)
  assert.equal(logs.length, 0)
})

test('mode change keeps the raw words and names the documented ones', () => {
  const { s, states } = setup()
  const b = Buffer.alloc(28)
  ;[1, 1, 1, 2, 0, 0, 1].forEach((v, i) => b.writeUInt32LE(v, i * 4))
  s.onRaw(MSG.MODE_CHANGE, b)
  const m = states.at(-1).modes
  assert.deepEqual(m.raw, [1, 1, 1, 2, 0, 0, 1])
  assert.equal(m.screen, 1)
  assert.equal(m.navi, 1)
})

test('unknown message types are sampled a few times, then only counted', () => {
  const { s, logs } = setup()
  for (let i = 0; i < 10; i++) s.onRaw(0x63, Buffer.from([1, 2, 3]))
  assert.equal(logs.filter((l) => l.evt === 'adapter_msg_sample').length, 3)
  assert.equal(s.counts().type_99, 10)
})

test('who is talking follows the audio commands', () => {
  const { s, states } = setup()
  s.onAudioCommand(8)
  assert.equal(states.at(-1).voice.siri, true)
  s.onAudioCommand(6)
  assert.equal(states.at(-1).voice.navPrompt, true)
  s.onAudioCommand(9)
  s.onAudioCommand(7)
  assert.deepEqual(states.at(-1).voice, { siri: false, navPrompt: false, call: false })
  const n = states.length
  s.onAudioCommand(10)   // media start: not a voice
  assert.equal(states.length, n)
})

test('shortcuts name the app they opened; reset forgets the phone', () => {
  const { s, states } = setup()
  s.onShortcut('maps')
  assert.equal(states.at(-1).lastShortcut.app, 'Maps')
  s.onTrack('Spotify')
  assert.equal(states.at(-1).audioApp, 'Spotify')
  s.reset()
  assert.equal(states.at(-1).audioApp, null)
  assert.equal(states.at(-1).lastShortcut.app, 'Maps', 'what we asked for is still what we asked for')
})

test('the shortcut ids match the documented command table', () => {
  assert.equal(SHORTCUTS.maps, 400)
  assert.equal(SHORTCUTS.nowPlaying, 403)
  assert.equal(SHORTCUTS.siriDown, 5)
  assert.equal(SHORTCUTS.hangUp, 301)
})

test('seen remembers which kinds of data ever arrived, across a reset', () => {
  const { s, states } = setup()
  s.onShortcut('maps')
  assert.deepEqual(states.at(-1).seen, { nav: false, call: false, voice: false, audioApp: false })
  s.onRaw(MSG.MEDIA, media(MEDIA.NAVI, { NaviStatus: 1 }))
  s.onTrack('Spotify')
  s.reset()
  assert.deepEqual(states.at(-1).seen, { nav: true, call: false, voice: false, audioApp: true })
})
