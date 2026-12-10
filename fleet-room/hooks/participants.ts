import type {EngineInterface, Timer} from 'claude-code'
import {userOf, whoAmI} from './discord'
import type {Link, Profile} from './discord'
import {writeWhole} from './ask'
import type {Room, Snowflake} from './room'

/** One entry of the participants file (README "Participants file"). */
export type Participant = {id: Snowflake, name: string, avatarUrl: string}
export const PARTICIPANTS_MAX_AGE_MS = 24 * 60 * 60 * 1000
export const PARTICIPANTS_CHECK_MS = 60 * 60 * 1000
const CDN = 'https://cdn.discordapp.com'

let timer: Timer | undefined

/**
 * The user's avatar, or Discord's default one: index `(id >> 22) % 6` on the new username system (discriminator "0" or none),
 * `discriminator % 5` on the legacy one, as https://docs.discord.com/developers/reference (CDN Endpoints) gives it.
 */
export const avatarUrlOf = (user: Profile): string => {
  if (user.avatar && /^[A-Za-z0-9_]+$/.test(user.avatar)) return CDN + '/avatars/' + user.id + '/' + user.avatar + '.png'
  const legacy = user.discriminator && /^\d+$/.test(user.discriminator) && user.discriminator !== '0' && Number(user.discriminator) !== 0
  const index = legacy ? Number(user.discriminator) % 5 : Number((BigInt(user.id) >> 22n) % 6n)
  return CDN + '/embed/avatars/' + index + '.png'
}

export async function participantsFile($: EngineInterface): Promise<string> {
  const home = await $.env.get('HOME') || await $.env.get('USERPROFILE')
  if (!home) throw new Error('No user home folder')
  return home.replace(/[/\\]$/, '') + '/.fleet-room/participants.json'
}

async function previousOf($: EngineInterface, file: string): Promise<Map<string, Participant>> {
  try {
    const value = JSON.parse(await $.fs.read(file)) as unknown
    return new Map(Array.isArray(value) ? value.filter((item): item is Participant => item !== null && typeof item === 'object'
      && typeof item.id === 'string' && typeof item.name === 'string' && typeof item.avatarUrl === 'string').map(item => [item.id, item]) : [])
  } catch {
    return new Map() /* No file yet, or one that does not parse: nothing to keep. */
  }
}

/** Writes this box's bot and every id the room knows, with names and avatar URLs, unless the file is younger than a day. */
async function refresh($: EngineInterface, room: Room, link: Link): Promise<void> {
  const file = await participantsFile($)
  const stat = await $.fs.stat(file).catch(() => undefined)
  if (stat?.kind === 'file' && await $.clock.now() - stat.mtimeMs < PARTICIPANTS_MAX_AGE_MS) return
  const me = await whoAmI($, link)
  const ids = [...new Set([...me.kind === 'ok' ? [me.value.id] : [], ...room.operator ? [room.operator] : [],
    ...room.fleet, ...room.postsOnly, ...room.guests])]
  const previous = await previousOf($, file)
  const participants: Participant[] = []
  const missed: string[] = []
  for (const id of ids) {
    const user = await userOf($, link, id)
    if (user.kind === 'ok') participants.push({id, name: user.value.name, avatarUrl: avatarUrlOf(user.value)})
    else {
      missed.push(id)
      const kept = previous.get(id)
      if (kept) participants.push(kept)
    }
  }
  if (!participants.length) { $.ui.log('fleet-room: could not read any participant from Discord; the participants file is unchanged.', {to: 'debug'}); return }
  const text = JSON.stringify(participants, null, 2) + '\n'
  if (text.includes(link.token)) { $.ui.log('fleet-room: refused to write a participants file holding the bot token.'); return }
  await writeWhole($, file, text)
  if (missed.length) $.ui.log('fleet-room: Discord did not return ' + missed.join(', ') + '; the participants file keeps their last entries.', {to: 'debug'})
}

async function refreshLogged($: EngineInterface, room: Room, link: Link): Promise<void> {
  try { await refresh($, room, link) } catch { $.ui.log('fleet-room: could not write the participants file; the next hourly check retries.', {to: 'debug'}) }
}

/** Keeps ~/.fleet-room/participants.json at most a day old while this session holds the bot token. */
export function keepParticipants($: EngineInterface, room: Room, link: Link): Promise<void> {
  timer?.cancel()
  timer = $.clock.every(PARTICIPANTS_CHECK_MS, () => { void refreshLogged($, room, link) })
  return refreshLogged($, room, link)
}
