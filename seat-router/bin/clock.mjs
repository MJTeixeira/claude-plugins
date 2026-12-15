// The clock a supervisor's kill and release and a launcher's end read and wait on. It is the real clock unless
// SEAT_ROUTER_TEST_CLOCK names a file: then it is the real clock plus the milliseconds that file holds, which only a
// test writes, to move every seat process's clock forward at once and see a grace pass without waiting it out. With
// SEAT_ROUTER_TEST_CLOCK_AT also set, the test clock stands still at that epoch time plus the file's milliseconds, so
// only the test's moves pass time on it, and a pause of a process moves no deadline.
// On the test clock a process that waits writes <file>.<pid> after each look: the milliseconds it looked at, once
// every wait due by then has run and the promise each returned has settled. Work a wait starts and does not return is
// not waited for, and a returned promise that never settles holds back every later acknowledgement. A test reads the
// file to know a move was seen. A process removes its pid's file when it loads this module, so a file left by an
// earlier process with the same pid is never read as its own.
import { readFileSync, renameSync, rmSync, watch, writeFileSync } from 'node:fs'
import { basename, dirname } from 'node:path'

const file = process.env.SEAT_ROUTER_TEST_CLOCK
// A wait on the test clock looks again when the file changes, and at least this often in case a change is missed.
const LOOK_MS = 1_000
const own = file + '.' + process.pid

if (file) rmSync(own, { force: true })

const moved = () => {
  try { return Number(readFileSync(/** @type {string} */ (file), 'utf8')) || 0 } catch { return 0 }
}

const standing = file && process.env.SEAT_ROUTER_TEST_CLOCK_AT ? Number(process.env.SEAT_ROUTER_TEST_CLOCK_AT) : undefined

/** The milliseconds the test clock is moved forward by: 0 on the real clock. */
export const offset = file ? moved : () => 0

/** The time on this clock when it was moved by `moves`: the real time (or the standing one) plus those moves. */
export const timeAt = standing === undefined ? (/** @type {number} */ moves) => Date.now() + moves : (/** @type {number} */ moves) => standing + moves

/** The time now, in epoch milliseconds. */
export const now = file ? () => timeAt(moved()) : () => Date.now()

/** @type {Set<{ due: number, fn: () => unknown }>} */
const waits = new Set()
/** @type {import('node:fs').FSWatcher | undefined} */
let watcher
/** @type {NodeJS.Timeout | undefined} */
let timer
/** @type {number | undefined} */
let acked
/** @type {Promise<unknown>} */
let settling = Promise.resolve()

const acknowledge = seen => {
  if (seen === acked) return
  try {
    writeFileSync(own + '.tmp', String(seen))
    renameSync(own + '.tmp', own)
    acked = seen
  } catch {
    // A test that finds no acknowledgement fails on its own limit; the waits here do not depend on it.
  }
}

const look = () => {
  const seen = moved()
  const due = [...waits].filter(wait => wait.due <= timeAt(seen))
  for (const wait of due) waits.delete(wait)
  settling = Promise.allSettled([settling, ...due.map(wait => wait.fn())])
  settling.then(() => acknowledge(seen))
  schedule()
}

const watchClock = () => {
  if (watcher) return
  try {
    const name = basename(/** @type {string} */ (file))
    const made = watch(dirname(/** @type {string} */ (file)), (_, changed) => { if (changed === null || changed === name) look() })
    // A watcher that fails leaves the waits to their periodic look.
    made.on('error', () => {
      made.close()
      if (watcher === made) watcher = undefined
    })
    made.unref()
    watcher = made
  } catch {}
}

const schedule = () => {
  clearTimeout(timer)
  if (!waits.size) {
    watcher?.close()
    watcher = undefined
    return
  }
  watchClock()
  const left = Math.min(...[...waits].map(wait => wait.due)) - now()
  // A standing clock reaches no due time by waiting, so a wait not yet due is looked at again only at the fallback.
  timer = setTimeout(look, left <= 0 ? 0 : standing === undefined ? Math.min(left, LOOK_MS) : LOOK_MS)
}

/**
 * Calls `fn` once `ms` have passed on this clock. On the test clock `moves`, what `offset()` read before an event the
 * wait follows, starts the wait from `timeAt(moves)`, so a move made after that read is not counted.
 */
export const after = (ms, fn, moves = offset()) => {
  if (!file) return void setTimeout(fn, ms)
  waits.add({ due: timeAt(moves) + ms, fn })
  schedule()
}

/**
 * Calls `fn` once `ms` have passed on this clock, and again `ms` after each call. On the test clock a move past several
 * calls' due times calls it once, at the look that sees the move.
 */
export const every = (ms, fn) => {
  if (!file) return void setInterval(fn, ms)
  const next = () => after(ms, () => {
    next()
    return fn()
  })
  next()
}
