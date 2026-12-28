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
  'post', 'restart', 'send', 'share', 'tell', 'verify'])

/**
 * Text without code (a fenced block, and an inline span between equal runs of backticks; a run with no match is text), then without what it quotes (a span in
 * straight or curly double quotes on one line, a `>` line, and a `>>>` block to the end), then without links.
 */
const plain = content => String(content).replace(/```[\s\S]*?```|(?<!`)(`+)(?!`)[^\n]*?(?<!`)\1(?!`)/g, ' ').replace(/^>>> [\s\S]*/m, ' ')
  .replace(/^> .*$/gm, ' ').replace(/"[^"\n]*"|“[^”\n]*”/g, ' ').replace(/https?:\/\/\S+/g, ' ')

/** Text outside mentions says something when it holds a letter or a digit and is not a list number alone (`1.`, `(2)`). */
const says = text => /[\p{L}\p{N}]/u.test(text) && !/^\s*\(?\d+[.)]\s*$/.test(text)

/** Text made only of PR numbers (`#371`, `vps-admin#390`) and heading or list marks (`#371:`, `(#371)`): it says something, but it is not the news an ask follows. */
const PRS_ONLY = /^[\s,.:;\-–—()!?]*(?:[\w.-]*#\d+[\s,.:;\-–—()!?]*)+$/u

const mentionIds = text => new Set([...text.matchAll(/<@!?(\d+)>/g)].map(match => match[1]))

/** What may come before a sentence's first word: spaces, list bullets and numbers, and the marks around them. */
const LEAD = /^[\s\-*>•·◦▪‣—–\d.),:(]*/u
/** A greeting or a connective before the bots a sentence speaks to, as in `Hi <@id>, please ...`, `Also <@id>, ...` or `Hi helper, ...`. */
const GREETING = /^(?:hi|hello|hey|thanks|thank you|ok|okay|oi|olá|also|and|so|then|next|now|plus|finally|but)[,!]?\s+/iu
/** One mention at the start of a sentence, written `<@id>`, `Name (<@id>)` or a relay's `Name (Name (<@id>))`, with the commas, colon, slash, "and", "&" or "e" after it. */
const LEADING_MENTION = /^(?:[\p{L}\p{N}_-]+(?: [\p{L}\p{N}_-]+)? \(){0,2}<@!?(\d+)>\){0,2}[\s,:;—–/]*(?:(?:and|&|e)\s+)?/u
/** A mention that closes a sentence after a comma, as in `Can you check it, <@id>?`. */
const CLOSING_MENTION = /,\s*<@!?(\d+)>\s*[?!.]?\s*$/
/** What joins two names in a list: a comma (with or without a following "and", "&" or "e"), a slash, "and", "&" or "e". */
const NAME_JOIN = /^\s*(?:,\s*(?:&|(?:and|e)\b)?|\/|&|and\b|e\b)\s*/i

/**
 * Who a sentence speaks to, the rest of it after them, and whether a closing mention won it (`closing`); undefined when it speaks to no one.
 * A sentence speaks to a mention that closes it after a comma, over the mentions that start it only in a question; else to the mentions
 * that start it, after a greeting or a connective; else to a list of mentioned bots' names in `message.names` that ends with a colon
 * (`construct, vps-admin: ...`), or one such name and a comma (`helper, please ...`). Only an id in `addressable` counts, never the
 * author; a sentence whose speaking mentions all fail that speaks to no bot but still starts a part.
 */
const speaksTo = (sentence, message, addressable) => {
  const counts = id => id !== message.author && addressable.has(id)
  let rest = sentence.replace(LEAD, '').replace(GREETING, '')
  const ids = []
  const heads = []
  for (let match = LEADING_MENTION.exec(rest); match; match = LEADING_MENTION.exec(rest)) {
    heads.push(match[1])
    if (counts(match[1])) ids.push(match[1])
    rest = rest.slice(match[0].length)
  }
  const closing = CLOSING_MENTION.exec(rest)
  if (closing && (!heads.length || closing[0].includes('?'))) return { ids: counts(closing[1]) ? [closing[1]] : [], rest, closing: true }
  if (heads.length) return { ids, rest }
  const named = Object.entries(message.names ?? {}).filter(([id]) => addressable.has(id))
    .flatMap(([id, names]) => names.map(name => [name.toLowerCase(), id])).sort((a, b) => b[0].length - a[0].length)
  const nameAt = text => named.find(([name]) => text.toLowerCase().startsWith(name) && !/^[\p{L}\p{N}_-]/u.test(text.slice(name.length)))
  let list = 0
  for (let hit = nameAt(rest); hit; hit = nameAt(rest)) {
    list++
    if (hit[1] !== message.author && !ids.includes(hit[1])) ids.push(hit[1])
    rest = rest.slice(hit[0].length)
    const join = NAME_JOIN.exec(rest)
    if (!join || !nameAt(rest.slice(join[0].length))) break
    rest = rest.slice(join[0].length)
  }
  if (ids.length && (/^\s*:/.test(rest) || (list === 1 && /^\s*,/.test(rest)))) return { ids, rest: rest.replace(/^\s*[:,]/, '') }
  return undefined
}

/** The line the ask tool writes before the mentions of the bots it asks: `<session> @ <bot>:`. */
const ASK_HEADER = /^[^\n]* @ [^\n]*:\n(?=<@)/
/** A message type of matrix `baseline/CLAUDE.md` rule 10 that settles who owes; BLOCKED settles nothing, so it is not here. */
const TYPE = /^[\s*_]*(ASK|DO|DONE|DECIDED)(?![\p{L}\p{N}-])/u

const LEADING_ROLE = /^<@&\d+>[\s,:;—–/]*/u

/**
 * The type a message starts with, after the mentions, and the ids mentioned before it; no `type` when it starts with none of `TYPE`.
 * A bot's name before its mention is skipped, as in `ASK Bot (<@id>) DONE ...`, only when Discord gives the bot exactly that name.
 * A type word alone is always the type, as in `ASK (<@id>)`.
 */
const typeOf = message => {
  let rest = String(message.content).replace(ASK_HEADER, '')
  const before = []
  const heads = Object.entries(message.names ?? {}).flatMap(([id, names]) => names.filter(name => !/^(?:ASK|DO|DONE|DECIDED)$/.test(name)).map(name => ({ name, id })))
  const mentionAt = () => {
    const head = heads.find(({ name, id }) => [' (<@', ' (<@!'].some(join => rest.startsWith(name + join + id + '>')))
    if (head) rest = rest.slice(head.name.length + 2)
    return TYPE.test(rest) ? null : LEADING_MENTION.exec(rest) ?? LEADING_ROLE.exec(rest)
  }
  for (let match = mentionAt(); match; match = mentionAt()) {
    if (match[1]) before.push(match[1])
    rest = rest.slice(match[0].length)
  }
  return { type: TYPE.exec(rest)?.[1], before }
}

/** The ids a message mentions outside code and quotes, or pings without writing them, as a reply does. */
const addressableIn = message => {
  const written = mentionIds(message.content)
  const outside = mentionIds(plain(message.content))
  return new Set(message.mentions.filter(id => !written.has(id) || outside.has(id)))
}

/**
 * The ids a message without a type asks something of. Outside code, quotes and links, a sentence that speaks to bots (see `speaksTo`) starts their
 * part, which runs to the next part. A part that asks, read after the bots it speaks to, makes its bots owe. A part that asks nothing
 * lends its bots to the next part that asks when it is mentions alone, or when it is one sentence and that part's first sentence asks
 * nothing (the ask follows news for several bots, and a sentence of PR numbers alone is no news); a longer part ends the lending,
 * and a part for no bot takes none. Text before the first part that asks makes every part's bots owe. A mention inside a sentence
 * addresses no one, unless no part has a bot: then an asking message speaks to every mention written outside code and quotes that
 * starts no sentence, except one inside a part that a leading mention addressed and whose first sentence asks: that ask stays with
 * its bot. A mention written only inside code or quotes addresses no one, by mention or by name. A mention the text never writes,
 * such as a reply's ping, owes when the message asks.
 */
const askedOf = message => {
  const content = String(message.content)
  const written = mentionIds(content)
  const text = plain(content)
  const addressable = addressableIn(message)
  const asked = new Set(asks(content) ? message.mentions.filter(id => !written.has(id)) : [])
  const parts = []
  const inPreamble = []
  let preamble = ''
  for (const sentence of text.split(/(?<=[.!?;](?=\s|$)|\n)/)) {
    const speaks = speaksTo(sentence, message, addressable)
    const own = speaks?.rest ?? sentence
    const words = own.replace(/<@[!&]?\d+>/g, '')
    const said = says(words)
    const news = said && !PRS_ONLY.test(words)
    const inner = [...mentionIds(own)]
    if (speaks) parts.push({ ids: speaks.ids, closing: speaks.closing, text: own, said: Number(said), first: news ? own : '', inner })
    else if (parts.length) {
      const part = parts.at(-1)
      part.text += sentence
      part.said += Number(said)
      if (news && !part.first) part.first = sentence
      part.inner.push(...inner)
    } else {
      preamble += sentence
      inPreamble.push(...inner)
    }
  }
  if (!parts.some(part => part.ids.length)) {
    const unaddressed = parts.filter(part => part.closing || !asks(part.first)).flatMap(part => part.inner)
    if (asks(content)) for (const id of [...inPreamble, ...unaddressed]) if (addressable.has(id)) asked.add(id)
    return asked
  }
  if (asks(preamble)) for (const id of parts.flatMap(part => part.ids)) asked.add(id)
  let waiting = []
  for (const part of parts) {
    if (asks(part.text)) {
      const lent = !part.ids.length ? [] : asks(part.first) ? waiting.filter(lender => !lender.said) : waiting
      for (const id of [...lent.flatMap(lender => lender.ids), ...part.ids]) asked.add(id)
      waiting = []
    } else waiting = part.said <= 1 ? [...waiting, part] : []
  }
  return asked
}

/** A request verb that starts a sentence, after its bullets, or after a leading if-, when-, once-, after- or before-clause and its comma. */
const STARTS = [/^[\s\-*>•·◦▪‣\d.),:(]*([a-z']+)(?![\w'-])(:?)/i, /^\W*(?:if|when|once|after|before|as soon as)\b[^,]*,\s*([a-z']+)(?![\w'-])(:?)/i]

/**
 * Whether a message asks something. Its text, without code, quotes, links and mentions, holds a question mark, the word "please" or
 * "kindly" (not before don't, do not, never or not, unless "forget" follows), or a sentence that starts with a request verb, unless the
 * verb is a `Word:` heading.
 */
export const asks = content => {
  const text = plain(content).replace(/<@[!&]?\d+>/g, ' ').replace(/\b(?:please|kindly)(?=\s+(?:do\s+not|don['’]t|never|not)\b(?!\s+forget\b))/gi, ' ')
  if (text.includes('?') || /\b(please|kindly)\b/i.test(text)) return true
  return text.split(/[.!;\n]+/).some(sentence => STARTS.some(start => {
    const match = start.exec(sentence)
    return Boolean(match) && !match[2] && REQUEST_VERBS.has(match[1].toLowerCase())
  }))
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
 * `{id, conversation, guild, author, mentions, names, content, at}` with ids as strings, where the optional `names` maps a mentioned id
 * to its Discord names. A message older than `startedAt` only moves its conversation's cursor. `prState` maps a PR url to `OPEN`, `MERGED`, `CLOSED` or `unknown`. Returns the next ledger and the posts to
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
    if (!listens(message.author)) continue
    const { type, before } = typeOf(message)
    if (type === 'DONE' || type === 'DECIDED') continue
    const named = before.filter(id => message.mentions.includes(id) && listens(id))
    for (const id of !type ? askedOf(message) : named.length ? named : addressableIn(message)) {
      if (!listens(id) || id === message.author || (!type && answered.has(id))) continue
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
        names: Object.fromEntries((wire.mentions ?? []).map(user => [user.id, [user.username, user.global_name].filter(Boolean)])),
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
