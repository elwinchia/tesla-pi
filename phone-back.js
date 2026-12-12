// phone-back.js — "did the iPhone come back after a restart?"
//
// A restart that dropped a live phone (a ratio, hand or fps change, a failure)
// gets the adapter back in 6-9 s, and the iPhone normally rejoins it ~6 s
// later. In 5 of 37 restarts over 2026-11-26 → 12-09 it never did: the adapter
// sat there, the wifiConnect poke went out every 15 s, and nothing escalated
// until someone re-plugged the adapter ~17-23 min later (aspect_change on 12-04
// and 12-07). carplay_handshake_timeout did not catch it because it needs the
// phone to appear over Bluetooth first, and here it never did.
//
// The ladder:
//   step 0  the phone was there before the restart; wait `backMs` after the
//           adapter is up.
//   step 1  still missing: re-plug the adapter (cut its USB power for 3 s, via
//           the root helper), restart, wait `afterCycleMs`.
//   step 2  still missing: stop and tell the page. The re-plug only
//           "sometimes" works (operator, 2026-12-10); the rest is on the phone.
// At most one power cut per `cycleGapMs`, so this cannot loop.
//
// Everything it touches comes in through `deps`, so test/phone-back.test.mjs
// can drive it with fake timers.

export function createPhoneBackWatch(deps, opts = {}) {
  const {
    log, announce, restart, callHelper, helperPresent, donglePresent,
    isPlugged, demandOk, isStarted, isRestarting,
    sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
    now = () => Date.now(),
    mono = () => performance.now(),
    timers = { setTimeout, clearTimeout },
  } = deps
  const {
    enabled = true,
    backMs = 30000,
    afterCycleMs = 45000,
    cycleGapMs = 600000,
    bootWaitMs = 25000,
    recheckMs = 5000,
    askRecheckMs = 30000,
  } = opts

  let watch = null                 // { since, reason, step, timer }
  let lastCycleAt = -Infinity      // mono(): clock_set jumps must not matter
  let cycling = false

  const state = () => !watch ? null : watch.step === 2 ? 'ask' : cycling ? 'cycling' : null
  const arm = (ms) => { timers.clearTimeout(watch.timer); watch.timer = timers.setTimeout(check, ms) }

  function clear(why) {
    if (!watch) return
    timers.clearTimeout(watch.timer)
    const wasShown = state() != null
    watch = null
    if (why) log('info', 'phone_back_watch_end', { why })
    if (wasShown) announce(null)
  }

  function check() {
    if (!watch) return
    if (isPlugged()) { clear('plugged'); return }
    if (!demandOk()) { clear('no_demand'); return }
    // Gave up and told the page: keep looking quietly so the message clears
    // when the phone returns or nobody is looking any more.
    if (watch.step === 2) { arm(askRecheckMs); return }
    // A restart is running (or failed): look again shortly. A successful one
    // calls expect(), which re-arms with the right delay anyway.
    if (!isStarted() || isRestarting()) { arm(recheckMs); return }

    const afterMs = now() - watch.since
    const canCycle = helperPresent() && mono() - lastCycleAt >= cycleGapMs
    if (watch.step === 0 && canCycle) {
      watch.step = 1
      log('warn', 'phone_not_back', { after_ms: afterMs, reason: watch.reason, action: 'power_cycle' })
      restart('power_cycle')
      // Backstop in case that restart never reaches expect().
      arm(bootWaitMs + afterCycleMs + 30000)
      return
    }
    const why = watch.step === 1 ? 'still_missing_after_power_cycle'
      : !helperPresent() ? 'no_helper' : 'power_cycled_recently'
    watch.step = 2
    log('warn', 'phone_not_back', { after_ms: afterMs, reason: watch.reason, action: 'ask_user', why })
    announce('ask')
    arm(askRecheckMs)
  }

  return {
    state,
    get cycling() { return cycling },

    // The adapter is up again after a restart. `hadPhone`: a phone was
    // connected when that restart began.
    expect(reason, hadPhone) {
      if (!enabled) return
      if (!hadPhone && !watch) return
      if (!watch) watch = { since: now(), reason, step: 0, timer: null }
      if (watch.step === 2) return
      arm(watch.step ? afterCycleMs : backMs)
    },

    // The phone connected.
    plugged() {
      if (!watch) return
      log('info', 'phone_back', { after_ms: now() - watch.since, reason: watch.reason, step: watch.step })
      clear()
    },

    // The re-plug itself, called by the restart once our USB session is
    // closed (so the reader cannot read the power cut as a failure). While it
    // runs, `cycling` is true and the attach/detach handlers must stand down.
    async powerCycle() {
      lastCycleAt = mono()
      cycling = true
      announce('cycling')
      const t0 = now()
      try {
        const r = await callHelper()
        if (!r || !r.ok) { log('error', 'power_cycle_failed', { error: r && r.error }); return false }
        const until = now() + bootWaitMs
        while (now() < until && !donglePresent()) await sleep(250)
        log('info', 'power_cycle_done', { mode: r.mode, back: donglePresent(), ms: now() - t0 })
        return true
      } catch (err) {
        log('error', 'power_cycle_failed', { error: err.message })
        return false
      } finally {
        cycling = false
        announce(state())
      }
    },
  }
}
