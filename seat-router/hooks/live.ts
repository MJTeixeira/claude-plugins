import { atom, read, update } from 'claude-code'
import type { EngineInterface, ToolCallInput } from 'claude-code'
import type { SeatDisplay, SeatStatus, SeatTier, SeatVendor } from '../types/index'
import { ADAPTERS } from '../bin/vendors/index.mjs'
import { floorCandidate, formatCandidate, sizeOf } from './chain'
import type { Size } from './chain'
import { join, seatHome } from './layout'
import { seatDir as seatDirOf } from '../bin/core/layout.mjs'
import { HUNG_PREFIX } from '../bin/core/lifecycle.mjs'
import { acceptRefused, boundSeats, deliverMail, lineage, pickSeat } from './delivery'
import type { Initial } from './candidates'
import { accountDirs, currentSeatConfig } from './seat-config'
import type { Marker } from './seat-line'
import { asObject, io, readJson, readText } from './seat-io'

const seatsState = atom({ plugin: 'seat-router', key: 'seats' } as const, [], {
  shape: 'seat-display-3',
})
type AgentInput = Extract<ToolCallInput, { tool: 'Agent' }>

/** A seat as the pane and the band show it. */
type Shown = {
  id: string
  dir: string
  description: string
  vendor: SeatVendor
  model: string
  effort: string
  account?: string
  tier: SeatTier
  status: SeatStatus
  startedAt: number
  endedAt?: number
  // Why the supervisor reads the seat as not making progress, and when that state began.
  stalled?: string
  stalledAt?: number
}

type Activity = { steps: number, lastAction?: string }

const sizeOfMarker = (marker: Marker): Size => 'vendor' in marker ? sizeOf(marker.effort) : marker.size

async function matches($: EngineInterface, pattern: string, paths: string[]): Promise<boolean> {
  try { return (await io($, ['grep', '-Eiq', pattern, ...paths])).exitCode === 0 } catch { return false }
}

async function tail($: EngineInterface, path: string, lines = 1): Promise<string> {
  try {
    const result = await io($, ['tail', '-n', String(lines), path])
    return result.exitCode === 0 ? result.stdout : ''
  } catch { return '' }
}

async function grepLines($: EngineInterface, pattern: string, path: string): Promise<string> {
  try {
    const result = await io($, ['grep', '-E', pattern, path])
    return result.exitCode === 0 ? result.stdout : ''
  } catch { return '' }
}

async function head($: EngineInterface, path: string): Promise<string> {
  try {
    const result = await io($, ['head', '-n', '1', path])
    return result.exitCode === 0 ? result.stdout : ''
  } catch { return '' }
}

async function grepParts($: EngineInterface, pattern: string, path: string): Promise<string> {
  try {
    const result = await io($, ['grep', '-oE', pattern, path])
    return result.exitCode === 0 ? result.stdout : ''
  } catch { return '' }
}

async function findFile($: EngineInterface, dir: string, glob: string): Promise<string | undefined> {
  try {
    const found = await io($, ['find', dir, '-name', glob])
    return found.exitCode === 0 && found.stdout.trim() ? found.stdout.trim().split('\n')[0] : undefined
  } catch { return undefined }
}

function attemptView($: EngineInterface) {
  return {
    read: (path: string) => readText($, path),
    head: (path: string) => head($, path),
    tail: (path: string, lines: number) => tail($, path, lines),
    grep: (pattern: string, path: string) => grepLines($, pattern, path),
    grepParts: (pattern: string, path: string) => grepParts($, pattern, path),
    has: (pattern: string, path: string) => matches($, pattern, [path]),
    find: (dir: string, glob: string) => findFile($, dir, glob),
  }
}

async function readActivity($: EngineInterface, seat: Shown): Promise<Activity | undefined> {
  return seat.status === 'running' ? activityIn($, seat.vendor, seat.dir) : undefined
}

