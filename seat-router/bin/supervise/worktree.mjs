// A worktree seat's worktree, as its supervisor makes, probes and releases it.
import { join } from 'node:path'
import { exists, held, readJson } from '../io-node.mjs'
import { worktreeLetGo, worktreeRelease } from '../worktree.mjs'

export const NO_WORK_BRANCH = 'Branch: none, the seat committed nothing past its base'

/**
 * The worktree effects of the seat in `fx.dir`, over `fx`, the supervisor's fenced I/O: `seat`, `git(args, cwd?)` (in
 * the seat's cwd by default), `sleep(ms)` and `tickMs`, `seatHolders(paths)`, and the fenced `rmSync`, `writeFileSync`,
 * `writeAtomic`, `removeTree` and `effectFailed(detail)`.
 */
export const worktrees = fx => {
  const { dir, seat, git } = fx
  const tree = join(dir, 'wt')
  const branch = 'seat/' + seat.id

  // git makes wt/.git and locks the worktree before it checks out a file, so only `wt-ready`, written once `git worktree
  // add` exited 0, says a CLI may run in it.
  const ready = () => exists(join(dir, 'wt-ready')) && exists(join(tree, '.git'))

  const worktree = async () => {
    if (held(await fx.seatHolders([tree]))) return fx.sleep(fx.tickMs)
    // What an add cut short left (a crash, or on Windows the end of the supervisor's job) is half made and still locked.
    await git(['worktree', 'remove', '--force', '--force', tree])
    fx.rmSync(tree, { recursive: true, force: true })
    await git(['worktree', 'prune'])
    const has = (await git(['rev-parse', '--verify', '--quiet', 'refs/heads/' + branch])).exitCode === 0
    const added = has ? await git(['worktree', 'add', tree, branch]) : await git(['worktree', 'add', '-b', branch, tree, seat.baseSha])
    if (added.exitCode !== 0) return fx.effectFailed('git worktree add failed: ' + added.stderr.trim())
    fx.writeFileSync(join(dir, 'wt-ready'), '')
  }

  const probeOwner = async n => {
    const head = await git(['-C', tree, 'rev-parse', 'HEAD'])
    const status = await git(['-C', tree, 'status', '--porcelain'])
    const unchanged = head.exitCode === 0 && head.stdout.trim() === seat.baseSha && status.exitCode === 0 && !status.stdout.trim()
    fx.writeAtomic(join(dir, 'attempt-' + n, 'owner.json'), JSON.stringify({ unchanged }))
  }

  const hasBranch = async name => (await git(['rev-parse', '--verify', '--quiet', 'refs/heads/' + name])).exitCode === 0

  /** How many commits `ref` has past the seat's base, undefined when git cannot count them. */
  const pastBase = async ref => {
    const counted = await git(['rev-list', '--count', seat.baseSha + '..' + ref, '--'])
    return counted.exitCode === 0 ? Number(counted.stdout.trim()) : undefined
  }

  /** Whether another local or a remote-tracking branch reaches local branch `name`'s tip, so deleting `name` loses no commit. */
  const reachedElsewhere = async name => {
    const refs = await git(['for-each-ref', '--format=%(refname)', '--contains', 'refs/heads/' + name, 'refs/heads/', 'refs/remotes/'])
    return refs.exitCode === 0 && refs.stdout.split('\n').some(ref => ref.trim() && ref.trim() !== 'refs/heads/' + name)
  }

  /**
   * Where an owner's committed work is once its worktree, last on branch `head`, is settled (`kept` when it stays): its own
   * `seat/<id>` when that has commits past the base (or git cannot tell) or the kept worktree is on it, else `head` when
   * that has commits past the base, else a branch at the saved final commit `sha`, else nowhere.
   * An own branch with nothing past the base is deleted locally when another ref reaches its tip; no remote branch is touched.
   */
  const ownerBranch = async (head, kept, sha) => {
    const has = await hasBranch(branch)
    if ((has ? await pastBase('refs/heads/' + branch) : 0) !== 0 || (kept && head === branch)) return branch
    if (has && await reachedElsewhere(branch)) await git(['branch', '-D', branch])
    if (head !== undefined && head !== branch && (await pastBase('refs/heads/' + head)) !== 0) return head
    if (sha === undefined || (await pastBase(sha)) === 0) return undefined
    const refs = await git(['for-each-ref', '--points-at', sha, '--format=%(refname) %(symref)', 'refs/heads/', 'refs/remotes/'])
    if (refs.exitCode !== 0) return undefined
    const ref = refs.stdout.split('\n').find(line => line.trim() && !line.trim().includes(' '))?.trim()
    return ref?.replace(/^refs\/heads\//, '').replace(/^refs\/remotes\/[^/]+\//, '')
  }

  /** @param {{ head?: string, sha?: string, commits?: string[] }} [final] the worktree's last HEAD, saved before removal */
  const ownerLine = async ({ head, sha, commits = [] } = {}) => {
    const work = await ownerBranch(head, false, sha)
    if (work !== undefined) return 'Branch: ' + work
    let committed
    for (const tip of new Set([sha, ...commits].filter(Boolean))) {
      if ((await pastBase(tip)) === 0) continue
      committed ??= tip
      const found = await ownerBranch(undefined, false, tip)
      if (found !== undefined) return 'Branch: ' + found
    }
    return committed === undefined ? NO_WORK_BRANCH : 'Commit: ' + committed + ' (no branch found)'
  }

  /** Removes or keeps the seat's worktree and settles its branch; returns the report's line about them, if any. */
  const releaseWorktree = async () => {
    if (seat.isolation !== 'worktree') return undefined
    if (exists(join(tree, '.git')) && !ready()) await git(['worktree', 'remove', '--force', '--force', tree])
    else if (exists(join(tree, '.git'))) {
      const symbolic = seat.tier === 'owner' ? await git(['-C', tree, 'symbolic-ref', '--quiet', '--short', 'HEAD']) : undefined
      const head = symbolic?.exitCode === 0 ? symbolic.stdout.trim() : undefined
      const tip = seat.tier === 'owner' ? await git(['-C', tree, 'rev-parse', '--verify', 'HEAD']) : undefined
      const log = seat.tier === 'owner' ? await git(['-C', tree, 'reflog', 'show', '--format=%H%x00%gs', 'HEAD']) : undefined
      const commits = log?.exitCode === 0 ? log.stdout.split('\n').flatMap(line => {
        const [sha, action] = line.split('\0')
        return /^commit(?: \([^)]+\))?:/.test(action ?? '') ? [sha] : []
      }) : []
      const finalHead = { head, sha: tip?.exitCode === 0 ? tip.stdout.trim() : undefined, commits }
      // Removal destroys HEAD and its reflog, including commits made before switching back to an empty branch.
      if (seat.tier === 'owner') fx.writeAtomic(join(dir, 'worktree-head.json'), JSON.stringify(finalHead))
      const release = await worktreeRelease(git, tree, seat)
      let keep = release.keep
      if (!keep && (await git(['worktree', 'remove', ...release.flags, tree])).exitCode !== 0) {
        if (seat.tier !== 'reviewer') keep = 'git could not remove it'
        else {
          fx.removeTree(tree)
          await git(['worktree', 'prune'])
        }
      }
      if (keep) {
        // A kept worktree holds no branch: its parent may delete or check out the branch the seat was on.
        const letGo = await worktreeLetGo(git, tree)
        await ownerBranch(head, true)
        const commit = await git(['-C', tree, 'rev-parse', '--short', 'HEAD'])
        const on = 'detached HEAD' + (commit.exitCode === 0 ? ' ' + commit.stdout.trim() : '')
        return 'Worktree: ' + on + ' at ' + tree + ' (kept: ' + keep + (letGo ? '; it no longer holds ' + letGo : '') + ')'
      }
      if (seat.tier === 'owner') {
        return await ownerLine(finalHead) + ' (its worktree was removed)'
      }
    }
    if (seat.tier === 'reviewer') {
      if (await hasBranch(branch)) await git(['branch', '-D', branch])
      return undefined
    }
    return ownerLine(readJson(join(dir, 'worktree-head.json')))
  }

  return { ready, worktree, probeOwner, ownerBranch, releaseWorktree }
}
