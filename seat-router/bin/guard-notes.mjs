// The guard's rules in plain English, as a seat's brief carries them. A rule change in owner-rules.mjs or
// reviewer-rules.mjs changes its sentence here.

/** What the owner guard (owner-guard.mjs --own) refuses, told to an owner seat. */
export const OWNER_GUARD_NOTE = 'An owner guard stops accidents in plain commands. It refuses a force push onto main, master, dev, develop, trunk, '
  + 'another seat\'s branch or (but with --force-with-lease) any branch other than the one checked out; git branch -D, git push --delete '
  + 'and :<branch> of any branch but this seat\'s own seat/<id> and the ones its worktree checked out, and of a default branch always; '
  + 'git reset --hard; git worktree remove and move (seat-router removes this seat\'s worktree when it ends); git clean -f, checkout, '
  + 'switch, restore, stash, rm and reset run outside this seat\'s folder (after a cd, -C or --work-tree); a forced recursive delete of '
  + 'the filesystem root, the home folder, the main checkout, the seats folder, this seat\'s folder or its worktree, another seat\'s '
  + 'folder, a git checkout this seat did not make in its folder or a temp folder, or of a path that starts with a variable neither the '
  + 'line nor the environment sets (any other unset variable reads as empty, as the shell reads it); gh pr merge --admin and gh repo delete. '
  + 'Text the line only carries (a here-document body, a quoted argument, a script) is not checked. Never reach a refused result through '
  + 'another shell, interpreter or script. Say in your report what was refused and why you needed it.\n'

/** What the reviewer guard (owner-guard.mjs --reviewer) refuses, told to a worktree reviewer, which runs outside its vendor's sandbox. */
export const reviewerNote = (tree, main, baseSha) => 'This reviewer seat works in its own worktree, ' + tree + ', with the network, gh and Docker. '
  + 'Your worktree starts at commit ' + baseSha + ', the commit the session\'s folder was on, which may not be the commit you review: check it out first. '
  + 'You may check out the commit you review there (git fetch, then git checkout <sha>, detached), install dependencies and run builds and tests there. '
  + 'You must not commit, push or edit the main checkout (' + main.join(', ') + '). '
  + 'A reviewer guard refuses a cd into the main checkout, a write there and a git command there but a read; git commit, push (but --dry-run), '
  + 'pull, merge, rebase, cherry-pick, revert, am and update-ref in your worktree (a scratch repository you make is yours); gh pr create and merge; '
  + 'and what an owner\'s guard refuses. seat-router deletes this worktree when the seat ends, whatever is in it: your report is your work. '
  + 'Never reach a refused result through another shell, interpreter or script. Say in your report what was refused and why you needed it.\n'
