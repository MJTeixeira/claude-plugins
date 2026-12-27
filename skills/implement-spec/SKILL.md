---
name: implement-spec
description: "Implement the result of /to-spec and /to-tickets in code."
disable-model-invocation: true
---

You have been provided a spec. This spec should have tickets associated with it, describing how to implement the spec.

This repository has exactly one linked GitHub Project board, titled `factory: <repo>`, and every issue on it is a task the factory runs. The spec is an issue off the board whose `## Tasks` checklist lists its tickets; each ticket is an issue on the board, its blocking edges GitHub blocked-by links. Read each with `gh issue view <n>`: a ticket's `Acceptance:` bullets are the work, and its `Verify:` line proves it. Work closes through a PR whose body carries `Closes #<n>`.

The goal is the entire spec implemented on a single **integration branch**, with every ticket resolved the way the issue tracker closes work.

The tickets are not a list of steps. They are a **task graph** with blocking relationships between them. This means there is always a **frontier** of tickets which are ready to be grabbed.

Communication to and from subagents should be sparse. Communicate primarily through **context pointers**: to the spec, tickets, research notes, and previous commits. Don't duplicate information already available via pointers.

**Implementer subagents** should be run in the background where possible for maximum concurrency.

## Steps

1. Read the spec and tickets to understand the task graph. Claim every ticket: assign it to yourself with `gh issue edit <n> --add-assignee @me`. The factory holds any board issue assigned to someone else, so a window routes around you.

2. (optional) Use an **exploration subagent** to conduct any exploration required by the tickets - relevant codebase files or external documentation. Ensure the exploration subagent can save files - it should save its markdown notes in a directory outside the repo, accessible by all future subagents. This lets **implementer subagents** focus on implementation rather than exploration.

3. Create the integration branch. If the issue tracker closes work through PRs, or the user asks for one, open a draft PR after the first merge in step 5 (a branch with no commits ahead of main can't open one), marked as closing the spec and tickets.

4. Use **implementer subagents** to implement each ticket, each in its own worktree on its own branch. Spawn each with the ticket's `Model:` and `Effort:`; when the ticket names none, leave them out so it inherits this session's. Each implementer subagent:
   - confirms its worktree is based on the integration branch before starting, and resets onto it if not;
   - calls the Skill tool with `tdd` to build the ticket;
   - runs the ticket's `Verify:` line; a bare `feature <name>` names `.claude/skills/verify-*/features/<name>.md`, driven through that verify skill;
   - merges the integration branch tip into its own branch before reporting done

5. Once an **implementer subagent** completes, merge its work to the integration branch with a **merger subagent**.

6. If this changes the **frontier** of available tickets, kick off more **implementer subagents** to work on the new tickets. This allows for maximum concurrency.

7. Once all tickets are complete, call the Skill tool with `code4food-general:review` on the integration branch. Fix all issues raised by the code review in a single **implementer subagent**.

8. If a draft PR exists, mark it ready for review. Otherwise, resolve each ticket the way the issue tracker closes work, and report the integration branch.

9. Clean up all **implementer subagent** worktrees.

10. If the work has a PR, read [`implement`](../implement/SKILL.md) and follow its steps 7 and 8 on that PR: wait for CI, then the one AI review, with the same round and blocking rules. Brief the reviewer with every ticket's `Acceptance:` bullets.
