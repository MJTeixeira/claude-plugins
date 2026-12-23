import type { EngineInterface, TurnCompleteInput, TurnStartInput } from 'claude-code'
import { asksChanged, asksCompose, asksSettle, asksSubmitted } from './ask'
import type { AskWake } from './ask'
import { briefsChanged, briefsCompose, briefsSettle } from './briefs'
import type { BriefWake } from './briefs'
import { codexChanged, codexCompose, codexSettle } from './local'
import type { CodexWake } from './local'
import type { Batch } from './room'
import { roomChanged, roomCompose, roomReleased, roomSettle, roomSubmitted } from './watch'

const MAX_ERROR_ENDS = 3
const MAX_TARGETED_TRACKED = 50
const targetedMarkers = new Map<string, string>()

export function trackTargeted(marker: string, target: string): void {
  if (targetedMarkers.size >= MAX_TARGETED_TRACKED) {
    const oldest = targetedMarkers.keys().next().value
    if (oldest !== undefined) targetedMarkers.delete(oldest)
  }
  targetedMarkers.set(marker, target)
}

export function targetedIn(text: string): { marker: string, target: string } | undefined {
  for (const [marker, target] of targetedMarkers) {
    if (text.includes(marker)) return { marker, target }
  }
  return undefined
}

/** The inputs of the session's single wake slot, asked in this order; the first with something waiting fills it, so wakes never pile up. */
const SOURCES = ['discord', 'asks', 'codex', 'briefs'] as const
export type SourceName = typeof SOURCES[number]
/** A batch of input submitted as one plugin turn; `marker` is in its text and binds the turn that starts with it. */
export type Wake = { marker: string }
export type Slot = { kind: 'free' } | { kind: 'held' }
  | { kind: 'submitted', source: SourceName, wake: Wake } | { kind: 'running', source: SourceName, wake: Wake, turnId: string }

type Core = { slot: Slot, main: string | undefined, errorEnds: number, composing: boolean }
const core: Core = { slot: {kind: 'free'}, main: undefined, errorEnds: 0, composing: false }
export const SETTLE_FAILED: Record<SourceName, string> = {
  discord: 'fleet-room: could not save wake checkpoints; mentions may replay on a later poll.',
  asks: 'fleet-room: could not record delivered ask replies; they may wake this session again.',
  codex: 'fleet-room: could not archive Codex messages; they may wake this session again.',
  briefs: 'fleet-room: could not archive a brief; it may wake this session again.',
}

const PROCESS = {plugin: 'fleet-room', key: 'process'} as const
/** This process's stamp, saved with every wake: `$.state` outlives a hot reload of the hooks but not their process. */
export async function processStamp($: EngineInterface): Promise<string> {
  const held = await $.state.get(PROCESS)
  if (held.value !== undefined) return held.value
  const minted = crypto.randomUUID()
  const set = await $.state.set(PROCESS, minted, {ifVersion: held.version})
  return set.isSet ? minted : (await $.state.get(PROCESS)).value ?? minted
}
/**
 * Whether a saved wake may be put back. One a gone process left can never bind or end a turn, so it would hold the slot forever.
 * A wake handed over by a /clear or an in-process /resume is this process's own even if the host began a new `$.state` there.
 */
export async function isLive($: EngineInterface, stamp: unknown, isHandedOver: boolean): Promise<boolean> {
  return isHandedOver || stamp === await processStamp($)
}
export const slot = (): Slot => core.slot
/** Whether the session is in a main turn or has a wake out: it is live and will take the next wake when that ends. */
export const isBusy = (): boolean => core.main !== undefined || core.slot.kind === 'submitted' || core.slot.kind === 'running'
/** Puts back a wake a source saved before a hot reload; a running one also marks its turn as the main turn. */
export function restore(next: Slot): void {
  const prior = core.slot
  if (prior.kind === 'running' && core.main === prior.turnId) core.main = undefined
  core.slot = next
  if (next.kind === 'running') core.main = next.turnId
}
/**
 * A /clear or an in-process /resume ends the conversation a running turn belonged to, so its wake is let go unsettled and its messages wake the
 * next conversation. A submitted or held wake stays: its prompt may still enter the next conversation, guarded. Ask replies belong to
 * the conversation that asked: a running ask wake settles, since it showed them, and a submitted one is let go, its prompt dropped as targeted.
 */
