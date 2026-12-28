import type { EngineInterface, Timer, ToolCallInput } from 'claude-code'
import { activeThreads, capHistory, chatOf, dmWith, DiscordFailure, homeOf, MAX_POST_CHARS, messagesAfter, need, newest, roomOf, threadOf, typing, whoAmI } from './discord'
import type { ChannelInfo, Link, Outcome } from './discord'
import { asSnowflake, compose, expandHome, fold, isDmOn, isNewer, isTalkOnly, mintedAt, PLACES, savedTarget, seed, stoppedText, THREAD_LOOP_CAP, wakeText } from './room'
import type { Batch, Candidate, Checkpoint, Conversation, LeftOut, Me, Message, Pending, Place, Room, Snowflake } from './room'
import { holdPresence } from './presence'
import type { GatewayEvent, Presence } from './presence'
import { isLive, processStamp, restore, SETTLE_FAILED, slot, submitNext } from './wake'
import {askRegistrations, askTool, coverageOf, removeRegistration} from './ask'
import type {Coverage} from './ask'

export const POLL_MS = 20_000
// Discord shows a typing indicator for about ten seconds.
export const TYPING_MS = 8_000
export const WAKE_COMMAND_MS = 10_000
const LEASE_MS = 3 * POLL_MS
const SWEEP_MS = 7 * 24 * 60 * 60 * 1000
const FORGET_MS = 30 * 24 * 60 * 60 * 1000
const TOOL = 'mcp__fleet-room__post'
const postSchema = (room: Room) => ({
  type: 'object', properties: {
    text: {type: 'string', minLength: 1, description: 'What to say, in at most ' + MAX_POST_CHARS + ' characters. <@id> mentions a participant; <@&id> mentions a role.'},
    thread: {type: 'string', minLength: 1, maxLength: 100, description: room.home || room.chat
      ? 'A configured channel id, its thread id or exact active thread name, or the operator direct-message id a wake names.'
      : 'A room thread id, room channel id, or exact active thread name.'},
    topic: {type: 'string', minLength: 1, maxLength: 100, description: 'Start a public topic thread. Give thread or topic, not both.'},
  }, required: ['text'], additionalProperties: false,
} as const)
/** Lists the post tool; a name registered again replaces the tool, so this also brings back one the engine dropped. */
export async function registerPost($: EngineInterface, room: Room): Promise<void> {
  await $.tool.register({name: 'post', description: (room.home || room.chat
    ? 'Post in the configured fleet-room Discord channels or the operator\'s direct messages as this machine\'s bot. Reply where a wake names, use an existing thread id or exact name, or start a room topic. Only this tool posts your reply.'
    : 'Post in the fleet-room Discord room as this machine\'s bot. Reply in a wake\'s thread, use an existing room thread id or exact name, or start a topic. Only this tool posts your reply.')
    + ' A text over ' + MAX_POST_CHARS + ' characters is refused, never split: put the details behind a link.',
  inputSchema: postSchema(room), isDeferred: false})
  await $.tool.register(askTool())
}
/** Set when the post tool went missing; a wake turn that saw it missing does not settle. Cleared as the next wake goes out. */
let isPostLost = false
async function isPostListed($: EngineInterface): Promise<boolean> {
  return (await $.tool.list()).some(tool => tool.name === TOOL)
}
/** Registers the post and ask tools again, `missing` naming those no longer listed. */
export async function restorePost($: EngineInterface, room: Room, missing: readonly string[]): Promise<void> {
  if (missing.includes(TOOL)) isPostLost = true
  $.ui.log('fleet-room: ' + missing.join(', ') + ' missing; registering again.', {to: 'debug'})
  await registerPost($, room)
}
/**
 * Whether a wake may go out: the session can reply only while the post tool is listed, so a missing one is registered
 * again first. One that still is not listed holds the wake for a later poll rather than waking a session that cannot reply.
 */
async function canReply($: EngineInterface, room: Room): Promise<boolean> {
  if (await isPostListed($)) return true
  try { await restorePost($, room, [TOOL]) } catch { return false }
  return isPostListed($)
}
const TALK_DENY = 'fleet-room talk-only wake: only its post tool may run, including in subagents. The operator must post in the Discord thread to unlock other tools; phone input does not unlock them.'

