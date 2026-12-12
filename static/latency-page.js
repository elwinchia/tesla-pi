// Latency probe: the page's half. Loaded only when the page was opened with
// ?probe=1 (index.html imports it). It
//
//   * keeps a Pi↔car clock offset from latPing/latPong over /control,
//   * turns the worker's per-frame times into hops (latency-core.js frameHops),
//   * times touches: finger down → the touch message leaving the page,
//   * shows a small readout in the corner and sends a latReport to the Pi
//     every 10 s, which the Pi writes to its journal as `latency_page`.

import { ClockOffset, Series, summarize, frameHops } from './latency-core.js'

const REPORT_MS = 10000
const now = () => performance.timeOrigin + performance.now()

export function startLatencyProbe({ send, worker }) {
  const clock = new ClockOffset()
  const hops = { hold: new Series(), net: new Series(), decode: new Series(), paint: new Series(), total: new Series() }
  const touchCommit = new Series(200)
  const eventAge = new Series(200)
  let frames = 0
  let superseded = 0
  let seqGaps = 0
  let touchStartAt = 0
  let windowStart = now()

  // Clock pings: quick at first so the readout fills in, then every 5 s.
  let pings = 0
  const ping = () => {
    try { send(JSON.stringify({ type: 'latPing', c0: now() })) } catch {}
    pings++
    setTimeout(ping, pings < 10 ? 500 : 5000)
  }
  ping()

  worker.addEventListener('message', (ev) => {
    const m = ev.data
    if (!m || m.kind !== 'latFrames') return
    superseded += m.superseded || 0
    seqGaps += m.gaps || 0
    if (!clock.ready) return
    for (const f of m.frames) {
      frames++
      const h = frameHops(f, clock)
      for (const k in hops) hops[k].push(h[k])
    }
  })

  // Finger down on the CarPlay picture. Capture phase so nothing upstream can
  // swallow it; the event's own timeStamp says how late the browser delivered
  // it (Tesla's touch stack -> JS).
  document.addEventListener('touchstart', (ev) => {
    const t = now()
    if (!touchStartAt) touchStartAt = t
    const age = performance.now() - ev.timeStamp
    if (age >= 0 && age < 1000) eventAge.push(age)
  }, { capture: true, passive: true })
  document.addEventListener('touchend', (ev) => {
    if (!ev.touches || !ev.touches.length) touchStartAt = 0
  }, { capture: true, passive: true })

  // HUD
  const hud = document.createElement('pre')
  hud.style.cssText = 'position:fixed;left:6px;top:6px;z-index:99999;margin:0;padding:6px 8px;'
    + 'font:12px/1.35 ui-monospace,monospace;color:#0f0;background:rgba(0,0,0,.72);'
    + 'border-radius:6px;pointer-events:none;white-space:pre'
  hud.textContent = 'latency probe: waiting for clock + frames…'
  document.body.appendChild(hud)

  const fmt = (s) => s.n ? `${String(s.p50).padStart(6)} ${String(s.p95).padStart(6)} ${String(s.max).padStart(6)}` : '     –      –      –'

  function report() {
    const t = now()
    const windowS = Math.round((t - windowStart) / 100) / 10
    windowStart = t
    const best = clock.best()
    const out = {
      window_s: windowS,
      frames,
      fps: windowS ? Math.round(frames / windowS * 10) / 10 : 0,
      superseded,
      seq_gaps: seqGaps,
      rtt_ms: best ? Math.round(best.rtt * 10) / 10 : null,
      hops: {},
      touch_commit_ms: summarize(touchCommit.take()),
      touch_event_age_ms: summarize(eventAge.take()),
    }
    for (const k in hops) out.hops[k] = summarize(hops[k].take())
    try { send(JSON.stringify({ type: 'latReport', ...out })) } catch {}

    const h = out.hops
    hud.textContent = [
      `latency probe  ${out.fps} fps  clock ±${best ? (best.rtt / 2).toFixed(1) : '?'} ms`,
      `ms            p50    p95    max`,
      `pi hold   ${fmt(h.hold)}`,
      `network   ${fmt(h.net)}`,
      `decode    ${fmt(h.decode)}`,
      `to paint  ${fmt(h.paint)}`,
      `USB→paint ${fmt(h.total)}`,
      `touch→send ${fmt(out.touch_commit_ms)}`,
      `dropped: ${superseded} at paint, ${seqGaps} before page`,
    ].join('\n')
    frames = 0
    superseded = 0
    seqGaps = 0
  }
  setInterval(report, REPORT_MS)

  return {
    onPong(msg) { clock.add(msg.c0, msg.s, now()) },
    // Called by index.html as a touch message leaves for the Pi.
    touchSent() {
      if (touchStartAt) { touchCommit.push(now() - touchStartAt); touchStartAt = -1 }
    },
  }
}
