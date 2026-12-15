#!/usr/bin/env node
// The owner seat's PreToolUse hook. It stops accidents in plain commands, not a seat trying to get around it (owner
// ruling, 2026-11-08): it reads the commands a line runs, a shell's -c script among them, and reads a here-document's
// body and a quoted argument as text. A folder, a variable or a target it cannot place runs; a forced recursive delete
// reads a variable nothing sets as empty, as the shell does, and refuses a path that starts with one.
// codex and Claude send `tool_input.command` and `cwd` (codex reports a call's own workdir there only from
// openai/codex#57198) and are refused with a `hookSpecificOutput` deny, not exit 2: on Windows codex runs the hook through
// PowerShell `-Command`, which reports exit 2 as 1, and a failed hook lets the command run (openai/codex#48183). agy sends
// `toolCall.args.CommandLine` (with `Cwd`, else its workspace is the cwd) and is refused with its own JSON decision.
// With --reviewer it is a worktree reviewer's hook: the owner's refusals, then reviewerGuard()'s, and a Claude file
// tool's write into a --main checkout. shell-words.mjs reads a line's commands; owner-rules.mjs and reviewer-rules.mjs
// judge them.
// Usage: node owner-guard.mjs [--own SEAT_FOLDER] [--reviewer [--main CHECKOUT]...] [--claude] < hook-input.json
import { spawnSync } from 'node:child_process'
import { readFileSync, realpathSync } from 'node:fs'
import nodePath from 'node:path'
import { fileURLToPath } from 'node:url'
import { guard, parseHeldBranches } from './owner-rules.mjs'
import { patchFiles, reviewerFileGuard, reviewerGuard } from './reviewer-rules.mjs'

export { guard, patchFiles, reviewerFileGuard, reviewerGuard }

// The hook runs whatever link its path came through (macOS's /var, a linked plugin folder, a Windows junction), where
// argv[1] and the module's own path differ; a path that cannot be resolved runs it too, since a silent guard allows all.
const invoked = () => {
  try {
    return realpathSync.native(process.argv[1]) === realpathSync.native(fileURLToPath(import.meta.url))
  } catch {
    return true
  }
}

// agy on Windows hands the hook command to node with its quotes still on a path that has a space.
const values = flag => process.argv.flatMap((arg, at) => arg === flag && process.argv[at + 1] !== undefined
  ? [process.argv[at + 1].replace(/^"(.*)"$/s, '$1')] : [])

// codex's apply_patch, agy's file tools and Claude's name the files they write; agy's take the path as Path or TargetFile.
const AGY_WRITES = /write|edit|replace|create|delete|move|rename/i
const writtenFiles = input => {
  if (input.tool_name === 'apply_patch') return patchFiles(String(input.tool_input?.command ?? ''))
  const call = input.toolCall
  if (call !== undefined) {
    if (call.args?.CommandLine !== undefined || !AGY_WRITES.test(String(call.name ?? ''))) return []
    return Object.entries(call.args ?? {}).filter(([key, value]) => /(path|file)$/i.test(key) && typeof value === 'string').map(([, value]) => value)
  }
  const file = input.tool_input?.file_path ?? input.tool_input?.notebook_path
  return typeof file === 'string' ? [file] : []
}

if (invoked()) {
  const input = JSON.parse(readFileSync(0, 'utf8') || '{}')
  const agy = input.toolCall !== undefined
  const command = agy ? input.toolCall.args?.CommandLine : input.tool_name === 'apply_patch' ? undefined : input.tool_input?.command
  const line = typeof command === 'string' ? command : undefined
  const cwd = input.toolCall?.args?.Cwd ?? input.workspacePaths?.[0] ?? input.cwd ?? process.cwd()
  const own = values('--own')[0]
  const reviewer = process.argv.includes('--reviewer')
  const git = (...args) => spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', windowsHide: true }).stdout?.trim() ?? ''
  const heldCache = new Map()
  // The branches other worktrees of `dir`'s repository have checked out: other than `spared`'s, or else `dir`'s own.
  const heldBranches = (dir = cwd, spared) => {
    const key = dir + '\0' + (spared ?? '')
    if (heldCache.has(key)) return heldCache.get(key)
    const top = spawnSync('git', ['-C', dir, 'rev-parse', '--show-toplevel'], { encoding: 'utf8', windowsHide: true }).stdout?.trim() ?? ''
    const list = top ? (spawnSync('git', ['-C', dir, 'worktree', 'list', '--porcelain'], { encoding: 'utf8', windowsHide: true }).stdout ?? '') : ''
    const result = top ? parseHeldBranches(list, spared ?? top, nodePath) : []
    heldCache.set(key, result)
    return result
  }
  // An owner's main checkout holds the repository its worktree shares.
  const common = line !== undefined && /\b(?:rm|rd|rmdir|del|erase|remove-item|ri)\b/i.test(line) ? git('rev-parse', '--path-format=absolute', '--git-common-dir') : ''
  const options = {
    cwd, own, env: process.env,
    branch: () => git('branch', '--show-current'),
    checkedOut: () => [...git('log', '-g', '--format=%gs', 'HEAD').matchAll(/^checkout: moving from \S+ to (\S+)$/gm)].map(match => match[1]),
    heldBranches,
    // codex names its shell tool Bash too, though on Windows it runs PowerShell; only Claude's hook passes --claude.
    bash: process.argv.includes('--claude') && input.tool_name === 'Bash',
    main: reviewer ? values('--main') : /[\\/]\.git$/.test(common) ? [nodePath.dirname(common)] : [],
  }
  const reason = line === undefined ? (reviewer ? writtenFiles(input).map(file => reviewerFileGuard(file, cwd, nodePath, own, options.main)).find(Boolean) : undefined)
    : reviewer ? reviewerGuard(line, options) : guard(line, options)
  const name = 'seat-router ' + (reviewer ? 'reviewer' : 'owner') + ' guard: '
  if (reason && agy) process.stdout.write(JSON.stringify({ decision: 'deny', reason: name + reason }) + '\n')
  else if (reason) {
    // codex shows the reason followed by ". Command: <line>".
    const hookSpecificOutput = { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: name + reason.replace(/\.$/, '') }
    process.stdout.write(JSON.stringify({ hookSpecificOutput }) + '\n')
  }
}
