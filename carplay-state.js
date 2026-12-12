// carplay-state.js — what CarPlay is doing, from what the adapter tells us.
//
// The adapter says more than node-carplay hands on. node-carplay 4.1.0 decodes
// MediaData subtypes 1 (track JSON) and 3 (cover art) and drops the rest with
// "Unexpected media type", and drops whole message types it has no class for.
// carplay-reader.js now emits those as 'adapterRaw'; this module reads them.
//
// Sources (community reverse engineering of the CPC200-CCPA, lvalen91/
// CPC200-CCPA_resources, read 2026-12-10). The docs only verified these on 2025
// firmware; whether 2024.01.19 sends them is exactly what this finds out.
//
//   MediaData (0x2A) subtype 200  NaviJSON: route guidance, ~1/s while Apple
//                                 Maps navigates, when BoxSettings DashboardInfo
//                                 has bit 2 set (we send 5 = media + route).
//   MediaData (0x2A) subtype 100  CallStatus JSON, sent regardless.
//   MediaData (0x2A) subtype 201  maneuver icon (PNG) — Android Auto only.
//   0x0B CarPlayModeChange        7 u32s: hand, night, screen, audio, phone,
//                                 speech, navi "modes" (layout from a summary,
//                                 unverified: kept raw as well).
//   AudioData commands            nav voice / Siri / call start and stop.
//
// There is no "which app is on screen" message. The page gets: navigating and
// the next turn, the call state, who is talking (Siri, nav voice, call), the
// app playing audio, and the app we last opened with a shortcut.
//
// Privacy: call names/numbers and destination/road names reach the page (the
// car's own screen) but are never written to the journal — logs carry key
// names, numbers and string lengths only.

export const MEDIA = { DATA: 1, COVER: 3, CALL: 100, NAVI: 200, NAVI_ICON: 201 }
export const MSG = { MODE_CHANGE: 0x0b, MEDIA: 0x2a, NAVI_VIDEO: 0x2c }

// Audio commands (node-carplay AudioCommand values).
const AUDIO = { CALL_START: 4, CALL_STOP: 5, NAVI_START: 6, NAVI_STOP: 7, SIRI_START: 8, SIRI_STOP: 9 }

const CALL_STATUS = ['idle', 'dialing', 'ringing', 'connecting', 'active']
const CALL_DIRECTION = { 1: 'incoming', 2: 'outgoing' }

// Shortcuts we can send (Command 0x08 ids, lvalen91 command_ids.md). Which of
// these our firmware honours is what the Status → CarPlay test panel finds out.
export const SHORTCUTS = {
  maps: 400, phone: 401, music: 402, nowPlaying: 403,        // CarPlay only
  siriDown: 5, siriUp: 6,                                      // press / release
  answer: 300, hangUp: 301,
  left: 100, right: 101, dpadUp: 102, dpadDown: 103,
  selectDown: 104, selectUp: 105, back: 106,
  knobLeft: 111, knobRight: 112, knobUp: 113, knobDown: 114,
  musicHome: 200,
}
const APP_OF_SHORTCUT = { maps: 'Maps', phone: 'Phone', music: 'Music', nowPlaying: 'Now Playing' }

// MediaData payload: u32 subtype, then (for JSON subtypes) UTF-8 JSON that is
// usually NUL-terminated.
export function parseMedia(buf) {
  if (!buf || buf.length < 4) return null
  const subtype = buf.readUInt32LE(0)
  let body = buf.subarray(4)
  let end = body.length
  while (end > 0 && body[end - 1] === 0) end--
  body = body.subarray(0, end)
  let json = null
  if (body.length && body[0] === 0x7b) { // '{'
    try { json = JSON.parse(body.toString('utf8')) } catch {}
  }
  return { subtype, json, bytes: buf.length }
}

