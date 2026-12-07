import type { EngineInterface } from 'claude-code'
import type { SeatVendor } from '../types/index'
import { FACTS } from '../bin/vendors/index.mjs'
import { accountCandidate, autoCandidates, familyOf, fitEffort, isAuto, parseCandidates, sizeOf } from './chain'
import type { Candidate, Size } from './chain'
import { candidateSet } from '../bin/core/policy.mjs'
import { cliModels, installedVendors } from './discovery'
import { currentSeatConfig, EXTERNAL_VENDORS } from './seat-config'
import type { Match } from './seat-config'
import type { Marker } from './seat-line'

export type CandidateSet = { kind: 'ok', candidates: Candidate[], firsts: readonly Match[], only: readonly Match[] } | { kind: 'empty', reason: string }

export type QuotaState = 'free' | 'unknown' | 'busy' | 'out'

/**
 * What the pick decided: the line's candidates that can run here, in list order (`chain`), the one to start
 * (`position`), what was passed over and why (`trail`), each candidate's quota scopes and how it stood, and whether
 * the line pins its first candidate (an explicit model, or an account).
 */
export type Initial = { chain: Candidate[], position: number, trail: string[], scopes: string[][], ranked: QuotaState[], pinned: boolean, firstRanks: number[] }

/** A size's candidates: built from the CLIs' models when its setting is `auto`, else the listed ones at efforts their CLIs list. */
export async function sizeCandidates($: EngineInterface, size: Size): Promise<Candidate[]> {
  const setting = currentSeatConfig().sizes[size]
  const models = await cliModels($)
  return isAuto(setting) ? autoCandidates(size, models) : parseCandidates(setting).map(candidate => fitEffort(candidate, models))
}

const sameCandidate = (a: Candidate, b: Candidate): boolean => a.vendor === b.vendor && a.model === b.model

export async function seatCandidates($: EngineInterface, marker: Marker): Promise<CandidateSet> {
  const installed: SeatVendor[] = ['claude', ...await installedVendors($)]
  const usable = (list: Candidate[]): Candidate[] => list.filter(candidate => installed.includes(candidate.vendor))
  const choose = (want: { size: Size, filter?: Match, named?: Candidate }, base: Candidate[]): CandidateSet =>
    candidateSet({ job: marker.job, ...want }, base, currentSeatConfig().jobs.policies, FACTS) as CandidateSet
  if ('vendor' in marker) {
    const models = await cliModels($)
    const named = fitEffort({ vendor: marker.vendor, model: marker.model, effort: marker.effort }, models)
    const fallbacks = usable(await sizeCandidates($, sizeOf(marker.effort)))
      .map(candidate => candidate.effort ? fitEffort({ ...candidate, effort: marker.effort }, models) : candidate)
    return choose({ size: sizeOf(marker.effort), filter: { family: familyOf(named) }, named }, [named, ...fallbacks.filter(candidate => !sameCandidate(candidate, named))])
  }
  const list = usable(await sizeCandidates($, marker.size))
  if (marker.account !== undefined) return choose({ size: marker.size, filter: { account: marker.account } }, [accountCandidate(marker.size, marker.account), ...list])
  const prefer = marker.prefer
  if (prefer === undefined) return choose({ size: marker.size }, list)
  return choose({ size: marker.size, filter: (EXTERNAL_VENDORS as string[]).includes(prefer) ? { cli: prefer } : { family: prefer } }, list)
}
