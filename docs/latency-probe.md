# Latency probe — where a CarPlay frame spends its time

Before anything in the CarPlay path is rebuilt for speed, this measures it. The
Pi does not decode or encode video: it forwards the adapter's H.264 to the
browser (under 1 % CPU, `docs/phase1-notes.md`). So "rewrite it in a faster
language" only pays if the numbers below show this process in the way.

```
iPhone ─Wi-Fi─► adapter ─USB─► Pi read ─hold─► ws.send ─net─► page ─► decoded ─► painted
                               tUsb             tSend          rx      dec         paint
```

| Hop | Measured by | Clock |
|---|---|---|
| USB gap — time between frames as the adapter delivers them | Pi | Pi, exact |
| hold — USB read returned → handed to the socket | Pi | Pi, exact |
| event-loop delay — how late Node runs anything | Pi | Pi, exact |
| touch → next frame — touch arrives → next adapter frame (rough: that frame may not show the touch yet) | Pi | Pi, exact |
| net — Pi send → page message event (Wi-Fi + TCP + the page's main thread) | page | ± half the clock round trip |
| decode — page receives → decoder returns the frame | page | page, exact |
| to paint — decoded → drawn in the next animation frame (up to one refresh, 16.7 ms, is inherent) | page | page, exact |
| USB→paint — the whole Pi + car part | page | ± half the clock round trip |
| touch → sent — finger down → touch message leaves the page | page | page, exact |

Also counted: frames replaced before they were drawn ("at paint"), frames that
never reached the page, frames the Pi skipped for a backed-up socket, and how
many adapter frames were keyframes vs P-frames.

Not measured by the probe: the phone and the adapter themselves (render →
encode → Wi-Fi → adapter). The slow-motion camera test below covers the whole
chain, glass to glass, and checks the probe's own numbers.

## How it works

- Off unless the page is opened with **`?probe=1`**. Only that page's `/video`
  socket gets a 24-byte stamp (`LATP`, sequence, tUsb, tSend) in front of each
  frame; every other page and the stream itself are unchanged.
- The page estimates the Pi↔car clock offset over `/control` (`latPing` /
  `latPong`, keeps the shortest round trip) and shows a readout in the top-left
  corner, refreshed every 10 s.
- Every 10 s the page sends its numbers to the Pi, and the Pi logs both halves
  to the journal as `latency_page` and `latency_pi`.
- Files: `latency-probe.js` (Pi), `static/latency-core.js` (shared, tested in
  `test/latency-core.test.mjs`), `static/latency-page.js` (page),
  `static/worker.js` (decode/paint times), `scripts/latency-summary.mjs`.

## Running it in the car

1. **Deploy** (server change, needs a restart — do it while CarPlay is idle):
   `PI=<pi-address> PI_USER=<user> ./scripts/deploy-to-pi.sh`
2. **Open** the CarPlay page in the Tesla browser with `?probe=1`, e.g.
   `https://<your-domain>/?probe=1`. The readout appears top-left once the
   clock and frames arrive (a few seconds).
3. **Runs**, parked unless stated (each about 2 minutes; the readout updates
   every 10 s, so there's nothing to write down):
   - **A. Idle:** CarPlay home screen, hands off.
   - **B. Busy:** scroll a long list in Music, pan and pinch in Maps.
   - **C. Driving:** Maps navigation on, 10+ minutes, no touching. Passive only.
   - **D. Cold start:** leave the page for longer than the idle stop (default
     5 min), come back. The Pi logs `first_frame after_connect_ms`.
4. **Glass to glass** (parked): film the screen with a second phone in
   slow motion (240 fps). Tap a CarPlay button that changes the screen at once
   (e.g. a Music tab) ten times. For each tap count the frames from finger
   contact to the first change; × 4.17 ms = touch-to-glass. Note the median.
5. **At home**, with the Pi back on the LAN:
   `ssh <user>@<pi-address> 'journalctl -u tesla-pi -o cat --since today' | node scripts/latency-summary.mjs`

## Reading the result

| If… | It means | Next step |
|---|---|---|
| hold p95 > 2 ms or event-loop delay p99 > 10 ms | Node is in the way | Move the USB → socket relay into native code (the one case where a rewrite pays) |
| net p95 > 20 ms or frames lost before the page | Wi-Fi / TCP / the page's main thread | AP channel and power, send buffering, move the socket into the worker |
| decode p95 > 10 ms | slow or software decoder in the car | decoder config, frame size (`docs/resolution-tuning.md`) |
| many frames dropped at paint | frames arrive in bursts | smooth delivery, or accept: only the newest frame matters |
| touch → sent ≈ 75 ms | the page holds new touches 75 ms so a 3-finger gesture isn't sent as taps | send single-finger taps at once and hold only when a 2nd finger lands |
| P-frames > 0 | the adapter is **not** sending all keyframes | the Pi's drop-when-backed-up rule and the worker's "key" label lose pictures until the next keyframe: drop only before a keyframe, ask for one after a drop |
| USB gap jittery but hold/net flat | the phone/adapter set the pace | nothing on the Pi to fix |
| glass-to-glass − (USB→paint + touch→sent) | the phone + adapter share | context: the AirPlay session asks for 75 ms |

## iOS 26 / 27 check (parked, same visit)

Most new CarPlay features are drawn on the iPhone and arrive in the video
stream, so they should just work. Check, yes/no:

- [ ] Liquid Glass look, rounded corners not clipped by the page's squircle mask
- [ ] Widgets screen (swipe from Dashboard), tapping a widget works
- [ ] A Live Activity (e.g. a timer) shows on Dashboard / as a banner
- [ ] Compact incoming-call banner
- [ ] iPhone Settings → General → CarPlay → this car: is **Display Zoom** offered? Which size looks right?
- [ ] Maps: pinch, double-tap zoom, two-finger rotate/pitch (multi-touch, msg 0x17)
- [ ] Status bar on the driver's side (`hand` setting)
- [ ] iOS 27: MiniPlayer, scrubbing in Now Playing