/** `read` is the newest message a settled wake showed this bot in the conversation: the next wake's read-back starts after it. */
type Conv = { conversation: Conversation, head: Checkpoint, pending: Pending[], read: Snowflake | undefined }
type Slot = { kind: 'submitted', batch: Batch } | { kind: 'running', batch: Batch, turnId: string }
/**
 * `homeSince` and `chatSince` are where conversations at home and in fleet-chat first seen start, from when this bot first watched
 * that channel, so adding one to an old install never replays its history. `home` and `dm` are resolved once and tried again each poll until they are.
 */
type Phase = { kind: 'starting' } | { kind: 'watching', me: Me, guild: Snowflake, roomChannel: Conversation, since: Snowflake, isSwept: boolean,
  homeSince: Snowflake, chatSince: Snowflake, home?: ChannelInfo, dm?: Conversation } | { kind: 'stopped' }
type Watch = {
  room: Room, link: Link, timer: Timer | undefined, phase: Phase, convs: Map<Snowflake, Conv>,
  restoring: boolean, wakeKey: string | undefined, leaseTicks: number, sessionId: string, isEnded: boolean,
  typing: Set<Snowflake>, typingTimer: Timer | undefined, presence: Presence | undefined,
}
let watch: Watch | undefined
let ticking: Promise<void> | undefined
let isNudged = false
const SOURCE = 'discord'
/** The Discord wake in the session's slot, if the slot holds one. */
const roomSlot = (): Slot | undefined => {
  const current = slot()
  if (current.kind === 'submitted' && current.source === SOURCE) return {kind: 'submitted', batch: current.wake as Batch}
  if (current.kind === 'running' && current.source === SOURCE) return {kind: 'running', batch: current.wake as Batch, turnId: current.turnId}
  return undefined
}
const prefix = (w: Watch, me: Snowflake): string => me + '/' + w.room.channel
const pruneKey = (w: Watch, me: Snowflake): string => 'prune/' + prefix(w, me)
const timeSnowflake = (now: number): Snowflake => String(BigInt(Math.max(0, now - 1_420_070_400_000)) << 22n) as Snowflake
const checkpointKey = (w: Watch, me: Snowflake, id: Snowflake): string => 'cp/' + prefix(w, me) + '/' + id
/** A saved checkpoint carries its conversation's name, place and `read` (see `Conv`); one saved before places existed belongs to the room. */
type Saved = Checkpoint & { name: string, place?: Place, read?: Snowflake }
const checkpointOf = (value: unknown): Saved | undefined => {
  if (value === null || typeof value !== 'object') return undefined
  const cp = value as Record<string, unknown>
  if (cp.v !== 1 || typeof cp.cursor !== 'string' || !asSnowflake(cp.cursor) || !Number.isInteger(cp.bots) || Number(cp.bots) < 0
    || typeof cp.operatorPosted !== 'boolean' || typeof cp.guestPosted !== 'boolean' || typeof cp.name !== 'string'
    || (cp.place !== undefined && !PLACES.includes(cp.place as Place))
    || (cp.member !== undefined && typeof cp.member !== 'boolean') || (cp.roleAt !== undefined && (typeof cp.roleAt !== 'string' || !asSnowflake(cp.roleAt)))
    || (cp.said !== undefined && (typeof cp.said !== 'string' || !asSnowflake(cp.said)))
    || (cp.read !== undefined && (typeof cp.read !== 'string' || !asSnowflake(cp.read)))
    || (cp.peers !== undefined && (!Array.isArray(cp.peers) || !cp.peers.every(peer => peer !== null && typeof peer === 'object'
      && typeof peer.id === 'string' && asSnowflake(peer.id) && typeof peer.name === 'string' && typeof peer.at === 'string' && asSnowflake(peer.at))))) return undefined
  return cp as Saved
}
/** Starts the session's watch; `ended` names the session a /clear or an in-process /resume ended, whose saved wake this one takes over. */
export async function startWatch($: EngineInterface, room: Room, link: Link, ended?: string): Promise<void> {
  watch?.timer?.cancel()
  watch?.typingTimer?.cancel()
  watch?.presence?.stop()
  await ticking
  const w: Watch = { room, link, timer: undefined, phase: {kind: 'starting'}, convs: new Map(),
    restoring: true, wakeKey: undefined, leaseTicks: 0, sessionId: await $.session.id(), isEnded: false,
    typing: new Set(), typingTimer: undefined, presence: undefined }
  watch = w
  if (roomSlot()) restore({kind: 'free'})
  const suffix = '/' + room.channel
  for (const key of await $.store.keys()) {
    if (!key.startsWith('wake/') || !key.endsWith(suffix) || !asSnowflake(key.slice(5, -suffix.length))) continue
    const saved = await $.store.get(key) as {session?: string} | undefined
    if (ended !== undefined && saved?.session === ended) await $.store.set(key, {...saved, session: w.sessionId})
    await restoreWake($, w, key, ended !== undefined)
  }
  w.restoring = false
  w.timer = $.clock.every(POLL_MS, () => { void tick($) })
  await tick($)
}
/**
 * Lets go of the room when a /clear or an in-process /resume ends the session: polling stops and the lease is freed, so the next session's
 * watch holds it at its first poll. The watch stays readable, so a wake's guard and saves hold until that one starts.
 */
