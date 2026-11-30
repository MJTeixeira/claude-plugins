---
name: godot
description: Any work in a Godot project (`project.godot` present) — read before running the godot CLI, tests, exports, or headless scene runs, and before taking a screenshot of the game or sending it a key press or click. A factory window has no editor and no eyes on a screen, so the headless invocations here are the only way it sees anything at all.
---

# Godot

The repo pins its own commands — CI config, run scripts, `.mcp.json`,
`project.godot` — so read them rather than rediscovering the invocation. Say
which command you used, so the next session inherits it rather than
re-deriving it.

## Headless CLI ground rules

- **Import before anything headless.** After a fresh clone, new assets, or a
  new addon: `godot --headless --path <proj> --import --quit`. It can exit
  nonzero even on success; after adding an addon, run it twice (first pass
  caches the addon's scripts).
- **Exit codes lie — grep the output.** Godot mixes errors into stdout and
  often exits 0 anyway. Capture output and fail on `SCRIPT ERROR`, `ERROR:`,
  `Failed to load`, `Cannot open file`.
- **Bound every headless run with a hang guard** (30–120s). A hung headless
  Godot is normal, not exceptional. Linux: `timeout 120 godot ...`. macOS
  has no `timeout` (exits 127, which a pipe hides): use
  `perl -e 'alarm shift; exec @ARGV' 120 godot ...` or Homebrew's
  `gtimeout`. `--quit-after <frames>` is not a hang guard: it never stops a
  hang while loading. The dontAsk matcher allows `timeout` but denies `perl`
  and `gtimeout`, so a dontAsk session on a Mac reports its own run as
  unguarded.
- **User args go after `--`, also in an exported build.**
  `OS.get_cmdline_user_args()` sees only what follows it:
  `Game.app/Contents/MacOS/Game -- --login=alice`. Without `--` every flag is
  dropped silently and the game waits on its default screen, which looks like
  a hang.
- **A killed release export loses its last piped stdout lines.** Debug
  builds (the editor binary) flush every print; exports default
  `application/run/flush_stdout_on_print` to false. Set it true for a test
  export, print progress with `printerr`, or let the run exit.
- Per-file syntax check without launching the game:
  `godot --headless --path <proj> --check-only --script res://<file>.gd`.
- Cheap boot smoke test: print a sentinel line from `_ready()`, run
  `godot --headless --quit`, grep for the sentinel AND absence of the error
  patterns above.

Exports, display/viewport quirks, binary discovery: `references/headless.md`.

## C# (mono) projects

- Point `GODOT_BIN`/`GODOT_PATH` at the real binary or a wrapper *script* —
  a symlink breaks GodotSharp assembly resolution.
- Keep the game `.csproj` out of the root solution so plain `dotnet test`
  stays engine-free; run engine tests as a separate pinned command.
- Training data is GDScript-biased: guessed C# enum/constant names are often
  wrong (`BGMode.Sky`, not `BGModeEnum.Sky`) — verify against the installed
  API when a name 404s.

## Verification

- Tests (GdUnit4, input simulation, signal asserts): `references/testing.md`.
- **Never claim visual/motion work done from a green build or a single
  still.** Capture a frame sequence with Movie Maker mode and actually review
  it: `references/visual.md`. Aesthetic sign-off stays with the owner — you
  verify "the right thing happens at the right place/time".
- **Proof screenshots come from the engine, never the desktop.** A desktop
  capture once caught a private chat window: `references/visual.md`.
- **Never drive the game with OS keystrokes** (`osascript`, `xdotool`,
  `cliclick`). They go to whichever window has focus, once into the
  terminal. Send input in the engine: `Input.parse_input_event` from a
  throwaway autoload or drive script.
- Building scenes from code has silent-drop traps (node `Owner`, `Pack()`
  losses, `SetScript` ordering) — also in `references/visual.md`.
