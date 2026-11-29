import type { EngineInterface } from 'claude-code'
import { ADAPTERS } from '../bin/vendors/index.mjs'
import { join } from './layout'

export function asObject(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' ? value as Record<string, unknown> : undefined
}

export function readJson(text: string): unknown | undefined {
  try { return JSON.parse(text) } catch { return undefined }
}

export async function readText($: EngineInterface, path: string): Promise<string> {
  try { return await $.fs.read(path) } catch { return '' }
}

// The POSIX tools seat-io.mjs stands in for, on every platform.
export function io($: EngineInterface, args: string[], init?: { timeoutMs?: number, stdin?: string, env?: Record<string, string> }): ReturnType<EngineInterface['process']['run']> {
  const execEnv = args[0] === 'exec' ? (ADAPTERS as Record<string, { execEnv?: Record<string, string> }>)[args[1] ?? '']?.execEnv : undefined
  return $.process.run(['node', join($.plugin.root, 'bin', 'seat-io.mjs'), ...args], execEnv ? { ...init, env: { ...init?.env, ...execEnv } } : init)
}

export type Run = { script: string } | { exec: string[] }

export function runTool($: EngineInterface, run: Run, init: { timeoutMs?: number, env?: Record<string, string> }, args: string[] = []): ReturnType<EngineInterface['process']['run']> {
  return 'script' in run ? $.process.run(['node', join($.plugin.root, 'bin', run.script), ...args], init) : io($, ['exec', ...run.exec, ...args], init)
}
