# code4food plugins for Claude Code

Six plugins, one marketplace:

- **`code4food-live`** — skills for sessions with a human in the room:
  [mattpocock/skills](https://github.com/mattpocock/skills) retargeted at a
  factory board (the spec is an issue, each task an issue on the board), one
  implement path through tdd, verify, review and a PR, and HumanLayer's
  `show-me` and `visual-pr`. Skills only: no injected contract, no hooks, no
  agents. See NOTICE.md.
- **`code4food-general`** — skills that live sessions and factory sessions
  both use. Today one: `/code4food-general:review`, which makes a working
  change good against the repository's own standards, its issue's acceptance
  criteria and its docs, and commits the fixes. Built on mattpocock/skills
  and pstack — see `general/NOTICE.md`.
- **`code4food-engines`** — `godot` and `unity`, for game repositories. Install
  it, disable it machine-wide (`claude plugin disable code4food-engines@code4food
  --scope user`), and enable it in each game repository's own
  `.claude/settings.json`: `"enabledPlugins": {"code4food-engines@code4food": true}`.
- **`seat-router`** — a mod that runs marked subagents on the Codex CLI or the
  Antigravity CLI (`agy`) instead of Claude, picking a model by size and quota,
  with a band and a `/seats` pane showing seats and each vendor's quota. Needs
  `codex` or `agy` installed and logged in. See `seat-router/README.md`.

- **`fleet-room`** — a Discord room for remote-control sessions. Allowed
  participants mention a bot or an admins role to wake it; it replies in the
  topic thread as its own bot. It also pairs a session with one Codex app chat
  in the same project folder, so the two message each other. See
  `fleet-room/README.md`.
- **`conduit`** — pairs your session with a companion: another of your own
  Claude Code sessions on the same Claude account. The companion reads short
  digests of your turns and answers with cards (a prompt to send, a note, a
  yes/no question) in a sidebar tab, never in the transcript. See
  `conduit/README.md`.

Use any of them. Everything below is the setup path.

## Install

```
/plugin marketplace add MJTeixeira/claude-plugins
/plugin install code4food-live@code4food         # live sessions
/plugin install code4food-general@code4food      # review, for both
/plugin install code4food-engines@code4food      # godot and unity
/plugin install seat-router@code4food            # subagents on codex and agy
/plugin install fleet-room@code4food             # Discord room for sessions
/plugin install conduit@code4food                # a companion session's cards
```

Requirements: **Node.js ≥ 18**, **git**, and the **Claude Code CLI** logged in
(a Pro/Max subscription or an API key). `code4food-live` also needs the
**GitHub CLI** logged in (`gh auth login`).

## Just the status line

Want the status line without either plugin — no marketplace, nothing
installed? One command:

```sh
# macOS / Linux
curl -fsSL https://raw.githubusercontent.com/MJTeixeira/claude-plugins/main/statusline/install.cjs -o /tmp/cf-statusline-install.cjs && node /tmp/cf-statusline-install.cjs
```

```powershell
# Windows (PowerShell)
iwr https://raw.githubusercontent.com/MJTeixeira/claude-plugins/main/statusline/install.cjs -OutFile "$env:TEMP\cf-statusline-install.cjs"; node "$env:TEMP\cf-statusline-install.cjs"
```

It downloads `statusline.cjs` to `~/.claude/statusline.cjs` and merges the
`statusLine` key into `~/.claude/settings.json` — every other key in that
file is left exactly as it was, and if you've already got a *different*
`statusLine` configured, it leaves that alone too and just tells you where
the script landed. Safe to run more than once. Requirements: **Node.js ≥
18** and **git** — nothing else, no npm dependencies. Start a new Claude
Code session (or restart this one) to see it — `statusLine` is read at
session start.

Prefer not to pipe a download straight into `node`? Read
[`statusline/install.cjs`](statusline/install.cjs) first, or skip it
entirely: save [`statusline/statusline.cjs`](statusline/statusline.cjs) to
`~/.claude/statusline.cjs` yourself and add the same key to
`~/.claude/settings.json` by hand:

```json
{
  "statusLine": {
    "type": "command",
    "command": "node ~/.claude/statusline.cjs"
  }
}
```

Either way you get the same two lines: model + effort, branch and
dirty-file counts, context size and percentage (flagged past 200k tokens),
and the open PR's number and review state on top; repo name, input/output
token counts, 5-hour and 7-day rate-limit usage, and the active output
style underneath. Nothing is injected into your project and there's
nothing to set up per-repo.

## Using code4food-live

The flow targets a repository with one linked GitHub Project board titled
`factory: <repo>`: every issue on that board is a task a factory runs.
`/wayfinder` when the effort is too big to hold at once, then `/grill-me` →
`/to-spec` (the spec becomes an issue, kept off the board) → `/to-tickets`
(each task an issue, added straight to the board) → `/implement` (one board
issue per fresh window: tdd, its `Verify:` line, verify, comment cleanup,
`code4food-general:review`, the PR, then one AI review after CI passes), or `/implement-spec` (every ticket
of one spec in a single run: parallel subagents in worktrees, one integration
branch, one PR, then the same AI review). On-ramps: `/diagnosing-bugs` when
something is broken, `/improve-codebase-architecture` for deepening work,
`/research` before a decision that needs reading, `/retro` to turn sessions
and reviews into coding standards or lints, `/teach` when the project's
technology is new to you, `/wait-what` when an explanation does not land.
`/show-me` and `/visual-pr` run only when you type them.

The method skills — `grilling`, `domain-modeling`, `codebase-design`, `tdd`,
`verify`, `prototype`, `wizard`, `writing-for-agents` — fire on their own where
the flow names them; you rarely type them. So do `no-comments` and
`opening-a-pr`, which `implement` calls for comment cleanup and the PR.

## Room bots

Create one Discord bot per participant. Enable its privileged **Message
Content** intent. On the room channel grant **View Channel**, **Send
Messages**, **Send Messages in Threads**, **Create Public Threads**, and
**Read Message History**. Give admin bots the role whose id you configure
as the wake role; a mention wakes every listening admin. Make that role
mentionable, or give posting bots **Mention Everyone**, as required for
[Discord role mentions](https://docs.discord.com/developers/resources/message#allowed-mentions-object).

Store only that machine's token in a private file containing
`DISCORD_BOT_TOKEN=<token>`, and set fleet-room's token file, room channel,
operator, fleet and guest options. Set `FLEET_ROOM=1` on the listening
remote-control unit. Other configured sessions can post without listening.
The token file is primary; the sensitive token option is a fallback.
See `fleet-room/README.md` for setup, restrictions and delivery limits.
