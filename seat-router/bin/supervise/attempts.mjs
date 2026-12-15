// A seat's attempts, as its supervisor reads them from their folders and endpoints, judges and ends them.
import { join } from 'node:path'
import { now } from '../clock.mjs'
import { KILL_DETAIL } from '../core/lifecycle.mjs'
import { exists, held, lines, readJson, readText } from '../io-node.mjs'
import { reader } from '../liveness.mjs'
import { ADAPTERS } from '../vendors/index.mjs'

// What the kernel reports holding a folder is read at most this often per attempt while it holds one.
export const HOLD_CHECK_MS = 10_000

export const listed = rows => rows.map(row => 'pid ' + row.pid + ' (' + row.command + ')').join(', ')
const runningNote = running => 'These processes were still running when it ended, in its folders or started by its CLI outside its process group, and seat-router does not end them: '
  + listed(running) + '.'
const UNLISTED_NOTE = 'seat-router could not list what its CLI started outside its process group: a command it started may still be running.'
const UNREAD_NOTE = 'seat-router could not read which processes use its folders, so it keeps them as if one did.'

/**
 * The attempts of the seat in `fx.dir`, over `fx`, the supervisor's fenced I/O: `seat`, `runtime` (the folder
 * run-seat.mjs is in), `view` (the attempt view adapters read), `win`, `sleep(ms)`, `claim(path, text)`, `quiet(folder)`,
 * `holders(paths, attempts)`, `outsideOf(folder)`, `run(argv, cwd)`, `writeAtomic`, `updateLive(fields)` and
 * `recordQuota(index, quota?)`. `readings` holds this tick's reading of each running attempt, `launchers` the launchers
 * this supervisor started.
 */
