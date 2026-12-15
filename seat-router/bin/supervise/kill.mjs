// How a supervisor ends a running attempt: by the attempt's kill file, then its launcher's endpoint, then signals.
import { join } from 'node:path'
import { now, offset, timeAt } from '../clock.mjs'
import { KILL_DETAIL } from '../core/lifecycle.mjs'
import { exists, readJson } from '../io-node.mjs'
import { LAUNCHER_CHECK_MS, LAUNCHER_GRACE_MS, outsideRecorder } from '../liveness.mjs'

// A supervisor's signal never cuts short the launcher's own polite end of its CLI.
export const KILL_PATIENCE_MS = LAUNCHER_CHECK_MS + LAUNCHER_GRACE_MS + 13_000
export const UNENDED_MS = 5_000

/**
 * The kill of the seat's attempts, over `fx`, the supervisor's fenced I/O (`win`, `sleep(ms)`, `tickMs`, `writeAtomic`,
 * `appendFileSync`, `interrupt(pid)`, `signalGroup(pgid)`, `killWindowsTree(pid)`), and `attempts` (supervise/attempts.mjs).
 *
 * Each call ends a running attempt one tick further: the `kill` file first, which the launcher acts on by itself; then,
 * by this tick's reading, fence an attempt no launcher claimed, ask a launcher that answers, and signal one that did not
 * end in time, only with this tick's proof that the launcher still holds the endpoint.
 */
export const killer = (fx, attempts) => {
  /** @type {Map<number, number>} */
  const signalledAt = new Map()
  /** @type {Map<number, number>} */
  const interrupted = new Map()
  /** @type {Map<number, ReturnType<typeof outsideRecorder>>} */
  const recorders = new Map()
  const recordOutside = (n, cli, pgid) => {
    const record = recorders.get(n) ?? outsideRecorder(attempts.attemptDir(n), fx.appendFileSync)
    recorders.set(n, record)
    return record(cli, pgid, true)
  }
  const tick = () => fx.sleep(fx.tickMs)

  return async ({ n, why }) => {
    const folder = attempts.attemptDir(n)
    const path = join(folder, 'kill')
    if (!exists(path)) fx.writeAtomic(path, JSON.stringify({ reason: why, at: now() }))
    const since = readJson(path)?.at ?? now()
    const reading = attempts.readings.get(n)
    const record = readJson(join(folder, 'attempt.json'))
    if (reading?.state === 'starting' && attempts.startedOf(folder) === 'absent') {
      attempts.fence(folder, why)
      return tick()
    }
    if (reading?.state === 'answered' && reading.reply?.state !== 'ending') {
      await attempts.readerOf(n, record).read({ kill: true })
      return tick()
    }
    if (now() - since < KILL_PATIENCE_MS) return tick()
    const at = signalledAt.get(n)
    if (at !== undefined) {
      if (now() - at < UNENDED_MS) return tick()
      return attempts.endAttempt(n, { kind: why, detail: KILL_DETAIL[why], text: '', endedAt: Date.now(), left: true,
        note: 'Its CLI may still be running: its launcher did not answer and could not be ended.' })
    }
    const pid = attempts.startedOf(folder)?.pid
    if (typeof pid !== 'number' || (reading?.state !== 'silent' && reading?.state !== 'answered')) return tick()
    // Only the launcher holds the endpoint, so the connection this tick's reading held, still open, proves that pid L is
    // the attempt's own launcher, its group the attempt's, and the CLI it recorded its unreaped child.
    const proof = attempts.readerOf(n, record)
    if (!fx.win) {
      const cli = readJson(join(folder, 'cli.json'))?.pid
      // What the CLI runs outside the group survives the group kill, also a command it starts on the SIGINT, so it is
      // recorded on every tick through the kill, each time before the signal.
      if (typeof cli === 'number') await recordOutside(n, cli, pid)
      const asked = interrupted.get(n)
      if (typeof cli === 'number' && asked === undefined) {
        // The grace starts once the SIGINT is sent; a test clock moved since just before the send is not counted in it.
        const moves = offset()
        if (await proof.signal(() => { try { fx.interrupt(cli) } catch {} })) interrupted.set(n, timeAt(moves))
        return tick()
      }
      if (asked !== undefined && now() - asked < LAUNCHER_GRACE_MS) return tick()
    }
    const sent = await proof.signal(async () => {
      if (fx.win) await fx.killWindowsTree(pid)
      else try { fx.signalGroup(pid) } catch {}
    })
    if (sent) signalledAt.set(n, now())
    return tick()
  }
}
