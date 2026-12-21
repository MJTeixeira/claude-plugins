---
name: implement
description: "Implement a board issue: tdd, its Verify line, verify, comment cleanup, review, a PR that closes it, then one AI review after CI passes."
disable-model-invocation: true
---

Implement the work described by the board issue the user names. Read it with `gh issue view <n>`: its `Acceptance:` bullets are the work, and its `Verify:` line proves it.

Claim it first: assign it to yourself with `gh issue edit <n> --add-assignee @me`. The factory holds any board issue assigned to someone else, so a window routes around you.

Work in this order:

1. Use /tdd where possible, at pre-agreed seams. Run typechecking regularly, single test files regularly, and the full test suite once at the end.
2. Run the issue's `Verify:` line. A bare `feature <name>` names `.claude/skills/verify-*/features/<name>.md`: drive it through that verify skill. Then use /verify to drive the real product. On a failure, use /diagnosing-bugs.
3. Commit your work to the current branch.
4. Call the Skill tool with `code4food-live:no-comments` to clean up comments.
5. Call the Skill tool with `code4food-general:review` to review the work.
6. Call the Skill tool with `code4food-live:opening-a-pr`. The PR body carries `Closes #<n>`, so the issue closes when the PR merges.
7. Wait for CI with `gh pr checks <pr> --watch`, run in the background, since CI outlasts a Bash call's timeout. On a red check, fix it, push and wait again.
8. When CI is green, one AI reviewer that did not write the code reviews the PR. Use a GPT or Gemini model if one has quota now, else a fresh Claude subagent. Never wait for a model. With seat-router installed, start a `seat: gpt standard reviewer` with `isolation: "worktree"`: it moves to a fresh Claude when GPT has no quota. If the seat ends without a verdict for any other reason, use a fresh Claude subagent. Brief the reviewer with the PR number, the issue's `Acceptance:` bullets, and an ask to read `gh pr diff <pr>` against the repository's standards, write its verdict to a file and post it with `gh pr comment <pr> --body-file <file>`. Add a `Reviewed by: <model> (<agent or seat>), <comment URL>` line under the body's `## Verification`, with `gh pr edit <pr> --body-file <file>`. An open finding blocks the merge: fix it, push, wait for CI again, and review again. Rounds 2 and 3 read only the new commits: give the reviewer `git diff <last reviewed commit>..HEAD`. After 3 rounds, file each unfixed finding with `gh issue create --title <finding> --body-file <file>`, then stop and rethink the approach.