export const attempts = fx => {
  const { dir, seat, view } = fx
  /** @type {Map<number, ReturnType<typeof reader>>} */
  const readers = new Map()
  /** @type {Map<number, { done: boolean }>} */
  const launchers = new Map()
  /** @type {Map<number, { state: string, reply?: any }>} */
  const readings = new Map()
  const heldSince = new Map()

  const attemptDir = n => join(dir, 'attempt-' + n)

  const readerOf = (n, record) => {
    if (!readers.has(n)) readers.set(n, reader(fx.win ? record.pipe : join(attemptDir(n), 'ep')))
    return /** @type {ReturnType<typeof reader>} */ (readers.get(n))
  }

  const startedOf = folder => {
    if (!exists(join(folder, 'started'))) return 'absent'
    return readJson(join(folder, 'started')) ?? 'unparseable'
  }

  const fence = (folder, reason) => fx.claim(join(folder, 'started'), JSON.stringify({ fenced: true, reason }))

  const readAttempt = async (n, folder, record) => {
    let started = startedOf(folder)
    if (started === 'absent') {
      if (launchers.has(n) && !launchers.get(n)?.done) return { state: 'starting' }
      const read = await readerOf(n, record).read()
      if (read.endpoint === 'answered' || read.endpoint === 'silent') return { state: 'starting', ...read }
      if (read.endpoint === 'unknown') return { state: 'unknown' }
      if (fence(folder, 'no launcher held its endpoint')) return { state: 'not-started' }
      started = startedOf(folder)
    }
    if (started === 'unparseable' || started === 'absent') return { state: 'unknown' }
    if (started.fenced) return { state: 'not-started' }
    const read = await readerOf(n, record).read()
    if (read.endpoint === 'answered') return { state: 'answered', reply: read.reply }
    if (read.endpoint === 'silent') return { state: 'silent' }
    if (read.endpoint === 'unknown') return { state: 'unknown' }
    if (!fx.win && read.endpoint === 'missing') return { state: 'unknown' }
    return { state: await fx.quiet(folder) ? 'gone' : 'left' }
  }

  const partialOutput = candidate => {
    const adapter = ADAPTERS[candidate.vendor]
    try {
      return readText(join(dir, 'final.md')).trim() || adapter.lastAction(lines(join(dir, adapter.transcript), 20, true)) || ''
    } catch {
      return ''
    }
  }

  /** The HOME the attempt's spec made for its CLI (an agy seat's), which its release deletes. */
  const homeOf = n => {
    const release = readJson(join(attemptDir(n), 'spec.json'))?.release
    return Array.isArray(release) && release.includes('--home') ? String(release[release.indexOf('--home') + 1]) : undefined
  }

  /** The folders an attempt's CLI ran in that a release deletes: the seat's worktree and the attempt's HOME. */
  const usedBy = n => [...(seat.isolation === 'worktree' ? [join(dir, 'wt')] : []), ...(homeOf(n) === undefined ? [] : [homeOf(n)])]

  /** Deletes what the attempt's spec made for its CLI (an agy seat's HOME), only once no process of its CLI can run and none uses it. */
  const releaseAttempt = async n => {
    if (!await fx.quiet(attemptDir(n))) return false
    if (!Array.isArray(readJson(join(attemptDir(n), 'spec.json'))?.release)) return true
    const home = homeOf(n)
    if (home !== undefined && held(await fx.holders([home], [attemptDir(n)]))) return false
    await fx.run([process.execPath, join(fx.runtime, 'run-seat.mjs'), '--release', join(attemptDir(n), 'spec.json')], dir)
    return true
  }

  /**
   * How an ended attempt marked `left` stands: `running` while a process of its CLI's group may run, which holds the
   * next launch; `held` while a process uses a folder its release deletes (holders), which holds only that release.
   */
  const leftover = async (n, folder) => {
    if (!await fx.quiet(folder)) return 'running'
    if (now() - (heldSince.get(n) ?? -Infinity) < HOLD_CHECK_MS) return 'held'
    if (!held(await fx.holders(usedBy(n), [folder]))) return 'quiet'
    heldSince.set(n, now())
    return 'held'
  }

  const attemptOf = async name => {
    const folder = join(dir, name)
    const n = Number(name.slice(8))
    const record = readJson(join(folder, 'attempt.json'))
    if (!record) {
      // A folder an earlier supervisor made and had not recorded yet: its number stays taken, and nothing in it may start.
      if (!exists(join(folder, 'started'))) fence(folder, 'not recorded')
      return undefined
    }
    const ending = readJson(join(folder, 'ending.json'))
    const owner = readJson(join(folder, 'owner.json'))
    const kill = readJson(join(folder, 'kill'))?.reason
    const base = { ...record, ...(kill ? { kill } : {}),
      ...(owner ? { ownerUnchanged: owner.unchanged } : {}) }
    if (ending) {
      const pending = ending.left && !exists(join(folder, 'released'))
      return { ...base, state: 'ended', ending, ...(pending ? { leftover: await leftover(n, folder) } : {}) }
    }
    if (exists(join(folder, 'exit'))) return { ...base, state: 'exited' }
    const reading = await readAttempt(n, folder, record)
    readings.set(n, reading)
    // The launcher writes exit before it ends its group, so an exit that appears during the reading wins over it.
    const state = reading.state === 'gone' && exists(join(folder, 'exit')) ? 'exited' : reading.state
    return { ...base, state }
  }

  const endAttempt = async (n, ending) => {
    const folder = attemptDir(n)
    const candidate = seat.candidates[readJson(join(folder, 'attempt.json')).index]
    // A launcher still alive ends its CLI on the attempt's kill file, whatever reading made the supervisor end it.
    if (KILL_DETAIL[ending.kind] && !exists(join(folder, 'kill'))) fx.writeAtomic(join(folder, 'kill'), JSON.stringify({ reason: ending.kind, at: now() }))
    // A launcher writes `exit` just before it ends its group, so a group that is still emptying gets a moment.
    let left = false
    for (let waited = 0; !await fx.quiet(folder); waited += 100) {
      if (waited >= 2_000) {
        left = true
        break
      }
      await fx.sleep(100)
    }
    const found = await fx.holders(usedBy(n), [folder])
    await releaseAttempt(n)
    const outside = fx.outsideOf(folder)
    const running = [...new Map([...(found === 'unknown' ? [] : found), ...outside.running].map(row => [row.pid, row])).values()]
    const notes = [ending.observed ?? '', left ? ending.note ?? 'Its CLI may still be running: a process of it was left after it ended.' : '',
      running.length ? runningNote(running) : '', found === 'unknown' ? UNREAD_NOTE : '', outside.unlisted ? UNLISTED_NOTE : ''].filter(Boolean)
    const { left: _left, note: _note, observed: _observed, ...rest } = ending
    fx.writeAtomic(join(folder, 'ending.json'), JSON.stringify({
      ...rest, text: ending.text || (ending.kind === 'not-started' ? '' : partialOutput(candidate)), ...(left || held(found) ? { left: true } : {}),
      ...(notes.length ? { note: notes.join(' ') } : {}),
    }))
    fx.updateLive({ solo: false, stalled: undefined, stalledAt: undefined })
  }

  const judge = async n => {
    const folder = attemptDir(n)
    const attempt = readJson(join(folder, 'attempt.json'))
    const candidate = seat.candidates[attempt.index]
    const adapter = ADAPTERS[candidate.vendor]
    const exit = readJson(join(folder, 'exit'))
    // The kill decides how the attempt ended, never the exit code: claude exits 0 on the SIGINT that ends it.
    const reason = readJson(join(folder, 'kill'))?.reason ?? exit?.killed
    const endedAt = Date.now()
    if (reason) {
      const detail = KILL_DETAIL[reason]
      return endAttempt(n, { kind: reason, detail, text: partialOutput(candidate), endedAt })
    }
    let ending
    try {
      // A CLI that finished after its launcher was killed is judged by what it wrote; only one that left no answer died.
      const checked = await adapter.judge(view, dir, exit ? exit.code ?? 1 : 0)
      const text = checked.text || partialOutput(candidate)
      if (!exit && checked.failed) ending = { kind: 'died', detail: 'ended without an exit code (killed, or the machine restarted)', text }
      else if (!checked.failed) ending = { kind: 'done', detail: '', text: checked.text }
      else if (checked.quota) {
        const until = await fx.recordQuota(attempt.index, { detail: checked.detail })
        ending = { kind: 'quota', detail: checked.detail, text, ...(until === undefined ? {} : { until }) }
      } else if (adapter.resume?.when(checked)) {
        const conversation = await adapter.resume.conversation(view, dir) ?? attempt.resume
        ending = { kind: 'transient', detail: checked.detail, text, ...(conversation ? { resume: conversation } : {}) }
      } else ending = { kind: 'failed', detail: checked.detail, text }
      if (checked.note) ending = { ...ending, observed: checked.note }
    } catch (error) {
      ending = { kind: 'unclassified', detail: 'its output could not be read (' + error.message + ')', text: partialOutput(candidate) }
    }
    if (ending.kind !== 'quota') await fx.recordQuota(attempt.index)
    return endAttempt(n, { ...ending, endedAt })
  }

  return { attemptDir, readings, launchers, readerOf, startedOf, fence, readAttempt, attemptOf, releaseAttempt, endAttempt, judge }
}
