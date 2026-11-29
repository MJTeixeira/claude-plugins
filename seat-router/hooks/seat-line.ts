import type { SeatTier } from '../types/index'
import { FAMILIES, SIZES } from './chain'
import type { Size } from './chain'
import { DEFAULT_JOB, jobWords } from '../bin/core/policy.mjs'
import { currentSeatConfig, EXTERNAL_VENDORS, TIERS } from './seat-config'
import type { ExternalVendor } from './seat-config'

const EXPLICIT = new RegExp('^seat: (' + EXTERNAL_VENDORS.join('|') + ') (\\S+) (\\S+) (reviewer|owner)(?: (\\S+))?(?:\\r?\\n|$)')
const SIZED = /^seat: (?:([\w-]+) )?(light|standard|heavy) (reviewer|owner)(?: (\S+))?(?:\r?\n|$)/

/** An explicit line names the model and effort; a sized one leaves them to the size's candidates. */
export type Marker = {
  tier: SeatTier
  job: string
  brief: string
} & ({ vendor: ExternalVendor, model: string, effort: string } | { size: Size, prefer?: string, account?: string })

type Read = { kind: 'marker', marker: Marker } | { kind: 'not-job', word: string } | { kind: 'not-a-line' }

function parseMarker(prompt: string): Read {
  const jobOf = (word: string | undefined): string | undefined =>
    word === undefined ? DEFAULT_JOB : jobWords(currentSeatConfig().jobs.policies).includes(word) ? word : undefined
  const sized = SIZED.exec(prompt)
  if (sized) {
    const [line, named, size, tier, word] = sized
    if (!line || !SIZES.includes(size as Size) || (tier !== 'reviewer' && tier !== 'owner')) return { kind: 'not-a-line' }
    const brief = prompt.slice(line.length)
    const naming = named === undefined ? {}
      : ([...EXTERNAL_VENDORS, ...FAMILIES] as string[]).includes(named) ? { prefer: named }
        : named in currentSeatConfig().accounts ? { account: named } : undefined
    if (naming === undefined) return { kind: 'not-a-line' }
    const job = jobOf(word)
    return job === undefined ? { kind: 'not-job', word: word ?? '' } : { kind: 'marker', marker: { size: size as Size, ...naming, tier, job, brief } }
  }
  const match = EXPLICIT.exec(prompt)
  if (!match) return { kind: 'not-a-line' }
  const [line, vendor, model, effort, tier, word] = match
  if (!line || !EXTERNAL_VENDORS.includes(vendor as ExternalVendor) || !model || !effort || (tier !== 'reviewer' && tier !== 'owner')) return { kind: 'not-a-line' }
  const job = jobOf(word)
  return job === undefined ? { kind: 'not-job', word: word ?? '' }
    : { kind: 'marker', marker: { vendor: vendor as ExternalVendor, model, effort, tier, job, brief: prompt.slice(line.length) } }
}

export type Parsed = { kind: 'none' } | { kind: 'refused', reason: string } | { kind: 'seat', marker: Marker }

export const seatLineForms = (named: readonly string[], vendors: readonly string[], jobs: readonly string[]): { sized: string, explicit: string } => {
  const ending = ' <' + TIERS.join('|') + '>' + (jobs.length === 0 ? '' : ' [<' + jobs.join('|') + '>]')
  return { sized: 'seat: [<' + named.join('|') + '>] <' + SIZES.join('|') + '>' + ending, explicit: 'seat: <' + vendors.join('|') + '> <model> <effort>' + ending }
}

const grammarText = (vendors: readonly string[]): string => {
  const config = currentSeatConfig()
  const { sized, explicit } = seatLineForms([...vendors, ...FAMILIES, ...Object.keys(config.accounts)], vendors, jobWords(config.jobs.policies))
  return '`' + sized + '` or `' + explicit + '`'
}

const looksLikeSeatLine = (prompt: string): boolean => /^\s*seat[ \t]*[:\uff1a]/i.test(prompt.replace(/\p{Cf}/gu, ''))

// Quoted as received, so a stray space, tab, BOM or carriage return shows.
const quoted = (line: string): string =>
  JSON.stringify(line).replace(/[^\x20-\x7e]/g, char => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'))

export function parseSeatLine(prompt: string): Parsed {
  if (!looksLikeSeatLine(prompt)) return { kind: 'none' }
  const leading = /^(?:[ \t]*\r?\n)*/.exec(prompt)?.[0] ?? ''
  const body = prompt.slice(leading.length)
  const end = body.indexOf('\n')
  const first = end === -1 ? body : body.slice(0, end)
  const normalized = first.replace(/[ \t]+\r?$/, '').replace(/[ \t]+/g, ' ').replace(/^seat:/i, 'seat:')
  const read = parseMarker(normalized + (end === -1 ? '' : '\n' + body.slice(end + 1)))
  const grammar = 'A seat line is the first non-blank line of the prompt (seat: is case-insensitive; extra spaces are allowed): ' + grammarText(EXTERNAL_VENDORS) + '.'
  if (read.kind === 'not-job') {
    const jobs = jobWords(currentSeatConfig().jobs.policies)
    return {
      kind: 'refused',
      reason: 'seat-router refused this seat: its last word, ' + quoted(read.word) + ', is not a job; the jobs are '
        + [jobs.slice(0, -1).join(', '), jobs.at(-1)].filter(Boolean).join(' and ') + '. ' + grammar,
    }
  }
  if (read.kind === 'marker' && read.marker.brief.trim() === '') {
    return { kind: 'refused', reason: 'seat-router refused this seat: the prompt has a seat line but no task after it. Put the task, its grounding and the output format on the lines below the seat line.' }
  }
  if (read.kind === 'marker') return { kind: 'seat', marker: read.marker }
  const lines = prompt.split('\n')
  const line = lines.find(text => text.trim() !== '') ?? ''
  const why = quoted(line) + ' is not a seat line.'
  return {
    kind: 'refused',
    reason: 'seat-router refused this seat: ' + why + ' ' + grammar,
  }
}