export async function roomEnded($: EngineInterface): Promise<void> {
  const w = watch
  if (!w) return
  w.isEnded = true
  w.timer?.cancel()
  w.presence?.stop()
  w.presence = undefined
  stopTyping(w)
  if (w.phase.kind !== 'watching') return
  const key = 'lease/' + prefix(w, w.phase.me.id)
  const lease = await $.store.get(key) as {session?: string} | undefined
  if (lease?.session === w.sessionId) await $.store.delete(key)
}
export async function roomChanged($: EngineInterface): Promise<void> {
  if (watch) await saveWake($, watch)
}
/**
 * Settles a wake whose turn ended. A turn during which the post tool went missing could not reply, so its mentions stay
 * pending and wake the session again once the tool is back; a reply it did post has already settled its thread.
 */
export async function roomSettle($: EngineInterface, batch: Batch): Promise<void> {
  if (!watch) return
  if (isPostLost || !await isPostListed($)) {
    $.ui.log('fleet-room: the post tool went missing during a wake turn; its unanswered mentions stay pending.')
    return
  }
  await settle($, watch, batch)
}
export function roomSubmitted($: EngineInterface, batch: Batch): void {
  if (watch) startTyping($, watch, batch.items.map(item => item.conversation.id))
}
export function roomReleased(): void {
  if (watch) stopTyping(watch)
}
const wakeKey = (w: Watch): string | undefined => w.phase.kind === 'watching' ? 'wake/' + prefix(w, w.phase.me.id) : w.wakeKey
async function saveWake($: EngineInterface, w: Watch): Promise<void> {
  const key = wakeKey(w)
  if (!key || w !== watch) return
  const slot = roomSlot()
  const saved = await $.store.get(key) as {session?: string} | undefined
  if (!slot) {
    if (saved?.session === w.sessionId) await $.store.delete(key)
    return
  }
  if (saved && saved.session !== w.sessionId) {
    const lease = await $.store.get('lease/' + key.slice(5)) as {session?: string} | undefined
    if (lease?.session !== w.sessionId) return
  }
  await $.store.set(key, {session: w.sessionId, process: await processStamp($), slot: {...slot, batch: {marker: slot.batch.marker, mode: slot.batch.mode,
    items: slot.batch.items.map(item => ({conversation: item.conversation, answered: item.answered}))}}})
}
async function restoreWake($: EngineInterface, w: Watch, key: string, isHandedOver: boolean): Promise<void> {
  const saved = await $.store.get(key) as {session?: string, process?: string, slot?: Slot} | undefined
  const slot = saved?.slot
  if (saved?.session !== w.sessionId) return
  if (!await isLive($, saved.process, isHandedOver)) {
    await $.store.delete(key)
    return
  }
  if (!slot || (slot.kind !== 'submitted' && slot.kind !== 'running') || !slot.batch
    || typeof slot.batch.marker !== 'string' || !['act', 'talk'].includes(slot.batch.mode) || !Array.isArray(slot.batch.items)
    || (slot.kind === 'running' && typeof slot.turnId !== 'string')) throw new Error('Invalid saved wake')
  const items = slot.batch.items.map(item => {
    if (!item.conversation || !asSnowflake(item.conversation.id) || typeof item.conversation.name !== 'string'
      || !checkpointOf({...item.answered, name: item.conversation.name})) throw new Error('Invalid saved wake thread')
    const {isRoomChannel, ...conversation} = item.conversation as Conversation & {isRoomChannel?: boolean}
    const known = PLACES.includes(conversation.place) && typeof conversation.isThread === 'boolean'
    return {...item, conversation: known ? conversation : {...conversation, place: 'room' as const, isThread: isRoomChannel !== true},
      shown: [], omitted: 0, wakes: new Set<Snowflake>(), direct: new Set<Snowflake>(), peers: [], isRoleCalled: false}
  })
  w.wakeKey = key
  const batch = {...slot.batch, items}
  restore(slot.kind === 'running' ? {kind: 'running', source: SOURCE, wake: batch, turnId: slot.turnId} : {kind: 'submitted', source: SOURCE, wake: batch})
}
// A scheduled tick counts toward holding the lease; a nudge from the gateway only reads sooner. A nudge during a poll runs one more poll after it.
function tick($: EngineInterface, isScheduled = true): Promise<void> {
  if (ticking) {
    if (!isScheduled) isNudged = true
    return ticking
  }
  ticking = poll($, isScheduled).catch(() => { $.ui.log('fleet-room: poll failed; the next tick retries.', {to: 'debug'}) })
    .finally(() => {
      ticking = undefined
      if (isNudged) { isNudged = false; void tick($, false) }
    })
  return ticking
}
async function onGateway($: EngineInterface, event: GatewayEvent): Promise<void> {
  const w = watch
  if (!w || w.phase.kind !== 'watching') return
  if (event.event === 'ready') $.ui.log('fleet-room: online on the Discord gateway.', {to: 'debug'})
  else if (event.event === 'message') {
    const id = asSnowflake(event.channel)
    if (id && (id === w.room.channel || id === w.room.home || id === w.room.chat || w.convs.has(id))) void tick($, false)
  } else if (event.event === 'thread') {
    if (parentsOf(w.room).has(event.parent)) void tick($, false)
  } else if (event.event === 'fatal') {
    if (event.code === 4004) {
      w.link.health = {kind: 'halt', scope: 'room', why: 'Discord refused the bot token'}
      stop($, w, w.link.health.why)
    } else $.ui.log('fleet-room: Discord closed the gateway (code ' + event.code + '); the bot shows offline until the session restarts.')
  } else if (event.event === 'unsupported') $.ui.log('fleet-room: ' + event.why + '; the bot shows offline, the room still works.')
}
function stop($: EngineInterface, w: Watch, why: string): void {
  w.phase = {kind: 'stopped'}
  w.timer?.cancel()
  w.presence?.stop()
  stopTyping(w)
  $.ui.log('fleet-room: ' + why)
  void $.prompt.submit({text: stoppedText(why)}).catch(() => undefined)
}
function startTyping($: EngineInterface, w: Watch, ids: readonly Snowflake[]): void {
  const beat = (id: Snowflake): void => {
    void typing($, w.link, id).then(ok => { if (!ok) $.ui.log('fleet-room: typing indicator failed in ' + id + '.', {to: 'debug'}) })
  }
  for (const id of ids) { w.typing.add(id); beat(id) }
  w.typingTimer ??= $.clock.every(TYPING_MS, () => { for (const id of w.typing) beat(id) })
}
function stopTyping(w: Watch, id?: Snowflake): void {
  if (id === undefined) w.typing.clear()
  else w.typing.delete(id)
  if (w.typing.size > 0) return
  w.typingTimer?.cancel()
  w.typingTimer = undefined
}
async function holdLease($: EngineInterface, w: Watch, me: Me): Promise<boolean> {
  const key = 'lease/' + prefix(w, me.id)
  const now = await $.clock.now()
  const value = await $.store.get(key) as {session?: string, until?: number} | undefined
  if (w.isEnded) return false
  if (value && value.session !== w.sessionId && typeof value.until === 'number' && value.until > now) return false
  await $.store.set(key, {session: w.sessionId, until: now + LEASE_MS})
  const held = await $.store.get(key) as {session?: string} | undefined
  return held?.session === w.sessionId
}
async function load($: EngineInterface, w: Watch, conversation: Conversation): Promise<Conv> {
  if (w.phase.kind !== 'watching') throw new Error('Watch not ready')
  const cp = checkpointOf(await $.store.get(checkpointKey(w, w.phase.me.id, conversation.id)))
  const storedFloor = await $.store.get(pruneKey(w, w.phase.me.id))
  const floor = typeof storedFloor === 'string' ? asSnowflake(storedFloor) : undefined
  const since = conversation.place === 'home' || conversation.place === 'dm' ? w.phase.homeSince : conversation.place === 'chat' ? w.phase.chatSince : w.phase.since
  const head = cp ?? seed(conversation.id, since,
    need(await newest($, w.link, conversation.id, messages => capHistory(THREAD_LOOP_CAP, messages))), w.room, w.phase.me, floor)
  const conv: Conv = {conversation, head, pending: [], read: cp ? cp.read : head.cursor}
  w.convs.set(conversation.id, conv)
  if (!cp) await $.store.set(checkpointKey(w, w.phase.me.id, conversation.id), {...head, name: conversation.name, place: conversation.place, read: head.cursor})
  return conv
}
const absorb = (w: Watch, conv: Conv, messages: readonly Message[], gap: boolean, isSuppressed = false): void => {
  if (w.phase.kind !== 'watching') return
  const from = gap ? {...conv.head, guestPosted: true} : conv.head
  const isChat = conv.conversation.place === 'chat'
  const folded = fold(isChat ? {...w.room, wakeRole: undefined} : w.room, w.phase.me, from, messages,
    conv.conversation.place === 'home' || conv.conversation.place === 'dm', isSuppressed)
  conv.head = folded.head
  conv.pending.push(...folded.pending)
}
async function persist($: EngineInterface, w: Watch, conv: Conv): Promise<void> {
  if (w.phase.kind !== 'watching') return
  const target = savedTarget(conv.head, conv.pending)
  const key = checkpointKey(w, w.phase.me.id, conv.conversation.id)
  const current = checkpointOf(await $.store.get(key))
  if (!current || isNewer(target.cursor, current.cursor)) await $.store.set(key, {...target, name: conv.conversation.name, place: conv.conversation.place,
    ...(conv.read ? {read: conv.read} : {})})
}
/**
 * Whose each message of a fleet-chat conversation is under this box's ask registrations for it, read fresh; every message elsewhere
 * is the listener's. With `isPruning`, registrations released longer ago than the idle time are deleted.
 */
