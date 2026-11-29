import type { EngineInterface } from 'claude-code'
import { join, seatHome } from './layout'
import { isSeatId, seatDir as seatDirOf } from '../bin/core/layout.mjs'
import { lineage } from './delivery'
import { asObject, readJson, readText } from './seat-io'

const UNFINISHED = 'didn\'t finish before the previous session ended'

type Resumed = 'reported' | 'running' | 'finished'

const RESUMED: Record<Resumed, (dir: string) => string> = {
  reported: dir => 'seat-router delivered its report, or delivers it here (' + dir + '/report.md). '
    + 'That report gives its outcome and says whether anything is left to do.',
  running: () => 'has not reported yet; seat-router checks it and reports its outcome here.',
  finished: dir => 'seat-router has not reported it and does not check it again. Its folder: ' + dir,
}

// Claude Code tracks a seat as a background agent (the Agent call answers async_launched) but
// never learns that it ended: the report reaches the session as a prompt. Resuming a session,
// it lists every such seat as an agent that did not finish.
export async function correctUnfinishedNotice($: EngineInterface, text: string): Promise<string> {
  if (!text.includes(UNFINISHED)) return text
  const home = await seatHome($)
  const sessions = await lineage($)
  return replaceAsync(text, /<task-notification>[\s\S]*?<\/task-notification>/g, async block => {
    if (!block.includes(UNFINISHED)) return block
    const ids = [...block.matchAll(/<task-id>([^<]*)<\/task-id>/g)].map(match => match[1] ?? '')
    const seats: Array<{ id: string, description: string, dir: string, state: Resumed }> = []
    for (const id of ids) {
      if (!isSeatId(id)) continue
      const dir = seatDirOf(home, id)
      const seat = asObject(readJson(await readText($, join(dir, 'seat.json'))))
      if (seat?.id !== id || typeof seat.sessionId !== 'string' || !sessions.includes(seat.sessionId)) continue
      const state = await $.fs.exists(join(dir, 'report.md')) ? 'reported' : await $.fs.exists(join(home, 'live', id + '.json')) ? 'running' : 'finished'
      seats.push({ id, description: String(seat.description), dir, state })
    }
    if (seats.length === 0) return block
    const lines = seats.map(seat => '- ' + seat.id + ' ("' + seat.description + '"): ' + RESUMED[seat.state](seat.dir))
    const others = ids.filter(id => !seats.some(seat => seat.id === id))
    const named = seats.map(seat => seat.id).join(', ')
    const head = others.length === 0
      ? 'seat-router: Claude Code\'s notice listed ' + named + ' as background agents that did not finish. '
        + 'Seats run outside Claude Code, which keeps no record of their end, so that notice is wrong about them.'
      : 'seat-router: Claude Code\'s notice above is wrong about ' + named + ', which are seats: they run outside Claude Code, '
        + 'which keeps no record of their end. It stands as Claude Code wrote it for ' + others.join(', ') + '.'
    const note = [head, ...lines].join('\n')
    return others.length === 0 ? note : block + '\n' + note
  })
}

async function replaceAsync(text: string, pattern: RegExp, replace: (match: string) => Promise<string>): Promise<string> {
  const replaced = await Promise.all([...text.matchAll(pattern)].map(match => replace(match[0])))
  let index = 0
  return text.replace(pattern, () => replaced[index++] ?? '')
}
