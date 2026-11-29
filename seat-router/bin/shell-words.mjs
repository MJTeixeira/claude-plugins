// How the seat guard reads a command line: the simple commands it runs, each with its words, redirections, the line's
// variables it sees and the folder it runs in. It reads POSIX shells, cmd and PowerShell well enough for plain commands,
// not every spelling a shell takes (CODING_STANDARDS.md rule 20). It touches no disk, so it is tested as a table.

const SHELLS = ['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish', 'pwsh', 'powershell', 'cmd']
const WRAPPERS = ['command', 'builtin', 'exec', 'nohup', 'time', 'sudo', 'doas', 'xargs', 'nice', 'env']
// Shell words a command's program may follow.
const LEADS = ['if', 'then', 'else', 'elif', 'do', 'while', 'until', '!']
const CD_WORDS = ['cd', 'chdir', 'pushd', 'popd', 'sl', 'set-location', 'push-location', 'pop-location']
const CD_OPTIONS = ['/d', '-l', '-p', '-path', '-literalpath', '--']
const ASSIGNING = ['export', 'declare', 'typeset', 'local', 'readonly']
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*\+?=/
// Where a command substitution cut a word: the word's value is one the guard cannot read.
const CUT = '\u0000'

/**
 * A command line as simple commands, each a list of words; quotes are honoured, and every shell operator ends a command. A
 * `\` escapes the next character as in a POSIX shell; read the `windows` way, `\` is an ordinary character and cmd's `^`
 * and PowerShell's `` ` `` escape the next one instead. A `#` that starts a word comments out the rest of its line.
 */
function commands(line, windows = false) {
  const found = []
  let words = []
  let word = ''
  let started = false
  const endWord = () => {
    if (started) words.push(word)
    word = ''
    started = false
  }
  const endCommand = () => {
    endWord()
    if (words.length) found.push(words)
    words = []
  }
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index]
    const next = line[index + 1]
    if (char === "'") {
      const close = line.indexOf("'", index + 1)
      const end = close === -1 ? line.length : close
      word += line.slice(index + 1, end)
      started = true
      index = end
    } else if (char === '"') {
      started = true
      for (index += 1; index < line.length && line[index] !== '"'; index += 1) {
        if (!windows && line[index] === '\\' && index + 1 < line.length) index += 1
        word += line[index]
      }
    } else if ((windows ? char === '^' || char === '`' : char === '\\') && next !== undefined) {
      if (next !== '\n') {
        word += next
        started = true
      }
      index += 1
    } else if (char === '#' && !started) {
      const end = line.indexOf('\n', index)
      index = (end === -1 ? line.length : end) - 1
    } else if (char === '$' && next === '{') {
      const close = line.indexOf('}', index)
      const end = close === -1 ? line.length : close + 1
      word += line.slice(index, end)
      started = true
      index = end - 1
    } else if (char === '&' && (next === '>' || /[<>]/.test(line[index - 1] ?? ''))) {
      word += char
      started = true
    } else if (char === '\n' || ';&|(){}'.includes(char) || char === '`' || (char === '$' && next === '(')) {
      if (char === '`' || char === '$') {
        word += CUT
        started = true
      }
      endCommand()
      if (char === '$') index += 1
    } else if (/\s/.test(char)) endWord()
    else {
      word += char
      started = true
    }
  }
  endCommand()
  return found
}

