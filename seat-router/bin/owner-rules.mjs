// The owner seat's refusals, judged one simple command at a time over what shell-words.mjs reads from a line.
import { existsSync, realpathSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import nodePath from 'node:path'
import { isSeatId } from './core/layout.mjs'
import { expand, expansion, place, simpleCommands } from './shell-words.mjs'

const GIT_VALUE_OPTIONS = ['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--config-env']
const PUSH_VALUE_OPTIONS = ['--repo', '--receive-pack', '--exec', '-o', '--push-option']
const DEFAULT_BRANCHES = ['main', 'master', 'dev', 'develop', 'trunk']

export const shortFlags = word => /^-[A-Za-z]+$/.test(word) ? word.slice(1) : ''

/**
 * Where a folder is on disk, links resolved, for the part of it that exists. A folder of the other platform's paths stays
 * as written; null when the disk cannot answer.
 */
export const real = (dir, path) => {
  if (path !== nodePath) return dir
  let head = dir
  while (!existsSync(head) && path.dirname(head) !== head) head = path.dirname(head)
  try {
    return path.join(realpathSync.native(head), path.relative(head, dir))
  } catch {
    return null
  }
}

/** A folder as Windows compares it, case and `\\?\` folded; as written elsewhere. */
export const folded = (dir, path) => path.sep === '\\' ? dir.replace(/^\\\\\?\\/, '').toLowerCase() : dir

/** Whether `dir` is `root` or inside it, links resolved. */
export const within = (dir, root, path) => {
  const [inner, outer] = [dir, root].map(each => each === null || each === undefined ? null : real(each, path))
  if (inner === null || outer === null) return false
  const [a, b] = [folded(inner, path), folded(outer, path)]
  return a === b || a.startsWith(b.endsWith(path.sep) ? b : b + path.sep)
}

/** A git command's folder (moved by -C and --work-tree; null where the guard cannot place it), --git-dir, subcommand and its arguments. */
export const gitCommand = (args, at, lookup, path) => {
  let folder = at
  let tree
  let gitDir
  let index = 0
  for (; args[index]?.startsWith('-'); index += 1) {
    const option = args[index]
    const glued = option.startsWith('--') && option.includes('=')
    const flag = glued ? option.slice(0, option.indexOf('=')) : option
    const value = glued ? option.slice(option.indexOf('=') + 1) : GIT_VALUE_OPTIONS.includes(flag) ? args[++index] : undefined
    if (flag === '-C') folder = place(folder, expand(value, lookup), path)
    else if (flag === '--work-tree') tree = value
    else if (flag === '--git-dir') gitDir = value
  }
  const placed = value => value === undefined ? undefined : place(folder, expand(value, lookup), path)
  return { folder: tree === undefined ? folder : placed(tree), gitDir: placed(gitDir), sub: args[index] ?? '', rest: args.slice(index + 1) }
}

const branchOf = ref => ref.replace(/^refs\/heads\//, '')

// Subcommands that discard work, or move the branch, of the checkout they run in.
const discards = (sub, rest) => ['checkout', 'switch', 'restore', 'rm', 'reset'].includes(sub)
  || (sub === 'clean' && rest.some(arg => arg === '--force' || shortFlags(arg).includes('f')))
  || (sub === 'stash' && !['list', 'show'].includes(rest[0] ?? ''))

const FORCE_REASON = 'Force-push only onto the branch checked out here, and never onto main, master, dev, develop or trunk; '
  + '--force-with-lease may update another branch of yours.'
const HOOKS_REASON = 'Push with the repository\'s own push hooks: no --no-verify.'
const DELETE_BRANCH_REASON = name => `Delete only a branch this seat created or checked out, never a default branch: ${name} is not one.`
// A default branch or another seat's branch (ctx.kept) is never a push target: the advice there is a pull request.
const HELD_BRANCH_REASON = (name, ctx) => `Do not move branch ${name}: another worktree has it checked out, and moving its ref under that worktree lets its next commit revert your work. `
  + 'Commit on this seat\'s own branch, push it with git push origin HEAD, and open a pull request'
  + (ctx.kept(name) ? '.' : ` (or, to update ${name} itself, git push origin HEAD:${name}).`)

// How git checkout, git switch and git worktree add take a branch: the short options whose value is glued or the next
// word, the long ones with a value, the option that moves the named branch outright, the ones that make a new branch
// (a start point they name is not moved), the one that checks out a branch another worktree has, and which plain word
// names that branch.
const BRANCH_OPTIONS = {
  checkout: { short: 'bBU', values: ['--orphan', '--conflict', '--pathspec-from-file', '--unified', '--inter-hunk-context'],
    force: ['-B'], creates: ['-b', '--orphan', '--detach'], ignores: ['--ignore-other-worktrees'], at: 0 },
  switch: { short: 'cC', values: ['--create', '--force-create', '--orphan', '--conflict'],
    force: ['-C', '--force-create'], creates: ['-c', '--create', '--orphan', '--detach', '-d'], ignores: ['--ignore-other-worktrees'], at: 0 },
  'worktree add': { short: 'bB', values: ['--reason'],
    force: ['-B'], creates: ['-b', '--orphan', '--detach', '-d'], ignores: ['-f', '--force'], at: 1 },
}

// The options one word gives: `--name=value`, `--name`, or a short cluster read letter by letter, where a letter that
// takes a value ends it (`-qBname` is -q, then -B with the value name; `-bfooB` is -b with the value fooB).
const optionsOf = (arg, short) => {
  if (arg.startsWith('--')) {
    const at = arg.indexOf('=')
    return at === -1 ? [{ name: arg }] : [{ name: arg.slice(0, at), value: arg.slice(at + 1) }]
  }
  const found = []
  for (let index = 1; index < arg.length; index += 1) {
    const name = '-' + arg[index]
    if (!short.includes(arg[index])) {
      found.push({ name })
      continue
    }
    const glued = arg.slice(index + 1)
    found.push(glued ? { name, value: glued } : { name })
    break
  }
  return found
}

/**
 * Branches checked out in other worktrees of the same repository, from `git worktree list --porcelain`.
 * Excludes the worktree rooted at `currentTop`.
 */
export const parseHeldBranches = (porcelain, currentTop, path = nodePath) => {
  if (!currentTop) return []
  const here = real(currentTop, path)
  if (here === null) return []
  const hereKey = folded(here, path)
  const held = []
  let worktree
  for (const line of porcelain.split(/\r?\n/)) {
    if (line === '') worktree = undefined
    else if (line.startsWith('worktree ')) worktree = line.slice('worktree '.length)
    else if (line.startsWith('branch refs/heads/') && worktree !== undefined) {
      const resolved = real(worktree, path)
      if (resolved !== null && folded(resolved, path) !== hereKey) {
        held.push(line.slice('branch refs/heads/'.length))
      }
    }
  }
  return held
}

// The branch a git command would move, or check out, even when another worktree has it checked out, or undefined.
const movedBranch = (sub, rest) => {
  const key = sub === 'worktree' && rest[0] === 'add' ? 'worktree add' : sub
  const spec = Object.hasOwn(BRANCH_OPTIONS, key) ? BRANCH_OPTIONS[key] : undefined
  if (spec !== undefined) {
    const words = sub === 'worktree' ? rest.slice(1) : rest
    let ignores = false
    let creates = false
    const plain = []
    for (let index = 0; index < words.length; index += 1) {
      const arg = words[index]
      if (arg === '--') break
      if (!arg.startsWith('-') || arg === '-') {
        plain.push(arg)
        continue
      }
      for (const { name, value } of optionsOf(arg, spec.short)) {
        const takes = (name.length === 2 && spec.short.includes(name[1])) || spec.values.includes(name)
        const given = value ?? (takes ? words[++index] : undefined)
        if (spec.force.includes(name)) return given
        if (spec.creates.includes(name)) creates = true
        if (spec.ignores.includes(name)) ignores = true
      }
    }
    return ignores && !creates ? plain[spec.at] : undefined
  }
  if (sub === 'update-ref') {
    for (let index = 0; index < rest.length; index += 1) {
      const arg = rest[index]
      if (arg === '--') {
        const ref = rest[index + 1]
        return ref?.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : undefined
      }
      if (arg === '-m') { index += 1; continue }
      if (arg.startsWith('-')) continue
      return arg.startsWith('refs/heads/') ? arg.slice('refs/heads/'.length) : undefined
    }
  }
  return undefined
}

// Why a push is refused: it deletes a branch that is not this seat's (see ctx.mine), forces a branch that stays (see
// ctx.kept) or another branch than `branch` with more than a lease, skips the push hooks, or mirrors or prunes.
const pushRefusal = (args, ctx) => {
  const plain = []
  let lease = false
  let hard = false
  let deletes = false
  let every = false
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    if (arg === '--no-verify') return HOOKS_REASON
    if (arg === '--mirror' || arg === '--prune') return 'Push named branches, without --mirror or --prune: both delete remote branches.'
    if (arg.startsWith('--force-with-lease') || arg === '--force-if-includes') lease = true
    else if (arg === '--force' || shortFlags(arg).includes('f')) hard = true
    else if (arg === '--delete' || shortFlags(arg).includes('d')) deletes = true
    else if (arg === '--all' || arg === '--branches') every = true
    else if (PUSH_VALUE_OPTIONS.includes(arg)) index += 1
    else if (!arg.startsWith('-')) plain.push(arg)
  }
  const specs = plain.slice(1)
  const deleted = specs.flatMap(spec => deletes ? [spec] : /^\+?:./.test(spec) ? [spec.slice(spec.indexOf(':') + 1)] : []).map(branchOf)
  const other = deleted.find(name => !ctx.mine(name))
  if (other !== undefined) return DELETE_BRANCH_REASON(other)
  hard ||= specs.some(spec => spec.startsWith('+'))
  if (!hard && !lease) return undefined
  if (every) return FORCE_REASON
  const branch = ctx.branch()
  const targets = specs.filter(spec => !/^\+?:/.test(spec)).map(spec => {
    const target = spec.replace(/^\+/, '').split(':').at(-1) ?? ''
    return ['HEAD', '@'].includes(target) ? branch : branchOf(target)
  })
  const lands = targets.length ? targets : [branch]
  return lands.some(target => !target || ctx.kept(target)) || (hard && lands.some(target => target !== branch)) ? FORCE_REASON : undefined
}

const RECURSE = /^-r(e(c(u(r(s(e)?)?)?)?)?)?(:.*)?$/i
const FORCE_PARAMETER = /^-fo(r(c(e)?)?)?(:.*)?$/i

// The targets of a forced recursive delete (rm -rf, PowerShell's Remove-Item -Recurse -Force, cmd's rd /s /q), or undefined.
const forcedTargets = (name, args) => {
  if (['rd', 'rmdir', 'del', 'erase'].includes(name) && args.some(arg => /^\/s$/i.test(arg)) && args.some(arg => /^\/[qf]$/i.test(arg))) {
    return args.filter(arg => !/^\/[a-z?]$/i.test(arg))
  }
  if (!['rm', 'remove-item', 'ri', 'del', 'erase', 'rd', 'rmdir'].includes(name)) return undefined
  const flags = args.filter(arg => arg.startsWith('-'))
  const recursive = flags.some(arg => arg === '--recursive' || RECURSE.test(arg) || (!FORCE_PARAMETER.test(arg) && /[rR]/.test(shortFlags(arg))))
  const force = flags.some(arg => arg === '--force' || FORCE_PARAMETER.test(arg) || shortFlags(arg).includes('f'))
  return recursive && force ? args.filter(arg => !arg.startsWith('-')) : undefined
}

const DELETE_REASON = 'Do not force-delete the filesystem root, the home folder, the main checkout, the seats folder, this seat\'s folder '
  + 'or its worktree, or a folder that holds one: name the folders inside them to delete.'
const OTHER_SEAT_REASON = 'Do not force-delete another seat\'s folder or anything in it: its work is not this seat\'s to discard.'
const CHECKOUT_REASON = dir => `Do not force-delete ${dir}: it is a git checkout, and only one this seat made in its folder or a temp folder may go.`
// The variable a word starts with: $X, ${X}, $env:X or %X%.
const LEADING_VARIABLE = /^(?:\$env:([A-Za-z_]\w*)|\$\{([A-Za-z_]\w*)\}|\$([A-Za-z_]\w*|\d)|%([A-Za-z_]\w*)%)/
const UNSET_REASON = name => `Do not force-delete a path that starts with $${name}: nothing sets it, so the delete would start at the filesystem root.`
const THROUGH_REASON = (name, dir, reason) => `Nothing sets $${name}, so this delete reaches ${dir}. ${reason}`

// Why a forced recursive delete of `dir` is refused: it is, or holds, the filesystem root or a folder ctx.protected keeps;
// it is in another seat's folder; or it is a git checkout outside this seat's folder and the temp folders (but one that
// holds a folder ctx.protected keeps).
const deleteRefusal = (dir, ctx) => {
  const { path, seats } = ctx
  if (dir === null) return undefined
  if ([path.parse(dir).root, ...ctx.protected].some(root => within(root, dir, path))) return DELETE_REASON
  const [inner, outer] = [dir, seats].map(each => each === undefined ? null : real(each, path))
  const seat = inner !== null && outer !== null && within(inner, outer, path) ? path.relative(outer, inner).split(path.sep)[0] : ''
  if (isSeatId(seat) && !within(dir, ctx.seat, path)) return OTHER_SEAT_REASON
  if (path !== nodePath || !existsSync(path.join(dir, '.git'))) return undefined
  const scratch = ctx.temp.filter(temp => !ctx.protected.some(kept => within(kept, temp, path)))
  return [ctx.seat, ...scratch].some(root => within(dir, root, path)) ? undefined : CHECKOUT_REASON(dir)
}

/**
 * Why an owner seat may not run one simple command of a line, or undefined.
 * @param {import('./shell-words.mjs').SimpleCommand} command
 * @param {ReturnType<typeof ownerContext>} ctx
 */
export const ownerRefusal = ({ program: name, argv, folder: at, lookup, isSet }, ctx) => {
  const args = argv.slice(1)
  const { path } = ctx
  if (name === 'git') {
    const { folder, sub, rest } = gitCommand(args, at, lookup, path)
    if (sub === 'reset' && rest.includes('--hard')) return 'Use a reversible Git operation instead of git reset --hard.'
    if (sub === 'worktree' && ['remove', 'move'].includes(rest[0] ?? '')) {
      return 'Leave every worktree where it is and, when a branch you need is checked out in another, work from a new branch or a detached HEAD.'
    }
    if (discards(sub, rest) && ctx.seat !== undefined && folder !== null && !within(folder, ctx.seat, path)) {
      return `Run git ${sub} only inside this seat's folder, ${ctx.seat}: this line runs it in ${folder}.`
    }
    const moved = movedBranch(sub, rest)
    if (moved !== undefined && folder !== null) {
      const target = branchOf(expand(moved, lookup) ?? moved)
      // update-ref names the ref outright, so it moves a branch from the worktree that has it too (a -C or cd into the
      // main checkout): only this seat's own worktree is spared. With no seat folder known, the folder it runs in is.
      const spared = sub === 'update-ref' ? ctx.tree : undefined
      if (ctx.heldBranches(folder, spared).includes(target)) return HELD_BRANCH_REASON(target, ctx)
    }
    if (sub === 'branch') {
      const flags = rest.map(shortFlags).join('')
      const forced = flags.includes('D') || ((flags.includes('d') || rest.includes('--delete')) && (flags.includes('f') || rest.includes('--force')))
      const other = forced ? rest.filter(arg => !arg.startsWith('-')).map(branchOf).find(name => !ctx.mine(name)) : undefined
      if (other !== undefined) return DELETE_BRANCH_REASON(other)
    }
    return sub === 'push' ? pushRefusal(rest, ctx) : undefined
  }
  if (name === 'gh') {
    const plain = args.filter(arg => !arg.startsWith('-'))
    if (plain[0] === 'pr' && plain[1] === 'merge' && args.includes('--admin')) return 'Do not bypass merge protections.'
    if (plain[0] === 'repo' && plain[1] === 'delete') return 'Do not delete repositories.'
    return undefined
  }
  for (const target of forcedTargets(name, args) ?? []) {
    const variable = LEADING_VARIABLE.exec(target)?.slice(1).find(Boolean)
    if (variable !== undefined && !isSet(variable)) return UNSET_REASON(variable)
    const { text, unset, unknown, aborts } = expansion(target, lookup, isSet)
    // A value the line set but the guard cannot read is a folder it cannot place, and runs.
    if (unknown || aborts || !text) continue
    const glob = text.search(/[*?[]/)
    const dir = place(at, glob === -1 ? text : text.slice(0, glob).replace(/[^\\/]*$/, '') || '.', path)
    const reason = deleteRefusal(dir, ctx)
    if (reason) return unset.length ? THROUGH_REASON(unset[0], dir, reason) : reason
  }
  return undefined
}

/** @typedef {{ cwd?: string, branch?: () => string, checkedOut?: () => string[], heldBranches?: (dir?: string, spared?: string) => string[], path?: typeof nodePath, own?: string, env?: Record<string, string | undefined>, bash?: boolean, main?: string[] }} GuardOptions */

/**
 * What every check of a line reads: the folders a forced recursive delete keeps, the seat's folder and worktree, the
 * branches a force push keeps, and the branches this seat may delete.
 * @param {GuardOptions} options
 */
export const ownerContext = ({ branch = () => '', checkedOut = () => [], heldBranches = () => [], path = nodePath, own, env = {}, bash = false, main = [] }) => {
  const suffix = own === undefined ? undefined : /^seat[.-]([^.]+)$/.exec(path.basename(own))?.[1]
  const seatBranch = suffix === undefined ? undefined : `seat/seat-${suffix}`
  const seat = own === undefined ? undefined : path.resolve(own)
  const homes = [env.HOME, env.USERPROFILE, ...(path === nodePath ? [homedir()] : [])].filter(Boolean).map(home => path.resolve(home))
  const seats = seat === undefined ? undefined : path.dirname(seat)
  return {
    path, env, main, seat, seats,
    windows: path.sep === '\\' && !bash,
    tree: seat === undefined ? undefined : path.join(seat, 'wt'),
    protected: [...homes, ...main, ...(seat === undefined ? [] : [seats, seat, path.join(seat, 'wt')])],
    temp: [env.TMPDIR, env.TEMP, env.TMP, ...(path === nodePath ? [tmpdir()] : []), ...(path.sep === '/' ? ['/tmp'] : [])]
      .filter(Boolean).map(dir => path.resolve(dir)),
    branch,
    heldBranches,
    kept: name => DEFAULT_BRANCHES.includes(name) || (name.startsWith('seat/') && name !== seatBranch),
    mine: name => !DEFAULT_BRANCHES.includes(name) && (name === seatBranch || name === branch() || checkedOut().includes(name)),
  }
}

/** The first refusal `refusal` gives a command of `line`, run from `cwd`, in the order the commands run, or undefined. */
export const firstRefusal = (line, cwd, ctx, refusal) => {
  for (const command of simpleCommands(line, { start: cwd, env: ctx.env, windows: ctx.windows, path: ctx.path })) {
    const reason = refusal(command)
    if (reason) return reason
  }
  return undefined
}

/**
 * Why an owner seat's command line is refused, or undefined when it may run. `branch()` gives the branch checked out
 * where it runs, `checkedOut()` the branches its worktree checked out before; `own` is the seat's folder, which every seat seat-router
 * launches passes as --own (with none, the guard knows no seat folder); `main` the main checkouts; `env` the hook's environment, whose variables a folder or target expands
 * with; `bash` says the line runs in Claude Code's Bash tool, a POSIX shell on every host; `path` is node:path, or
 * path.win32 to decide as Windows does.
 * @param {string} line
 * @param {GuardOptions} [options]
 */
export const guard = (line, options = {}) => {
  const ctx = ownerContext(options)
  return firstRefusal(line, ctx.path.resolve(options.cwd ?? process.cwd()), ctx, command => ownerRefusal(command, ctx))
}