async function activityIn($: EngineInterface, vendor: SeatVendor, dir: string): Promise<Activity> {
  const adapter = ADAPTERS[vendor]
  const transcript = join(dir, adapter.transcript)
  let steps = 0
  // A transcript not written yet, or a grep that fails, leaves the seat at 0 steps until the next poll.
  try {
    steps = Number.parseInt((await io($, ['grep', '-cE', adapter.stepPattern, transcript])).stdout, 10) || 0
  } catch {}
  const action = adapter.lastAction(await tail($, transcript, 20))
  return { steps, ...(action === undefined ? {} : { lastAction: action }) }
}

function display(seat: Shown, liveTokens: number | undefined, activity: Activity): SeatDisplay {
  return {
    id: seat.id, description: seat.description, vendor: seat.vendor, model: seat.model, effort: seat.effort,
    ...(seat.account === undefined ? {} : { account: seat.account }), tier: seat.tier, status: seat.status, steps: activity.steps,
    startedAt: seat.startedAt, ...(seat.endedAt === undefined ? {} : { endedAt: seat.endedAt }),
    ...(liveTokens === undefined ? {} : { liveTokens }),
    ...(activity.lastAction === undefined ? {} : { lastAction: activity.lastAction }),
    ...(seat.stalled === undefined ? {} : { stalled: seat.stalled }),
  }
}

// Tokens and activity are read only while a seat runs; afterwards it keeps the last ones seen on the same vendor.
export function seatValue(seat: Shown, prior: SeatDisplay | undefined, liveTokens?: number, activity?: Activity): SeatDisplay {
  const same = prior?.vendor === seat.vendor ? prior : undefined
  const lastTokens = liveTokens ?? same?.lastTokens ?? same?.liveTokens
  const kept = activity ?? { steps: same?.steps ?? 0, ...(same?.lastAction === undefined ? {} : { lastAction: same.lastAction }) }
  return { ...display(seat, liveTokens, kept), ...(lastTokens === undefined ? {} : { lastTokens }) }
}

// The poll runs every 5 s; writing an unchanged seat would redraw every reader.
async function putSeat($: EngineInterface, seat: Shown, liveTokens?: number, activity?: Activity): Promise<void> {
  const prior = (await read($, seatsState)).find(value => value.id === seat.id)
  if (prior && JSON.stringify(prior) === JSON.stringify(seatValue(seat, prior, liveTokens, activity))) return
  await update($, seatsState, seats => {
    const current = seats.find(value => value.id === seat.id)
    return boundSeats([...seats.filter(value => value.id !== seat.id), seatValue(seat, current, liveTokens, activity)])
  })
}

// A seat's live entry, written by accept.mjs and kept by its supervisor while the seat runs.
type LiveEntry = {
  id: string
  sessionId: string
  dir: string
  description: string
  tier: SeatTier
  createdAt: number
  status: SeatStatus
  vendor: SeatVendor
  model: string
  effort: string
  account?: string
  solo?: boolean
  stalled?: string
  stalledAt?: number
}

async function listNames($: EngineInterface, dir: string): Promise<string[]> {
  try {
    return (await $.fs.list(dir)).map(entry => entry.name)
  } catch {
    return []
  }
}

async function liveEntries($: EngineInterface): Promise<LiveEntry[]> {
  const live = join(await seatHome($), 'live')
  const entries = await Promise.all((await listNames($, live)).filter(name => name.endsWith('.json'))
    .map(async name => asObject(readJson(await readText($, join(live, name)))) as LiveEntry | undefined))
  return entries.filter((entry): entry is LiveEntry => typeof entry?.id === 'string' && typeof entry.dir === 'string')
}