/** The text without its here-documents' bodies: a body is the input of its command, which reads it as text. */
const withoutBodies = text => {
  let out = ''
  let quote = ''
  const pending = []
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]
    if (quote) {
      if (char === quote) quote = ''
      else if (char === '\\' && quote === '"') {
        out += char
        index += 1
      }
      out += text[index] ?? ''
      continue
    }
    if (char === "'" || char === '"') quote = char
    else if (char === '\\') {
      out += char
      index += 1
    } else if (char === '#' && /^$|[\s;&|(]$/.test(text[index - 1] ?? '')) {
      const end = text.indexOf('\n', index)
      out += text.slice(index, end === -1 ? text.length : end)
      index = (end === -1 ? text.length : end) - 1
      continue
    } else if (char === '<' && text[index + 1] === '<' && text[index + 2] !== '<') {
      const doc = /^<<(-?)\s*\\?(['"]?)([^\s'"\\;&|<>()]+)\2/.exec(text.slice(index))
      if (doc) {
        pending.push({ tabs: doc[1] === '-', delimiter: doc[3] })
        out += doc[0]
        index += doc[0].length - 1
        continue
      }
    } else if (char === '\n' && pending.length) {
      let at = index + 1
      for (const { tabs, delimiter } of pending) {
        while (at < text.length) {
          const end = text.indexOf('\n', at)
          const body = text.slice(at, end === -1 ? text.length : end)
          at = end === -1 ? text.length : end + 1
          if ((tabs ? body.replace(/^\t+/, '') : body) === delimiter) break
        }
      }
      pending.length = 0
      out += char
      index = at - 1
      continue
    }
    out += text[index] ?? ''
  }
  return out
}

/** A program word as the name it runs by: its last path part, lowercased, without a Windows executable's extension. */
const programName = word => word.replaceAll('\\', '/').split('/').pop().toLowerCase().replace(/\.(exe|cmd|bat|com)$/, '')

const isRedirect = word => /^(?:\d+|&)?(?:>>?|<>?|>&|<)/.test(word)
const REDIRECT_ALONE = /^(?:\d+|&)?(?:>>?\|?|<<<|<<-?|<>?|[<>]&)$/
// The words of a command but its redirections: an operator glued to its file (`>out`, `2>/dev/null`), or alone and the
// word after it.
const withoutRedirects = words => words.filter((word, at) => !isRedirect(word) && !(at > 0 && REDIRECT_ALONE.test(words[at - 1])))
// The files a command's output redirections write.
const redirectTargets = words => words.flatMap((word, at) => {
  const glued = /^(?:\d+|&)?>>?\|?([^>|&].*)$/.exec(word)
  return glued ? [glued[1]] : /^(?:\d+|&)?>>?\|?$/.test(word) && words[at + 1] !== undefined ? [words[at + 1]] : []
})

// The words that run: redirections, assignments, the shell words a program may follow, and wrappers like `env` or
// `command` with their options dropped.
const strip = words => {
  let rest = withoutRedirects(words)
  for (;;) {
    while (rest.length && (ASSIGNMENT.test(rest[0]) || LEADS.includes(rest[0]))) rest = rest.slice(1)
    if (!rest.length || !WRAPPERS.includes(programName(rest[0]))) return rest
    rest = rest.slice(1)
    while (rest[0]?.startsWith('-')) rest = rest.slice(1)
  }
}

// The script of a shell's -c (cmd's /c, PowerShell's -Command), or undefined.
const shellScript = args => {
  const at = args.findIndex(arg => /^-[a-z]*c$/i.test(arg) || /^\/c$/i.test(arg) || /^-c(o(m(m(a(n(d)?)?)?)?)?)?$/i.test(arg))
  const script = args.slice(at + 1)
  return at === -1 ? undefined : (script[0] === '--' ? script.slice(1) : script).join(' ')
}

// Variables the shell always sets, to values the guard cannot read.
const SHELL_SET = ['0', '$', '?', '!', '#', '-']

/**
 * What `word` stands for once `~` and its variables are expanded through `lookup`: its `text`, with a variable `isSet`
 * says nothing sets read as empty, as the shell reads it, and named in `unset`; `unknown` when a command substitution,
 * a value set to one the guard cannot read or a `${…}` form but `${X}` and `${X:?}` gives part of it; `aborts` when a
 * `${X:?}` of an unset X stops the shell before the command runs.
 */
export const expansion = (word, lookup, isSet = name => lookup(name) !== undefined) => {
  const unset = []
  let unknown = word.includes(CUT) || /\$\(|`/.test(word)
  let aborts = false
  const value = (name, check) => {
    const found = lookup(name)
    if (found !== undefined) return found
    if (isSet(name) || SHELL_SET.includes(name)) unknown = true
    else if (check) aborts = true
    else unset.push(name)
    return ''
  }
  const text = word.replace(/^~(?=$|[\\/])/, () => lookup('HOME') ?? value('USERPROFILE'))
    .replace(/\$env:([A-Za-z_]\w*)|\$\{([A-Za-z_]\w*)(:?\?[^}]*)?\}|\$([A-Za-z_]\w*|\d|[@*#?$!-])|%([A-Za-z_]\w*)%/g,
      (_, env, braced, check, plain, percent) => value(env ?? braced ?? plain ?? percent, check))
  return { text, unset, unknown: unknown || /\$\{/.test(text), aborts }
}

/** The text `word` stands for, or undefined when a part of it is one the guard cannot read or nothing sets. */
export const expand = (word, lookup) => {
  if (word === undefined) return undefined
  const { text, unset, unknown, aborts } = expansion(word, lookup)
  return unknown || aborts || unset.length ? undefined : text
}

/** The folder `text` names from `at`, or null when the guard cannot place it. */
export const place = (at, text, path) => {
  if (text === undefined) return null
  if (path.isAbsolute(text)) return path.resolve(text)
  return at === null ? null : path.resolve(at, text)
}

const envValue = (env, name) => {
  if (env[name] !== undefined) return env[name]
  const key = Object.keys(env).find(each => each.toLowerCase() === name.toLowerCase())
  return key === undefined ? undefined : env[key]
}

// Where a cd-like command leads from `at`: undefined for a command that is not one, null for a folder the guard cannot
// place (`-`, a stack entry, a substitution).
const cdTo = (words, at, lookup, path) => {
  const [head = '', ...rest] = withoutRedirects(words)
  const name = head.toLowerCase()
  if (!CD_WORDS.includes(name)) return undefined
  if (['popd', 'pop-location'].includes(name)) return null
  const args = rest.filter(arg => !CD_OPTIONS.includes(arg.toLowerCase()))
  if (args.length === 0) return place(at, lookup('HOME'), path)
  return args.length === 1 && !/^[-+]/.test(args[0]) ? place(at, expand(args[0], lookup), path) : null
}

/**
 * @typedef {object} SimpleCommand
 * @property {string[]} words every word of the command as the line spells it, quotes removed
 * @property {string[]} argv the words that run: no redirection, assignment, leading shell word or wrapper
 * @property {string} program the program `argv[0]` names (see programName), '' when nothing runs
 * @property {string[]} redirects the files its output redirections write
 * @property {Map<string, string | undefined>} assignments the line's variables it sees, set before it with `X=v` or
 *   `export X=v` (or a `for X in` loop); undefined for a value the guard cannot read (`S=$(mktemp -d)`)
 * @property {string | null} folder the folder it runs in; null where a cd left one the guard cannot place
 * @property {string | null | undefined} to where it leads when it is a cd; null when the guard cannot place that
 * @property {(name: string) => string | undefined} lookup a variable's value: the line's own, then the environment's
 * @property {(name: string) => boolean} isSet whether anything sets a variable, to a value the guard can read or not
 */

/**
 * The simple commands `line` runs from the folder `start`, in the order they run, with each here-document's body left
 * out as text. A shell's -c script (cmd's /c, PowerShell's -Command) is read as a line of its own, run where its shell
 * runs, and its commands come just before the shell's. `env` holds the variables the environment sets; `windows` reads
 * the line as cmd or PowerShell do; `path` is node:path, or path.win32 to place folders as Windows does.
 * @param {string} line
 * @param {{ start: string | null, env?: Record<string, string | undefined>, windows?: boolean, path: typeof import('node:path') }} options
 * @returns {SimpleCommand[]}
 */
export const simpleCommands = (line, { start, env = {}, windows = false, path }) => {
  const found = []
  const vars = new Map()
  let at = start
  for (const words of commands(withoutBodies(line), windows)) {
    const folder = at
    const valueIn = known => name => name === 'PWD' ? folder ?? undefined : known.has(name) ? known.get(name) : envValue(env, name)
    const head = words.findIndex(word => !ASSIGNMENT.test(word) && !LEADS.includes(word))
    const persists = head === -1 || ASSIGNING.includes(programName(words[head]))
    for (const word of persists ? words.filter(each => ASSIGNMENT.test(each)) : []) {
      const [name, value] = [word.slice(0, word.indexOf('=')), word.slice(word.indexOf('=') + 1)]
      vars.set(name.replace(/\+$/, ''), name.endsWith('+') ? undefined : expand(value, valueIn(vars)))
    }
    if (words[0] === 'for' && words[1] !== undefined) vars.set(words[1], undefined)
    const assignments = new Map(vars)
    const lookup = valueIn(assignments)
    const isSet = name => name === 'PWD' || assignments.has(name) || envValue(env, name) !== undefined
    const argv = strip(words)
    const program = programName(argv[0] ?? '')
    const script = SHELLS.includes(program) ? shellScript(argv.slice(1)) : undefined
    if (script !== undefined) found.push(...simpleCommands(script, { start: folder, env, windows, path }))
    const to = cdTo(words, folder, lookup, path)
    found.push({ words, argv, program, redirects: redirectTargets(words), assignments, folder, to, lookup, isSet })
    if (to !== undefined) at = to
  }
  return found
}
