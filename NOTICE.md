# Attribution

`code4food-live` is built from four MIT-licensed upstreams. `LICENSE` carries
every copyright notice, as MIT requires:

- **[mattpocock/skills](https://github.com/mattpocock/skills)** by Matt Pocock,
  at commit `d81f3a183412e71a5b1e84ca21bc1a35eea03a60`: 19 skills, under his
  names.
- **[humanlayer/skills](https://github.com/humanlayer/skills)** by HumanLayer,
  at commit `ca7c8088db69e315a8b2deea43820270457f8f3c`: `show-me`
  (`plugins/show-me/skills/show-me/`) and `visual-pr`
  (`plugins/visual-pr/skills/visual-pr/`).
- **pstack** by Lauren Tan, version `0.15.51` (upstream
  [cursor/plugins](https://github.com/cursor/plugins) `pstack/` at commit
  `cdc384e8db8b16cd19717e2d12ed5597c10eaeeb`): `no-comments`
  (`skills/no-comments/SKILL.md`, `agents/comment-sicko.md`) and
  `opening-a-pr` (`skills/poteto-mode/playbooks/opening-a-pr.md`).
- **cursor-team-kit** by Cursor, version `1.2.0` (same repository and commit,
  `cursor-team-kit/`): `deslop` (`skills/deslop/SKILL.md`), folded into
  `opening-a-pr`.

`verify` is ours, with no upstream.

## The standing rule

Upstream text is copied at the pin and changed only where the factory board
forces it: a repository has one linked board, `factory: <repo>`, every issue on
it is a task the factory runs, a spec is an issue off the board, and a
repository keeps no ADRs, no `docs/` and no `CONTEXT.md`. Each row below names
what changed and why. Every file not listed is byte-identical to its upstream,
`agents/openai.yaml` sidecars included.

The changes the previous `code4food-skillset` carried on Matt's text (the
renames to `grill`, `spec`, `tickets` and `chart`, the relaxed file-path rule,
the backlog fields) are gone: none of them is needed by the board.

## Provenance

| File | Upstream | What changed, and why |
|---|---|---|
| `skills/to-spec/SKILL.md` | Matt `to-spec` | The `/setup-matt-pocock-skills` line becomes the board rule: the spec is an issue in this repository, the epic, off the board, ending in a `## Tasks` checklist (`- [ ] #41`). Step 3 publishes with `gh issue create`, drops the `ready-for-agent` label (the board, not a label, says what a factory runs) and removes the spec from the board if an auto-add workflow put it there. The template gains an empty `## Tasks` section. "Respect any ADRs" goes: there are none. |
| `skills/to-tickets/SKILL.md` | Matt `to-tickets` | Description: published to the board, not a configured tracker. The `/setup-matt-pocock-skills` line becomes the board rule, with a task sized to one unattended session of 150k to 200k tokens. Step 5 is rewritten: each ticket is created with `gh issue create`, added to the board with `gh project item-add` (no draft step), and ordered with `gh issue edit --add-blocked-by` (no sub-issues); the spec's checklist gains each ticket. The local-file template goes and the issue template becomes the driver's admit fields (`Spec`, `Acceptance`, `Verify`, `Model`, `Effort`, `Risk`), with the `feature <name>` and suite-only Verify rules, because a body that fails the parser goes to triage and is not built as written. "Do NOT modify any parent issue" becomes "only its `## Tasks` checklist". "Respect ADRs" and "In either form" go. |
| `skills/wayfinder/SKILL.md` | Matt `wayfinder` | The `/setup-matt-pocock-skills` paragraph becomes the board rule: the map and its tickets are GitHub issues off the board, children by `gh issue edit --parent`, blocking by `--add-blocked-by`. "Plan, don't do" names `/to-spec` as the handoff. A research ticket's findings go in a comment on the ticket instead of a `research/<name>` branch, matching `research`. |
| `skills/implement/SKILL.md` | Matt `implement` | Rewritten around a board issue: claim by assigning it to yourself (the factory holds an issue assigned to anyone else), then tdd, the issue's `Verify:` line, `/verify`, `/diagnosing-bugs` on a failure, commit, comment cleanup, `code4food-general:review` in place of `/code-review`, and the PR with `Closes #<n>`. Steps 7 and 8 add the house review rule (2026-12-21): wait for green CI, then one AI review by a reviewer that did not write the code, on the model the machine's seat setup picks, or a fresh Claude when there is no seat, never waiting for a model, with rounds 2 and 3 on the new commits only, or on the full PR diff when main was merged in since the last review. Steps 4 and 6 call this plugin's `no-comments` and `opening-a-pr`, adapted from pstack, because pstack's own skills refuse the Skill tool (#512). Kept from his text: the tdd line, the typecheck and test cadence, the commit line. |
| `skills/no-comments/SKILL.md` | pstack `skills/no-comments/SKILL.md` | Model-invocable: `disable-model-invocation` goes, so `implement` can call it with no person in the session (#512); the description gains when to use it. The Claude Code adapter line goes. Step 1 spawns a `general-purpose` agent that reads `comment-sicko.md` beside this file, since code4food-live ships no agents and does not depend on pstack, and drops poteto-mode's reasoning-level pointer. pstack skills it named are not shipped, so `/why` becomes reading the symbol's callers and history (`git log -S`, `git blame`), `/architect` becomes sketching the shape once, and the two `principle-*` skills become their one-sentence intent. |
| `skills/no-comments/comment-sicko.md` | pstack `agents/comment-sicko.md` | The agent frontmatter goes: it is a brief the spawned agent reads, not an agent definition. `/why` becomes reading the named symbol's callers and history with `git log -S` and `git blame`. |
| `skills/opening-a-pr/SKILL.md` | pstack `skills/poteto-mode/playbooks/opening-a-pr.md`, cursor-team-kit `skills/deslop/SKILL.md` | A skill of its own, model-invocable, so `implement` can call it (#512). "Invoked at the end of every other playbook" goes. A git worktree becomes a branch off trunk, matching `implement`, which commits to the current branch. The `/deslop` line becomes the "Strip slop" section, deslop's focus areas and first two guardrails nearly verbatim, because no fleet box installs cursor-team-kit; its summary-length guardrail goes. Opening the PR names only `gh pr create`: Cursor's PR tool, Origin's CLI and the babysit line are Cursor-only. The body goes through a file with `--body-file`, because `CODING_STANDARDS.md` rule 12 passes multi-line payloads by path. Title and body rules are verbatim. |
| `skills/implement/agents/openai.yaml` | Matt `implement` | `short_description` follows the new description. |
| `skills/implement-spec/SKILL.md` | Matt `implement-spec` | The `/setup-matt-pocock-skills` line becomes the board rule: the spec is an issue off the board listing its tickets, each ticket a board issue whose `Acceptance:` bullets are the work and whose `Verify:` line proves it, closed by a PR carrying `Closes #<n>`. Step 1 claims every ticket by assigning it to yourself (the factory holds an issue assigned to anyone else). Step 4 spawns each implementer with the ticket's `Model:` and `Effort:`, inheriting the session's when the ticket names none, and has it run the ticket's `Verify:` line. Step 7 names `code4food-general:review` in place of `code-review`, which is not shipped. Step 10 adds the house review rule (2026-12-21) when the work has a PR: it follows steps 7 and 8 of `implement`, the CI wait and the one AI review, by link so the rule has one copy. |
| `skills/tdd/SKILL.md` | Matt `tdd` | "Respect ADRs" goes. The refactor pointer names `code4food-general:review` in place of `code-review`, which is not shipped. |
| `skills/diagnosing-bugs/SKILL.md` | Matt `diagnosing-bugs` | "Check ADRs" goes. |
| `skills/improve-codebase-architecture/SKILL.md` | Matt `improve-codebase-architecture` | ADR reads go (lines 14 and 25 upstream) and so does the "ADR conflicts" paragraph. A rejected candidate is offered as a comment on the issue in hand instead of an ADR. |
| `skills/improve-codebase-architecture/HTML-REPORT.md` | Matt `improve-codebase-architecture` | The ADR callout line goes with the ADR-conflicts paragraph it rendered. |
| `skills/domain-modeling/SKILL.md` | Matt `domain-modeling` | `docs/adr/` leaves both file trees and the lazy-creation sentence. "Offer ADRs sparingly" becomes an offer to record the decision as a comment on the issue in hand, pointing at `DECISION-FORMAT.md`. The description says "recording a decision". `GLOSSARY.md` is untouched. |
| `skills/domain-modeling/DECISION-FORMAT.md` | Matt `domain-modeling/ADR-FORMAT.md` | Renamed. The decision lives in an issue comment (`gh issue comment`), not `docs/adr/`; the numbering section goes; the `Status` frontmatter becomes a `Supersedes` link. The template, the three conditions and "What qualifies" are his. |
| `skills/research/SKILL.md` | Matt `research` | Findings go in a comment on the issue the research serves, or a temporary file outside the repository when there is none, never into the repository. Description to match. |
| `skills/retro/SKILL.md` | Matt `retro` | Input widens to a PR and its session, or a week of PRs and their reviews. Step 4 writes what the user accepts: a judgement call into `CODING_STANDARDS.md`, a mechanical one as a lint. The docs-folder pointer and the "Docs" bullet go. |
| `skills/visual-pr/SKILL.md` | HumanLayer `visual-pr` | Gains `disable-model-invocation: true`, so it runs only when the user types it, as its description already says. The description is saved to a temporary file outside the repository instead of `.humanlayer/tasks/`. |
| `skills/visual-pr/references/describe_pr_final_answer.md` | HumanLayer `visual-pr` | The saved-description line reports the temporary path. |

## Verbatim

`grill-me`, `grilling`, `wait-what`, `teach`, `writing-for-agents`,
`prototype`, `codebase-design`, `wizard` and `show-me`, every file. In the
edited skills, every file the table does not name, including
`visual-pr/references/show-me.md`, whose HTML example still names a
`.humanlayer/tasks/` path.
