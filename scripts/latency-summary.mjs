#!/usr/bin/env node
// Summarise a latency-probe session from the Pi's journal.
//
//   ssh <pi> 'journalctl -u tesla-pi -o cat --since "-1h"' | node scripts/latency-summary.mjs
//   node scripts/latency-summary.mjs saved-journal.txt
//
// Reads the `latency_pi` and `latency_page` lines (see latency-probe.js and
// static/latency-page.js), and prints the median of each window's p50 / p95
// and the worst max per hop, plus drops and the one-off `first_frame` times.

import fs from 'node:fs'

const src = process.argv[2] ? fs.readFileSync(process.argv[2], 'utf8') : fs.readFileSync(0, 'utf8')
const pi = []
const page = []
const firstFrame = []
for (const raw of src.split('\n')) {
  const i = raw.indexOf('{')
  if (i < 0) continue
  let e
  try { e = JSON.parse(raw.slice(i)) } catch { continue }
  if (e.evt === 'latency_pi') pi.push(e)
  else if (e.evt === 'latency_page') page.push(e)
  else if (e.evt === 'first_frame') firstFrame.push(e.after_connect_ms)
}

const median = (v) => {
  const s = v.filter(Number.isFinite).sort((a, b) => a - b)
  return s.length ? s[Math.floor((s.length - 1) / 2)] : null
}
const row = (name, list) => {
  const ok = list.filter((s) => s && s.n)
  if (!ok.length) return `${name.padEnd(22)}  (no samples)`
  const cell = (x) => (x == null ? '–' : String(x)).padStart(8)
  return `${name.padEnd(22)}${cell(median(ok.map((s) => s.p50)))}${cell(median(ok.map((s) => s.p95)))}${cell(Math.max(...ok.map((s) => s.max)))}${String(ok.reduce((a, s) => a + s.n, 0)).padStart(9)}`
}

console.log(`windows: ${pi.length} from the Pi, ${page.length} from the page\n`)
console.log(`${'hop (ms)'.padEnd(22)}${'p50'.padStart(8)}${'p95'.padStart(8)}${'max'.padStart(8)}${'samples'.padStart(9)}`)
console.log(row('Pi: USB gap', pi.map((e) => e.usb_gap_ms)))
console.log(row('Pi: hold (USB→send)', pi.map((e) => e.hold_ms)))
console.log(row('Pi: event-loop delay', pi.map((e) => e.loop_delay_ms && { n: 1, ...e.loop_delay_ms, p95: e.loop_delay_ms.p99 })))
console.log(row('Pi: touch→next frame', pi.map((e) => e.touch_to_frame_ms)))
for (const k of ['hold', 'net', 'decode', 'paint', 'total']) {
  console.log(row(`page: ${k}`, page.map((e) => e.hops && e.hops[k])))
}
console.log(row('page: touch→sent', page.map((e) => e.touch_commit_ms)))
console.log(row('page: touch event age', page.map((e) => e.touch_event_age_ms)))
console.log(row('Pi: frame bytes', pi.map((e) => e.frame_bytes)))

const sum = (list, k) => list.reduce((a, e) => a + (e[k] || 0), 0)
console.log(`\ndropped: ${sum(page, 'superseded')} at paint, ${sum(page, 'seq_gaps')} between Pi and page, ${sum(pi, 'send_skips')} skipped by the Pi (backed-up socket)`)
const sl = pi.reduce((a, e) => { const k = e.slices || {}; a.idr += k.idr || 0; a.p += k.p || 0; a.other += k.other || 0; return a }, { idr: 0, p: 0, other: 0 })
console.log(`adapter frames: ${sl.idr} keyframes, ${sl.p} P-frames, ${sl.other} other` + (sl.p ? '  ← not all keyframes: a dropped frame smears until the next keyframe' : ''))
const rtts = page.map((e) => e.rtt_ms).filter(Number.isFinite)
if (rtts.length) console.log(`clock uncertainty: ±${(median(rtts) / 2).toFixed(1)} ms (half the best round trip, median over windows)`)
const fps = page.map((e) => e.fps).filter(Number.isFinite)
if (fps.length) console.log(`page fps: median ${median(fps)}`)
if (firstFrame.length) console.log(`first frame after connect (ms): ${firstFrame.join(', ')}`)
