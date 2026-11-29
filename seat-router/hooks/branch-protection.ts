import type { EngineInterface } from 'claude-code'
import { asObject, io, readJson } from './seat-io'

const isNoRemote = (text: string): boolean =>
  /no git remotes found|none of the git remotes|not a git repository/i.test(text)

// The forge's protection of the session repository's default branch, as a /seats line. GitHub refuses
// the read with HTTP 403 on a private repository of a free plan, and answers 404 for both an
// unprotected branch and a repository the token cannot administer. A folder without a GitHub remote has nothing to protect.
export async function branchProtection($: EngineInterface): Promise<string> {
  const repo = await io($, ['exec', 'gh', 'api', 'repos/{owner}/{repo}', '--jq', '.default_branch'], { timeoutMs: 15_000 })
  const branch = repo.stdout.trim()
  if (repo.exitCode !== 0 || !branch) {
    const error = repo.stderr.trim().split('\n').pop() || 'gh exited ' + repo.exitCode
    if (isNoRemote(error)) return ''
    return 'Branch protection: cannot be read (' + error + ').'
  }
  const read = await io($, ['exec', 'gh', 'api', 'repos/{owner}/{repo}/branches/' + branch + '/protection'], { timeoutMs: 15_000 })
  const answer = asObject(readJson(read.stdout))
  const message = typeof answer?.message === 'string' ? answer.message : ''
  const state = read.exitCode === 0 ? 'on'
    : answer?.status === '403' && /^Upgrade to GitHub/.test(message) ? 'not available on this plan'
      : answer?.status === '404' && message === 'Branch not protected' ? 'off'
        : 'cannot be read (' + (message ? message + ', HTTP ' + String(answer?.status) : read.stderr.trim().split('\n').pop() || 'gh exited ' + read.exitCode) + ')'
  return 'Branch protection on ' + branch + ': ' + state + '.'
}
