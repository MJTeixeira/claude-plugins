// A worktree reviewer's refusals on top of the owner's, judged one simple command at a time over what shell-words.mjs
// reads from a line.
import { existsSync } from 'node:fs'
import nodePath from 'node:path'
import { firstRefusal, folded, gitCommand, ownerContext, ownerRefusal, real, shortFlags, within } from './owner-rules.mjs'
import { expand, place } from './shell-words.mjs'

// git subcommands a reviewer must not run in the main checkout or in its own worktree.
const REVIEWER_REFUSED = ['commit', 'push', 'pull', 'merge', 'rebase', 'cherry-pick', 'revert', 'am', 'update-ref']
const REVIEWER_REASON = 'A reviewer seat does not commit, push, merge or rebase in its worktree: check out what you review '
  + '(git fetch, then git checkout <sha>) and report. A scratch repository of its own, as one it makes with git init, is its own.'
const PR_REASON = 'A reviewer seat does not open or merge a pull request: report instead.'
// git subcommands that change no file, ref or setting of the checkout they run in.
const GIT_READS = ['', 'log', 'show', 'diff', 'status', 'rev-parse', 'cat-file', 'ls-files', 'ls-tree', 'ls-remote', 'grep', 'fetch', 'blame',
  'describe', 'shortlog', 'rev-list', 'show-ref', 'for-each-ref', 'merge-base', 'name-rev', 'diff-tree', 'show-branch', 'range-diff', 'help', 'version']
const WRITERS = ['rm', 'rmdir', 'mv', 'touch', 'mkdir', 'tee', 'chmod', 'chown', 'truncate', 'remove-item', 'ri', 'del', 'erase', 'rd',
  'move-item', 'mi', 'move', 'new-item', 'ni', 'set-content', 'sc', 'add-content', 'ac', 'out-file', 'clear-content']
// Programs that write only their last argument.
const COPIERS = ['cp', 'ln', 'install', 'rsync', 'copy-item', 'cpi', 'copy']
const MAIN_REASON = main => `Leave the main checkout (${main.join(', ')}) as it is: run git, folder changes and writes only in your own worktree.`

/** The files an apply_patch envelope adds, updates, deletes or moves to: codex's file-edit tool, or its CLI form run in a shell. */
export const patchFiles = text => [...text.matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+?)\s*$/gm)].map(match => match[1])

const mainFence = (main, own, path) => dir => dir !== null && dir !== undefined && main.some(root => within(dir, root, path))
  && !(own !== undefined && within(dir, own, path))

// Whether `dir` is in the seat's worktree repository: inside the worktree, on disk, with no repository of its own between.
const ownRepository = (dir, tree, path) => {
  if (dir === null || tree === undefined || !existsSync(dir) || !within(dir, tree, path)) return false
  const top = folded(real(tree, path) ?? tree, path)
  for (let at = real(dir, path) ?? dir; folded(at, path) !== top && path.dirname(at) !== at; at = path.dirname(at)) {
    if (existsSync(path.join(at, '.git'))) return false
  }
  return true
}

/**
 * Why a worktree reviewer may not run one simple command of a line beyond what ownerRefusal() refuses, or undefined.
 * @param {import('./shell-words.mjs').SimpleCommand} command
 */
export const reviewerRefusal = ({ program: name, argv, redirects, folder: at, lookup, to }, ctx) => {
  const { path, inMain, main } = ctx
  const lands = target => inMain(place(at, expand(target, lookup), path))
  if (to !== undefined) return inMain(to) ? MAIN_REASON(main) : undefined
  if (redirects.some(lands)) return MAIN_REASON(main)
  const args = argv.slice(1)
  if (name === 'git') {
    const { folder, gitDir, sub, rest } = gitCommand(args, at, lookup, path)
    if ((inMain(folder) || inMain(gitDir)) && !GIT_READS.includes(sub)) return MAIN_REASON(main)
    const dryRun = rest.includes('--dry-run') || rest.some(arg => shortFlags(arg).includes('n'))
    return REVIEWER_REFUSED.includes(sub) && ownRepository(folder, ctx.tree, path) && !(sub === 'push' && dryRun) ? REVIEWER_REASON : undefined
  }
  if (name === 'gh') {
    const plain = args.filter(arg => !arg.startsWith('-'))
    return plain.some((word, at) => word === 'pr' && ['create', 'new', 'merge'].includes(plain[at + 1] ?? '')) ? PR_REASON : undefined
  }
  const targets = args.filter(arg => !arg.startsWith('-'))
  const inPlace = name === 'sed' && args.some(arg => /^-[a-z]*i/.test(arg) || arg.startsWith('--in-place'))
  // sed's first plain word is its script unless -e or -f gives one.
  const scripted = args.some(arg => /^-[a-z]*[ef]/.test(arg) || ['--expression', '--file'].some(option => arg.startsWith(option)))
  if (WRITERS.includes(name) || inPlace) return (inPlace && !scripted ? targets.slice(1) : targets).some(lands) ? MAIN_REASON(main) : undefined
  return COPIERS.includes(name) && targets.length > 1 && lands(targets.at(-1) ?? '') ? MAIN_REASON(main) : undefined
}

/**
 * Why a reviewer seat's command line is refused, or undefined when it may run: whatever guard() refuses an owner, then
 * anything aimed at a `main` checkout (a cd into it, a write, a git command but a read, a command run from it), a commit,
 * push (but --dry-run), merge or rebase in its own worktree, and gh pr create or merge. Options as guard()'s, `main` required.
 * @param {string} line
 * @param {import('./owner-rules.mjs').GuardOptions} [options]
 */
export const reviewerGuard = (line, options = {}) => {
  const ctx = ownerContext(options)
  const cwd = ctx.path.resolve(options.cwd ?? process.cwd())
  const inMain = mainFence(ctx.main, ctx.seat, ctx.path)
  const reviewer = { ...ctx, inMain }
  if (inMain(cwd) || patchFiles(line).some(file => inMain(ctx.path.resolve(cwd, file)))) return MAIN_REASON(ctx.main)
  return firstRefusal(line, cwd, ctx, command => ownerRefusal(command, ctx) ?? reviewerRefusal(command, reviewer))
}

/** Why a reviewer's file tool may not write `file`: it is in a `main` checkout. */
export const reviewerFileGuard = (file, cwd = process.cwd(), path = nodePath, own = undefined, main = []) =>
  mainFence(main, own, path)(path.resolve(cwd, file)) ? MAIN_REASON(main) : undefined
