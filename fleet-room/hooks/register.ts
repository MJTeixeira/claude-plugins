import type { EngineInterface, Register, SessionAppendInput, Timer, ToolCallInput } from 'claude-code'
import { activeThreads, capHistory, chatOf, dmWith, DiscordFailure, homeOf, need, newest, openLink, roomOf, send, startThread, threadOf, whoAmI } from './discord'
import type { Link } from './discord'
import { briefsPrompted, resumeBriefs } from './briefs'
import { chatsTool, humanPrompted, isCodexAvailable, pairTool, resumeLocal, sendTool } from './local'
import { asSnowflake, capOf, capVerdict, expandHome, isDmOn, setupOf, tailBots, THREAD_LOOP_CAP, tokenIn } from './room'
import type { Conversation, Room, Setup, TokenSource } from './room'
import { answered, guard, parentsOf, postScope, registerPost, restorePost, roomEnded, startWatch } from './watch'
import { conversationEnded, targetedIn, turnEnded, turnStarted } from './wake'
import {ask, asksEnded, asksPrompted, loadReachable, resumeAsks} from './ask'
import {keepParticipants} from './participants'

const TOOL = 'mcp__fleet-room__post'
const ASK_TOOL = 'mcp__fleet-room__ask'
export const LOADED_VERSION = '0.13.2'
const CACHE_ROOT = /^(.*)[/\\]cache[/\\]([^/\\]+)[/\\]([^/\\]+)[/\\][^/\\]+$/
const CODEX_TOOLS = [
  {name: 'codex_chats', description: 'List the Codex app chats on this machine that work in this session’s project folder (all: true lists every folder): UUID, title, folder, last activity, last user message. Propose one to the owner; pair only after the owner confirms.',
    inputSchema: {type: 'object', properties: {all: {type: 'boolean', description: 'List chats in every folder, codex exec runs included.'}}, additionalProperties: false}},
  {name: 'codex_pair', description: 'Pair this session with the Codex app chat the owner confirmed, by UUID, and send it an intro saying how to message this session. Never pair a chat the owner did not confirm.',
    inputSchema: {type: 'object', properties: {thread: {type: 'string', minLength: 36, maxLength: 36, description: 'The chat UUID from codex_chats.'}}, required: ['thread'], additionalProperties: false}},
  {name: 'codex_send', description: 'Send a message to the paired Codex app chat: a question, a request, an answer, or a note that something is done.',
    inputSchema: {type: 'object', properties: {text: {type: 'string', minLength: 1, maxLength: 8_000, description: 'What to say to Codex.'}}, required: ['text'], additionalProperties: false}},
] as const
const KEEP_MS = 5_000
const HUMAN_ORIGINS: readonly string[] = ['composer', 'bridge', 'sdk']
const SCRUB_NOTICE = '[fleet-room removed an unreadable transcript row to protect credentials]'

type Configured = {link: Link, room: Room, tokenPaths: readonly string[]}
let configured: Configured | undefined
/**
 * The id of the session a /clear or an in-process /resume ended, until the tools and the watch are up again under the
 * next one. Both go on under a new session id with no `session.start` (SessionEndInput's `reason` and `sessionId`).
 */
let clearedFrom: string | undefined
let rebinding: Promise<void> | undefined
/** The room whose post and ask tools this session registered, and whether it registered the Codex tools. */
let keptRoom: Room | undefined
let isCodexKept = false
let keeper: Timer | undefined
let keeping: Promise<void> | undefined
async function registerCodex($: EngineInterface): Promise<void> {
  for (const tool of CODEX_TOOLS) await $.tool.register({...tool, isDeferred: true})
}
/**
 * No event tells a mod the engine dropped its tools, so a group no longer fully listed registers again. Only a missing
 * one does, since another mod's registration may be what dropped it.
 */