export async function conversationEnded($: EngineInterface): Promise<void> {
  const current = core.slot
  const owned = current.kind === 'running' || current.kind === 'submitted' ? current : undefined
  const bound = owned !== undefined && (owned.source === 'asks' || (owned.source === 'briefs' && (owned.wake as BriefWake).target !== undefined))
  try {
    if (owned?.kind === 'running') {
      if (bound) await settleOf($, owned.source, owned.wake)
      else released(owned.source)
    } else if (owned?.kind === 'submitted' && bound && owned.source === 'briefs') {
      await settleOf($, 'briefs', owned.wake)
    }
  } catch {
    $.ui.log(SETTLE_FAILED[owned!.source])
  } finally {
    // A failed settle must not leave the ended conversation's wake holding the slot.
    if (owned?.kind === 'running' || (owned?.kind === 'submitted' && bound)) core.slot = {kind: 'free'}
    core.main = undefined
    core.errorEnds = 0
  }
  await changed($)
}
// The mod scanner refuses `$` passed through a value, so each source's functions are named here.
async function changed($: EngineInterface): Promise<void> {
  await roomChanged($)
  await asksChanged($)
  await codexChanged($)
  await briefsChanged($)
}
async function composeOf($: EngineInterface, source: SourceName): Promise<{ wake: Wake, text: string } | undefined> {
  return source === 'discord' ? roomCompose($) : source === 'asks' ? asksCompose($) : source === 'codex' ? codexCompose($) : briefsCompose($)
}
async function settleOf($: EngineInterface, source: SourceName, wake: Wake): Promise<void> {
  if (source === 'discord') await roomSettle($, wake as Batch)
  else if (source === 'asks') await asksSettle($, wake as AskWake)
  else if (source === 'codex') await codexSettle($, wake as CodexWake)
  else await briefsSettle($, wake as BriefWake)
}
function released(source: SourceName): void {
  if (source === 'discord') roomReleased()
}
export async function submitNext($: EngineInterface): Promise<void> {
  if (core.composing || core.slot.kind !== 'free' || core.main !== undefined) return
  core.composing = true
  try {
    for (const source of SOURCES) {
      const next = await composeOf($, source)
      if (!next) continue
      core.slot = {kind: 'submitted', source, wake: next.wake}
      if (source === 'asks') asksSubmitted(next.wake as AskWake)
      await changed($)
      if (source === 'discord') roomSubmitted($, next.wake as Batch)
      if (source === 'asks') trackTargeted(next.wake.marker, (next.wake as AskWake).target)
      if (source === 'briefs') {
        const briefWake = next.wake as BriefWake
        if (briefWake.target !== undefined) {
          trackTargeted(briefWake.marker, briefWake.target)
        }
      }
      const marker = next.wake.marker
      // A submit resolves when its turn starts, which may wait behind the operator's turn.
      void $.prompt.submit({text: next.text})
        .then(result => { if (result.drop !== undefined) return dropped($, marker) }, () => dropped($, marker))
        .catch(() => { $.ui.log('fleet-room: could not save dropped wake state.') })
      return
    }
  } finally {
    core.composing = false
  }
}
async function dropped($: EngineInterface, marker: string): Promise<void> {
  const current = core.slot
  if (current.kind !== 'submitted' || current.wake.marker !== marker) return
  released(current.source)
  core.slot = {kind: 'held'}
  await changed($)
}
export async function turnStarted($: EngineInterface, e: TurnStartInput): Promise<void> {
  if (e.agentId !== undefined) return
  const targeted = targetedIn(e.text)
  if (targeted) {
    const sessionId = await $.session.id()
    if (targeted.target !== sessionId) {
      await $.turn.abort({turnId: e.turnId}).catch(() => undefined)
      return
    }
  }
  core.main = e.turnId
  const current = core.slot
  if (current.kind === 'submitted' && e.text.includes(current.wake.marker)) {
    core.slot = {kind: 'running', source: current.source, wake: current.wake, turnId: e.turnId}
    await changed($)
  }
}
export async function turnEnded($: EngineInterface, e: TurnCompleteInput): Promise<void> {
  if (e.agentId !== undefined) return
  if (core.main === e.turnId) core.main = undefined
  let failed = false
  const current = core.slot
  if (current.kind === 'running' && current.turnId === e.turnId) {
    released(current.source)
    core.errorEnds = e.reason === 'error' ? core.errorEnds + 1 : 0
    try {
      if (e.reason !== 'error' || core.errorEnds >= MAX_ERROR_ENDS) {
        if (core.errorEnds >= MAX_ERROR_ENDS) $.ui.log('fleet-room: settling a wake after three error endings.')
        await settleOf($, current.source, current.wake)
        core.errorEnds = 0
      }
    } catch {
      failed = true
      $.ui.log(SETTLE_FAILED[current.source])
    } finally {
      core.slot = e.reason === 'aborted' ? {kind: 'held'} : {kind: 'free'}
    }
  } else if (current.kind === 'held') core.slot = {kind: 'free'}
  try { await changed($) } catch {
    failed = true
    $.ui.log('fleet-room: could not clear saved wake state; the running slot is free.')
  }
  if (!failed) await submitNext($)
}