/** The request accept.mjs makes a seat from: everything the hook decided and the session knows. */
async function acceptRequest($: EngineInterface, input: AgentInput, marker: Marker, initial: Initial): Promise<Record<string, unknown>> {
  return {
    sessionId: await $.session.id(), description: input.description, tier: marker.tier, brief: marker.brief,
    cwd: await $.session.cwd(), isolation: input.isolation === 'worktree' ? 'worktree' : 'folder',
    candidates: initial.chain, first: initial.position, trail: initial.trail, scopes: initial.scopes, ranked: initial.ranked, pinned: initial.pinned,
    busyAt: currentSeatConfig().busyAt, minFreeDiskGiB: currentSeatConfig().minFreeDiskGiB ?? 10,
    firstRanks: initial.firstRanks,
    floor: formatCandidate(floorCandidate(sizeOfMarker(marker))), accounts: await accountDirs($),
    settings: { enabledPlugins: await $.settings.read({ key: 'enabledPlugins' }) },
  }
}

export type Started = { id: string, dir: string, model: string }

// accept.mjs does bounded work: two git calls of at most COMMAND_MS (60 s) each, then file writes. The engine does not
// count a hook's $ calls against its tool.call budget, so a slow host only makes the Agent call wait.
const ACCEPT_MS = 180_000

export async function startSeat($: EngineInterface, input: AgentInput, marker: Marker, initial: Initial): Promise<Started> {
  const request = { ...await acceptRequest($, input, marker, initial), ...(input.agentId === undefined ? {} : { agentId: input.agentId }) }
  const picked = await pickSeat($, input.tool_use_id)
  const began = await $.clock.now()
  const made = await $.process.run(['node', join($.plugin.root, 'bin', 'accept.mjs')], {
    stdin: JSON.stringify({ ...request, id: picked.id }), timeoutMs: ACCEPT_MS,
  }).catch(async (error: unknown) => {
    const why = error instanceof Error ? error.message : String(error)
    throw new Error('accept.mjs, which makes the seat, failed after ' + (await $.clock.now() - began) + ' ms: ' + why)
  })
  if (made.exitCode !== 0) {
    await acceptRefused($, picked)
    throw new Error(made.stderr.trim().split('\n').pop() || 'accept.mjs exited ' + made.exitCode)
  }
  const seat = { id: picked.id, dir: String(asObject(readJson(made.stdout))?.dir ?? picked.dir) }
  const first = initial.chain[initial.position] ?? initial.chain[0]
  watched.add(seat.id)
  await putSeat($, {
    id: seat.id, dir: seat.dir, description: input.description, tier: marker.tier, status: 'running', startedAt: await $.clock.now(),
    vendor: first?.vendor ?? 'claude', model: first?.model ?? '', effort: first?.effort ?? '', ...(first?.account ? { account: first.account } : {}),
  })
  return { ...seat, model: first?.model ?? '' }
}

const ADOPT_EVERY_MS = 60_000
let adoptedAt = 0
const liveTokenMemos = new Map<string, Record<string, unknown>>()
// Seats started here or seen running: a seat can end and leave the live folder between two polls, so the poll that
// first misses one reads its folder once more.
const watched = new Set<string>()

async function liveTokens($: EngineInterface, seat: Shown): Promise<number | undefined> {
  if (seat.status !== 'running') return undefined
  const found = await ADAPTERS[seat.vendor].liveTokens(attemptView($), seat.dir, liveTokenMemos.get(seat.id) ?? {})
  if (found.memo) liveTokenMemos.set(seat.id, found.memo)
  return found.tokens
}

// A seat's last tokens, steps and action, from its folder once it has ended.
async function settleSeat($: EngineInterface, id: string, dir: string): Promise<void> {
  const prior = (await read($, seatsState)).find(seat => seat.id === id)
  if (!prior || !await $.fs.exists(join(dir, ADAPTERS[prior.vendor].transcript))) return
  const { tokens } = await ADAPTERS[prior.vendor].liveTokens(attemptView($), dir, liveTokenMemos.get(id) ?? {})
  const activity = await activityIn($, prior.vendor, dir)
  await update($, seatsState, seats => seats.map(seat => {
    if (seat.id !== id || seat.vendor !== prior.vendor) return seat
    const { liveTokens: _, ...rest } = seat
    const lastTokens = tokens ?? seat.liveTokens ?? seat.lastTokens
    return { ...rest, ...activity, ...(lastTokens === undefined ? {} : { lastTokens }) }
  }))
}