async function keepTools($: EngineInterface): Promise<void> {
  const listed = new Set((await $.tool.list()).map(tool => tool.name))
  const missing = [TOOL, ASK_TOOL].filter(tool => !listed.has(tool))
  if (keptRoom && missing.length) await restorePost($, keptRoom, missing)
  if (isCodexKept && CODEX_TOOLS.some(tool => !listed.has('mcp__fleet-room__' + tool.name))) await registerCodex($)
}
/** One check runs at a time, so a list or register that never answers holds back only later checks. */
function keepTick($: EngineInterface): void {
  keeping ??= keepTools($).catch(() => { $.ui.log('fleet-room: could not check its tools; the next check retries.', {to: 'debug'}) })
    .finally(() => { keeping = undefined })
}
function keep($: EngineInterface): void {
  keeper?.cancel()
  keeper = $.clock.every(KEEP_MS, () => keepTick($))
}
const tokenOf = async ($: EngineInterface, source: TokenSource): Promise<{token?: string, paths: string[]}> => {
  const paths: string[] = []
  if (source.file) {
    const home = await $.env.get('HOME') || await $.env.get('USERPROFILE')
    const expanded = expandHome(source.file, home)
    const normalized = expanded.replaceAll('\\', '/')
    paths.push(source.file, expanded)
    if (home && normalized.startsWith(home.replaceAll('\\', '/') + '/')) {
      const relative = normalized.slice(home.length)
      paths.push('~' + relative, '$HOME' + relative, '${HOME}' + relative)
    }
    try {
      const token = tokenIn(await $.fs.read(expanded))
      if (token) return {token, paths}
    } catch { /* Missing or unreadable token files fall back to the sensitive option. */ }
  }
  return {token: source.inline, paths}
}
/** The configured places a thread lookup searches, as a refusal names them. */
const placesOf = (room: Room): string => {
  const places = ['the room', ...room.home ? ['the home channel'] : [], ...room.chat ? ['fleet-chat'] : []]
  return places.length > 1 ? places.slice(0, -1).join(', ') + ' or ' + places.at(-1) : places[0]!
}
const targetOf = async ($: EngineInterface, config: Configured, thread: string): Promise<Conversation | {refused: string}> => {
  const {link, room} = config
  const id = asSnowflake(thread)
  const meta = need(await roomOf($, link, room.channel))
  if (id === room.channel) return meta.conversation
  if (room.chat && id === room.chat) {
    const chat = need(await chatOf($, link, room.chat))
    return chat.guild === meta.guild ? chat.conversation : {refused: 'The chat channel must share the room server.'}
  }
  const home = room.home && (id === undefined || id === room.home) ? need(await homeOf($, link, room.home)) : undefined
  if (home && id === room.home) return home.conversation
  if (id) {
    const found = need(await threadOf($, link, id, parentsOf(room)))?.conversation
    if (found) return found
    if (!isDmOn(room)) return {refused: 'That id is not a thread of ' + placesOf(room) + '.'}
    const dm = need(await dmWith($, link, room.operator))
    return dm.id === id ? dm : {refused: 'That id is not a thread of ' + placesOf(room) + ', nor the operator\'s direct messages.'}
  }
  const active = [...need(await activeThreads($, link, meta.guild, parentsOf(room))),
    ...home && home.guild !== meta.guild ? need(await activeThreads($, link, home.guild, new Map([[home.conversation.id, 'home' as const]]), 'conversation')) : []]
  const matches = active.filter(item => item.conversation.name === thread)
  return matches.length === 1 ? matches[0]!.conversation : {refused: matches.length > 1 ? 'More than one thread has that name; use its id.'
    : 'No active thread by that name in ' + placesOf(room) + '. Active: ' + (active.map(item => item.conversation.name).join(', ') || 'none')}
}
const post = async ($: EngineInterface, config: Configured, raw: Record<string, unknown>): Promise<{result: string} | {deny: string}> => {
  const {link, room} = config
  if (typeof raw.text !== 'string' || !raw.text.trim() || raw.text.length > 8_000
    || (raw.thread === undefined) === (raw.topic === undefined)) return {deny: 'Give text and exactly one of thread or topic.'}
  const topic = raw.topic
  const thread = raw.thread
  if ((topic !== undefined && (typeof topic !== 'string' || !topic.trim() || topic.length > 100))
    || (thread !== undefined && (typeof thread !== 'string' || !thread.trim() || thread.length > 100))) return {deny: 'Thread or topic must be a nonempty string of at most 100 characters.'}
  const early = topic !== undefined ? postScope('new topic') : undefined
  if (early) return {deny: early}
  if (raw.text.includes(link.token) || (typeof topic === 'string' && topic.includes(link.token))) return {deny: 'Refused credential-bearing text.'}
  try {
    const me = need(await whoAmI($, link))
    let target: Conversation | {refused: string}
    if (typeof topic === 'string') {
      need(await roomOf($, link, room.channel))
      target = need(await startThread($, link, room.channel, topic.trim()))
    } else target = await targetOf($, config, (thread as string).trim())
    if ('refused' in target) return {deny: target.refused.replaceAll(link.token, '[redacted]')}
    const scope = postScope(target.id)
    if (scope) return {deny: scope}
    const recent = need(await newest($, link, target.id, messages => capHistory(THREAD_LOOP_CAP, messages)))
    const verdict = capVerdict(room, me, recent)
    if (!verdict.ok) return {deny: verdict.why}
    const posted = need(await send($, link, target.id, raw.text, THREAD_LOOP_CAP - tailBots(recent)))
    await answered($, target.id)
    return {result: ((topic ? 'Started' : 'Posted to') + ' "' + target.name + '" (' + target.id + ') as ' + me.name
      + (posted.length > 1 ? ' in ' + posted.length + ' messages.' : '.')).replaceAll(link.token, '[redacted]')}
  } catch (error) {
    return {deny: error instanceof DiscordFailure ? error.outcome.why : 'fleet-room failed while posting; text may already be posted. Tell the operator before repeating it.'}
  }
}
export const scrubbed = (e: SessionAppendInput, token: string): SessionAppendInput => {
  try {
    const replace = (value: unknown): unknown => typeof value === 'string' ? value.replaceAll(token, '[redacted]')
      : Array.isArray(value) ? value.map(replace) : value !== null && typeof value === 'object'
        ? Object.fromEntries(Object.entries(value).map(([key, value]) => [key, replace(value)])) : value
    return {...e, message: replace(e.message) as SessionAppendInput['message']}
  } catch {
    return closedRow(e)
  }
}
export const closedRow = (e: SessionAppendInput): SessionAppendInput => ({...e, message: {...e.message,
  content: e.message.content.map(block => block.type === 'tool_result' ? {...block, content: SCRUB_NOTICE} : {type: 'text', text: SCRUB_NOTICE}),
}})
const GUARDED_TOOLS = ['Read', 'Bash', 'PowerShell', 'Glob', 'Grep']
const escaped = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const stringsIn = (value: unknown): string[] => typeof value === 'string' ? [value]
  : Array.isArray(value) ? value.flatMap(stringsIn) : value !== null && typeof value === 'object' ? Object.values(value).flatMap(stringsIn) : []
