const SHOWN_PATHS = 3

/**
 * Why removing a ready worktree would lose work; ignored files do not count. A commit is safe once a remote-tracking
 * branch, a local branch other than the one the worktree is on, or the base reaches it.
 */
export const worktreeKeepReason = async (git, tree, baseSha) => {
  const status = await git(['-C', tree, 'status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none'])
  if (status.exitCode !== 0) return 'git could not read its changes'
  const paths = status.stdout.split('\n').filter(Boolean).map(line => line.slice(3))
  if (paths.length) {
    const more = paths.length > SHOWN_PATHS ? ' and ' + (paths.length - SHOWN_PATHS) + ' more' : ''
    return 'it has uncommitted changes, untracked files or submodule changes: ' + paths.slice(0, SHOWN_PATHS).join(', ') + more
  }
  const on = await git(['-C', tree, 'symbolic-ref', '--quiet', '--short', 'HEAD'])
  const others = on.exitCode === 0 ? ['--exclude=' + on.stdout.trim(), '--branches'] : ['--branches']
  const commits = await git(['-C', tree, 'rev-list', 'HEAD', '--not', '--remotes', ...others, ...(baseSha ? [baseSha] : [])])
  if (commits.exitCode !== 0) return 'git could not read its unpushed commits'
  if (commits.stdout.trim()) return 'it has unpushed commits'
  return undefined
}

// Git requires --force even for a clean initialized submodule. Call only after the work check above passed.
export const worktreeRemoveFlags = async (git, tree) => {
  const files = await git(['-C', tree, 'ls-files', '--stage'])
  if (files.exitCode !== 0) throw new Error('git could not inspect the worktree submodules')
  return /(?:^|\n)160000 /.test(files.stdout) ? ['--force'] : []
}

/**
 * How a finished seat's worktree goes: `{ keep }` names why it stays, `{ flags }` the flags git worktree remove takes. A
 * reviewer's always goes, forced past build output, untracked files and a lock, since a reviewer's work is its report.
 */
export const worktreeRelease = async (git, tree, seat) => {
  if (seat.tier === 'reviewer') return { flags: ['--force', '--force'] }
  const keep = await worktreeKeepReason(git, tree, seat.baseSha)
  return keep ? { keep } : { flags: await worktreeRemoveFlags(git, tree) }
}

/**
 * Detaches a kept worktree's HEAD at its commit, so it holds no branch another checkout may delete or check out; its
 * files, index and commits stay. Returns the branch it let go, if it was on one.
 */
export const worktreeLetGo = async (git, tree) => {
  const on = await git(['-C', tree, 'symbolic-ref', '--quiet', '--short', 'HEAD'])
  if (on.exitCode !== 0) return undefined
  const head = await git(['-C', tree, 'rev-parse', '--verify', '--quiet', 'HEAD'])
  if (head.exitCode !== 0) throw new Error('git could not read the commit of its branch ' + on.stdout.trim())
  const detached = await git(['-C', tree, 'update-ref', '--no-deref', '-m', 'seat-router: let go of its branch', 'HEAD', head.stdout.trim()])
  if (detached.exitCode !== 0) throw new Error('git could not detach it from ' + on.stdout.trim() + ': ' + detached.stderr.trim())
  return on.stdout.trim()
}
