// node --test test/*.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createPhoneBackWatch } from '../phone-back.js'

// A virtual clock: timers fire only when the test advances time.
function clock() {
  let t = 0
  let id = 0
  const q = new Map()
  return {
    now: () => t,
    timers: {
      setTimeout: (fn, ms) => { q.set(++id, { at: t + ms, fn }); return id },
      clearTimeout: (h) => { q.delete(h) },
    },
    async advance(ms) {
      const end = t + ms
      for (;;) {
        let next = null
        for (const [k, v] of q) if (v.at <= end && (!next || v.at < next[1].at)) next = [k, v]
        if (!next) break
        q.delete(next[0])
        t = next[1].at
        next[1].fn()
        await Promise.resolve()
      }
      t = end
    },
  }
}

function setup(over = {}) {
  const c = clock()
  const s = {
    plugged: false, demand: true, started: true, restarting: false, helper: true, present: true,
    logs: [], announced: [], restarts: [], helperCalls: 0,
  }
  const w = createPhoneBackWatch({
    log: (level, evt, f) => s.logs.push({ evt, ...f }),
    announce: (st) => s.announced.push(st),
    restart: (r) => s.restarts.push(r),
    callHelper: async () => { s.helperCalls++; return { ok: true, mode: 'ganged' } },
    helperPresent: () => s.helper,
    donglePresent: () => s.present,
    isPlugged: () => s.plugged,
    demandOk: () => s.demand,
    isStarted: () => s.started,
    isRestarting: () => s.restarting,
    sleep: async () => {},
    now: c.now,
    mono: c.now,
    timers: c.timers,
    ...over,
  }, { backMs: 30000, afterCycleMs: 45000, cycleGapMs: 600000 })
  return { c, s, w }
}
const evts = (s, name) => s.logs.filter((l) => l.evt === name)

test('a restart with no phone before it is not watched', async () => {
  const { c, s, w } = setup()
  w.expect('demand', false)
  await c.advance(120000)
  assert.equal(s.restarts.length, 0)
  assert.equal(w.state(), null)
})

test('a phone that comes back in time ends the watch quietly', async () => {
  const { c, s, w } = setup()
  w.expect('aspect_change', true)
  await c.advance(15000)
  s.plugged = true
  w.plugged()
  await c.advance(120000)
  assert.equal(s.restarts.length, 0)
  assert.equal(evts(s, 'phone_back')[0].step, 0)
  assert.deepEqual(s.announced, [])
})

test('the 12-04 case: phone missing → re-plug → back', async () => {
  const { c, s, w } = setup()
  w.expect('aspect_change', true)
  await c.advance(29999)
  assert.equal(s.restarts.length, 0, 'not before 30 s')
  await c.advance(1)
  assert.deepEqual(s.restarts, ['power_cycle'])
  assert.equal(evts(s, 'phone_not_back')[0].action, 'power_cycle')

  // runRestart('power_cycle') calls powerCycle(), then the adapter starts.
  const p = w.powerCycle()
  assert.equal(w.cycling, true)
  assert.equal(w.state(), 'cycling')
  await p
  assert.equal(w.cycling, false)
  assert.equal(s.helperCalls, 1)
  w.expect('power_cycle', false)

  await c.advance(20000)
  s.plugged = true
  w.plugged()
  assert.equal(evts(s, 'phone_back')[0].step, 1)
  assert.equal(w.state(), null)
  assert.deepEqual(s.announced, ['cycling', null])
})

test('still missing after the re-plug → ask the driver, and clear when the phone returns', async () => {
  const { c, s, w } = setup()
  w.expect('aspect_change', true)
  await c.advance(30000)
  await w.powerCycle()
  w.expect('power_cycle', false)
  await c.advance(45000)
  assert.equal(w.state(), 'ask')
  const ask = evts(s, 'phone_not_back')[1]
  assert.equal(ask.action, 'ask_user')
  assert.equal(ask.why, 'still_missing_after_power_cycle')
  assert.equal(s.restarts.length, 1, 'only one power cut')

  // Further restarts do not restart the ladder while the driver is being asked.
  w.expect('usb_attach', false)
  await c.advance(300000)
  assert.equal(s.restarts.length, 1)

  s.plugged = true
  await c.advance(30000)
  assert.equal(w.state(), null)
  assert.equal(s.announced.at(-1), null)
})

test('never more than one power cut per 10 minutes', async () => {
  const { c, s, w } = setup()
  w.expect('aspect_change', true)
  await c.advance(30000)
  await w.powerCycle()
  w.expect('power_cycle', false)
  await c.advance(5000)
  s.plugged = true; w.plugged(); s.plugged = false

  // A second ratio change 2 minutes later, phone missing again.
  await c.advance(120000)
  w.expect('aspect_change', true)
  await c.advance(30000)
  assert.equal(s.restarts.length, 1, 'no second power cut inside the gap')
  assert.equal(w.state(), 'ask')
  assert.equal(evts(s, 'phone_not_back').at(-1).why, 'power_cycled_recently')
})

test('nobody looking any more ends the watch', async () => {
  const { c, s, w } = setup()
  w.expect('aspect_change', true)
  s.demand = false
  await c.advance(30000)
  assert.equal(s.restarts.length, 0)
  assert.equal(evts(s, 'phone_back_watch_end')[0].why, 'no_demand')
})

test('no helper installed → straight to asking', async () => {
  const { c, s, w } = setup()
  s.helper = false
  w.expect('aspect_change', true)
  await c.advance(30000)
  assert.equal(s.restarts.length, 0)
  assert.equal(w.state(), 'ask')
  assert.equal(evts(s, 'phone_not_back')[0].why, 'no_helper')
})

test('a restart still running postpones the decision', async () => {
  const { c, s, w } = setup()
  w.expect('aspect_change', true)
  s.restarting = true
  await c.advance(30000)
  assert.equal(s.restarts.length, 0)
  s.restarting = false
  await c.advance(5000)
  assert.deepEqual(s.restarts, ['power_cycle'])
})

test('a failed helper call is logged and does not leave it "cycling"', async () => {
  const { c, s, w } = setup({ callHelper: async () => ({ ok: false, error: 'uhubctl_missing' }) })
  w.expect('aspect_change', true)
  await c.advance(30000)
  assert.equal(await w.powerCycle(), false)
  assert.equal(w.cycling, false)
  assert.equal(evts(s, 'power_cycle_failed')[0].error, 'uhubctl_missing')
})

test('switched off: does nothing', async () => {
  const c = clock()
  const restarts = []
  const w = createPhoneBackWatch({
    log: () => {}, announce: () => {}, restart: (r) => restarts.push(r), callHelper: async () => ({ ok: true }),
    helperPresent: () => true, donglePresent: () => true, isPlugged: () => false, demandOk: () => true,
    isStarted: () => true, isRestarting: () => false, now: c.now, mono: c.now, timers: c.timers,
  }, { enabled: false })
  w.expect('aspect_change', true)
  await c.advance(600000)
  assert.equal(restarts.length, 0)
})