async function coverageIn($: EngineInterface, w: Watch, conversation: Conversation, isPruning = false): Promise<(id: Snowflake) => Coverage> {
  if (w.phase.kind !== 'watching' || conversation.place !== 'chat') return () => 'listener'
  const found = await askRegistrations($, w.phase.me.id, conversation.id)
  const now = await $.clock.now()
  if (isPruning) {
    for (const file of found) if (file.value.until <= now && now - file.mtimeMs > w.room.idleMs) await removeRegistration($, file.path)
  }
  return coverageOf(found.map(file => file.value), now)
}
/**
 * Applies the registrations again to what already waits for the listener, since an ask may have registered after a message was
 * queued: a message an asker received leaves the queue, and the wake stops before the first message a live ask holds.
 */
async function screen($: EngineInterface, w: Watch, conv: Conv): Promise<Candidate> {
  if (!conv.pending.length || conv.conversation.place !== 'chat') return {...conv, unread: []}
  const coverage = await coverageIn($, w, conv.conversation)
  conv.pending = conv.pending.filter(pending => coverage(pending.message.id) !== 'delivered')
  const held = conv.pending.findIndex(pending => coverage(pending.message.id) === 'held')
  return held < 0 ? {...conv, unread: []} : {...conv, head: conv.pending[held]!.before, pending: conv.pending.slice(0, held), unread: []}
}
/**
 * Splits fetched messages, oldest first, into runs the listener folds as usual and runs delivered to an asker, folded without
 * waking or joining. It stops at the first held message, so the checkpoint stays before it and a later poll reads it again.
 */