// For the journal: keep numbers and booleans, replace every string with its
// length, so a sample shows the shape without the road or the person.
export function redact(obj) {
  if (!obj || typeof obj !== 'object') return obj
  const out = {}
  for (const [k, v] of Object.entries(obj)) {
    out[k] = typeof v === 'string' ? `<str:${v.length}>` : (v && typeof v === 'object') ? redact(v) : v
  }
  return out
}

const num = (v) => (v === undefined || v === null || v === '' || !Number.isFinite(Number(v))) ? undefined : Number(v)

// Fold one NaviJSON packet into the current navigation state. Packets are
// partial (a distance tick carries one or two keys), so this merges; a
// NaviStatus of 0 is the flush that ends guidance.
export function mergeNavi(prev, j, at) {
  if (!j) return prev
  if (num(j.NaviStatus) === 0) return null
  const n = { ...(prev || {}), active: true, updatedAt: at }
  const set = (key, v) => { if (v !== undefined) n[key] = v }
  set('maneuver', num(j.NaviManeuverType))
  set('orderType', num(j.NaviOrderType))
  set('turnSide', num(j.NaviTurnSide))
  set('turnAngle', num(j.NaviTurnAngle))
  set('roundaboutExit', num(j.NaviRoundaboutExit))
  set('distanceToTurnM', num(j.NaviRemainDistance))
  set('distanceToDestM', num(j.NaviDistanceToDestination))
  if (num(j.NaviTimeToDestination) !== undefined) {
    n.timeToDestS = num(j.NaviTimeToDestination)
    n.timeToDestAt = at              // a countdown: the page adjusts from here
  }
  if (typeof j.NaviRoadName === 'string') n.roadName = j.NaviRoadName
  if (typeof j.NaviDestinationName === 'string') n.destination = j.NaviDestinationName
  if (typeof j.NaviAPPName === 'string') n.app = j.NaviAPPName
  // Anything else the firmware sends, kept so the page and the log show it.
  for (const [k, v] of Object.entries(j)) {
    if (!KNOWN_NAVI.has(k)) { n.extra = n.extra || {}; n.extra[k] = v }
  }
  return n
}
const KNOWN_NAVI = new Set(['NaviStatus', 'NaviManeuverType', 'NaviOrderType', 'NaviTurnSide', 'NaviTurnAngle',
  'NaviRoundaboutExit', 'NaviRemainDistance', 'NaviDistanceToDestination', 'NaviTimeToDestination',
  'NaviRoadName', 'NaviDestinationName', 'NaviAPPName'])

export function callFrom(j, at) {
  const s = num(j.CallStatus)
  return {
    status: CALL_STATUS[s] || (s === undefined ? 'unknown' : `status_${s}`),
    direction: CALL_DIRECTION[num(j.CallDirection)] || null,
    name: typeof j.CallName === 'string' && j.CallName ? j.CallName : null,
    updatedAt: at,
  }
}

