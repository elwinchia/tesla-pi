// node --test test/*.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { packStamp, parseStamp, STAMP_LEN, ClockOffset, summarize, Series, frameHops, sliceKind } from '../static/latency-core.js'
import { createLatencyProbe } from '../latency-probe.js'

test('a stamp round-trips and leaves the frame bytes intact', () => {
  const frame = Buffer.from([0, 0, 0, 1, 0x67, 0x64, 0x00, 0x1f])
  const out = packStamp(42, 1700000000123.25, 1700000000124.5, frame)
  assert.equal(out.byteLength, STAMP_LEN + frame.length)
  const st = parseStamp(out)
  assert.equal(st.seq, 42)
  assert.equal(st.tUsb, 1700000000123.25)
  assert.equal(st.tSend, 1700000000124.5)
  assert.deepEqual(Buffer.from(st.data), frame)
})

test('an unstamped frame is not mistaken for a stamped one', () => {
  assert.equal(parseStamp(new Uint8Array(100)), null)
  assert.equal(parseStamp(new Uint8Array(4)), null)
})

test('the clock offset keeps the shortest round trip', () => {
  const c = new ClockOffset()
  // Server is 1000 ms ahead. A slow sample (40 ms rtt, asymmetric) and a fast one.
  c.add(0, 1030, 40)    // offset estimate 1010, rtt 40
  c.add(100, 1102, 104) // offset estimate 1000, rtt 4
  assert.equal(c.best().rtt, 4)
  assert.equal(c.toClient(2000), 1000)
})

test('summarize gives nearest-rank percentiles and ignores NaN', () => {
  const v = Array.from({ length: 100 }, (_, i) => i + 1)
  v.push(NaN)
  const s = summarize(v)
  assert.deepEqual(s, { n: 100, p50: 50, p95: 95, p99: 99, max: 100 })
  assert.deepEqual(summarize([]), { n: 0 })
})

test('a series is bounded and empties on take', () => {
  const s = new Series(3)
  for (let i = 0; i < 5; i++) s.push(i)
  assert.deepEqual(s.take(), [2, 3, 4])
  assert.equal(s.length, 0)
})

test('frame hops add up to the total', () => {
  const c = new ClockOffset()
  c.add(0, 500, 0)    // server = client + 500, exact
  const h = frameHops({ tUsb: 1500, tSend: 1501, rx: 1010, dec: 1015, paint: 1020 }, c)
  assert.deepEqual(h, { hold: 1, net: 9, decode: 5, paint: 5, total: 20 })
  assert.equal(h.hold + h.net + h.decode + h.paint, h.total)
})

function fakeClient(probe) {
  const ws = new EventEmitter()
  ws.readyState = 1
  ws.bufferedAmount = 0
  ws.sent = []
  ws.send = (p) => ws.sent.push(p)
  if (probe) ws.latProbe = true
  return ws
}

test('the Pi stamps frames only for probe pages and logs what it saw', () => {
  const logs = []
  const probe = createLatencyProbe({ log: (level, evt, f) => logs.push({ evt, ...f }) })
  assert.equal(probe.active, false)

  const plain = fakeClient(false)
  const lat = new EventEmitter()
  Object.assign(lat, fakeClient(false))
  probe.attach(plain, { url: '/video' })
  probe.attach(lat, { url: '/video?probe=1' })
  assert.equal(probe.active, true)
  assert.equal(lat.latProbe, true)
  assert.equal(plain.latProbe, undefined)

  const server = { clients: new Set([plain, lat]) }
  const frame = Buffer.from('frame-bytes')
  probe.tUsb = undefined
  probe.sendVideo(server, frame, 4 << 20)
  probe.sendVideo(server, frame, 4 << 20)

  assert.equal(plain.sent[0], frame)               // untouched, same object
  const st = parseStamp(lat.sent[1])
  assert.equal(st.seq, 1)
  assert.ok(st.tSend >= st.tUsb)
  assert.equal(Buffer.from(st.data).toString(), 'frame-bytes')

  // A backed-up probe page is skipped and counted.
  lat.bufferedAmount = 5 << 20
  probe.sendVideo(server, frame, 4 << 20)
  assert.equal(lat.sent.length, 2)

  // Clock pings are answered on the same socket.
  const ctl = fakeClient(false)
  assert.equal(probe.onControl(ctl, { type: 'latPing', c0: 5 }), true)
  const pong = JSON.parse(ctl.sent[0])
  assert.equal(pong.type, 'latPong')
  assert.equal(pong.c0, 5)
  assert.equal(probe.onControl(ctl, { type: 'click' }), false)

  // Last probe page leaving turns it off and flushes a report.
  lat.emit('close')
  assert.equal(probe.active, false)
  const pi = logs.find((l) => l.evt === 'latency_pi')
  assert.ok(pi, 'a latency_pi report was logged')
  assert.equal(pi.frames, 3)
  assert.equal(pi.send_skips, 1)
})

test('sliceKind tells a keyframe from a P-frame past SPS/PPS', () => {
  const sps = [0, 0, 0, 1, 0x67, 0x64, 0x00, 0x1f], pps = [0, 0, 0, 1, 0x68, 0xee]
  assert.equal(sliceKind(Uint8Array.from([...sps, ...pps, 0, 0, 0, 1, 0x65, 0x88])), 'idr')
  assert.equal(sliceKind(Uint8Array.from([0, 0, 0, 1, 0x09, 0xf0, 0, 0, 1, 0x41, 0x9a])), 'p')
  assert.equal(sliceKind(Uint8Array.from(sps)), null)
})