const runsOf = (messages: readonly Message[], coverage: (id: Snowflake) => Coverage): Array<{messages: Message[], isDelivered: boolean}> => {
  const runs: Array<{messages: Message[], isDelivered: boolean}> = []
  for (const message of messages) {
    const covered = coverage(message.id)
    if (covered === 'held') break
    const isDelivered = covered === 'delivered'
    const last = runs.at(-1)
    if (last?.isDelivered === isDelivered) last.messages.push(message)
    else runs.push({messages: [message], isDelivered})
  }
  return runs
}
type ReadBack = { unread: Message[], leftOut?: LeftOut, isShort?: boolean, isWhole: boolean }
/**
 * What was posted in a conversation since this bot's last wake there, read from Discord as the wake goes out. It shows nothing
 * older than the idle time before the first waking message, since older messages belong to another conversation, and leaves
 * out what an ask received or holds. It reads back to the last wake to tell whether the operator wrote among those older ones.
 * Not whole when Discord could not be read, or the read stopped at its page limit before the idle time.
 */
async function readBack($: EngineInterface, w: Watch, conv: Conv): Promise<ReadBack> {
  const floor = timeSnowflake(mintedAt(conv.pending[0]!.message.id) - w.room.idleMs)
  const result = await messagesAfter($, w.link, conv.conversation.id, conv.read ?? floor)
  if (result.kind !== 'ok') {
    $.ui.log('fleet-room: could not read back thread ' + conv.conversation.id + ' (' + result.why + '); the wake shows only its new messages.', {to: 'debug'})
    return {unread: [], leftOut: 'unread', isWhole: false}
  }
  const coverage = await coverageIn($, w, conv.conversation)
  const messages = result.value.messages.filter(message => coverage(message.id) === 'listener')
  const isOperatorLeft = messages.some(message => !isNewer(message.id, floor) && !message.isSystem && message.author.id === w.room.operator)
  const isOlderUnread = result.value.gap && conv.read !== undefined && !isNewer(conv.read, floor)
  const oldest = result.value.messages[0]
  const isShort = result.value.gap && (!oldest || isNewer(oldest.id, floor))
  return {unread: messages.filter(message => isNewer(message.id, floor)), isShort, isWhole: !isShort,
    leftOut: isOperatorLeft ? 'operator' : isOlderUnread ? 'maybe' : undefined}
}
async function sinceOf($: EngineInterface, key: string): Promise<Snowflake> {
  const stored = await $.store.get(key)
  const since = typeof stored === 'string' ? asSnowflake(stored) : undefined
  if (since) return since
  const start = timeSnowflake(await $.clock.now())
  await $.store.set(key, start)
  return start
}
/** The channels whose threads are conversations, and the place each one's threads belong to. */
export const parentsOf = (room: Room): ReadonlyMap<string, Place> => new Map<string, Place>([[room.channel, 'room'], ...(room.home ? [[room.home, 'home'] as const] : []), ...(room.chat ? [[room.chat, 'chat'] as const] : [])])
/** A home outcome that stops the link or waits it out throws as the room's would; any other failure only skips that place this poll. */
function homeNeed<T>($: EngineInterface, outcome: Outcome<T>, what: string): T | undefined {
  if (outcome.kind === 'ok') return outcome.value
  if ((outcome.kind === 'halt' && outcome.scope === 'room') || outcome.kind === 'wait') throw new DiscordFailure(outcome)
  $.ui.log('fleet-room: could not read ' + what + ' (' + outcome.why + '); the room keeps working.', {to: 'debug'})
  return undefined
}
/** The home channel, its active threads and the operator's direct messages, where the home channel option is set. */
async function homePlaces($: EngineInterface, w: Watch): Promise<Conversation[]> {
  if (w.phase.kind !== 'watching' || !w.room.home) return []
  w.phase.home ??= homeNeed($, await homeOf($, w.link, w.room.home), 'the home channel')
  if (isDmOn(w.room)) w.phase.dm ??= homeNeed($, await dmWith($, w.link, w.room.operator), 'the operator\'s direct messages')
  const home = w.phase.home
  // A home channel in the room's server has its threads in the room's own list of active threads.
  const threads = home && home.guild !== w.phase.guild ? homeNeed($, await activeThreads($, w.link, home.guild,
    new Map([[w.room.home, 'home' as const]]), 'conversation'), 'the home channel\'s threads') ?? [] : []
  return [...(home ? [home.conversation] : []), ...threads.map(thread => thread.conversation), ...(w.phase.dm ? [w.phase.dm] : [])]
}
async function poll($: EngineInterface, isScheduled: boolean): Promise<void> {
  const w = watch
  if (!w || w.phase.kind === 'stopped' || w.isEnded) return
  try {
    if (w.link.health.kind === 'halt') throw new DiscordFailure(w.link.health)
    if (w.link.health.kind === 'wait' && w.link.health.until > await $.clock.now()) return
    if (w.phase.kind === 'starting') {
      const me = need(await whoAmI($, w.link))
      const {guild, conversation} = need(await roomOf($, w.link, w.room.channel))
      const since = await sinceOf($, 'since/' + prefix(w, me.id))
      const homeSince = w.room.home ? await sinceOf($, 'since/' + prefix(w, me.id) + '/home/' + w.room.home) : since
      const chatSince = w.room.chat ? await sinceOf($, 'since/' + prefix(w, me.id) + '/chat/' + w.room.chat) : since
      w.phase = {kind: 'watching', me, guild, roomChannel: conversation, since, isSwept: false, homeSince, chatSince}
    }
    if (!await holdLease($, w, w.phase.me)) {
      w.leaseTicks = 0
      w.presence?.stop()
      w.presence = undefined
      return
    }
    if (isScheduled) w.leaseTicks++
    if (w.leaseTicks >= 2 && !w.presence) w.presence = holdPresence($, w.link.token, isDmOn(w.room), event => onGateway($, event))
    const active = need(await activeThreads($, w.link, w.phase.guild, parentsOf(w.room)))
    const chat = w.room.chat ? homeNeed($, await chatOf($, w.link, w.room.chat), 'the chat channel') : undefined
    const chatPlaces = chat?.guild === w.phase.guild ? [chat.conversation] : []
    const conversations = [...new Map([w.phase.roomChannel, ...active.map(thread => thread.conversation), ...chatPlaces, ...await homePlaces($, w),
      ...[...w.convs.values()].map(conv => conv.conversation)].map(conv => [conv.id, conv])).values()]
    const held = roomSlot()
    if (held) {
      for (const item of held.batch.items) if (!conversations.some(conv => conv.id === item.conversation.id)) conversations.push(item.conversation)
    }
    if (!w.phase.isSwept) {
      const root = 'cp/' + prefix(w, w.phase.me.id) + '/'
      const now = await $.clock.now()
      for (const key of await $.store.keys()) {
        // Late-reply records an older ask kept; nothing reads them now.
        if (key.startsWith('ask-seen/')) {
          await $.store.delete(key)
          continue
        }
        if (!key.startsWith(root)) continue
        const cp = checkpointOf(await $.store.get(key))
        if (!cp) continue
        const age = now - mintedAt(cp.cursor)
        if (age > FORGET_MS) {
          const floorKey = pruneKey(w, w.phase.me.id)
          const prior = await $.store.get(floorKey)
          const floor = timeSnowflake(now)
          if (typeof prior !== 'string' || !asSnowflake(prior) || isNewer(floor, prior as Snowflake)) await $.store.set(floorKey, floor)
          await $.store.delete(key)
          continue
        }
        const id = asSnowflake(key.slice(root.length))
        if (!id || age > SWEEP_MS || conversations.some(conversation => conversation.id === id)) continue
        const result = await threadOf($, w.link, id, parentsOf(w.room))
        if (result.kind === 'halt' && result.scope === 'conversation') {
          conversations.push({id, name: cp.name, place: cp.place ?? 'room', isThread: true})
          continue
        }
        if (result.kind === 'error') {
          if (result.status === 404) {
            await $.store.delete(key)
            $.ui.log('fleet-room: deleted thread ' + id + '; checkpoint dropped.')
          } else $.ui.log('fleet-room: could not read thread ' + id + '; continuing other threads.')
          continue
        }
        const thread = need(result)
        if (thread) conversations.push(thread.conversation)
      }
      w.phase.isSwept = true
    }
    for (const conversation of conversations) {
      let conv = w.convs.get(conversation.id)
      try {
        conv ??= await load($, w, conversation)
        const result = need(await messagesAfter($, w.link, conversation.id, conv.head.cursor))
        // Read after the fetch: an ask that registered while Discord answered still covers what the answer holds.
        const coverage = await coverageIn($, w, conversation, true)
        let isGap = result.gap
        for (const run of runsOf(result.messages, coverage)) {
          absorb(w, conv, run.messages, isGap, run.isDelivered)
          isGap = false
        }
        if (result.gap) $.ui.log('fleet-room: history gap in thread ' + conversation.id + '; older mentions omitted'
          + (isTalkOnly(conv.head) ? ', thread is talk-only.' : '.'))
        await persist($, w, conv)
      } catch (error) {
        if (!(error instanceof DiscordFailure)) throw error
        if (error.outcome.kind === 'error') {
          if (error.outcome.status === 404 && conversation.isThread) {
            const key = checkpointKey(w, w.phase.me.id, conversation.id)
            if (await $.store.get(key) !== undefined) {
              await $.store.delete(key)
              $.ui.log('fleet-room: deleted thread ' + conversation.id + '; checkpoint dropped.')
            }
            w.convs.delete(conversation.id)
          } else $.ui.log('fleet-room: could not read thread ' + conversation.id + '; continuing other threads.')
          continue
        }
        if (error.outcome.kind !== 'halt' || error.outcome.scope !== 'conversation') throw error
      }
    }
    await submitNext($)
  } catch (error) {
    if (error instanceof DiscordFailure) {
      if (error.outcome.kind === 'halt' && error.outcome.scope === 'room') stop($, w, error.outcome.why)
      return
    }
    throw error
  }
}
export async function roomCompose($: EngineInterface): Promise<{ wake: Batch, text: string } | undefined> {
  const w = watch
  if (!w || w.phase.kind !== 'watching' || w.leaseTicks < 2) return undefined
  if (![...w.convs.values()].some(conv => conv.pending.length > 0) || !await canReply($, w.room)) return undefined
  const candidates: Candidate[] = []
  let isWhole = true
  for (const conv of w.convs.values()) {
    const candidate = await screen($, w, conv)
    await persist($, w, conv)
    const read = candidate.pending.length ? await readBack($, w, conv) : {unread: [], isWhole: true}
    if (!read.isWhole) isWhole = false
    candidates.push({...candidate, unread: read.unread, leftOut: read.leftOut, isShort: read.isShort})
  }
  const batch = compose(candidates, 'w-' + crypto.randomUUID())
  if (!batch) return undefined
  const text = wakeText(w.room, w.phase.me, batch).replaceAll(w.link.token, '[redacted]')
  if (batch.mode === 'act' && isWhole && w.room.wakeCommand && await isTaken($, w.room.wakeCommand, batch.marker, text)) {
    try { await settleTaken($, w, batch) } catch { $.ui.log(SETTLE_FAILED.discord) }
    return undefined
  }
  isPostLost = false
  return {wake: batch, text}
}
/** Runs the wake command with a wake's text on stdin. Exit 0 takes the wake; any other end leaves it to the session. */
async function isTaken($: EngineInterface, command: string, marker: string, text: string): Promise<boolean> {
  try {
    const path = expandHome(command, await $.env.get('HOME') || await $.env.get('USERPROFILE'))
    const {exitCode} = await $.process.run([path], {stdin: text, timeoutMs: WAKE_COMMAND_MS})
    $.ui.log('fleet-room: the wake command ' + (exitCode === 0 ? 'took ' : 'left (exit ' + exitCode + ') ') + marker + '.', {to: 'debug'})
    return exitCode === 0
  } catch {
    $.ui.log('fleet-room: the wake command could not start or ran out of time; the wake goes to the session.')
    return false
  }
}
/**
 * Settles a batch the wake command took. A /clear while it ran may have started a new watch that read the same messages or is
 * reading them now, so its conversations move past them too.
 */
