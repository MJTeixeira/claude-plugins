import type { EngineInterface } from 'claude-code'
import type { SeatVendor } from '../types/index'
import { FACTS } from '../bin/vendors/index.mjs'
import { accountCandidate, autoCandidates, familyOf, fitEffort, floorCandidate, isAuto, parseCandidates, sizeOf } from './chain'
import type { Candidate, Size } from './chain'
import { candidateSet } from '../bin/core/policy.mjs'
import { cliModels, installedVendors } from './discovery'
import { currentSeatConfig, EXTERNAL_VENDORS } from './seat-config'
import type { Match } from './seat-config'
import type { Marker } from './seat-line'

/**
 * The Claude candidate on the session's account that a line naming another CLI, family or model gets as its last
 * candidate, and the word the line named. It runs only when every other candidate is out of quota.
 */
export type Fallback = { candidate: Candidate, from: string }

export type CandidateSet = { kind: 'ok', candidates: Candidate[], firsts: readonly Match[], only: readonly Match[], fallback?: Fallback } | { kind: 'empty', reason: string }

export type QuotaState = 'free' | 'unknown' | 'busy' | 'out'

/**
 * What the pick decided: the line's candidates that can run here, in list order (`chain`), the one to start
 * (`position`), what was passed over and why (`trail`), each candidate's quota scopes and how it stood, whether
 * the line pins its first candidate (an explicit model, or an account), and where in `chain` its Claude fallback is.
 */
export type Initial = {
  chain: Candidate[], position: number, trail: string[], scopes: string[][], ranked: QuotaState[], pinned: boolean, firstRanks: number[],
  fallback?: { index: number, from: string },
}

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
  const policies = currentSeatConfig().jobs.policies
  const choose = (want: { size: Size, filter?: Match, named?: Candidate }, base: Candidate[]): CandidateSet =>
    candidateSet({ job: marker.job, ...want }, base, policies, FACTS) as CandidateSet
  // A line kept to a CLI, family or model that is not Claude ends on the size's Claude, when its job allows Claude.
  const withFallback = (set: CandidateSet, size: Size, list: Candidate[], from: string): CandidateSet => {
    if (set.kind !== 'ok' || from === 'claude') return set
    const candidate = list.find(each => each.vendor === 'claude' && each.account === undefined) ?? floorCandidate(size)
    if (candidateSet({ job: marker.job, size, named: candidate }, [candidate], policies, FACTS).kind !== 'ok') return set
    return { ...set, candidates: [...set.candidates, candidate], fallback: { candidate, from } }
  }
  if ('vendor' in marker) {
    const models = await cliModels($)
    const named = fitEffort({ vendor: marker.vendor, model: marker.model, effort: marker.effort }, models)
    const size = sizeOf(marker.effort)
    const fallbacks = usable(await sizeCandidates($, size))
      .map(candidate => candidate.effort ? fitEffort({ ...candidate, effort: marker.effort }, models) : candidate)
    const family = familyOf(named)
    const set = choose({ size, filter: { family }, named }, [named, ...fallbacks.filter(candidate => !sameCandidate(candidate, named))])
    return withFallback(set, size, fallbacks, family === 'other' ? marker.vendor + ' ' + marker.model : family)
  }
  const list = usable(await sizeCandidates($, marker.size))
  if (marker.account !== undefined) return choose({ size: marker.size, filter: { account: marker.account } }, [accountCandidate(marker.size, marker.account), ...list])
  const prefer = marker.prefer
  if (prefer === undefined) return choose({ size: marker.size }, list)
  const set = choose({ size: marker.size, filter: (EXTERNAL_VENDORS as string[]).includes(prefer) ? { cli: prefer } : { family: prefer } }, list)
  return withFallback(set, marker.size, list, prefer)
}
