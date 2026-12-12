// latency-probe.js — the Pi's half of the CarPlay latency probe.
//
// Off unless a page opens /video?probe=1 (the page does that when it was
// loaded with ?probe=1). While at least one such page is connected it:
//
//   * stamps every frame sent to that page with its sequence number, the time
//     the USB read that completed it returned (tUsb) and the time it was handed
//     to the socket (tSend) — see static/latency-core.js for the format;
//   * measures what only the Pi can see: how long a frame sits in this process
//     (hold), the gaps between frames as the adapter delivers them, frame
//     sizes, event-loop delay, frames skipped for a backed-up socket, and the
//     time from a touch arriving to the next frame;
//   * answers the page's clock pings and logs the page's own reports.
//
// Everything lands in the journal as `latency_pi` / `latency_page` lines;
// scripts/latency-summary.mjs turns a drive's worth of them into one table.

import { monitorEventLoopDelay, performance } from 'perf_hooks'
import { packStamp, summarize, Series, sliceKind } from './static/latency-core.js'

const REPORT_MS = 10000
const LOOP_RES_MS = 10
const nowMs = () => performance.timeOrigin + performance.now()

export function createLatencyProbe({ log }) {
  const probeClients = new Set()
  let seq = 0
  let loop = null
  let timer = null
  let lastUsbFrameAt = 0
  let touchDownAt = 0

  const hold = new Series()
  const gap = new Series()
  const bytes = new Series()
  const touchToFrame = new Series(200)
  let sendSkips = 0
  const kinds = { idr: 0, p: 0, other: 0 }
  let maxBuffered = 0

  const start = () => {
    if (timer) return
    loop = monitorEventLoopDelay({ resolution: LOOP_RES_MS })
    loop.enable()
    timer = setInterval(report, REPORT_MS)
    timer.unref()
    log('info', 'latency_probe_on')
  }
  const stop = () => {
    if (!timer) return
    report()
    clearInterval(timer); timer = null
    loop.disable(); loop = null
    log('info', 'latency_probe_off')
  }

  function report() {
    // The histogram counts its own sampling interval (LOOP_RES_MS) in every
    // value, so a perfectly idle loop reads ~10 ms. Report only the excess.
    const ms = (ns) => Math.max(0, Math.round((ns / 1e6 - LOOP_RES_MS) * 10) / 10)
    const fields = {
      clients: probeClients.size,
      frames: bytes.length,
      hold_ms: summarize(hold.take()),
      usb_gap_ms: summarize(gap.take()),
      frame_bytes: summarize(bytes.take()),
      touch_to_frame_ms: summarize(touchToFrame.take()),
      send_skips: sendSkips,
      // Adapter frames by type. CarPlay "all keyframes" is assumed by the
      // server's drop-when-backed-up rule; p > 0 says that rule loses pictures.
      slices: { ...kinds },
      max_buffered: maxBuffered,
    }
    if (loop) {
      fields.loop_delay_ms = { p50: ms(loop.percentile(50)), p99: ms(loop.percentile(99)), max: ms(loop.max) }
      loop.reset()
    }
    sendSkips = 0
    maxBuffered = 0
    kinds.idr = 0; kinds.p = 0; kinds.other = 0
    log('info', 'latency_pi', fields)
  }

  return {
    get active() { return probeClients.size > 0 },

    // A /video connection. `req` is the upgrade request.
    attach(ws, req) {
      let on = false
      try { on = new URL(req.url, 'http://x').searchParams.get('probe') === '1' } catch {}
      if (!on) return
      ws.latProbe = true
      probeClients.add(ws)
      start()
      ws.on('close', () => {
        probeClients.delete(ws)
        if (!probeClients.size) stop()
      })
    },

    // One video frame. `tUsb` is when the read that completed it returned
    // (undefined with the stock node-carplay reader: then "now" stands in and
    // hold reads 0). Sends to every client, stamping only probe clients.
    sendVideo(server, data, maxBuffered_) {
      const tNow = nowMs()
      const tUsb = Number.isFinite(this.tUsb) ? this.tUsb : tNow
      if (lastUsbFrameAt) gap.push(tUsb - lastUsbFrameAt)
      lastUsbFrameAt = tUsb
      bytes.push(data.byteLength)
      kinds[sliceKind(data) || 'other']++
      if (touchDownAt) { touchToFrame.push(tUsb - touchDownAt); touchDownAt = 0 }
      const s = seq++
      for (const c of server.clients) {
        if (c.readyState !== 1) continue
        if (c.latProbe) maxBuffered = Math.max(maxBuffered, c.bufferedAmount)
        if (c.bufferedAmount > maxBuffered_) { if (c.latProbe) sendSkips++; continue }
        if (c.latProbe) {
          const tSend = nowMs()
          hold.push(tSend - tUsb)
          c.send(packStamp(s, tUsb, tSend, data), { binary: true, compress: false })
        } else {
          c.send(data, { binary: true, compress: false })
        }
      }
    },

    // The time the USB read that finished the current message returned; set by
    // carplay-reader.js just before it dispatches.
    tUsb: undefined,

    onTouchDown() { if (probeClients.size) touchDownAt = nowMs() },

    // /control messages. Returns true when it handled one.
    onControl(ws, msg) {
      if (msg.type === 'latPing') {
        ws.send(JSON.stringify({ type: 'latPong', c0: msg.c0, s: nowMs() }))
        return true
      }
      if (msg.type === 'latReport') {
        const { type, ...rest } = msg
        log('info', 'latency_page', rest)
        return true
      }
      return false
    },
  }
}