export function createCarplayState({ log, onChange, now = () => Date.now(), samplesPerKind = 3 }) {
  const state = {
    nav: null,
    call: null,
    voice: { siri: false, navPrompt: false, call: false },
    audioApp: null,
    lastShortcut: null,
    modes: null,
    // Which kinds of data this adapter has ever sent since the server started.
    // Kept across reset(), so the page can leave out rows the adapter never
    // fills (firmware 2024.01.19 sends none of them: docs/carlink-protocol-notes.md).
    seen: { nav: false, call: false, voice: false, audioApp: false },
  }
  // Discovery: how many of each kind arrived, and a few redacted samples.
  const counts = new Map()
  const sampled = new Map()

  const changed = () => { try { onChange(snapshot()) } catch {} }
  const snapshot = () => JSON.parse(JSON.stringify(state))

  function note(kind, sample) {
    counts.set(kind, (counts.get(kind) || 0) + 1)
    const n = sampled.get(kind) || 0
    if (n < samplesPerKind) {
      sampled.set(kind, n + 1)
      log('info', 'adapter_msg_sample', { kind, n: n + 1, ...sample })
    }
  }

  return {
    snapshot,

    // Everything carplay-reader.js could not hand to node-carplay, plus every
    // MediaData message (node-carplay still gets subtypes 1 and 3).
    onRaw(type, payload) {
      const at = now()
      if (type === MSG.MEDIA) {
        const m = parseMedia(payload)
        if (!m) return
        if (m.subtype === MEDIA.DATA || m.subtype === MEDIA.COVER) return  // handleMedia's
        if (m.subtype === MEDIA.NAVI) {
          note('navi', { keys: m.json ? Object.keys(m.json) : null, json: redact(m.json) })
          const before = state.nav
          state.nav = mergeNavi(state.nav, m.json, at)
          if (state.nav) state.seen.nav = true
          if (!before && state.nav) log('info', 'navi_started', { app_len: (state.nav.app || '').length })
          if (before && !state.nav) log('info', 'navi_ended')
          if (state.nav && before && state.nav.maneuver !== before.maneuver) {
            log('info', 'navi_maneuver', { maneuver: state.nav.maneuver, side: state.nav.turnSide, dist_m: state.nav.distanceToTurnM })
          }
          changed()
          return
        }
        if (m.subtype === MEDIA.CALL) {
          note('call', { keys: m.json ? Object.keys(m.json) : null, json: redact(m.json) })
          if (m.json) {
            const c = callFrom(m.json, at)
            state.seen.call = true
            if (!state.call || c.status !== state.call.status) log('info', 'call_status', { status: c.status, direction: c.direction })
            state.call = c.status === 'idle' ? null : c
            changed()
          }
          return
        }
        note(`media_${m.subtype}`, { bytes: m.bytes, json: redact(m.json), hex: m.json ? undefined : payload.subarray(0, 32).toString('hex') })
        return
      }
      if (type === MSG.MODE_CHANGE) {
        const words = []
        for (let o = 0; o + 4 <= payload.length && words.length < 16; o += 4) words.push(payload.readUInt32LE(o))
        const [hand, night, screen, audio, phone, speech, navi] = words
        state.modes = { raw: words, hand, night, screen, audio, phone, speech, navi, updatedAt: at }
        // Rare and the layout is unverified: log every one.
        log('info', 'carplay_mode_change', { words, bytes: payload.length })
        changed()
        return
      }
      if (type === MSG.NAVI_VIDEO) { note('navi_video', { bytes: payload.length }); return }
      note(`type_${type}`, { bytes: payload ? payload.length : 0, hex: payload ? payload.subarray(0, 32).toString('hex') : '' })
    },

    onAudioCommand(cmd) {
      const v = state.voice
      const before = JSON.stringify(v)
      if (cmd === AUDIO.SIRI_START) v.siri = true
      else if (cmd === AUDIO.SIRI_STOP) v.siri = false
      else if (cmd === AUDIO.NAVI_START) v.navPrompt = true
      else if (cmd === AUDIO.NAVI_STOP) v.navPrompt = false
      else if (cmd === AUDIO.CALL_START) v.call = true
      else if (cmd === AUDIO.CALL_STOP) v.call = false
      else return
      if (JSON.stringify(v) !== before) { state.seen.voice = true; changed() }
    },

    onTrack(appName) {
      const a = appName || null
      if (a === state.audioApp) return
      state.audioApp = a
      if (a) state.seen.audioApp = true
      changed()
    },

    onShortcut(name) {
      state.lastShortcut = { name, app: APP_OF_SHORTCUT[name] || null, at: now() }
      changed()
    },

    // The phone went away: everything it said is stale.
    reset() {
      state.nav = null
      state.call = null
      state.voice = { siri: false, navPrompt: false, call: false }
      state.audioApp = null
      state.modes = null
      changed()
    },

    // For a periodic summary line and /healthz.
    counts() { return Object.fromEntries(counts) },
  }
}
