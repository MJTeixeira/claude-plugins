import type { SeatVendor } from '../types/index'
import { ADAPTERS, familyOf as familyOfCandidate } from '../bin/vendors/index.mjs'

export const SIZES = ['light', 'standard', 'heavy'] as const
export type Size = typeof SIZES[number]

export const FAMILIES = ['claude', 'gpt', 'gemini'] as const
export type Family = typeof FAMILIES[number] | 'other'

export type Candidate = { vendor: SeatVendor, model: string, effort: string, account?: string }

const VENDOR_NAMES: readonly string[] = Object.keys(ADAPTERS)

/** The model's family by its name, whichever CLI serves it. */
export const familyOf = (candidate: Candidate): Family => familyOfCandidate(candidate)

/** A size setting: `<cli> <model> [effort]` entries separated by commas; an entry naming no known CLI is dropped. */
export const parseCandidates = (text: string): Candidate[] => text.split(',').flatMap(entry => {
  const [vendor, model, effort = ''] = entry.trim().split(/\s+/)
  return vendor && model && VENDOR_NAMES.includes(vendor) ? [{ vendor: vendor as SeatVendor, model, effort }] : []
})

export const formatCandidate = (candidate: Candidate): string =>
  [candidate.account ?? candidate.vendor, candidate.model, candidate.effort].filter(Boolean).join(' ')

// Words a seat line or the jobs setting already gives a meaning, which no account may take.
export const RESERVED: readonly string[] = ['codex', 'agy', 'claude', 'gpt', 'gemini', 'other', 'light', 'standard', 'heavy', 'reviewer', 'owner', 'session', 'default']

/**
 * The other Claude accounts setting: `<name> <config folder>` entries separated by commas; a reserved or repeated name,
 * or one of the jobs, is dropped, so an account never shadows a job's entry.
 */
export const parseAccounts = (text: string, jobs: readonly string[]): Record<string, string> => {
  const accounts: Record<string, string> = {}
  for (const entry of text.split(',')) {
    const match = /^\s*([\w-]+)\s+(.+?)\s*$/.exec(entry)
    if (!match?.[1] || !match[2] || RESERVED.includes(match[1]) || jobs.includes(match[1]) || match[1] in accounts) continue
    accounts[match[1]] = match[2]
  }
  return accounts
}

/** The size an explicit effort stands for, so an explicit seat falls back within that size. */
export const sizeOf = (effort: string): Size =>
  effort === 'low' || effort === 'medium' ? 'light' : effort === 'high' ? 'standard' : 'heavy'

/** A model a CLI reports, with the efforts it takes. */
export type CliModel = { model: string, efforts: string[], isDefault?: boolean }
export type CliModels = { codex?: CliModel[], agy?: CliModel[] }

const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max']
// codex ships its default model at low effort; each size steps up from there.
const SIZE_EFFORT: Record<Size, string> = { light: 'low', standard: 'medium', heavy: 'high' }
const AGY_CLAUDE_BY_SIZE: Record<Size, string> = { light: 'claude-sonnet', standard: 'claude-sonnet', heavy: 'claude-opus' }
const CLAUDE_BY_SIZE: Record<Size, Candidate> = {
  light: { vendor: 'claude', model: 'sonnet', effort: 'high' },
  standard: { vendor: 'claude', model: 'opus', effort: 'medium' },
  heavy: { vendor: 'claude', model: 'opus', effort: 'high' },
}

/** The size's Claude model and effort, run on another account. */
export const accountCandidate = (size: Size, account: string): Candidate => ({ ...CLAUDE_BY_SIZE[size], account })

export const floorCandidate = (size: Size): Candidate => CLAUDE_BY_SIZE[size]

/** The wanted effort when the model takes it, else the highest it takes below it, else its lowest. */
export const clampEffort = (wanted: string, efforts: readonly string[]): string => {
  if (efforts.includes(wanted)) return wanted
  const below = EFFORTS.slice(0, EFFORTS.indexOf(wanted)).filter(effort => efforts.includes(effort))
  return below.at(-1) ?? efforts[0] ?? wanted
}

// agy's roles for its Gemini models, from its /model table: Hydrogen is fast and cheap, Neon the balanced middle and
// Carbon the flagship. A Gemini model whose name holds none of these words goes after them, in the order agy lists it.
const GEMINI_ROLES: Record<Size, readonly string[]> = {
  light: ['hydrogen', 'neon', 'carbon'],
  standard: ['neon', 'carbon', 'hydrogen'],
  heavy: ['carbon', 'neon', 'hydrogen'],
}

const isGemini = (entry: CliModel): boolean => familyOf({ vendor: 'agy', model: entry.model, effort: '' }) === 'gemini'

const geminiModels = (size: Size, agy: readonly CliModel[]): CliModel[] => {
  const roles = GEMINI_ROLES[size]
  const rank = (entry: CliModel): number => {
    const at = roles.findIndex(role => entry.model.split('-').includes(role))
    return at < 0 ? roles.length : at
  }
  return agy.filter(isGemini).sort((a, b) => rank(a) - rank(b))
}

/**
 * A size's candidates when its setting is `auto`: codex's default model, every Gemini model agy lists in the size's
 * role order, then Claude, then agy's Claude, each at the size's effort as far as the model takes it. agy's model
 * list holds only models with effort levels, so its orchestrator presets are never candidates.
 */
export const autoCandidates = (size: Size, models: CliModels): Candidate[] => {
  const codex = models.codex?.find(entry => entry.isDefault) ?? models.codex?.[0]
  const gemini = geminiModels(size, models.agy ?? [])
  const agyClaude = models.agy?.find(entry => entry.model.startsWith(AGY_CLAUDE_BY_SIZE[size]))
  return [
    ...(codex ? [{ vendor: 'codex' as const, model: codex.model, effort: clampEffort(SIZE_EFFORT[size], codex.efforts) }] : []),
    ...gemini.map(agy => ({ vendor: 'agy' as const, model: agy.model, effort: clampEffort(SIZE_EFFORT[size], agy.efforts) })),
    CLAUDE_BY_SIZE[size],
    ...(agyClaude ? [{ vendor: 'agy' as const, model: agyClaude.model, effort: clampEffort(SIZE_EFFORT[size], agyClaude.efforts) }] : []),
  ]
}

/** The candidate at the nearest effort its CLI lists for its model; one the CLI does not list, or with no effort, as it is. */
export const fitEffort = (candidate: Candidate, models: CliModels): Candidate => {
  const listed = candidate.vendor === 'claude' ? undefined : models[candidate.vendor]?.find(entry => entry.model === candidate.model)
  return listed && candidate.effort ? { ...candidate, effort: clampEffort(candidate.effort, listed.efforts) } : candidate
}

/** What the operator should know when agy answered with its models but auto finds no Gemini model among them. */
export const geminiGap = (models: CliModels): string | undefined => models.agy && !models.agy.some(isGemini)
  ? 'agy lists no Gemini model with effort levels, so auto runs no Gemini seat in any size; `agy models` shows what it lists.'
  : undefined

export const isAuto = (setting: string): boolean => setting.trim().toLowerCase() === 'auto'
