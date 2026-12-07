import { atom, read, update } from 'claude-code'
import type { EngineInterface } from 'claude-code'
import { ADAPTERS } from '../bin/vendors/index.mjs'
import { RESERVED } from './chain'
import type { CliModel, CliModels } from './chain'
import { homeDir, join, osOf, seatHome, slashed } from './layout'
import { EXTERNAL_VENDORS, jobNames } from './seat-config'
import type { ExternalVendor } from './seat-config'
import { asObject, io, readJson, runTool } from './seat-io'

const vendorsState = atom({ plugin: 'seat-router', key: 'vendors' } as const, null as ExternalVendor[] | null, {
  shape: 'installed-vendors-1',
})
const modelsState = atom({ plugin: 'seat-router', key: 'models' } as const, null as CliModels | null, {
  shape: 'cli-models-1',
})

export type FoundAccount = { name: string, dir: string, plan?: string }

// The Claude config folders in the home folder besides the session's own
// (`~/.claude-<name>` holding a `.claude.json`), each with the plan a quota read
// reports, or no plan when the read fails: not logged in.
export async function foundAccounts($: EngineInterface): Promise<FoundAccount[]> {
  const found = await homeDir($)
  if (found === undefined) return []
  const home = slashed(found)
  const own = slashed(await $.env.get('CLAUDE_CONFIG_DIR') ?? '').replace(/\/+$/, '')
  let entries: Awaited<ReturnType<EngineInterface['fs']['list']>>
  try {
    entries = await $.fs.list(home)
  } catch {
    return []
  }
  const named = entries.flatMap(entry => {
    const name = /^\.claude-([\w-]+)$/.exec(entry.name)?.[1]
    return entry.kind === 'dir' && name !== undefined && !RESERVED.includes(name) && !jobNames().includes(name) && home + '/' + entry.name !== own ? [{ name, folder: entry.name }] : []
  })
  const accounts = await Promise.all(named.map(async ({ name, folder }): Promise<FoundAccount | undefined> => {
    const path = home + '/' + folder
    if (!await $.fs.exists(path + '/.claude.json')) return undefined
    const read = await accountUsage($, path)
      .catch(() => undefined)
    if (read?.exitCode !== 0) return { name, dir: '~/' + folder }
    const plan = asObject(readJson(read.stdout))?.plan
    return { name, dir: '~/' + folder, plan: typeof plan === 'string' ? plan : 'unknown plan' }
  }))
  return accounts.filter((account): account is FoundAccount => account !== undefined).sort((a, b) => a.name.localeCompare(b.name))
}

function accountUsage($: EngineInterface, dir: string): ReturnType<EngineInterface['process']['run']> {
  const { account, usage } = ADAPTERS.claude
  return runTool($, usage.run, { timeoutMs: 60_000, env: account.env(dir) }, account.args)
}

// The models the CLIs reported this session, without asking them: a render may only read state.
export async function knownModels($: EngineInterface): Promise<CliModels> {
  return await read($, modelsState) ?? {}
}

// The models each installed CLI reports, asked once a session; a CLI that cannot answer offers none.
export async function cliModels($: EngineInterface): Promise<CliModels> {
  const known = await read($, modelsState)
  if (known) return known
  const vendors = await installedVendors($)
  const ask = async (vendor: ExternalVendor): Promise<CliModel[] | undefined> => {
    const models = ADAPTERS[vendor].models
    if (!vendors.includes(vendor) || !models) return undefined
    try {
      const listed = await runTool($, models.run, { timeoutMs: 60_000 })
      return listed.exitCode === 0 ? models.parse(listed.stdout) : undefined
    } catch {
      return undefined
    }
  }
  const [codex, agy] = await Promise.all([ask('codex'), ask('agy')])
  const models: CliModels = { ...(codex ? { codex } : {}), ...(agy ? { agy } : {}) }
  await update($, modelsState, () => models)
  return models
}

// The external CLIs this machine has: one that cannot start or fails `--version` is absent.
export async function installedVendors($: EngineInterface): Promise<ExternalVendor[]> {
  const known = await read($, vendorsState)
  if (known) return known
  const found = await Promise.all(EXTERNAL_VENDORS.map(async vendor => {
    try {
      return (await io($, ['exec', ...ADAPTERS[vendor].version])).exitCode === 0 ? vendor : undefined
    } catch {
      return undefined
    }
  }))
  const vendors = found.filter((vendor): vendor is ExternalVendor => vendor !== undefined)
  await update($, vendorsState, () => vendors)
  return vendors
}

export async function probeSandboxes($: EngineInterface): Promise<void> {
  if (await osOf($) !== 'windows') return
  const root = await seatHome($)
  await Promise.all(Object.values(ADAPTERS).flatMap(adapter => 'probe' in adapter && adapter.probe
    ? [runTool($, { script: adapter.probe.script }, { timeoutMs: 90_000 }, [join(root, adapter.probe.file)])] : []))
}