/**
 * Refuses a file tool whose own arguments (not its description) name the token file: one of its path spellings,
 * a glob in a path under the file's folder, or its basename beside that folder (`cd ~/secrets && cat room.env`).
 */
const credentialGuard = (e: ToolCallInput, paths: readonly string[]): string | undefined => {
  if (!GUARDED_TOOLS.includes(e.tool)) return undefined
  const {tool, tool_use_id, agentId, requestMeta, consent, description, ...args} = e as Record<string, unknown>
  const input = stringsIn(args).join('\n').replaceAll('\\', '/')
  return paths.some(path => {
    const normalized = path.replaceAll('\\', '/')
    const cut = normalized.lastIndexOf('/')
    if (input.includes(normalized)) return true
    if (cut <= 0) return false
    const directory = normalized.slice(0, cut)
    return new RegExp(escaped(directory + '/') + '[^/\\s\'"]*[*?]').test(input)
      || (input.includes(directory) && input.includes(normalized.slice(cut + 1)))
  }) ? 'fleet-room protects its bot token file from model tools.' : undefined
}
async function startRoom($: EngineInterface, setup: Setup, ended?: string): Promise<void> {
  if (setup.kind === 'idle') { $.ui.log('fleet-room: idle (' + setup.why + ').', {to: 'debug'}); return }
  const {token, paths} = await tokenOf($, setup.token)
  if (!token) { $.ui.log('fleet-room: idle (no bot token).', {to: 'debug'}); return }
  for (const problem of setup.problems) $.ui.log('fleet-room: ' + problem)
  configured = {link: openLink(token), room: setup.room, tokenPaths: paths}
  void keepParticipants($, setup.room, configured.link)
  if (setup.room.chat) {
    try { await loadReachable($, setup.room, configured.link) } catch { $.ui.log('fleet-room: could not name the fleet bots; ask lists them by id.', {to: 'debug'}) }
  }
  try { await resumeAsks($, setup.room, configured.link) } catch { $.ui.log('fleet-room: could not resume open asks; their replies go to the listener.') }
  await registerPost($, setup.room)
  keptRoom = setup.room
  keep($)
  if (await $.env.get('FLEET_ROOM') === '1') await startWatch($, setup.room, configured.link, ended)
}
async function startLocal($: EngineInterface, cap: number, ended?: string): Promise<void> {
  if (!await isCodexAvailable($)) return
  await registerCodex($)
  isCodexKept = true
  keep($)
  try { await resumeLocal($, cap, ended) } catch { $.ui.log('fleet-room: local Codex mode did not start.') }
}
/** The brief folder runs only where the `briefs` option is on, so a session never set up for it ignores the folder. */
async function startBriefs($: EngineInterface, options: Record<string, unknown>, ended?: string): Promise<void> {
  if (options.briefs !== true) return
  try { await resumeBriefs($, capOf(options), ended) } catch { $.ui.log('fleet-room: the brief folder did not start.') }
}
/**
 * Brings the tools and the watch up again after a /clear or an in-process /resume, which end the session without a
 * `session.start` for the next one. Waits until the session id has moved on; a rejected registration leaves it for the next turn to retry.
 */
