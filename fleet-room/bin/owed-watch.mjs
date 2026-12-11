// The open-ask watcher: notices when a fleet bot owes another a reply or a PR merge in the room, nudges, escalates, and writes owed.json.
// One-shot: a timer runs `node owed-watch.mjs --token-file <file> --channels <id,id> --fleet <ids> --escalate <id> ...` each minute on one box.
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const API = 'https://discord.com/api/v10'
const USER_AGENT = 'DiscordBot (https://github.com/MJTeixeira/claude-plugins, 0.12.0)'
const PAGE = 100
const MINUTE = 60_000
const LOCK_MAX = 10 * MINUTE
const RETRY_MAX_S = 5
/** Discord application flags GATEWAY_MESSAGE_CONTENT (1 << 18) and GATEWAY_MESSAGE_CONTENT_LIMITED (1 << 19). */
const MESSAGE_CONTENT = (1 << 18) | (1 << 19)
const DONE = new Set(['MERGED', 'CLOSED'])
const PR_STATES = new Set(['OPEN', 'MERGED', 'CLOSED'])
const KINDS = new Set(['reply', 'pr'])
const STAGES = new Set(['open', 'nudged', 'escalated'])
const SNOWFLAKE = /^\d{1,20}$/
const PR_LINK = /https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)/g
export const ACTION = 'answer in the thread, or close the PR'
const USAGE = 'usage: owed-watch.mjs --token-file <file> --channels <id,id> --fleet <ids> --escalate <id> [--posts-only <ids>] [--operator <id>]'
  + ' [--names <id=name,...>] [--state <path>] [--nudge-min 30] [--escalate-min 120]'

/** The PR links in a message's text, once each, every state `unknown` until gh answers. */
export const prsIn = content => {
  const prs = new Map()
  for (const [, owner, repo, number] of String(content).matchAll(PR_LINK)) {
    const url = 'https://github.com/' + owner + '/' + repo + '/pull/' + number
    if (!prs.has(url)) prs.set(url, { url, number: Number(number), repo, state: 'unknown' })
  }
  return [...prs.values()]
}

/** The verbs that make a sentence a request when they start it. Words that reports use as nouns (check, deploy, fix, review) are left out. */
const REQUEST_VERBS = new Set(['add', 'answer', 'approve', 'close', 'confirm', 'decide', 'investigate', 'let', 'look', 'merge', 'rebase', 'reply',
  'restart', 'send', 'share', 'tell', 'verify'])

/**
 * Whether a message asks something. Its text, without mentions, links and code, holds a question mark, the word "please" or "kindly",
 * or a sentence that starts with a request verb, unless the verb is a `Word:` heading.
 */
/** Text without what it quotes: a span in straight or curly double quotes on one line, a `>` line, and a `>>>` block to the end. */
const unquoted = content => String(content).replace(/^>>> [\s\S]*/m, ' ').replace(/^> .*$/gm, ' ').replace(/"[^"\n]*"|“[^”\n]*”/g, ' ')

const mentionIds = text => new Set([...text.matchAll(/<@!?(\d+)>/g)].map(match => match[1]))

/**
 * The ids a message addresses: its mentions, less those written only inside quoted text, which are someone else's words.
 * A mention the text never writes, such as a reply's ping, stays.
 */
const addressed = message => {
  const written = mentionIds(String(message.content))
  const outside = mentionIds(unquoted(message.content))
  return new Set(message.mentions.filter(id => !written.has(id) || outside.has(id)))
}

