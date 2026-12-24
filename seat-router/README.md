# seat-router

seat-router is a Claude Code mod that runs subagents outside the session. An Agent call whose
prompt starts with a seat line runs on the Codex CLI (`codex`), on the Antigravity CLI (`agy`),
or as a separate `claude -p` process. The mod picks the model by quota, watches the seat until it
ends, and posts the seat's report into the session as a message from the seat-router plugin. A
seat keeps running after the session that started it ends.

You do not write rules for the session. The mod adds the seat-line grammar, each size's models and
the jobs this machine can run to the session's system prompt, so the session writes seat lines
itself when you ask for work on another model family. The same text says that a seat has none of
the session's MCP tools and no browser, so work that needs them stays on Claude, and, with
`mixFanouts` on, that the session mixes model families whenever it runs several agents on the same
task. That default names no skill and yields to you or to a skill in use that sets its own panel.

## What you need

- macOS, Linux or Windows, with Node.js on the `PATH`.
- At least one of `codex` and `agy`, installed and logged in. When a session starts, the mod runs
  each with `--version` and offers only the ones that answer. With neither, it adds nothing to the
  session's system prompt.
- `claude` on the `PATH`, for Claude seats.
- `git`, for seats that work in a worktree of your repository.
- `gh`, logged in, for owner seats that push or open pull requests. An owner on a machine where
  `gh auth token` prints no token runs without GitHub credentials, and its report says so.
- codex-cli 0.163 or later. An older codex refuses the flags a reviewer seat runs with, and the
  seat moves to its next model.

## Install

```
/plugin marketplace add MJTeixeira/claude-plugins
/plugin install seat-router@code4food
```

## Write a seat line

The seat line comes before the brief in the Agent call's prompt. A line has
one of two forms. With the shipped jobs and no other Claude accounts, the mod spells them this way
when it refuses a line:

```
seat: [<codex|agy|claude|gpt|gemini>] <light|standard|heavy> <reviewer|owner> [<code|image>]
seat: <codex|agy> <model> <effort> <reviewer|owner> [<code|image>]
```

The seat line is the first non-blank line. `seat:` accepts any case; trailing spaces and extra
spaces between words are fine, as is CRLF. Unknown families, sizes, tiers and jobs are refused;
a malformed seat line never runs as an ordinary subagent.

The sized form leaves the model to the mod, which starts the size's best candidate by quota. To
keep the seat on one CLI (`codex`, `agy`) or one model family (`claude`, `gpt`, `gemini`), name it
in the first slot. The seat then runs nowhere else while that CLI or family has quota. When all of
it that has not failed is out of quota, the seat runs the size's Claude model on the session's account instead, when the
line starts or later, and its fallback trail says so (`gpt had no quota; fell back to claude opus`).
This holds for a line that names `codex`, `agy`, `gpt` or `gemini`, and for the explicit form below
when its model is not Claude. A job that excludes Claude, such as `image`, keeps the seat to what the
line named: when all of that is out, the mod refuses the line, and a running seat ends at once.

The explicit form runs the named model on that CLI at that effort. The effort also picks a size.
`low` or `medium` is light, `high` is standard, and `xhigh` or `max` is heavy. The named model runs
first even while its quota is busy. When it is out of quota or fails, the seat moves to the other
models of the same family in that size, each at the line's effort. So
`seat: agy claude-opus-5-5 high reviewer` can fall back to Claude on the session's account, never
to codex, and `seat: codex gpt-5.6-terra high reviewer` moves to Claude only when every GPT model
of that size that has not failed is out of quota. A model runs at the line's effort when its CLI lists that effort for it, else at the
nearest lower one listed: `seat: agy gemini-4-carbon xhigh reviewer` runs Carbon at `high`, which is
the highest effort agy lists for it.

