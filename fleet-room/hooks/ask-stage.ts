import {isNewer, mintedAt, standingOf} from './room'
import type {Me, Message, Room, Snowflake} from './room'
import type {AskRegistration} from './ask'

export const GRACE_MS = 60_000
const HOLD_MS = 60 * 60 * 1000

/**
 * `through` covers every delivered message, including counted guests and own posts. `answers` is the newest shown reply or the
 * closing wake's question id. Only settlement acknowledges them, so an old wake cannot answer a newer question.
 */
export type WakeItem = {path: string, through?: Snowflake, answers?: Snowflake, isGone?: true}
/** Only submitted owns a wake; closing and settled carry the reason they stopped routing replies. */
export type Stage = {kind: 'open'} | {kind: 'pending'} | {kind: 'submitted', item: WakeItem}
  | {kind: 'closing', reason: 'window' | 'gone'} | {kind: 'settled', reason: 'answered' | 'gone' | 'session' | 'expired'}
type Reading = {kind: 'live', fetchedAt: number} | {kind: 'gone', notice: 'owed' | 'shown'}
export type AskState = {
  path: string, thread: Snowflake, name: string, guild: Snowflake, me: Me, to: string[],
  registration: AskRegistration, windowEnd: number, askedAt: Snowflake, settledThrough?: Snowflake,
  fetched: Snowflake, pending: Message[], isGap: boolean, reading: Reading, stage: Stage,
}
type Context = {room: Room, now: number, busyAt: number}
export type AskEvent = {kind: 'wake-submitted', item: WakeItem} | Context & (
  | {kind: 'poll-result', result: {messages: readonly Message[], gap: boolean, startedAt: number} | undefined}
  | {kind: 'wake-composed'}
  | {kind: 'wake-released'}
  | {kind: 'wake-settled', item: WakeItem}
  | {kind: 'window-end'}
  | {kind: 'thread-gone'}
  | {kind: 'session-end', shown?: WakeItem}
  | {kind: 'window-extended', windowEnd: number, to: string[]}
  | {kind: 'question-posted', askedAt: Snowflake}
)
export type Effect = {kind: 'persist'} | {kind: 'release'} | {kind: 'expired'}

export const isShown = (room: Room, ask: AskState, message: Message): boolean => {
  const standing = standingOf(room, ask.me, message.author)
  return !message.isSystem && (standing === 'fleet' || standing === 'operator')
}
/** A successful read must start strictly after the window end before reads stop. */
export const readsReplies = (ask: AskState, now: number): boolean => ask.stage.kind !== 'settled' && ask.reading.kind === 'live'
  && (now < ask.windowEnd || ask.reading.fetchedAt <= ask.windowEnd)
const advance = (ask: AskState, {room, now}: Context): Stage => {
  if (ask.stage.kind === 'submitted') return ask.stage
  if (ask.pending.some(message => isShown(room, ask, message))) return {kind: 'pending'}
  if (readsReplies(ask, now)) return {kind: 'open'}
  if (ask.reading.kind === 'gone') return ask.reading.notice === 'shown'
    ? {kind: 'settled', reason: 'gone'} : {kind: 'closing', reason: 'gone'}
  return ask.settledThrough !== undefined && !isNewer(ask.askedAt, ask.settledThrough)
    ? {kind: 'settled', reason: 'answered'} : {kind: 'closing', reason: 'window'}
}
const skipOwn = (ask: AskState, room: Room): void => {
  while (ask.pending[0] && (ask.pending[0].isSystem || standingOf(room, ask.me, ask.pending[0].author) === 'you')) {
    const skipped = ask.pending.shift()!.id
    if (!ask.registration.receivedThrough || isNewer(skipped, ask.registration.receivedThrough)) ask.registration.receivedThrough = skipped
  }
}
const acknowledge = (ask: AskState, item: WakeItem, room: Room): void => {
  const received = ask.registration.receivedThrough
  if (item.through && (!received || isNewer(item.through, received))) {
    ask.registration.receivedThrough = item.through
    ask.pending = ask.pending.filter(message => isNewer(message.id, item.through!))
  }
  skipOwn(ask, room)
  if (item.answers && (ask.settledThrough === undefined || isNewer(item.answers, ask.settledThrough))) ask.settledThrough = item.answers
  if (item.isGone && ask.reading.kind === 'gone') ask.reading = {kind: 'gone', notice: 'shown'}
}
/** Pure lifecycle transition. Settled is absorbing, including poll results that arrive after a session end or release. */
export const nextStage = (prior: AskState, event: AskEvent): {ask: AskState, effects: Effect[]} => {
  if (prior.stage.kind === 'settled') return {ask: prior, effects: []}
  if (event.kind === 'wake-submitted') return {ask: {...prior, stage: {kind: 'submitted', item: event.item}}, effects: []}
  const ask: AskState = {...prior, registration: {...prior.registration}, pending: [...prior.pending]}
  switch (event.kind) {
    case 'poll-result':
      if (event.result && ask.reading.kind === 'live') {
        ask.reading = {kind: 'live', fetchedAt: event.result.startedAt}
        ask.isGap ||= event.result.gap
        for (const message of event.result.messages) {
          if (!isNewer(message.id, ask.fetched)) continue
          if (mintedAt(message.id) > ask.windowEnd) break
          ask.pending.push(message)
          ask.fetched = message.id
        }
        skipOwn(ask, event.room)
      }
      break
    case 'thread-gone': ask.reading = {kind: 'gone', notice: 'owed'}; break
    case 'wake-composed': ask.isGap = false; break
    case 'wake-released': ask.stage = {kind: 'open'}; break
    case 'wake-settled':
      acknowledge(ask, event.item, event.room)
      ask.stage = {kind: 'open'}
      break
    case 'window-extended':
      ask.windowEnd = Math.max(ask.windowEnd, event.windowEnd)
      ask.to = [...new Set([...ask.to, ...event.to])]
      break
    case 'question-posted': ask.askedAt = event.askedAt; break
    case 'session-end':
      if (event.shown) acknowledge(ask, event.shown, event.room)
      ask.stage = {kind: 'settled', reason: 'session'}
      break
    case 'window-end': break
  }
  if (ask.stage.kind !== 'settled') ask.stage = advance(ask, event)
  const limit = event.kind === 'wake-composed' || ask.stage.kind === 'submitted' ? Infinity
    : (ask.stage.kind === 'pending' || ask.stage.kind === 'closing' ? Math.max(ask.windowEnd, event.busyAt) : ask.windowEnd) + HOLD_MS
  const effects: Effect[] = []
  // The hold deadline is checked by the poll, never by composing or settling a wake.
  if (event.kind === 'window-end' && ask.stage.kind !== 'settled' && event.now >= limit) {
    ask.stage = {kind: 'settled', reason: 'expired'}
    effects.push({kind: 'expired'})
  }
  if (ask.stage.kind === 'settled') {
    ask.registration.until = 0
    effects.push({kind: 'release'})
  } else {
    if (event.kind !== 'wake-settled') ask.registration.until = Math.max(ask.registration.until, ask.windowEnd + GRACE_MS, Math.min(event.now + GRACE_MS, limit))
    if (event.kind === 'wake-settled' || ask.registration.until !== prior.registration.until || ask.registration.receivedThrough !== prior.registration.receivedThrough) effects.push({kind: 'persist'})
  }
  return {ask, effects}
}