const WAIT_NOTICE_MS = 5 * 60 * 1000
const REPEAT_NOTICE_MS = 30 * 60 * 1000

type StallNotice = { key: string, since: number, nextAt: number, gap: number }

// Per-seat stall notice state. Module state, like delivery's: it outlives a /clear, and a restarted session tells once
// more of a seat still stalled.
const stallNotices = new Map<string, StallNotice>()

const stallText = (seat: Shown): string | undefined =>
  seat.stalled ?? (seat.status === 'waiting' ? 'waiting for quota reset' : undefined)

const stallKey = (stall: string): string => stall.startsWith(HUNG_PREFIX) ? HUNG_PREFIX : stall

async function noticeStalled($: EngineInterface, shown: readonly Shown[], now: number): Promise<void> {
  for (const id of stallNotices.keys()) {
    const seat = shown.find(entry => entry.id === id)
    if (!seat || stallText(seat) === undefined) stallNotices.delete(id)
  }
  for (const seat of shown) {
    const stall = stallText(seat)
    if (stall === undefined) continue
    const key = stallKey(stall)
    const hung = stall.startsWith(HUNG_PREFIX)
    let entry = stallNotices.get(seat.id)
    if (!entry || entry.key !== key) {
      const since = seat.stalledAt ?? now
      entry = { key, since, nextAt: hung ? now : since + WAIT_NOTICE_MS, gap: REPEAT_NOTICE_MS }
      stallNotices.set(seat.id, entry)
    }
    if (now < entry.nextAt) continue
    const minutes = Math.max(1, Math.floor((now - entry.since) / 60_000))
    const text = hung
      ? 'Seat ' + seat.id + ' ("' + seat.description + '") is stalled: ' + stall + '. It keeps running. '
        + 'Stop it with TaskStop ' + seat.id + ' if that command will never return.'
      : 'Seat ' + seat.id + ' ("' + seat.description + '") is stalled (' + minutes + ' min): ' + stall + '. '
        + 'Stop it with TaskStop ' + seat.id + ' if you do not want to wait.'
    entry.nextAt = now + entry.gap
    entry.gap *= 2
    // Never awaited: a submit settles once its prompt enters, which can wait behind a long turn.
    void $.prompt.submit({ text }).catch(() => undefined)
  }
}

export async function poll($: EngineInterface): Promise<void> {
  const home = await seatHome($)
  const ids = await lineage($)
  await deliverMail($, ids)
  const shown = (await liveEntries($)).filter(entry => ids.includes(entry.sessionId)).map((entry): Shown => ({ ...entry, startedAt: entry.createdAt }))
  for (const seat of shown) {
    watched.add(seat.id)
    await putSeat($, seat, await liveTokens($, seat), await readActivity($, seat))
  }
  for (const id of watched) {
    if (shown.some(seat => seat.id === id)) continue
    watched.delete(id)
    await settleSeat($, id, seatDirOf(home, id))
  }
  for (const id of liveTokenMemos.keys()) if (!shown.some(seat => seat.id === id)) liveTokenMemos.delete(id)
  const now = await $.clock.now()
  await noticeStalled($, shown, now)
  if (now - adoptedAt < ADOPT_EVERY_MS) return
  adoptedAt = now
  await $.process.run(['node', join($.plugin.root, 'bin', 'adopt.mjs'), home], { timeoutMs: 60_000 })
}

/** Sweeps finished worktrees after one day and seat records after 60 (see prune-seats.mjs). */
export async function pruneSeats($: EngineInterface): Promise<void> {
  await $.process.run(['node', join($.plugin.root, 'bin', 'prune-seats.mjs'), join(await seatHome($), 'seats')], { timeoutMs: 120_000 })
}

let activePoll: Promise<void> | undefined

export function singleFlightPoll($: EngineInterface): Promise<void> {
  if (activePoll) return activePoll
  activePoll = poll($).finally(() => { activePoll = undefined })
  return activePoll
}
