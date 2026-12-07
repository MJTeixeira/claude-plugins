#!/usr/bin/env node
// The one writer of a seat: claims the seat's lock, then loops reading the folder and its attempts' endpoints, asking
// the pure `step` what comes next and doing it, until the seat's report is in its mailbox and nothing of it runs.
// Started by accept.mjs, or by a session that found the seat's supervisor gone (adopt.mjs); it runs from the seat's
// runtime/ copy and launches only from the environment seat.json recorded. Its effect groups live in supervise/, each
// over the fenced I/O this script builds.
// Usage: node supervise.mjs SEAT_FOLDER
import { spawn } from 'node:child_process'
import * as fs from 'node:fs'
import { closeSync, openSync, readdirSync, realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { command } from './command.mjs'
import { ADAPTERS, NO_BUILD_SERVERS, familyOf, guarded as runsGuarded } from './vendors/index.mjs'
import { claimOf, deliveryFile, liveFile, mailDir, outcomeFile } from './core/layout.mjs'
import { RULES, merge, stateOf, withObservations } from './core/ledger.mjs'
import { DEADLINE_MS, HUNG_PREFIX, SEAT_SCHEMA, outcomeOf, reportText, step } from './core/lifecycle.mjs'
import { OWNER_GUARD_NOTE, reviewerNote } from './guard-notes.mjs'
import * as io from './io-node.mjs'
import {
  attemptQuiet, attemptView, claimLock, claimSolo, endSolo, exists, held, holders, liveEntries, outsideOf, quotaFiles, readJson, readText, seatHolders, soloHolder, stallOf,
} from './io-node.mjs'
import { MAX_ATTEMPT, claimFile, pipeName, startLauncher, taskkillTree } from './liveness.mjs'
import { removeTree as removeTreeNow } from './remove-tree.mjs'
import { attempts as seatAttempts, listed } from './supervise/attempts.mjs'
import { killer } from './supervise/kill.mjs'
import { worktrees } from './supervise/worktree.mjs'

const GH_MISSING = 'gh gave no GitHub token here, so this seat ran without GitHub credentials: a push or a pull request over HTTPS may have failed.'
const WIN = process.platform === 'win32'
const TICK_MS = Number(process.env.SEAT_ROUTER_TICK_MS) || (WIN ? 5_000 : 2_000)
const QUOTA_CHECK_MS = 60_000
const COMMAND_MS = 120_000
const DEFAULT_BUSY_AT = 80
const HELD_LINE = 'A process of this seat\'s CLI may still be running, so its worktree and HOME were kept until it ends.'

const main = async dir => {
  const runtime = dirname(fileURLToPath(import.meta.url))
  const seat = readJson(join(dir, 'seat.json'))
  if (seat?.schema !== SEAT_SCHEMA) {
    process.stderr.write('supervise: ' + dir + ' holds no seat.json this version reads\n')
    process.exit(1)
  }
  const { env, home, os } = seat.launch
  const lock = await claimLock(dir)
  if (!lock) process.exit(0)

  // A successor that took the seat over is its only writer, also of an effect this supervisor had begun: every write,
  // signal and command checks the lock right before it acts, so after every await too.
  const fenced = effect => (...args) => {
    if (!lock.mine()) process.exit(0)
    return effect(...args)
  }
  const writeAtomic = fenced(io.writeAtomic)
  const writeFileSync = fenced(fs.writeFileSync)
  const mkdirSync = fenced(fs.mkdirSync)
  const rmSync = fenced(fs.rmSync)
  const appendFileSync = fenced(fs.appendFileSync)
  const renameSync = fenced(fs.renameSync)
  const removeTree = fenced(removeTreeNow)
  const claim = fenced(claimFile)
  const quiet = folder => attemptQuiet(folder, claim)
  const signalGroup = fenced(pgid => process.kill(-pgid, 'SIGKILL'))
  const interrupt = fenced(pid => process.kill(pid, 'SIGINT'))
  const killWindowsTree = fenced(taskkillTree)
  const launchNow = fenced(startLauncher)

  const view = attemptView(env)
  const sleep = ms => new Promise(resolve => setTimeout(resolve, Math.max(0, ms)))
  const cli = name => seat.launch.clis?.[name] ?? name
  const solo = candidate => candidate.vendor === 'claude' && candidate.account === undefined && Boolean(ADAPTERS.claude.soloOn(os))
  const budgets = seat.candidates.map(candidate => ADAPTERS[candidate.vendor].resume?.budget ?? 0)
  const workDir = () => seat.isolation === 'worktree' ? join(dir, 'wt') : dir
  const guarded = runsGuarded(seat)

  // On a timeout the command's group is ended while the command is still an unreaped child, so its id cannot be reused.
  const run = (argv, cwd) => {
    if (!lock.mine()) process.exit(0)
    let started
    try { started = command(cli(argv[0]), argv.slice(1), env) } catch (error) { return Promise.resolve({ exitCode: 127, stdout: '', stderr: error.message }) }
    return new Promise(resolve => {
      const child = spawn(started.file, started.args, { ...started.options, cwd, env, detached: !WIN, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
      let stdout = ''
      let stderr = ''
      let exited = false
      child.stdout.on('data', chunk => { stdout += chunk })
      child.stderr.on('data', chunk => { stderr += chunk })
      const timer = setTimeout(() => {
        if (!exited) {
          if (WIN) taskkillTree(child.pid)
          else try { process.kill(-child.pid, 'SIGKILL') } catch {}
        }
        resolve({ exitCode: 124, stdout, stderr: argv[0] + ' did not finish in ' + COMMAND_MS / 1000 + ' seconds' })
      }, COMMAND_MS)
      child.on('exit', () => { exited = true })
      child.on('error', error => {
        clearTimeout(timer)
        resolve({ exitCode: 127, stdout, stderr: error.message })
      })
      child.on('close', code => {
        clearTimeout(timer)
        resolve({ exitCode: code ?? 1, stdout, stderr })
      })
    })
  }
  const git = (args, cwd = seat.cwd) => run(['git', ...args], cwd)

  const accountKey = folder => {
    try { return ADAPTERS.claude.accountKey(realpathSync.native(folder).replaceAll('\\', '/')) } catch { return ADAPTERS.claude.accountKey(folder) }
  }

  const scopesOf = index => {
    const recorded = seat.scopes?.[index]
    if (recorded) return recorded
    const candidate = seat.candidates[index]
    if (candidate.vendor !== 'claude') return ADAPTERS[candidate.vendor].scopesOf(candidate)
    const folder = candidate.account === undefined ? env.CLAUDE_CONFIG_DIR ?? join(env.HOME ?? env.USERPROFILE ?? '', '.claude') : seat.launch.accounts[candidate.account] ?? ''
    return ADAPTERS.claude.scopesOf(candidate, accountKey(folder))
  }

  const standings = () => {
    const ledger = merge(quotaFiles(home), Date.now(), seat.busyAt ?? DEFAULT_BUSY_AT)
    const running = {}
    for (const entry of liveEntries(home)) {
      if (entry.id === seat.id || !(entry.vendor in ADAPTERS)) continue
      const family = familyOf({ vendor: entry.vendor, model: String(entry.model ?? ''), effort: '' })
      running[family] = (running[family] ?? 0) + 1
    }
    return {
      quota: seat.candidates.map((_, index) => {
        const { state, until } = stateOf(ledger, scopesOf(index))
        return { state, ...(until === undefined ? {} : { until }) }
      }),
      families: seat.candidates.map(candidate => familyOf(candidate)), running,
    }
  }

  /** Returns the reset a quota ending's vendor or reading gave, if any. */
  const recordQuota = async (index, quota) => {
    const adapter = ADAPTERS[seat.candidates[index].vendor]
    const scopes = scopesOf(index)
    const now = Date.now()
    let readings = []
    // A stream that cannot be read adds no reading: the ledger then leaves the scope as the other writers say.
    try { readings = ((await adapter.passiveQuota?.(view, dir, scopes)) ?? []).map(reading => ({ ...reading, at: now })) } catch {}
    let exhaustions = []
    let given
    if (quota) {
      const out = await adapter.exhaustedScopes(view, dir, scopes).catch(() => ({ scopes }))
      const full = readings.flatMap(reading => reading.windows.filter(window => window.usedPct >= RULES.outPct && window.resetsAt > now).map(window => window.resetsAt))
      given = out.until ?? (full.length ? Math.max(...full) : undefined)
      exhaustions = out.scopes.map(scope => ({ scope, at: now, until: given ?? now + RULES.exhaustionMs, detail: quota.detail }))
    }
    if (readings.length || exhaustions.length) {
      const path = join(home, 'quota', 'seat-' + seat.id + '.json')
      writeAtomic(path, JSON.stringify(withObservations(readJson(path), 'seat-' + seat.id, now, { readings, exhaustions })))
    }
    return given
  }

  const updateLive = fields => {
    const path = liveFile(home, seat.id)
    const entry = readJson(path)
    if (entry) writeAtomic(path, JSON.stringify({ ...entry, ...fields }, null, 2))
  }

  const effectFailed = detail => writeAtomic(join(dir, 'effect-failed.json'), JSON.stringify({ detail }))

  const fx = {
    dir, seat, runtime, view, win: WIN, tickMs: TICK_MS, sleep, run, git, claim, quiet, holders, outsideOf,
    seatHolders: paths => seatHolders(dir, paths, claim), writeAtomic, writeFileSync, rmSync, appendFileSync, removeTree,
    interrupt, signalGroup, killWindowsTree, updateLive, effectFailed, recordQuota,
  }
  const attempts = seatAttempts(fx)
  const { attemptDir, readings, launchers, fence, attemptOf, releaseAttempt, endAttempt, judge } = attempts
  const kill = killer(fx, attempts)
  const { ready, worktree, probeOwner, releaseWorktree } = worktrees(fx)

  /** @returns {Promise<import('./core/lifecycle.mjs').Tree>} */
  const readTree = async () => {
    const names = readdirSync(dir).filter(name => /^attempt-\d+$/.test(name)).sort((a, b) => Number(a.slice(8)) - Number(b.slice(8)))
    readings.clear()
    const attempts = []
    for (const name of names) {
      const attempt = await attemptOf(name)
      if (attempt) attempts.push(attempt)
    }
    const holder = seat.candidates.some(solo) ? await soloHolder(home) : undefined
    const release = readJson(join(dir, 'release.json'))
    const launchMayBeDue = attempts.every(attempt => attempt.ending)
    const routing = launchMayBeDue ? standings() : {}
    return {
      seat, generation: lock.generation, accepted: exists(join(dir, 'accepted')), refused: exists(join(dir, 'refused')), ...routing,
      worktree: /** @type {'none'|'absent'|'ready'} */ (seat.isolation !== 'worktree' ? 'none' : ready() ? 'ready' : 'absent'),
      attempts, next: names.length ? Number(names.at(-1)?.slice(8)) + 1 : 1, stopRequested: exists(join(dir, 'stop')),
      slotTaken: seat.candidates.map(candidate => solo(candidate) && holder !== undefined && holder !== seat.id),
      ...(exists(join(dir, 'effect-failed.json')) ? { effectFailed: readJson(join(dir, 'effect-failed.json'))?.detail ?? 'an effect failed' } : {}),
      ...(exists(join(dir, 'verdict.json')) ? { verdict: readJson(join(dir, 'verdict.json')) } : {}),
      released: release !== undefined, releasePending: release?.pending === true,
      reported: exists(join(dir, 'report.md')), outcome: exists(outcomeFile(home, seat.id)), mailed: exists(join(dir, 'mailed')),
      live: exists(liveFile(home, seat.id)),
    }
  }

  // A guarded seat reaches GitHub through the operator's gh token, passed in the environment only: the seat's HOME cannot
  // reach the keychain. A machine without gh, or without a login, runs the seat without it.
  const ownerEnv = async () => {
    const token = await run(['gh', 'auth', 'token'], dir)
    if (token.exitCode !== 0 || !token.stdout.trim()) {
      writeFileSync(join(dir, 'gh-missing'), '')
      return {}
    }
    return { GH_TOKEN: token.stdout.trim(), GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'credential.https://github.com.helper', GIT_CONFIG_VALUE_0: '!gh auth git-credential' }
  }

  const factsIo = {
    read: async path => readText(path),
    list: async path => readdirSync(path, { withFileTypes: true }).map(entry => ({ name: entry.name, kind: entry.isDirectory() ? 'dir' : 'file' })),
    settings: async key => seat.launch.settings[key],
    run: async (argv, init) => run(argv, init?.cwd ?? dir),
    home: env.HOME ?? env.USERPROFILE ?? '',
  }

  /** The checkouts a worktree reviewer leaves alone: the one the seat was asked from, and the one holding its repository. */
  const mainCheckouts = async () => {
    const found = await git(['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir'])
    if (found.exitCode !== 0) throw new Error('git could not name the main checkout: ' + found.stderr.trim())
    const [top, common] = found.stdout.trim().split('\n')
    return [...new Set([top, common.replace(/[\\/]\.git$/, '')])]
  }

  const launch = async ({ n, index, resume, rerun }, tree) => {
    if (n > MAX_ATTEMPT) return effectFailed('attempt ' + n + ' is past the ' + MAX_ATTEMPT + ' attempts a seat may make')
    const candidate = seat.candidates[index]
    let slot
    if (solo(candidate)) {
      slot = await claimSolo(home, { seat: seat.id, dir, n, endpoint: lock.endpoint })
      if (slot === undefined) return sleep(TICK_MS)
    }
    const folder = attemptDir(n)
    try {
      mkdirSync(folder)
    } catch (error) {
      if (slot !== undefined) endSolo(home, slot)
      if (error.code === 'EEXIST') return
      throw error
    }
    writeAtomic(join(folder, 'attempt.json'), JSON.stringify({ n, index, startedAt: Date.now(), rankedAs: tree.quota?.[index]?.state ?? 'unknown',
      ...(resume === undefined ? {} : { resume }), ...(rerun ? { rerun: true } : {}), ...(WIN ? { pipe: pipeName() } : {}) }))
    updateLive({ status: 'running', vendor: candidate.vendor, model: candidate.model, effort: candidate.effort, account: candidate.account, solo: solo(candidate), attemptAt: Date.now(), stalled: undefined, stalledAt: undefined })
    const adapter = ADAPTERS[candidate.vendor]
    const isOwner = seat.tier === 'owner'
    const main = !isOwner && guarded ? await mainCheckouts() : []
    const guard = 'node "' + join(runtime, 'owner-guard.mjs').replaceAll('\\', '/') + '" --own "' + dir + '"'
      + (main.length ? ' --reviewer' + main.map(folder => ' --main "' + folder + '"').join('') : '')
    const configDir = candidate.account === undefined ? env.CLAUDE_CONFIG_DIR : seat.launch.accounts[candidate.account]
    const context = {
      seat: { id: seat.id, dir, workDir: workDir(), tier: seat.tier, model: candidate.model, effort: candidate.effort,
        isolation: seat.isolation, ...(candidate.account === undefined ? {} : { account: candidate.account }), ...(resume === undefined ? {} : { resumeConversation: resume }) },
      brief: isOwner ? seat.brief + '\n' + OWNER_GUARD_NOTE : main.length ? seat.brief + '\n' + reviewerNote(workDir(), main, seat.baseSha) : seat.brief,
      os, guard, seatRoot: home, ...(main.length ? { main } : {}),
      ...(configDir ? { configDir } : {}),
    }
    const plan = adapter.plan({ ...context, facts: adapter.facts ? await adapter.facts(factsIo, context) : {} })
    for (const made of plan.dirs) mkdirSync(made, { recursive: true })
    for (const [name, text] of Object.entries(plan.files)) writeFileSync(join(dir, name), text)
    // A sandboxed reviewer's launcher passes the CLI only allowlisted variables besides the spec's own, so the plan's go in the spec.
    const spec = {
      ...plan.spec, argv: [cli(plan.spec.argv[0]), ...plan.spec.argv.slice(1)], env: { ...NO_BUILD_SERVERS, ...plan.spec.env, ...plan.env, GIT_CEILING_DIRECTORIES: home + '/seats' },
      stop: join(dir, 'stop'), deadline: seat.createdAt + DEADLINE_MS, ...(guarded ? {} : { reviewer: true }),
    }
    const launcherEnv = { ...env, ...(guarded ? await ownerEnv() : {}) }
    // Preparation can take long (facts, gh): the deadline holds for the launch itself, not only for the step that chose it.
    if (Date.now() >= spec.deadline) return fence(folder, 'deadline')
    writeAtomic(join(folder, 'spec.json'), JSON.stringify(spec, null, 2))
    const started = { done: false }
    launchers.set(n, started)
    const log = openSync(join(folder, 'launcher.out'), 'w')
    const child = await launchNow(folder, join(runtime, 'run-seat.mjs'), { env: launcherEnv, log })
    closeSync(log)
    child.on('exit', () => { started.done = true })
    child.on('error', () => { started.done = true })
  }

  let quotaCheckedAt = 0
  const watch = async n => {
    const stalled = stallOf(dir, ADAPTERS[seat.candidates[readJson(join(attemptDir(n), 'attempt.json')).index].vendor])
    const current = readJson(liveFile(home, seat.id))
    // Decided from the live entry, not this supervisor's memory: one that died while the entry read stalled left it so.
    if (stalled !== current?.stalled) {
      const same = stalled !== undefined && current?.stalled !== undefined
        && (stalled.startsWith(HUNG_PREFIX) ? current.stalled.startsWith(HUNG_PREFIX) : stalled === current.stalled)
      updateLive({ stalled, stalledAt: stalled === undefined ? undefined : same && typeof current.stalledAt === 'number' ? current.stalledAt : Date.now() })
    }
    await sleep(TICK_MS)
    if (Date.now() - quotaCheckedAt < QUOTA_CHECK_MS) return
    quotaCheckedAt = Date.now()
    await recordQuota(readJson(join(attemptDir(n), 'attempt.json')).index)
  }

  const kept = () => {
    try {
      return readdirSync(join(dir, 'artifacts'), { withFileTypes: true }).filter(entry => entry.isFile()).map(entry => join(dir, 'artifacts', entry.name)).sort()
    } catch {
      return []
    }
  }

  const releaseErrors = () => readdirSync(dir).filter(name => /^attempt-\d+$/.test(name)).map(name => readText(join(dir, name, 'release.err'))).join('')

  // A session writes the delivery record before it deletes its claim, so the mailbox is read before the record.
  const mailedBefore = box => {
    let names = []
    try {
      names = readdirSync(box)
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
    return names.some(name => name === seat.id || claimOf(name)?.id === seat.id) || exists(deliveryFile(home, seat.id))
  }

  const WAIT_STALL = { quota: 'waiting for quota reset', slot: 'waiting for the Claude slot' }

  const wait = async ({ until, why }) => {
    const from = Date.now()
    const waiting = why === 'quota' || why === 'slot'
    const status = waiting ? 'waiting' : 'running'
    const stalled = WAIT_STALL[why]
    const current = readJson(liveFile(home, seat.id))
    const stalledAt = stalled === undefined ? undefined : current?.stalled === stalled && typeof current?.stalledAt === 'number' ? current.stalledAt : from
    if (current?.status !== status || current?.stalled !== stalled || current?.stalledAt !== stalledAt) {
      updateLive({ status, stalled, stalledAt })
    }
    await sleep(Math.min(until - from, TICK_MS))
    if (!waiting) return
    const waits = readJson(join(dir, 'waits.json')) ?? {}
    writeAtomic(join(dir, 'waits.json'), JSON.stringify({ ...waits, [why]: (waits[why] ?? 0) + Date.now() - from }))
  }

  const apply = async (next, tree) => {
    switch (next.kind) {
      case 'exit': return process.exit(0)
      case 'abandon': {
        if (held(await seatHolders(dir, [dir], claim))) return sleep(TICK_MS)
        // Renamed out of seats/ first, so a crash leaves a folder prune-seats deletes rather than one nothing finds.
        const trash = join(dirname(dir), '.trash-' + seat.id)
        renameSync(dir, trash)
        fs.rmSync(liveFile(home, seat.id), { force: true })
        removeTreeNow(trash)
        return process.exit(0)
      }
      case 'outcome': return writeAtomic(outcomeFile(home, seat.id), JSON.stringify(outcomeOf(tree, tree.verdict, Date.now()), null, 2))
      case 'mail': {
        const box = mailDir(home, seat.sessionId)
        if (!mailedBefore(box)) {
          mkdirSync(box, { recursive: true })
          writeFileSync(join(box, seat.id), '')
        }
        writeFileSync(join(dir, 'mailed'), '')
        return
      }
      case 'unlive': return rmSync(liveFile(home, seat.id), { force: true })
      case 'verdict': return writeAtomic(join(dir, 'verdict.json'), JSON.stringify(next.verdict))
      case 'release': {
        const found = next.held ? 'unknown' : await seatHolders(dir, [join(dir, 'wt')], claim)
        if (held(found)) {
          const using = found === 'unknown' ? '' : ' In its worktree: ' + listed(found) + '.'
          writeAtomic(join(dir, 'release.json'), JSON.stringify({ line: HELD_LINE + using, pending: true }))
          if (next.held) return
          // Past the deadline, what a process still uses is left to prune-seats.
          if (tree.reported && Date.now() >= seat.createdAt + DEADLINE_MS) return process.exit(0)
          return sleep(TICK_MS)
        }
        let line
        try { line = await releaseWorktree() } catch (error) { line = 'Worktree: could not be released (' + error.message + ')' }
        writeAtomic(join(dir, 'release.json'), JSON.stringify(line === undefined ? {} : { line }))
        // A codex reviewer's scratch (vendors/codex.mjs); one a process still uses is left to prune-seats.
        const scratch = join(dir, 'tmp')
        if (!held(await seatHolders(dir, [scratch], claim))) removeTree(scratch)
        return
      }
      case 'settle':
        if (await releaseAttempt(next.n)) writeFileSync(join(attemptDir(next.n), 'released'), '')
        return
      case 'report': {
        const notes = exists(join(dir, 'gh-missing')) ? [GH_MISSING] : []
        return writeAtomic(join(dir, 'report.md'), reportText(tree, tree.verdict, {
          release: readJson(join(dir, 'release.json'))?.line, kept: kept(), keepFailed: releaseErrors(),
          waits: readJson(join(dir, 'waits.json')) ?? {}, notes, ...seat.isolation === 'worktree' ? { worktree: workDir() } : {},
        }))
      }
      case 'worktree': return worktree()
      case 'probe-owner': return probeOwner(next.n)
      case 'launch':
        try { await launch(next, tree) } catch (error) { effectFailed('launching ' + seat.candidates[next.index].vendor + ' failed: ' + error.message) }
        return
      case 'watch': return watch(next.n)
      case 'kill': return kill(next)
      case 'judge': return judge(next.n)
      case 'end': return endAttempt(next.n, next.ending)
      case 'wait': return wait(next)
    }
  }

  for (;;) {
    if (!lock.mine()) process.exit(0)
    let next
    try {
      const tree = await readTree()
      next = step(tree, Date.now(), budgets)
      if (!lock.mine()) process.exit(0)
      await apply(next, tree)
    } catch (error) {
      fs.appendFileSync(join(dir, 'supervisor.err'), new Date().toISOString() + ' ' + (next?.kind ?? 'read') + ': ' + (error.stack ?? error.message) + '\n')
      await sleep(TICK_MS)
    }
  }
}

// Run as a script only, so a test can import the module without starting a supervisor.
const isEntry = () => process.argv[1] !== undefined && exists(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
if (isEntry()) await main(process.argv[2])
