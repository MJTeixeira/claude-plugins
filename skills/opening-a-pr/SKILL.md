---
name: opening-a-pr
description: "Open a pull request: strip slop from the diff, shape the commits, and write the title and a one-minute briefing body. Use when work is ready to become a PR."
---

# Opening a PR

Work from a branch off trunk, and keep unrelated work out of it. Rebase into small, landable commits.

## Strip slop

Before the last commit, read the diff against the base branch and remove the slop the branch introduced:

- Extra comments that are unnecessary or inconsistent with local style.
- Defensive checks or try/catch blocks that are abnormal for trusted code paths.
- Casts to `any` used only to bypass type issues.
- Deeply nested code that early returns would simplify.
- Other patterns inconsistent with the file and the code around it.

Keep behavior unchanged unless fixing a clear bug. Prefer minimal, focused edits over broad rewrites.

## Title and body

Title: `type(scope): subject`, naming a real symbol when one carries the change. Body: a one-minute briefing under 40 lines with these `##` headings in order, dropping empty ones: `## Why`, `## What changed`, `## Scope`, `## Tradeoffs` (only rejected alternatives a reviewer would otherwise ask about), `## Blast Radius`, `## Verification`.

## Open it

Stack follow-ups by base branch. Write the body to a file with the Write tool, keep that file out of the commit, and open the PR ready for review with `gh pr create --title <title> --body-file <file>`, never `--draft`.