export const asks = content => {
  const text = unquoted(content).replace(/```[\s\S]*?```|`[^`\n]*`/g, ' ').replace(/https?:\/\/\S+/g, ' ').replace(/<@[!&]?\d+>/g, ' ')
  if (text.includes('?') || /\b(please|kindly)\b/i.test(text)) return true
  return text.split(/[.!;\n]+/).some(sentence => {
    const start = /^[\s\-*>\d),:]*([a-z']+)(:?)/i.exec(sentence)
    return Boolean(start) && !start[2] && REQUEST_VERBS.has(start[1].toLowerCase())
  })
}

/** An item's key:`<thread>:<owner id>:<waiter id>:<kind>`. One item per key. */
export const keyOf = item => item.thread + ':' + item.owner + ':' + item.waiter + ':' + item.kind

const clock = iso => iso.slice(11, 16) + ' UTC'
const age = ms => ms >= 60 * MINUTE ? Math.floor(ms / (60 * MINUTE)) + ' h' : Math.floor(ms / MINUTE) + ' min'
const at = id => '<@' + id + '>'
const pending = item => item.prs.filter(pr => !DONE.has(pr.state))
const labels = item => pending(item).map(pr => pr.repo + '#' + pr.number).join(', ')
const links = item => pending(item).map(pr => pr.url).join(' ')

const nudge = item => ({
  content: item.kind === 'pr'
    ? at(item.owner) + ' ' + at(item.waiter) + ': ' + labels(item) + (pending(item).length > 1 ? ' wait' : ' waits') + ' on ' + at(item.owner)
      + ' since ' + clock(item.since) + ': ' + links(item)
    : at(item.owner) + ' owes ' + at(item.waiter) + ' a reply here since ' + clock(item.since) + '.',
  users: [item.owner, item.waiter],
})
const escalation = (item, config, now) => ({
  content: at(config.escalate) + ' escalated: ' + at(item.owner) + ' owes ' + at(item.waiter) + ' '
    + (item.kind === 'pr' ? 'a merge of ' + labels(item) : 'a reply here') + ' since ' + clock(item.since) + ' (' + age(now - Date.parse(item.since)) + ')'
    + (item.kind === 'pr' ? ': ' + links(item) : '.'),
  users: [config.escalate],
})

/**
 * An item's stages. The first row whose `from` holds the item's stage and whose wait has passed moves it, with one post;
 * an item already past the escalation wait escalates without a nudge first.
 */
export const TRANSITIONS = [
  { from: ['open', 'nudged'], to: 'escalated', after: config => config.escalateMin, post: escalation },
  { from: ['open'], to: 'nudged', after: config => config.nudgeMin, post: nudge },
]

/**
 * The pure core. `ledger` is `{items, cursors, startedAt}`. `messages` are the new messages, oldest first:
 * `{id, conversation, guild, author, mentions, content, at}` with ids as strings. A message older than `startedAt` only moves its
 * conversation's cursor. `prState` maps a PR url to `OPEN`, `MERGED`, `CLOSED` or `unknown`. Returns the next ledger and the posts to
 * make, each naming the stage it moved its item from so a failed post can put it back.
 */
export const fold = (ledger, messages, now, prState, config) => {
  const stateOf = pr => prState[pr.url] ?? pr.state
  const items = new Map(ledger.items.map(item => [item.key, { ...item, prs: item.prs.map(pr => ({ ...pr, state: stateOf(pr) })) }]))
  const cursors = { ...ledger.cursors }
  const started = Date.parse(ledger.startedAt)
  const fleet = new Set(config.fleet)
  const postsOnly = new Set(config.postsOnly ?? [])
  const listens = id => fleet.has(id) && !postsOnly.has(id) && id !== config.self && id !== config.operator
  for (const message of messages) {
    const place = message.conversation
    if (!cursors[place] || BigInt(message.id) > BigInt(cursors[place])) cursors[place] = message.id
    if (Date.parse(message.at) < started) continue
    const closed = [...items.values()].filter(item => item.kind === 'reply' && item.owner === message.author && (item.thread === place || item.ask === place))
    const answered = new Set(closed.map(item => item.waiter))
    for (const item of closed) items.delete(item.key)
    const prs = prsIn(message.content).map(pr => ({ ...pr, state: stateOf(pr) }))
    if (prs.some(pr => !DONE.has(pr.state))) {
      for (const waiter of answered) {
        const item = { thread: place, guild: message.guild, owner: waiter, waiter: message.author, kind: 'pr' }
        const key = keyOf(item)
        const held = items.get(key)
        items.set(key, held && pending(held).length
          ? { ...held, prs: [...held.prs, ...prs.filter(pr => !held.prs.some(old => old.url === pr.url)).map(pr => ({ ...pr }))] }
          : { key, ...item, prs: prs.map(pr => ({ ...pr })), since: message.at, stage: 'open' })
      }
    }
    if (!listens(message.author) || !asks(message.content)) continue
    for (const id of addressed(message)) {
      if (!listens(id) || id === message.author || answered.has(id)) continue
      const item = { thread: place, guild: message.guild, owner: id, waiter: message.author, kind: 'reply' }
      const key = keyOf(item)
      if (!items.has(key)) items.set(key, { key, ...item, ask: message.id, prs: [], since: message.at, stage: 'open' })
    }
  }
  for (const item of items.values()) if (item.kind === 'pr' && item.prs.every(pr => DONE.has(pr.state))) items.delete(item.key)
  const posts = []
  for (const item of items.values()) {
    const waited = now - Date.parse(item.since)
    const step = TRANSITIONS.find(row => row.from.includes(item.stage) && waited >= row.after(config) * MINUTE)
    if (!step) continue
    posts.push({ conversation: item.thread, key: item.key, from: item.stage, to: step.to, ...step.post(item, config, now) })
    item.stage = step.to
  }
  return { ledger: { ...ledger, items: [...items.values()], cursors }, posts }
}

const ids = (flag, text) => {
  const list = String(text ?? '').split(',').map(id => id.trim()).filter(Boolean)
  for (const id of list) if (!SNOWFLAKE.test(id)) throw new Error(flag + ' holds "' + id + '", which is not a Discord id')
  return list
}
const minutes = (flag, text, fallback) => {
  if (text === undefined) return fallback
  const value = Number(text)
  if (!Number.isFinite(value) || value <= 0) throw new Error(flag + ' needs a positive number of minutes')
  return value
}
const FLAGS = new Set(['--token-file', '--channels', '--fleet', '--posts-only', '--operator', '--escalate', '--names', '--state', '--nudge-min', '--escalate-min'])

/** Reads the flags into a config, or throws with the reason. */
export const parseArgs = (argv, env) => {
  const flags = {}
  for (let i = 0; i < argv.length; i += 2) {
    if (!FLAGS.has(argv[i])) throw new Error('unknown argument ' + argv[i])
    if (argv[i + 1] === undefined) throw new Error(argv[i] + ' needs a value')
    flags[argv[i]] = argv[i + 1]
  }
  const home = path => path.replace(/^~(?=$|\/)/, env.HOME ?? '~')
  for (const flag of ['--token-file', '--channels', '--fleet', '--escalate']) if (!flags[flag]) throw new Error(flag + ' is required')
  const names = {}
  for (const pair of String(flags['--names'] ?? '').split(',').filter(Boolean)) {
    const [id, ...name] = pair.split('=')
    if (!SNOWFLAKE.test(id.trim()) || !name.join('=').trim()) throw new Error('--names needs id=name pairs, got "' + pair + '"')
    names[id.trim()] = name.join('=').trim()
  }
  const escalate = ids('--escalate', flags['--escalate'])
  const operator = ids('--operator', flags['--operator'])
  if (escalate.length !== 1 || operator.length > 1) throw new Error('--escalate and --operator take one id each')
  const nudgeMin = minutes('--nudge-min', flags['--nudge-min'], 30)
  const escalateMin = minutes('--escalate-min', flags['--escalate-min'], 120)
  if (escalateMin <= nudgeMin) throw new Error('--escalate-min must be more than --nudge-min')
  return { tokenFile: home(flags['--token-file']), channels: ids('--channels', flags['--channels']), fleet: ids('--fleet', flags['--fleet']),
    postsOnly: ids('--posts-only', flags['--posts-only']), operator: operator[0], escalate: escalate[0], names,
    state: home(flags['--state'] ?? '~/.fleet-room/owed.json'), nudgeMin, escalateMin }
}

/** The token in a `DISCORD_BOT_TOKEN=...` file, the shape fleet-room's own token file has. */
export const tokenIn = text => {
  for (const line of String(text).split(/\r?\n/)) {
    const match = /^\s*(?:export\s+)?DISCORD_BOT_TOKEN\s*=\s*(?:"([^"\r\n]*)"|'([^'\r\n]*)'|([^\s#]+))\s*(?:#.*)?$/.exec(line)
    if (match) return match[1] ?? match[2] ?? match[3]
  }
  return undefined
}

/** owed.json as the alert collector reads it: items with names and a thread link, and check.json `problems` for escalated items. */
export const stateFile = (ledger, now, nameOf) => {
  const items = ledger.items.map(item => ({ key: item.key, thread: item.thread, guild: item.guild,
    url: 'https://discord.com/channels/' + item.guild + '/' + item.thread, owner: { id: item.owner, name: nameOf(item.owner) },
    waiter: { id: item.waiter, name: nameOf(item.waiter) }, kind: item.kind, ...(item.ask ? { ask: item.ask } : {}), prs: item.prs,
    since: item.since, stage: item.stage }))
  const problems = items.filter(item => item.stage === 'escalated').map(item => ({ key: 'owed: ' + item.key, box: item.owner.name, check: 'owed',
    detail: item.owner.name + ' owes ' + item.waiter.name + ' a ' + (item.kind === 'pr' ? 'PR merge' : 'reply') + ' in ' + item.url + ' since ' + item.since,
    since: item.since, owner: item.owner.name, action: ACTION }))
  return { checkedAt: new Date(now).toISOString(), startedAt: ledger.startedAt, items, cursors: ledger.cursors, problems }
}

const isId = value => typeof value === 'string' && SNOWFLAKE.test(value)
const isTime = value => typeof value === 'string' && Number.isFinite(Date.parse(value))
const isPr = pr => pr && typeof pr.url === 'string' && Number.isInteger(pr.number) && typeof pr.repo === 'string'
  && (PR_STATES.has(pr.state) || pr.state === 'unknown')
const itemProblem = item => {
  if (!item || typeof item !== 'object') return 'an item is not an object'
  if (!isId(item.thread) || !isId(item.guild) || !isId(item.owner?.id) || !isId(item.waiter?.id)) return 'an item has a bad thread, guild, owner or waiter id'
  if (!KINDS.has(item.kind) || !STAGES.has(item.stage) || !isTime(item.since)) return 'an item has a bad kind, stage or since'
  if (!Array.isArray(item.prs) || !item.prs.every(isPr) || (item.ask !== undefined && !isId(item.ask))) return 'an item has bad prs or ask'
  if (item.key !== keyOf({ thread: item.thread, owner: item.owner.id, waiter: item.waiter.id, kind: item.kind })) return 'an item key is not <thread>:<owner>:<waiter>:<kind>'
  return undefined
}
/** The ledger in a parsed owed.json, or throws with the first thing wrong with it. */
export const ledgerOf = state => {
  if (!state || typeof state !== 'object' || !Array.isArray(state.items)) throw new Error('it holds no items list')
  if (!state.cursors || typeof state.cursors !== 'object' || Array.isArray(state.cursors)) throw new Error('it holds no cursors')
  for (const [place, cursor] of Object.entries(state.cursors)) if (!isId(place) || !isId(cursor)) throw new Error('cursor ' + place + ' = ' + JSON.stringify(cursor) + ' is not a Discord id')
  if (!isTime(state.startedAt) || !isTime(state.checkedAt)) throw new Error('startedAt or checkedAt is not a time')
  for (const item of state.items) {
    const problem = itemProblem(item)
    if (problem) throw new Error(problem)
  }
  return { items: state.items.map(item => ({ key: item.key, thread: item.thread, guild: item.guild, owner: item.owner.id, waiter: item.waiter.id,
    kind: item.kind, ...(item.ask ? { ask: item.ask } : {}), prs: item.prs, since: item.since, stage: item.stage })),
    cursors: state.cursors, startedAt: state.startedAt, checkedAt: state.checkedAt }
}
const writeAtomic = (path, value) => {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const temp = path + '.tmp-' + process.pid
  writeFileSync(temp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 })
  renameSync(temp, path)
}

/** Takes the runner lock beside the state file; false when another run holds a lock younger than 10 minutes. */
const takeLock = (path, time) => {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const body = JSON.stringify({ pid: process.pid, at: new Date(time).toISOString() }) + '\n'
  const create = () => {
    try {
      writeFileSync(path, body, { flag: 'wx', mode: 0o600 })
      return true
    } catch (err) {
      if (err.code === 'EEXIST') return false
      throw err
    }
  }
  if (create()) return true
  let held = Number.NaN
  try {
    held = Date.parse(JSON.parse(readFileSync(path, 'utf8')).at)
  } catch {
    // An unreadable lock has no time, so it counts as stale and is replaced below.
  }
  if (time - held < LOCK_MAX) return false
  rmSync(path, { force: true })
  return create()
}

class HttpError extends Error {
  constructor(method, path, status) {
    super(method + ' ' + path + ' answered HTTP ' + status)
    this.status = status
  }
}
const retryAfter = async response => {
  try {
    const body = await response.json()
    if (typeof body?.retry_after === 'number') return body.retry_after
  } catch {
    // A 429 with no JSON body falls back to the Retry-After header.
  }
  const header = response.headers?.get?.('retry-after')
  return header == null || !Number.isFinite(Number(header)) ? Number.POSITIVE_INFINITY : Number(header)
}
/** Discord's REST API. A 429 whose retry_after is 5 s or less is retried once after that wait; any other failure throws an HttpError. */
const discordOf = (fetch, token, sleep) => async (method, path, body) => {
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(API + path, { method, headers: { Authorization: 'Bot ' + token, 'User-Agent': USER_AGENT,
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    if (response.ok) return response.json()
    if (response.status === 429 && attempt === 0) {
      const wait = await retryAfter(response)
      if (wait <= RETRY_MAX_S) {
        await sleep(wait * 1000)
        continue
      }
    }
    throw new HttpError(method, path, response.status)
  }
}

/** gh's state for one PR, or undefined when gh fails. */
export const realGh = url => {
  try {
    return JSON.parse(execFileSync('gh', ['pr', 'view', url, '--json', 'state'], { encoding: 'utf8', timeout: 30_000, stdio: ['ignore', 'pipe', 'ignore'] })).state
  } catch {
    // A gh failure leaves the PR `unknown` and its item open; the next run asks again.
    return undefined
  }
}

/** Reads one conversation's messages after `after`, page by page (Discord returns the 100 oldest after the cursor, newest first). */
const readConversation = async (discord, id, after) => {
  const read = []
  for (;;) {
    const page = await discord('GET', '/channels/' + id + '/messages?after=' + after + '&limit=' + PAGE)
    const before = after
    for (const wire of page) {
      read.push(wire)
      if (BigInt(wire.id) > BigInt(after)) after = wire.id
    }
    if (page.length < PAGE || after === before) return read
  }
}

const run = async (config, token, { fetch, gh, time, log, sleep }) => {
  let status = 0
  let previous
  const names = new Map()
  if (existsSync(config.state)) {
    try {
      const saved = JSON.parse(readFileSync(config.state, 'utf8'))
      previous = ledgerOf(saved)
      for (const item of saved.items) for (const who of [item.owner, item.waiter]) names.set(who.id, who.name)
    } catch (err) {
      const bad = config.state + '.bad-' + new Date(time).toISOString().replaceAll(':', '-')
      try {
        renameSync(config.state, bad)
      } catch (moveErr) {
        log('owed-watch: ERROR: ' + config.state + ' is unreadable or invalid (' + err.message + ') and cannot be moved aside: ' + moveErr.message)
        return 1
      }
      log('owed-watch: ERROR: ' + config.state + ' is unreadable or invalid (' + err.message + '); moved it to ' + bad + ' and starting over as a first run')
      previous = undefined
      status = 1
    }
  }
  const discord = discordOf(fetch, token, sleep)
  const learn = user => { if (user?.id) names.set(user.id, user.global_name ?? user.username ?? user.id) }
  const places = new Map()
  let me
  try {
    me = await discord('GET', '/users/@me')
    const app = await discord('GET', '/applications/@me')
    if ((Number(app?.flags ?? 0) & MESSAGE_CONTENT) === 0) {
      log('owed-watch: the bot has no Message Content intent (application flags ' + app?.flags + '), so PR links would read as empty text;'
        + ' turn it on in the Developer Portal. Nothing was read.')
      return 2
    }
    for (const channel of config.channels) {
      const wire = await discord('GET', '/channels/' + channel)
      places.set(channel, { id: channel, guild: wire.guild_id, last: wire.last_message_id })
    }
    for (const guild of new Set([...places.values()].map(place => place.guild))) {
      const { threads } = await discord('GET', '/guilds/' + guild + '/threads/active')
      for (const thread of threads) if (config.channels.includes(thread.parent_id)) places.set(thread.id, { id: thread.id, guild: thread.guild_id ?? guild, last: thread.last_message_id })
    }
    if (previous) {
      const since = Date.parse(previous.checkedAt)
      for (const channel of config.channels) {
        let before
        for (;;) {
          const page = await discord('GET', '/channels/' + channel + '/threads/archived/public?limit=' + PAGE + (before ? '&before=' + encodeURIComponent(before) : ''))
          const threads = page.threads ?? []
          for (const thread of threads) {
            const archived = Date.parse(thread.thread_metadata?.archive_timestamp)
            if (!places.has(thread.id) && !(archived < since)) places.set(thread.id, { id: thread.id, guild: thread.guild_id ?? places.get(channel).guild, last: thread.last_message_id })
          }
          const oldest = threads.at(-1)?.thread_metadata?.archive_timestamp
          if (!page.has_more || !oldest || Date.parse(oldest) < since || oldest === before) break
          before = oldest
        }
      }
    }
  } catch (err) {
    log('owed-watch: Discord lookup failed, state kept: ' + err.message)
    return 1
  }
  config.self = me.id
  if (!previous) {
    const cursors = {}
    for (const place of places.values()) cursors[place.id] = place.last ?? '0'
    try {
      writeAtomic(config.state, stateFile({ items: [], cursors, startedAt: new Date(time).toISOString() }, time, id => id))
    } catch (err) {
      log('owed-watch: cannot write ' + config.state + ': ' + err.message)
      return 1
    }
    log('owed-watch: first run, ' + places.size + ' conversations seeded; nothing opens from earlier messages')
    return status
  }
  const gone = new Set()
  const itemThreads = new Set(previous.items.map(item => item.thread))
  for (const thread of itemThreads) {
    if (places.has(thread)) continue
    try {
      const wire = await discord('GET', '/channels/' + thread)
      places.set(thread, { id: thread, guild: wire.guild_id, last: wire.last_message_id })
    } catch (err) {
      if (err.status === 404) gone.add(thread)
      else {
        log('owed-watch: cannot look up thread ' + thread + ', its items kept: ' + err.message)
        status = 1
      }
    }
  }
  let messages = []
  for (const place of places.values()) {
    const after = previous.cursors[place.id] ?? '0'
    if (!place.last || BigInt(place.last) <= BigInt(after)) continue
    let read
    try {
      read = await readConversation(discord, place.id, after)
    } catch (err) {
      if (err.status === 404 && itemThreads.has(place.id)) gone.add(place.id)
      log('owed-watch: cannot read conversation ' + place.id + ', skipped this run with its cursor kept: ' + err.message)
      status = 1
      continue
    }
    for (const wire of read) {
      learn(wire.author)
      for (const user of wire.mentions ?? []) learn(user)
      messages.push({ id: wire.id, conversation: place.id, guild: place.guild, author: wire.author.id, mentions: (wire.mentions ?? []).map(user => user.id),
        content: wire.content ?? '', at: wire.timestamp })
    }
  }
  messages = messages.sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1))
  const ledger = { ...previous, items: previous.items.filter(item => !gone.has(item.thread)) }
  const urls = new Set([...messages.flatMap(message => prsIn(message.content).map(pr => pr.url)),
    ...ledger.items.filter(item => item.kind === 'pr').flatMap(item => pending(item).map(pr => pr.url))])
  const prState = {}
  for (const url of urls) {
    const state = await gh(url)
    prState[url] = PR_STATES.has(state) ? state : 'unknown'
  }
  const folded = fold(ledger, messages, time, prState, config)
  const nameOf = id => config.names[id] ?? names.get(id) ?? id
  try {
    writeAtomic(config.state, stateFile(folded.ledger, time, nameOf))
  } catch (err) {
    log('owed-watch: cannot write ' + config.state + ', so nothing was posted: ' + err.message)
    return 1
  }
  let failed = false
  for (const post of folded.posts) {
    try {
      await discord('POST', '/channels/' + post.conversation + '/messages', { content: post.content, allowed_mentions: { users: post.users } })
    } catch (err) {
      const item = folded.ledger.items.find(held => held.key === post.key)
      if (item) item.stage = post.from
      log('owed-watch: post in ' + post.conversation + ' failed, will retry next run: ' + err.message)
      failed = true
    }
  }
  if (failed) {
    status = 1
    try {
      writeAtomic(config.state, stateFile(folded.ledger, time, nameOf))
    } catch (err) {
      log('owed-watch: cannot write ' + config.state + ' after a failed post, so that post will not be retried: ' + err.message)
    }
  }
  return status
}

/**
 * One run: take the lock, read the room since the cursors, fold, write the state, post. Returns the exit status: 0 done or another run
 * holds the lock, 1 a Discord read or post or the state file failed (the run still does what it can), 2 bad arguments or no Message
 * Content intent. Tests and the verify drive inject `fetch`, `gh`, `now`, `env` and `sleep`.
 */
export const main = async (argv, { fetch = globalThis.fetch, gh = realGh, now = Date.now, env = process.env, log = line => console.error(line),
  sleep = ms => new Promise(done => setTimeout(done, ms)) } = {}) => {
  let config
  let token
  try {
    config = parseArgs(argv, env)
    token = tokenIn(readFileSync(config.tokenFile, 'utf8'))
    if (!token) throw new Error(config.tokenFile + ' holds no DISCORD_BOT_TOKEN= line')
  } catch (err) {
    log('owed-watch: ' + err.message)
    log(USAGE)
    return 2
  }
  const time = now()
  const lock = config.state + '.lock'
  try {
    if (!takeLock(lock, time)) {
      log('owed-watch: another run holds ' + lock + '; this run does nothing')
      return 0
    }
  } catch (err) {
    log('owed-watch: cannot take ' + lock + ': ' + err.message)
    return 1
  }
  try {
    return await run(config, token, { fetch, gh, time, log, sleep })
  } finally {
    rmSync(lock, { force: true })
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await main(process.argv.slice(2))