The optional last word is a job, which names the kind of work and can limit and order the
candidates. See [Jobs](#jobs).

The tier says what the seat may do. A `reviewer` reports and does not commit. An `owner` may commit,
push and open pull requests. See [What a seat may do](#what-a-seat-may-do).

Pass `isolation: "worktree"` on the Agent call whenever the seat reads or changes your repository,
a review included. The seat then works in a new worktree on the branch `seat/<id>`, made from the
commit the session's folder is on. A reviewer there may check out the commit it reviews, install
dependencies and run builds and tests, and must not commit, push or edit the main checkout. Without
it, the seat starts in an empty folder of its own and knows only the absolute paths its brief names.

A seat cannot be continued. Give follow-up work to a new seat with the whole scope.

### Other Claude accounts

A second Claude subscription on the same machine lives in its own config folder, the one
`CLAUDE_CONFIG_DIR` names when you run it. List it in the `claudeAccounts` setting, and the session
learns one more form:

```
seat: <account> <light|standard|heavy> <reviewer|owner>
```

The seat runs the size's Claude model as `claude -p` on that account's own login. That model is
sonnet high for light, opus medium for standard and opus high for heavy. The session writes this
form only when you ask for the account, and the seat never leaves it. An account's name also joins
the first slot of the sized form, so a job word can follow it. `ANTHROPIC_API_KEY`,
`ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN` and the `CLAUDE_CODE_USE_*` variables in the
session's environment would outrank the account's login, so the seat runs without them.

## How the mod picks a model

Each size has a list of candidates. With the shipped `auto` setting, a size tries codex's default
model, every Gemini model agy lists, Claude on the session's account, and then agy's Claude, each at
the size's effort as far as the model takes it. The codex and agy models are the ones each CLI
reports when the session starts. agy's orchestrator presets have no effort levels, so auto never
picks them. `/seats setup` names each size's list, and the session's system prompt lists them too.

The Gemini models go in the order of their role in agy's `/model` table, read from the role word in
the model's name:

| Size | Order |
| --- | --- |
| light | Hydrogen (fast), Neon (balanced), Carbon (flagship) |
| standard | Neon, Carbon, Hydrogen |
| heavy | Carbon, Neon, Hydrogen |

A Gemini model whose name has none of these words goes after them, in the order agy lists it, so a
renamed model still runs. When agy lists its models but none of them is a Gemini model, the seats
pane says so.

A model's family comes from its name, whichever CLI serves it, so agy's `claude-opus-5-5` counts
as Claude.

From the candidates that the line and its job allow, the mod drops each one that cannot run on this
machine, such as a CLI that is not installed or an account whose folder is missing. It never waits
for those. It orders the rest by these rules, the first rule first:

1. An explicit line's named model, or an account line's account, goes first unless it is out.
2. Quota state. A reviewer tries free, then unknown, then busy. An owner tries free, then busy,
   then unknown, because an owner that runs out of quota after it commits cannot move. A candidate
   that is out is never tried.
3. The job's `first` rules.
4. The quota bucket with the fewest seats running on this machine, from every session. A bucket is
   the vendor scope a candidate draws on: codex's account, agy's Gemini bucket, agy's third-party
   bucket, or one Claude account. A model's own cap, such as Fable's, is not a bucket of its own
   here. So a seat on the session's Claude does not count against agy's Claude. Three sized seats
   called in one message land on three buckets when all three are free.
5. The most room. Room is quota that would go unused at a reset. For each window of 7 days or
   more with a reset time, it is the unused percentage minus the percentage of the window still to
   run, and the worst window counts. A candidate with no such window, or whose reading is unknown,
   has a room of 0. Room compares in bands of 10 points.
6. The order of the size's list.

A line that names a non-Claude CLI, family or model adds the size's Claude on the session's account
after all of these. It is tried only when every named model has failed or is out of quota and at
least one is out of quota, and never when the job excludes Claude.

Within one state, only room reorders by percentages, and only in bands of 10 points, so a reading
that moves a point rarely reorders them. Short windows count only through their state. A running
seat that fails over orders its candidates again by the same rules, with quota and running seats as
they stand at that moment.

## Quota

The mod keeps a state for each quota scope. A scope is one vendor bucket:

- codex has one scope for the account, plus a model's own bucket where codex reports one.
- agy's Gemini models draw on its Gemini bucket, and its Claude and GPT-OSS models on its
  third-party bucket. A group's bucket id is `<group>-<window>`, such as `gemini-5h`. A bucket for
  one model alone, such as agy 1.4's `gemini-argon-wtu-weekly`, and a bucket that agy marks
  disabled count for nothing.
- Each Claude account has one scope, named by a short hash of its config folder, plus a model's
  own cap, such as Fable's weekly window.

A candidate stands at the worst state of the scopes it draws on.

| State | When |
| --- | --- |
| `free` | Every window of a fresh reading is under the rules below. |
| `unknown` | No reading, or a reading that turned stale. |
| `busy` | A window at or over `busyAt`, or a long window used ahead of its time. |
| `out` | A window at 95% or more, or the CLI's own error said the run hit its limit. |

`/seats` prints the rules this way, with the default `busyAt`:

```
Quota rules: busy at 80% (busyAt), out at 95%; a window of 7 days or more is busy when its use runs more than 15 points ahead of the time passed; a reading under busyAt counts for 30 minutes, one at or over it until its window resets.
```

1. A window at 95% used or more is out until it resets.
2. A window at `busyAt` or more is busy until it resets.
3. A window of 7 days or more is busy while its used percentage is more than 15 points ahead of the
   percentage of the window that has passed. Halfway through the third day of a week, a window is
   busy above 51% used.
4. A reading under `busyAt` counts for 30 minutes and then turns unknown. A reading at or over
   `busyAt` holds until its window resets, however old it is. A window with no reset time turns
   unknown after 30 minutes.
5. When a CLI's own error says a run hit its limit, the candidate's scopes are out until the reset
   time the vendor gave, or for 30 minutes when it gave none. A newer reading does not clear that.
6. A window whose reset time has passed no longer counts.

The rules name no window. A vendor that adds or drops a window changes only the readings, and the
`busyAt` and 95% rules apply to every window a reading carries.

The readings come from three sources:

- Claude Code's own rate limits for the session's account.
- Each seat's own output, which carries codex's rate limits and Claude's rate-limit events.
- A background read of codex, agy and your other Claude accounts. It reads a vendor at most once
  every 10 minutes on the machine, and only while a session on the machine had a prompt in the last
  10 minutes. It reads only scopes that a size or account uses and that have no reading from the
  last 10 minutes, and each account at least once a day.

## Jobs

A job is the optional last word of a seat line. The mod ships two:

- `code`, for work that writes or fixes code. It has no rules, so it routes like a line with no job
  until your `jobs` setting gives it some. Delegate mode writes it.
- `image`, for work that makes images. It runs only on a model that makes images, which is every
  codex model and agy's Gemini models, and never on Claude.

Add jobs, or give the shipped ones rules, in the `jobs` setting. Separate entries with `;`. Each
entry has this form:

```
<job> [(<what it is for>)]: <rule>, ...
```

A rule is `only`, `not` or `first`, then one word. The word is a CLI (`codex`, `agy`), a family
(`claude`, `gpt`, `gemini`, `other`), an account name, or `session` for the session's own account.
Any other word is a model pattern. A pattern matches the whole model id in any case, with `*` for
any run of characters and `?` for one character.

- `only` is the hard rule. The job keeps only the candidates that match one of its `only` words.
- `not` drops every candidate that matches.
- `first` orders the candidates that are left, within one quota state. A candidate that matches an
  earlier `first` rule goes before one that matches a later rule, and both go before the rest. A
  `first` rule never runs a busy candidate ahead of a free one.

For example, this entry keeps the shipped `image` job and tries codex first:

```
image: first codex
```

With it, `seat: standard reviewer image` still runs only on a model that makes images. It starts
codex while codex and agy are both free, agy's Gemini while codex is busy and agy is free, and agy
while codex is out.

An entry for `default` gives its rules to every line that ends without a job word, for example
`default: not fable`. A line cannot end in the word `default` itself.

A job word is lower-case letters, digits and hyphens, and starts with a letter. It may not be a
size, tier, CLI, family or account word, and an account may not be named `default` or after a job.
The text in parentheses tells the session what the job is for. An entry needs rules, a description
or both. When a job has two entries, the first one counts.
An `image` entry keeps the job's need for a model that makes images. `/seats` lists the problems of
the saved setting, and its other entries still apply.

The session's system prompt names only the jobs that every size can run on this machine, with what
each is for and its rules. It tells the session to send work that makes an image to a seat with the
`image` job. `code` goes to a seat only in delegate mode. A line can still use any job
you defined. When a job and a line leave no candidate, the mod refuses the seat and names the step
that emptied the list, which is the job's need, its `only` rules or its `not` rules.

## Settings

Nothing needs setting, so leave every field as the install screen shows it. To change them, run
`/seats setup`, or `claude plugin configure seat-router@code4food`. Both `/seats setup` and
`/config` edit plugin settings.

| Setting | Default | What it does |
| --- | --- | --- |
| `heavySeats`, `standardSeats`, `lightSeats` | `auto` | Each size's candidates in list order, as `auto` or as comma-separated `<codex\|agy\|claude> <model> [effort]`. The mod drops an entry that names no known CLI. |
| `minFreeDiskGiB` | `10` | Refuse new worktree seats below this free space on the seat home volume; 0 disables the floor. Running seats continue. |
| `busyAt` | `80` | The percentage used at which a window makes its scope busy. See [Quota](#quota). |
| `mixFanouts` | on | Tells the session that whenever it runs several agents on the same task (a review, a verification, a bakeoff, competing designs or attempts), it adds one reviewer seat per other model family beside its Claude agents, all in one message. This is a default: it yields when you or a skill in use says otherwise, and it never puts a seat on work a seat cannot do. |
| `delegate` | `auto` | When code work goes to owner seats. `auto` sends it while the session's Claude account is busy or out, `on` always, `off` never. See [Delegate mode](#delegate-mode). |
| `claudeAccounts` | empty | Your other Claude accounts on this machine, as comma-separated `<name> <config folder>`, such as `work ~/.claude-work`. A name may not be a CLI, family, size or tier word, `other` or `session`. |
| `jobs` | empty | Your jobs, as `<job> [(<what it is for>)]: <rule>, ...` entries separated by `;`. See [Jobs](#jobs). |

`/seats setup` asks these questions in order:

1. For each size, which model goes first. **Auto** keeps the shipped list. A model you pick goes
   first, with the rest of the auto list after it. Under **Other**, type
   `<codex|agy|claude> <model> [effort]`.
2. Delegate mode. The answers are **Auto**, **On** and **Off**.
3. Which other Claude accounts seats may use. It asks only when your home folder has a logged-in
   `~/.claude-<name>` folder, or the setting names an account already. Under **Other**, type
   `<name> <config folder>` entries, comma-separated.
4. Your jobs. The answers are **Keep as is**, **None**, or the whole setting typed under **Other**.
   A setting with problems is not saved, and the answer lists them.

If you dismiss a question, the ones after it are not asked and keep their values. `/seats setup`
saves through `claude plugin configure`. A mod loaded with `--plugin-dir` cannot save that way, so
for it set `pluginConfigs["<id>"].options` in `settings.json`.

## Delegate mode

While delegate mode is on, the session sends code work to owner seats. Code work is a feature, a
refactor, a bug fix or a performance task, a PR owner with its fix rounds, and their helpers. Each
goes out as `seat: <size> owner code` with `isolation: "worktree"`, at the size its effort maps to,
or standard when none is named. The mod spreads these seats across quota buckets. The
session keeps the planning, the briefs, the verdicts, the merges it owns and every reply to you.

With `delegate` at `auto`, the mode is on while any window of the session's Claude account is busy
or out by the quota rules. Until then, code work stays on Claude unless you ask to delegate it. A
line in the transcript says when the mode turns on, why, and when it turns off. When the mod cannot
read the quota, code work stays on Claude.

## What a seat may do

A reviewer with `isolation: "worktree"` launches as an owner does: outside its CLI's sandbox, in its
own worktree, with the network, `gh`, Docker and the rest of the session's environment, behind the
[reviewer guard](#the-reviewer-guard). Every other reviewer runs in its CLI's sandbox, as below.

A reviewer without a worktree, of any CLI, starts with only a few environment variables, such as
the path, home, locale, temp and proxy variables and the CLI's config folder. It gets no `gh` login
and no git credentials. An owner, and a reviewer with a worktree, keep the session's environment and
get your `gh` login's token.

Every seat's CLI runs with `MSBUILDDISABLENODEREUSE=1`, `DOTNET_CLI_USE_MSBUILD_SERVER=false` and
`UseSharedCompilation=false`, so a `dotnet` build it runs leaves no MSBuild node, MSBuild server or
VBCSCompiler process running after it. Build servers you started yourself are left alone.

### codex

- A reviewer without a worktree runs in codex's sandbox. It writes only its folder, and its
  commands reach the network, so a brief can have it run `gh issue view` or fetch a page. It runs
  without your `~/.codex/config.toml` (so none of your codex MCP servers start) and without your
  codex rules, with codex's apps, plugins and web search off.
- An owner, and a reviewer with a worktree, run outside codex's sandbox (`danger-full-access`),
  with your codex config, behind the guard. Because codex runs a hook from the command line only
  past its trust check, such a seat runs with `--dangerously-bypass-hook-trust`. For that run codex also runs any hook in your codex config
  or the repository's `.codex/` that you have not trusted.
- An owner, and a reviewer with a worktree, run their commands without a terminal (`features.unified_exec_tty=false`).
  codex's `write_stdin` sends text to a command already running and reaches no hook
  ([`write_stdin.rs`](https://github.com/openai/codex/blob/rust-v0.163.0/codex-rs/core/src/tools/handlers/unified_exec/write_stdin.rs)),
  so without a terminal it may only poll the command or send it Ctrl-C.
- A codex reviewer with a worktree keeps the MCP tools of your codex config, and the guard does not see them, as a
  Claude Code subagent with worktree isolation keeps the session's MCP servers.

### agy

- Every agy seat runs outside agy's sandbox (`--dangerously-skip-permissions`), behind the guard.
  agy's sandbox refuses what a seat needs. On Windows, node cannot even read the attributes of
  `%APPDATA%` there, so no npm-installed CLI starts.
- A seat's agy settings are yours with the guard's deny list added, and a seat never spends AI
  credits once the plan's quota runs out. A reviewer without a worktree starts none of your agy MCP
  servers and gets no `gh` login. On macOS its private keychain contains only a copy of your
  agy login (`gemini` / `antigravity`), with no other operator keychain item. An owner, and a
  reviewer with a worktree, keep your tools and keychain.
- A macOS reviewer copies the agy login at attempt start. Token refreshes stay in the seat
  keychain and disappear with that home; they are never written back to your keychain. Your
  cached access token can expire, but its Google OAuth refresh token remains usable, so your
  next agy run (and a new seat) can refresh independently. Rebuilding an existing home keeps
  its refreshed login. A locked or inaccessible operator login fails the launch within five
  seconds instead of waiting indefinitely for keychain access.
- Each agy seat runs under a home folder of its own whose links reach your agy sign-in. The mod
  deletes that folder when each attempt ends. agy saves the images it makes there, so the mod first
  copies them to the seat's `artifacts` folder, and the report names each copy.
- A run with a valid, non-blank answer succeeds even if agy refused an action; the report names
  the refusal. A blank answer or a guard hook that could not run still fails.
- agy keeps a run open while a background task the seat started still runs. The brief tells the seat
  to wait for or stop each one before its final answer, and to have each subagent it starts report
  first. While agy idles on such a task with nothing written since, the seat's card reads
  `Stalled · ` and agy's own line (`root agent idle; waiting for 1 background task(s) to finish`).
  When a run idled on a background task and its last run_command was ended by a signal, such as one
  killed by hand, the report says both and names the command; it does not say the one caused the
  other. agy's own verdict stands.
- A long run can end with `UNAUTHENTICATED (code 401)`, an open agy bug
  ([antigravity-cli#1091](https://github.com/google-antigravity/antigravity-cli/issues/1091)). The
  seat then resumes its agy conversation in a new process, told why, up to three times.

### Claude

Every Claude seat runs as `claude -p` from the config folder of its account, recorded when the seat
starts. An account whose folder resolves to the default `~/.claude` runs without
`CLAUDE_CONFIG_DIR`, for both quota reads and seats, so macOS uses the default Keychain login.
The plugins that the session's settings or the account's own settings enable are disabled
in the seat, and so is every plugin claude.ai synced into the account's folder. The mods the session
loads through `--plugin-dir` or `CLAUDE_CODE_PLUGIN_DIRS` stay out too, and so does auto memory. A
copy of seat-router that loads anyway does nothing, so a seat never starts seats.

- A reviewer without a worktree runs in Claude Code's sandbox. Its shell writes only its folder and
  has no network, and its file tools stay off `.git`. It gets Bash, Read, Grep, Glob, Edit, Write,
  NotebookEdit and Skill, and no MCP server. If the sandbox cannot start, the seat fails and moves on
  rather than run unsandboxed.
- An owner, and a reviewer with a worktree, run without permission prompts and without MCP servers
  or claude.ai connectors. Their Bash and PowerShell commands pass the guard, and so do a worktree
  reviewer's Edit, Write and NotebookEdit.
- `claude -p` keeps running while a background task the seat started (a background Bash command, a
  Monitor) is still pending. Each one that fires starts another turn with its own answer. A seat
  often ends a turn to wait on such a task, so its answer is the newest one. But a turn that runs
  no tool only remarks on what woke it, so its text goes after the answer before it instead of
  replacing it. A Monitor that expires after the seat has reported adds its one line under the
  report; it no longer replaces the report. A later turn that runs a tool but writes less than the
  longest answer before it only adds to that answer, so its text goes under that answer too. An
  earlier answer that is longer than the newest one, such as a long line that waits on CI, stays in
  the report above it.

### The guard

The guard checks each shell command of an owner seat, of a reviewer with a worktree, and of every
agy seat, before it runs. It stops accidents in plain commands, not a seat trying to get around it
(owner ruling, 2026-11-08). It reads the commands a line runs, and the script of a shell's `-c`
(`bash -c`, codex's `/bin/zsh -lc`, `powershell -Command`, `cmd /c`) as commands too. A
here-document's body, a quoted argument, an interpreter's script (`node -e`, `python3 - <<'EOF'`)
and a commit message are text: a line is judged by what actually runs. It follows a plain `cd`,
`git -C` and `--work-tree`, with `~`, the environment the CLI gives the hook (`$HOME`, `$TMPDIR`,
`%TEMP%`) and the variables the line set before (`D=dir;`, `export D=dir`). A folder, a variable or a
target it cannot place, such as `cd "$(mktemp -d)"`, runs, but a forced recursive delete through a
variable nothing sets (below). On Windows a codex or agy line is read
as PowerShell and cmd read it, a backslash a folder separator; Claude Code's Bash tool reads it as
bash does. Exotic spellings are out of scope and stay
that way: `time -p git push --force`, `$'…'` strings, a here-document fed to a shell, a push forced
through a setting (`-c remote.x.push=+…`), a git alias.

Why: chasing every bypass a verifier could construct grew the guard to 2,099 lines and ended real
seats. Measured on the owner's Mac on 2026-11-08, across 204 seats, 98 of them refused at least
once: 323 rows extracted from their transcripts, 13 of them extraction errors (guard text picked up
from tool output), so 310 refused commands. Classified row by row, one was a real accident and 309
were false refusals. `bin/owner-guard.test.mjs` replays the 323 rows, scrubbed, from
`fixtures/guard-corpus.json` through the hook binary.

An owner seat's guard refuses:

- A force push (`--force`, `-f`, a `+` refspec) onto any branch but the one checked out, and any
  force push, a `--force-with-lease` among them, onto `main`, `master`, `dev`, `develop` or `trunk`
  or another seat's `seat/<id>` branch. With no refspec, a push lands on the branch checked out. A
  lease may update another branch of the seat's, as a fix round's PR branch.
- A branch delete, `git branch -D` (or `-d -f`) or a push's `--delete`, `-d` or `:<branch>`, of
  any branch but the seat's own `seat/<id>` and the branches its worktree checked out (its HEAD
  reflog, or `git branch --show-current`), and of a default branch always. A branch made with
  `git branch` alone or pushed to from `HEAD` is not one the seat checked out.
- `git push --mirror` or `--prune`, and `git push --no-verify`.
- `git reset --hard`, and `git worktree remove` and `move` of any worktree: the mod removes the
  seat's own worktree when the seat ends.
- Moving a branch checked out in another worktree of the same repository: `git checkout -B`
  (glued too, as in `-qB<branch>`), `git switch -C` (`--force-create`), `git checkout` or
  `git switch` of it with `--ignore-other-worktrees` (but with `-b`, `-c` or `--orphan`, which make a
  new branch), `git worktree add -f` (`--force`) of it, and `git update-ref` (including `-d`) of
  `refs/heads/<branch>`. For `update-ref` only the seat's own worktree is spared, so a `-C` or `cd`
  into the main checkout does not let it move the branch held there. Moving the ref under another
  worktree lets its next commit revert the seat's work. The refusal says to commit on this seat's own
  branch, `git push origin HEAD` and open a pull request; it suggests `git push origin HEAD:<branch>`
  only for a branch that is neither a default branch nor another seat's `seat/*` branch.
- `git clean -f`, `checkout`, `switch`, `restore`, `stash` (but `list` and `show`), `rm` and `reset`
  run outside this seat's folder: after a `cd`, through `-C` or `--work-tree`, or at an absolute
  path. Inside the folder they run, combined with anything.
- A forced recursive delete (`rm -rf`, `Remove-Item -Recurse -Force`, cmd's `rd /s /q`) of the
  filesystem root, the home folder, the main checkout, the seats folder, the seat's folder or its
  worktree, or a folder that holds one (`~/Developer`, `..` from the worktree, `*` in it); of
  another seat's folder or anything in it; and of a git checkout (a folder that holds `.git`) but
  one in the seat's folder or a temp folder, such as a scratch repository. One whose path starts
  with a variable that neither the line (`S=$(mktemp -d); rm -rf "$S"`, `for d in …`) nor the
  hook's environment (`$TMPDIR`) sets is refused: `rm -rf "$X/usr"` with `X` unset deletes `/usr`.
  A variable nothing sets later in the path reads as empty, as the shell reads it, and the path
  is judged as above: `rm -rf "$HOME/$PROJECT"` with `PROJECT` unset deletes the home folder. A
  value the line sets but the guard cannot read (`$(…)`, a loop's) runs. Any other folder may go.
- `gh pr merge --admin` and `gh repo delete`.

### The reviewer guard

A reviewer with a worktree runs the guard above and, since its work is its report, refuses too:

- Anything aimed at the main checkout (the session's folder and the checkout that holds the
  repository): a `cd` into it, a write into it (a redirection, `rm`, `mv`, `touch`, `sed -i`, a
  copy's target, and the other writers, also through a variable the line set:
  `D=<main>; echo x > "$D/f"`), a git command there but a read (`log`, `show`, `diff`, `status`,
  `fetch` and the like), any command run from it, and a file tool's write into it: Claude's Edit,
  Write and NotebookEdit, codex's `apply_patch` (as a tool or run in a shell), and agy's
  `write_file`, `edit_file` and the other tools its name says write. Both CLIs hand those tools to
  the PreToolUse hook: codex as `apply_patch` with the patch as `tool_input.command`
  ([openai/codex `apply_patch.rs`](https://github.com/openai/codex/blob/rust-v0.163.0/codex-rs/core/src/tools/handlers/apply_patch.rs),
  [hooks](https://developers.openai.com/codex/hooks)), agy with the path in `Path` or `TargetFile`
  ([hooks](https://antigravity.google/docs/hooks/)), so a worktree reviewer's hook matches
  `Bash|apply_patch` in codex and every tool in agy.
- `git commit`, `push` (but `--dry-run`), `pull`, `merge`, `rebase`, `cherry-pick`, `revert`, `am`
  and `update-ref` in its own worktree. A scratch repository of its own, one with its own `.git`
  inside the worktree or anywhere else, is its own to commit and push in.
- `gh pr create` and `gh pr merge`.

Inside its worktree it may `git fetch`, check out any commit detached, install, build, and run
tests and Docker.

### Windows

- A codex reviewer without a worktree runs codex's mxc sandbox on Windows 11 24H2 26100.9278 or 25H2 26200.9278 and
  later. Each session start checks for it, and a seat that starts before the first check runs the
  unelevated sandbox. Elsewhere it runs the unelevated sandbox, where node cannot read the output of
  a program it starts, so npm scripts and node tools that capture git's output fail. The brief says
  so.
- A codex reviewer without a worktree starts without the `WindowsApps` folders on the `PATH`, because the Store's
  `pwsh.exe` cannot start in its sandbox. Where PowerShell 7 came from the Store, the reviewer runs
  Windows PowerShell 5.1, which turns each non-ASCII character piped into a program into `?`.
  PowerShell 7 from its MSI installer runs there.
- agy runs its commands in Windows PowerShell 5.1, whatever is installed. The brief of every agy
  seat and every sandboxed codex reviewer says the shell may be 5.1 and tells it to write files with its file
  tools or Python, never through a pipe.
- A codex owner, and a codex reviewer with a worktree, keep the `WindowsApps` folders and run PowerShell 7. On a machine without
  PowerShell 7 it runs 5.1 with no such note, so install PowerShell 7 there.
- codex seats run PowerShell without your profile. codex seats, agy seats, Claude owners and Claude
  reviewers with a worktree run Python in UTF-8 mode (`PYTHONUTF8=1`).
- A Claude reviewer without a worktree has no shell, since Claude Code's sandbox does not run on Windows. It reads,
  searches and edits with its file tools, and its brief says so.
- One Claude seat on the session's account runs at a time on the machine, because concurrent
  Claude processes on one config folder can replace its `.claude.json`
  ([anthropics/claude-code#78439](https://github.com/anthropics/claude-code/issues/78439)). While
  one runs, another moves to its next candidate, or waits for the slot when none is left, and its
  report says how long it waited.

## Follow and stop a seat

The band above the prompt shows each vendor's quota state, and the time an out vendor is back.
Each window is named by its length, such as `5h` or `7d`. For agy the band shows the Gemini
bucket only, so it keeps to one line.
While seats or subagents run, it shows a `×N` button that opens the seats pane. When the session reports an
autopilot queue through the mod's `queue` tool, the band also shows the queue's progress, titled
`Queue · <label>` with the label the session passed, or `Autopilot queue`, so it never reads as a seat count.
The mod clears the queue when the main turn ends with no seat or subagent still running, and checks on its
poll that `mcp__seat-router__queue` is still listed, registering it again if the engine drops it.

`/seats` opens or closes the pane, with one card per agent working for this conversation: its seats,
and the subagents (nested ones included) and workflow agents Claude Code starts itself. Each card's
second line opens with how the agent was started, `seat`, `subagent` or `workflow`; a subagent's or
workflow agent's card has a dashed frame and the Claude crab in its native purple colour. Opening it prints
one chat line, "Seats pane opened." Below the cards, the pane shows only this conversation's
undelivered reports, jobs-setting problems, failed quota reads, a line when agy lists no Gemini
model for auto, and branch-protection read errors
that may also block a seat using GitHub (a folder without a GitHub remote shows no protection line). Chat adds lines only for jobs-setting problems and failed
quota reads that need attention. `/seats setup` still configures the plugin.

A subagent whose turn has ended while a background job it started still runs shows
`Stalled · waiting <N> min on background work: <command>` in place of its step line, with the
job's command, or a Monitor's description. It is alive only for that job, so a job that never
ends keeps it there; TaskStop with the agent's id stops it. After 15 minutes of that the mod
sends the session a message naming the agent, the job and how long it has waited, and telling it
to stop the agent with TaskStop if the job will never finish. It messages again after 30 minutes and
then at doubling intervals, as for a stalled seat. Nothing stops the agent.

To stop a seat, the session calls TaskStop with the seat's id. The mod answers at once with
"Stopping seat <id>; its report follows.", ends the seat's CLI, and sends the report as usual. For
a finished seat, it answers with the report's path. TaskStop stops only the seats this conversation
started, before or after a `/clear`.

## How a seat ends

The Agent call answers at once with the seat's id, and Claude Code lists the seat as a background
agent whose output file is the seat's `report.md`. The seat starts only once that answer enters the
conversation, so a cancelled call starts nothing.

One supervisor process per seat runs it. It starts detached, outlives the session, and runs from a
copy of the mod taken when the seat started, with the environment that session had. A plugin update
or another session never changes a running seat. When a supervisor is gone (a crash, a killed
process, a reboot), any session running on the machine starts it again within a minute. The new
supervisor keeps watching a CLI that still runs, or treats the attempt as one that died.

A seat moves along its candidates by these rules:

- A candidate that failed is not tried again, except as below. A candidate that is out of quota is
  passed over until its reset. The seat never waits for a reset: when every candidate left is out of
  quota, it ends at once and reports that no CLI could take it, with each reset time it knows. An
  account line ends the same way and never moves to another account or CLI.
- The Claude fallback of a line that names another CLI, family or model runs only when every
  candidate the line named that has not failed is out of quota, and at least one is. When every
  one of them failed for another reason, the seat reports that they failed.
- A CLI that died without an exit code runs once more on the same model, for a reviewer, or for an
  owner whose worktree is as it started.
- An owner whose worktree changed, or that ran without a worktree, never moves to another candidate
  and never reruns, whatever ended it, its quota included. Rerunning one that committed would repeat
  its work.
- After 6 hours the seat starts no new attempts, and a wait for the Windows Claude slot ends and
  reports. A CLI still
  running continues until it finishes or the session stops it with TaskStop. No timer kills a
  running CLI. A seat shows as stalled on its card whenever it is not making progress: while it
  waits for the Windows Claude slot, while an agy seat idles on a background task
  (see [agy](#agy)), or when the CLI has written nothing for 15 minutes while one of its commands
  has started and not ended (for example,
  `Stalled · no output for 84 min; command still running: npm test`). The stall clears when the seat
  resumes, writes again or ends. Each such state also sends the launching session a message naming
  the seat, the state and how long it has lasted, and telling it to stop the seat with TaskStop if
  it does not want to wait: after 5 minutes for a slot wait or an agy background-task idle,
  and at 15 minutes for a silent command. If the stall persists, it messages again after 30 minutes
  and then at doubling intervals (60 min, 120 min, ...), and also if the seat recovers and stalls
  again or the session restarts while the seat is still stalled. Nothing kills the CLI.
- A seat whose every candidate failed reports that no CLI could take it, with the floor of its size
  (the size's Claude model) and the last candidate's output.

The report starts with `Seat <id> ("<description>", <vendor> <model> <effort> <tier>) finished.`
The lines after it give the fallback trail, any wait for the Windows Claude slot, and
notes about the seat's folder. Then comes the seat's answer, or what ended the seat and its output
so far.
A path or `file://` link into the seat's own worktree is given repo-relative, since the worktree is
gone when the report arrives.

When a seat finishes, the mod removes its worktree. A reviewer's goes whatever is in it, since a
reviewer's work is its report. An owner's with uncommitted changes, untracked files, unpushed
commits or submodule changes stays; ignored build output does not keep it. A commit that a
remote-tracking branch, or a local branch other than the one the worktree is on, holds is not
unpushed. A kept worktree is detached at its commit, so it holds no branch: you can delete or check
out the branch it was on, and its files and commits stay in it. The report names the kept
worktree, its commit, the branch it let go and the first three paths that keep it, with a count of
the rest. This holds however the seat ended: answered, stopped, out of quota or crashed. A
reviewer's `seat/<id>` branch goes with its worktree. An owner's `seat/<id>` branch stays when it
has commits past the commit the seat started from, and the report names it. Without such commits
it is deleted from your repository (never from a remote) when another local or remote-tracking
branch holds its commit. The report then names the branch the worktree was last on when that
one has commits past the start. Before removal the mod saves the final branch, commit and commits
recorded in its HEAD reflog, so a supervisor restart or switching back to an empty branch does not
lose the work. If the last branch has no work, the report looks for a local or remote-tracking
branch at a recorded commit past the start, or gives the commit SHA when no branch is found.
With no commits past the start, it says the seat committed nothing past its base.
The mod keeps a worktree while a
process still uses it, and the report names those processes. A seat run again keeps each earlier
attempt's logs in its folder, numbered (`agy.1.jsonl`, `agy.1.err`, `final.1.md`).

## Delivery

Each finished seat's report waits in a mailbox for the conversation that started it, which posts it
once as a message from the seat-router plugin. The report counts as delivered when it enters the
conversation.

- A seat that a subagent started reports to that subagent while it runs, and to the main
  conversation after.
- After `/clear`, the new conversation takes the reports of seats started before it. Each report's
  first line then ends with "(started before /clear)."
- A report whose delivery is recorded is never posted again, even when its mailbox claim outlives it.
- A report the session refuses is tried again after its next turn. After three refusals the mod
  gives it up, and `/seats` lists it with its path. A refusal after you interrupt a turn does not
  count.
- A report that no session takes waits until the session that started the seat runs again, and
  `/seats` lists it only in that conversation's lineage. A report is dropped once its session's
  transcript is gone from `<config dir>/projects/*/<session id>.jsonl`, following Claude Code's
  own `cleanupPeriodDays` retention sweep.

Claude Code never learns that a seat ended, so a resumed session lists every seat as a background
agent that did not finish. The mod corrects that notice before the model reads it.

## Where seats live

The seat-router home is `~/.seat-router` on macOS and Linux, and `%LOCALAPPDATA%\seat-router` on
Windows. `SEAT_ROUTER_HOME` moves it. Each seat has a folder there, `seats/<id>`, which survives a
reboot. The folder holds the brief, the CLI's transcript and `report.md`. An agy seat's folder also
holds `artifacts`, and a worktree seat's folder holds the worktree in `wt`.

On Windows, codex's sandbox cannot write to a folder whose path has non-ASCII letters. When your
profile path has them, the home is a folder of your own under `%PUBLIC%\seat-router`. Before the
mod writes there, it makes your account the folder's owner and its only access entry, with nothing
inherited, and checks that no link or junction leads to it. When any check fails, the mod refuses
the seat.

When a session starts, the mod sweeps finished worktrees after one day and seat folders after
seven days. It keeps a worktree with changes, non-ignored untracked files, unpushed commits or
submodule changes, detached so that it holds no branch, a seat that a process still uses, and a seat whose
worktree or branch git could not remove, which it tries again next time. An owner's `seat/<id>`
branch stays. The home also keeps a record of how each seat ended (`outcomes/`) and of each
delivery (`deliveries/`), lineage and mail records for 60 days. Mail is dropped earlier when its
session's transcript is gone.

New worktree seats check free space on the volume holding the seat-router home before admission.
The `minFreeDiskGiB` setting defaults to **10 GiB**, leaving room for several typical build
worktrees. Lower it to suit the machine (0 disables the floor). A refusal names the free space
and the setting; it never stops a running seat.

## Refusals and what to write instead

A refused Agent call runs nothing, on Claude or anywhere else. Each refusal starts with
`seat-router` and says why.

| The refusal says | What to do |
| --- | --- |
| `"<line>" is not a seat line` | Write one of the two forms it quotes with known words; `seat:` accepts any case and extra spaces are fine. |
| `its last word, "<word>", is not a job` | Use a job it lists, drop the word, or add the job to `jobs`. |
| `... model this machine can run, so job <job> has nothing to try` | Name another CLI or family, or none, or install and log in that CLI. |
| `job <job> needs image generation` | Name a CLI or family it lists as having it, or drop the job word. |
| `job <job> runs only on ...` or `job <job> excludes ...` | Name a CLI or family the job allows, or change the `jobs` setting. |
| `the line names <model>, ...` | Name a model the job allows. |
| `none of its candidates can run on this machine` | Install and log in the CLI it names, fix the account's folder, or name another CLI or family. |
| `every candidate is out of quota` | Wait for the reset time it names, or name another CLI or family. |
| `isolation: "worktree" needs a git repository with a commit` | Start the seat from a git repository with a commit, or drop `isolation`. |
| `git did not answer in <n> seconds` | Call it again once git answers in that folder. |
| `the seat-router home has ... below minFreeDiskGiB` | Free disk space or lower `minFreeDiskGiB` in `/config`; running seats continue. |
| `the seat-router home ... is too deep` | Set `SEAT_ROUTER_HOME` to a shorter folder. |
| `... under %PUBLIC% could not be locked to this user` | Set `SEAT_ROUTER_HOME` to a folder whose path is ASCII. |
| `accept.mjs, which makes the seat, failed after <n> ms: ...` | Call it again. If it says `still running after`, the machine could not make the seat in three minutes: free the machine first. |
| `the call was cancelled` | Call it again if you still want the seat. |

## How a release is checked

A seat-router version publishes only after CI passed on its exact content (on a self-hosted Linux
runner). The seat-router smoke with the real CLIs is an optional check, not a publish gate. CODING_STANDARDS.md rule 8 holds the rule and its reasons.