async function settleTaken($: EngineInterface, w: Watch, batch: Batch): Promise<void> {
  await settle($, w, batch)
  if (!watch || watch === w) return
  for (const {conversation, answered} of batch.items) {
    const conv = watch.convs.get(conversation.id)
    if (conv && isNewer(answered.cursor, conv.head.cursor)) conv.head = answered
  }
  await settle($, watch, batch)
}
async function settle($: EngineInterface, w: Watch, batch: Batch, only?: Snowflake): Promise<void> {
  for (const item of batch.items) {
    if (only !== undefined && item.conversation.id !== only) continue
    const conv = w.convs.get(item.conversation.id)
    if (!conv) continue
    const prior = {pending: conv.pending, read: conv.read}
    conv.pending = conv.pending.filter(pending => isNewer(pending.message.id, item.answered.cursor))
    if (!conv.read || isNewer(item.answered.cursor, conv.read)) conv.read = item.answered.cursor
    try {
      await screen($, w, conv)
      await persist($, w, conv)
    } catch (error) { Object.assign(conv, prior); throw error }
  }
}
export async function answered($: EngineInterface, conversation: Snowflake): Promise<void> {
  const w = watch
  if (w) stopTyping(w, conversation)
  const held = roomSlot()
  if (w && held?.kind === 'running') await settle($, w, held.batch, conversation)
}
const talkBatch = (): Batch | undefined => {
  const w = watch
  const held = roomSlot()
  if (!w || !held || held.batch.mode !== 'talk') return undefined
  return held.batch.items.some(item => {
    const conv = w.convs.get(item.conversation.id)
    return !conv?.head.operatorPosted
  }) ? held.batch : undefined
}
export const isTalkTurn = (): boolean => talkBatch() !== undefined
export const guard = (e: ToolCallInput): string | undefined => (watch?.restoring || isTalkTurn()) && (e.agentId !== undefined || e.tool !== TOOL) ? TALK_DENY : undefined
export const postScope = (target: Snowflake | 'new topic'): string | undefined => {
  if (watch?.restoring) return 'fleet-room is restoring its wake scope; retry after session start succeeds.'
  const batch = talkBatch()
  return batch && (target === 'new topic' || !batch.items.some(item => item.conversation.id === target))
    ? 'A talk-only wake may post only in its own threads and cannot start a topic; the operator must post there first.' : undefined
}
