// Latency probe: the pure parts, shared by the Pi (index.js), the page and
// `node --test` (test/latency-core.test.mjs). No DOM, no Node APIs.
//
// The probe answers one question before anything gets rebuilt: where does a
// CarPlay frame spend its time between the adapter and the glass?
//
//   dongle ──USB──► Pi read ──hold──► ws.send ──net──► page rx ──► decoded ──► painted
//                   tUsb              tSend            rx          dec          paint
//
// It is off unless the page is opened with ?probe=1. Only that page's /video
// socket gets the 24-byte stamp in front of each frame, so normal pages and the
// stream itself are untouched.
//
// Clocks: the Pi and the car do not share one, so the page estimates the
// offset NTP-style over /control (latPing/latPong) and keeps the sample with
// the smallest round trip. Every cross-clock number therefore carries an error
// of at most rtt/2, and the report says what that was.

export const STAMP_MAGIC = 0x5054414c // 'LATP' little-endian
export const STAMP_LEN = 24           // magic u32, seq u32, tUsb f64, tSend f64

// Prefix one frame with its stamp. Times are epoch milliseconds (float).
export function packStamp(seq, tUsb, tSend, frame) {
  const out = new Uint8Array(STAMP_LEN + frame.byteLength)
  const dv = new DataView(out.buffer)
  dv.setUint32(0, STAMP_MAGIC, true)
  dv.setUint32(4, seq >>> 0, true)
  dv.setFloat64(8, tUsb, true)
  dv.setFloat64(16, tSend, true)
  out.set(frame instanceof Uint8Array ? frame : new Uint8Array(frame), STAMP_LEN)
  return out
}

// Split a received message. Returns null when it carries no stamp, so a page
// that asked for the probe still copes with a server that does not send one.
export function parseStamp(buf) {
  const u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf)
  if (u8.byteLength < STAMP_LEN) return null
  const dv = new DataView(u8.buffer, u8.byteOffset, STAMP_LEN)
  if (dv.getUint32(0, true) !== STAMP_MAGIC) return null
  return {
    seq: dv.getUint32(4, true),
    tUsb: dv.getFloat64(8, true),
    tSend: dv.getFloat64(16, true),
    data: u8.subarray(STAMP_LEN),
  }
}

// NTP-style offset (server clock minus client clock), keeping the best of the
// last `keep` samples by round trip: the shortest round trip is the one least
// distorted by queueing on either side.
export class ClockOffset {
  constructor(keep = 12) {
    this.keep = keep
    this.samples = []
  }
  add(c0, serverT, c1) {
    const rtt = c1 - c0
    if (!(rtt >= 0)) return
    this.samples.push({ rtt, offset: serverT - (c0 + c1) / 2 })
    if (this.samples.length > this.keep) this.samples.shift()
  }
  best() {
    let b = null
    for (const s of this.samples) if (!b || s.rtt < b.rtt) b = s
    return b
  }
  get ready() { return this.samples.length > 0 }
  // Server time -> client time.
  toClient(serverT) {
    const b = this.best()
    return b ? serverT - b.offset : NaN
  }
}

// Percentiles over a plain array of numbers (NaN dropped). Nearest-rank.
export function summarize(values) {
  const v = values.filter(Number.isFinite).sort((a, b) => a - b)
  const n = v.length
  if (!n) return { n: 0 }
  const at = (p) => v[Math.min(n - 1, Math.max(0, Math.ceil(p * n) - 1))]
  const r = (x) => Math.round(x * 10) / 10
  return { n, p50: r(at(0.5)), p95: r(at(0.95)), p99: r(at(0.99)), max: r(v[n - 1]) }
}

// A bounded list of samples for one hop; old samples fall off the front.
export class Series {
  constructor(cap = 4000) { this.cap = cap; this.v = [] }
  push(x) {
    if (!Number.isFinite(x)) return
    this.v.push(x)
    if (this.v.length > this.cap) this.v.splice(0, this.v.length - this.cap)
  }
  take() { const v = this.v; this.v = []; return v }
  get length() { return this.v.length }
}

// Per-frame hops on the page side, given the stamp, the page's receive time and
// the worker's decode/paint times (all client epoch ms) and the clock offset.
export function frameHops({ tUsb, tSend, rx, dec, paint }, clock) {
  const send = clock.toClient(tSend)
  const usb = clock.toClient(tUsb)
  return {
    hold: tSend - tUsb,           // inside the Pi, same clock: exact
    net: rx - send,               // Pi send -> page message event (±rtt/2)
    decode: dec - rx,             // page clock only: exact
    paint: paint - dec,           // page clock only: exact
    total: paint - usb,           // USB read -> on the canvas (±rtt/2)
  }
}

// What kind of picture an Annex-B access unit carries: 'idr' (a keyframe the
// decoder can start from), 'p' (needs the frames before it) or null. Reads
// only up to the first slice NAL, which follows SPS/PPS/SEI in the first few
// hundred bytes, so it costs next to nothing per frame. The probe counts these
// to test an assumption the server's drop logic rests on: that the adapter
// sends every CarPlay frame as a keyframe.
export function sliceKind(u8, limit = 2048) {
  const end = Math.min(u8.length - 3, limit)
  for (let i = 0; i < end; i++) {
    if (u8[i] === 0 && u8[i + 1] === 0 && u8[i + 2] === 1) {
      const t = u8[i + 3] & 0x1f
      if (t === 5) return 'idr'
      if (t === 1) return 'p'
      i += 2
    }
  }
  return null
}
