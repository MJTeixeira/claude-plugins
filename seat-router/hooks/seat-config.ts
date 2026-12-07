import type { EngineInterface } from 'claude-code'
import type { SeatVendor } from '../types/index'
import { EXPLICIT_VENDORS } from '../bin/vendors/index.mjs'
import { FAMILIES, parseAccounts, SIZES } from './chain'
import type { Size } from './chain'
import { homeDir, slashed } from './layout'
import { parseJobs } from '../bin/core/policy.mjs'
import { asObject, io, readJson } from './seat-io'

export type ExternalVendor = Exclude<SeatVendor, 'claude'>
export const EXTERNAL_VENDORS = EXPLICIT_VENDORS as ExternalVendor[]
export const TIERS = ['reviewer', 'owner'] as const

// Each size's setting (`auto`, or a list of candidates), the busy threshold,
// when code work goes to owner seats and the other Claude accounts (name to
// config folder), from the plugin's userConfig.
export type Delegate = 'auto' | 'on' | 'off'
export type Match = { cli: string } | { family: string } | { account: string } | { model: string }
export type JobPolicy = { needs: readonly string[], only: readonly Match[], not: readonly Match[], first: readonly Match[], description?: string }
export type Policies = Readonly<Record<string, JobPolicy>>
export type Jobs = { setting: string, policies: Policies, problems: string[] }
export type SeatConfig = { minFreeDiskGiB?: number, sizes: Record<Size, string>, busyAt: number, delegate: Delegate, accounts: Record<string, string>, jobs: Jobs }

export const jobsOf = (setting: string, accounts: Record<string, string>): Jobs => ({
  setting,
  ...parseJobs(setting, { clis: EXTERNAL_VENDORS, families: [...FAMILIES, 'other'], accounts: Object.keys(accounts), sizes: SIZES, tiers: TIERS }) as Omit<Jobs, 'setting'>,
})

// One session's settings: register sets them from the plugin's options and /seats setup changes them.
let seatConfig: SeatConfig = { sizes: { light: 'auto', standard: 'auto', heavy: 'auto' }, busyAt: 80, delegate: 'auto', accounts: {}, jobs: jobsOf('', {}) }

export const currentSeatConfig = (): SeatConfig => seatConfig

export function setSeatConfig(config: SeatConfig): void {
  seatConfig = config
}

export function setSize(size: Size, setting: string): void {
  seatConfig = { ...seatConfig, sizes: { ...seatConfig.sizes, [size]: setting } }
}

export function seatConfigFrom(options: Readonly<Record<string, unknown>>): SeatConfig {
  const sizes = Object.fromEntries(SIZES.map(size => [size, String(options[size + 'Seats'] ?? 'auto')])) as Record<Size, string>
  const setting = String(options.jobs ?? '')
  const accounts = parseAccounts(String(options.claudeAccounts ?? ''), Object.keys(jobsOf(setting, {}).policies))
  return {
    minFreeDiskGiB: typeof options.minFreeDiskGiB === 'number' ? options.minFreeDiskGiB : 10,
    sizes, busyAt: typeof options.busyAt === 'number' ? options.busyAt : 80, delegate: delegateOf(options.delegate),
    accounts, jobs: jobsOf(setting, accounts),
  }
}

export const accountNames = (): string[] => Object.keys(seatConfig.accounts)

export function setAccounts(accounts: Record<string, string>): void {
  seatConfig = { ...seatConfig, accounts, jobs: jobsOf(seatConfig.jobs.setting, accounts) }
}

export const seatJobs = (): Jobs => seatConfig.jobs

export const jobNames = (): string[] => Object.keys(seatConfig.jobs.policies)

export function setJobs(jobs: Jobs): void {
  seatConfig = { ...seatConfig, jobs }
}

export const formatAccounts = (accounts: Record<string, string>): string =>
  Object.entries(accounts).map(([name, dir]) => name + ' ' + dir).join(', ')

export const accountSetting = (): string => formatAccounts(seatConfig.accounts)

export const delegateOf = (value: unknown): Delegate => value === 'on' || value === 'off' ? value : 'auto'

export function setDelegate(delegate: Delegate): void {
  seatConfig = { ...seatConfig, delegate }
}

export const delegateSetting = (): Delegate => seatConfig.delegate

export const busyAtSetting = (): number => seatConfig.busyAt

async function accountDir($: EngineInterface, account: string): Promise<string> {
  const dir = slashed(seatConfig.accounts[account] ?? '')
  return dir === '~' || dir.startsWith('~/') ? slashed(await homeDir($) ?? '') + dir.slice(1) : dir
}

export async function accountDirs($: EngineInterface): Promise<Record<string, string>> {
  return Object.fromEntries(await Promise.all(accountNames().map(async name => [name, await accountDir($, name)] as const)))
}

// Settings are saved through the CLI, under the id the plugin is installed as. A --plugin-dir load (`@inline`) has none: its options live in
// settings.json. Returns why nothing was saved, or undefined once saved.
export async function saveOptions($: EngineInterface, values: Record<string, string>): Promise<string | undefined> {
  const same = (path: string) => slashed(path).replace(/\/+$/, '').toLowerCase()
  const listed = await io($, ['exec', 'claude', 'plugin', 'list', '--json'], { timeoutMs: 60_000 })
  const plugins = readJson(listed.stdout)
  const mine = Array.isArray(plugins)
    ? plugins.map(asObject).find(plugin => [plugin?.readFromFolder, plugin?.installPath]
      .some(path => typeof path === 'string' && same(path) === same($.plugin.root)))
    : undefined
  const id = mine?.id
  if (typeof id !== 'string') return '`claude plugin list` does not name this plugin'
  if (id.endsWith('@inline')) return 'it is loaded with --plugin-dir; set pluginConfigs["' + id + '"].options in settings.json'
  const saved = await io($, ['exec', 'claude', 'plugin', 'configure', id, '--values-stdin'], { timeoutMs: 60_000, stdin: JSON.stringify(values) })
  return saved.exitCode === 0 ? undefined : saved.stderr.trim() || '`claude plugin configure` exited ' + saved.exitCode
}