function rebind($: EngineInterface, options: Record<string, unknown>, setup: Setup): Promise<void> {
  rebinding ??= (async () => {
    const from = clearedFrom
    if (from === undefined || await $.session.id() === from) return
    await startLocal($, capOf(options), from)
    await startBriefs($, options, from)
    await startRoom($, setup, from)
    clearedFrom = undefined
  })().catch(() => { $.ui.log('fleet-room: could not start again after the session changed; the next turn retries.', {to: 'debug'}) })
    .finally(() => { rebinding = undefined })
  return rebinding
}
const versionIn = (text: string): string | undefined => {
  try {
    const parsed = JSON.parse(text) as {version?: unknown}
    return parsed !== null && typeof parsed === 'object' && typeof parsed.version === 'string' && parsed.version.trim() !== ''
      ? parsed.version.trim() : undefined
  } catch {
    return undefined
  }
}
export const cachedInstall = (root: string, recordText: string): {installPath?: string, version?: string} | undefined => {
  const cached = CACHE_ROOT.exec(root.replace(/[/\\]+$/, ''))
  if (!cached) return undefined
  try {
    const record = JSON.parse(recordText) as {plugins?: Record<string, Array<{installPath?: unknown, version?: unknown}>>}
    const entry = record?.plugins?.[cached[3]! + '@' + cached[2]!]?.[0]
    if (!entry || typeof entry !== 'object') return undefined
    const installPath = typeof entry.installPath === 'string' && entry.installPath.trim() !== '' ? entry.installPath.trim().replace(/[/\\]+$/, '') : undefined
    const version = typeof entry.version === 'string' && entry.version.trim() !== '' ? entry.version.trim() : undefined
    return {installPath, version}
  } catch {
    return undefined
  }
}
async function installedVersion($: EngineInterface): Promise<string | undefined> {
  const dir = $.plugin.root.replace(/[/\\]+$/, '')
  let own: string | undefined
  try { own = versionIn(await $.fs.read(dir + '/.claude-plugin/plugin.json')) } catch {}
  if (own !== undefined && own !== LOADED_VERSION) return own
  // Git marketplaces copy each update into a new cache/<marketplace>/<plugin>/<version> folder while $.plugin.root stays on the loaded one.
  const cached = CACHE_ROOT.exec(dir)
  if (cached) {
    try {
      const entry = cachedInstall(dir, await $.fs.read(cached[1]! + '/installed_plugins.json'))
      if (entry?.installPath) {
        const fromInstall = versionIn(await $.fs.read(entry.installPath + '/.claude-plugin/plugin.json').catch(() => ''))
        if (fromInstall !== undefined) return fromInstall
      }
      if (entry?.version) return entry.version
    } catch {}
  }
  return own
}
export const register: Register = (on, options) => {
  const setup = setupOf(options)
  let noticedVersion: string | undefined
  on('tool.call', async ($, e, next) => {
    const reason = guard(e) ?? (configured && credentialGuard(e, configured.tokenPaths))
    return reason ? {deny: reason} : next(e)
  }).catch(($, e, next) => next.called ? next(e) : {deny: 'fleet-room could not check this tool call safely.'})

  on('tool.call', {tool: TOOL}, async ($, e) => configured ? post($, configured, e) : {deny: 'fleet-room is not configured.'})
    .catch(() => ({deny: 'fleet-room failed while posting; text may already be posted. Tell the operator before repeating it.'}))
  on('tool.call', {tool: ASK_TOOL}, async ($, e) => configured ? ask($, configured.room, configured.link, e) : {deny: 'fleet-room is not configured.'})
    .catch(() => ({deny: 'fleet-room ask failed; check the thread before repeating.'}))

  on('session.start', async ($, e, next) => {
    const started = await next(e)
    clearedFrom = undefined
    await startLocal($, capOf(options))
    await startBriefs($, options)
    await startRoom($, setup)
    return started
  }).catch(($, e, next) => next(e))
  on('session.end', async ($, e, next) => {
    if (e.reason !== 'clear' && e.reason !== 'resume') {
      try { await asksEnded($) } catch { $.ui.log('fleet-room: could not end open asks cleanly; a file left live expires on its own.', {to: 'debug'}) }
      return next(e)
    }
    clearedFrom = e.sessionId
    try {
      await roomEnded($)
      await conversationEnded($)
    } catch { $.ui.log('fleet-room: could not let go of the ended session cleanly.', {to: 'debug'}) }
    try { await asksEnded($) } catch { $.ui.log('fleet-room: could not end open asks cleanly; a file left live expires on its own.', {to: 'debug'}) }
    const result = await next(e)
    $.clock.after(0, () => { void rebind($, options, setup) })
    return result
  }).catch(($, e, next) => next(e))
  on('tool.call', {tool: 'mcp__fleet-room__codex_chats'}, async ($, e) => chatsTool($, e))
    .catch(() => ({deny: 'fleet-room could not list Codex chats.'}))
  on('tool.call', {tool: 'mcp__fleet-room__codex_pair'}, async ($, e) => pairTool($, capOf(options), e))
    .catch(() => ({deny: 'fleet-room could not pair the Codex chat.'}))
  on('tool.call', {tool: 'mcp__fleet-room__codex_send'}, async ($, e) => sendTool($, e))
    .catch(() => ({deny: 'fleet-room failed while sending to Codex; the message may already be queued. Tell the owner before repeating it.'}))
  on('prompt.submit', async ($, e, next) => {
    if (HUMAN_ORIGINS.includes(e.origin.kind)) {
      await humanPrompted($)
      await briefsPrompted($)
      await asksPrompted($)
    }
    const targeted = targetedIn(e.text)
    if (targeted) {
      const sessionId = await $.session.id()
      if (targeted.target !== sessionId) {
        return {drop: 'targeted brief for another session'}
      }
    }
    return next(e)
  }).catch(($, e, next) => next(e))
  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) {
      if (clearedFrom !== undefined) await rebind($, options, setup)
      const installed = await installedVersion($)
      if (installed !== undefined && installed !== LOADED_VERSION && installed !== noticedVersion) {
        noticedVersion = installed
        $.ui.log('fleet-room ' + installed + ' is installed; this session runs ' + LOADED_VERSION + '. Run /reload-plugins to load it.')
      }
    }
    await turnStarted($, e)
    return next(e)
  }).catch(($, e, next) => next(e))
  on('turn.complete', async ($, e, next) => { const ended = await next(e); await turnEnded($, e); return ended }).catch(($, e, next) => next(e))
  on('session.append', ($, e, next) => {
    if (!configured) return next(e)
    return next(scrubbed(e, configured.link.token))
  }).catch(($, e, next) => next.called ? next(e) : next(closedRow(e)))
}
