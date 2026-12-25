/**
 * Welche Programme ein Bash-Befehl wirklich aufruft. Ein Vergleich mit dem ganzen Text schlug auch an, wenn
 * ein Startbefehl nur in einer Commit-Nachricht, einem Suchmuster oder einer geschriebenen Datei vorkam.
 *
 * Kein vollständiger Shell-Parser: Im Zweifel bleibt etwas unerkannt, statt Harmloses zu sperren.
 */

/** Text zwischen `<<EOF` und `EOF` ist Eingabe, kein Befehl. */
function withoutHeredocs(command) {
  const out = []
  const open = []
  for (const line of command.split('\n')) {
    if (open.length) {
      if (line.replace(/^\t+/, '').trimEnd() === open[0]) open.shift()
      continue
    }
    out.push(line)
    for (const [, , word] of line.matchAll(/(?<!<)<<-?\s*(['"]?)([A-Za-z_][\w-]*)\1/g)) open.push(word)
  }
  return out.join('\n')
}

/** Zerlegt in einfache Befehle, jeder eine Liste von Wörtern. Was in Anführungszeichen steht, bleibt ein Wort. */
function split(text) {
  const commands = []
  const nested = []
  let words = []
  let word = null
  const endWord = () => {
    if (word !== null) words.push(word)
    word = null
  }
  const endCommand = () => {
    endWord()
    if (words.length) commands.push(words)
    words = []
  }
  /** Merkt sich den Inhalt von `$( … )` ab `start` und liefert die Position der schließenden Klammer. */
  const substitution = (start) => {
    let depth = 1
    let i = start
    for (; i < text.length; i++) {
      depth += text[i] === '(' ? 1 : text[i] === ')' ? -1 : 0
      if (!depth) break
    }
    nested.push(text.slice(start, i))
    return i
  }
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (c === '\\') {
      if (text[i + 1] !== '\n') word = (word ?? '') + (text[i + 1] ?? '')
      i++
    } else if (c === "'") {
      const end = text.indexOf("'", i + 1)
      word = (word ?? '') + text.slice(i + 1, end < 0 ? undefined : end)
      i = end < 0 ? text.length : end
    } else if (c === '"') {
      word ??= ''
      for (i++; i < text.length && text[i] !== '"'; i++) {
        if (text[i] === '\\') word += text[++i] ?? ''
        else if (text[i] === '$' && text[i + 1] === '(') i = substitution(i + 2)
        else word += text[i]
      }
    } else if (c === '$' && text[i + 1] === '(') {
      word ??= ''
      i = substitution(i + 2)
    } else if (c === '#' && word === null) {
      const end = text.indexOf('\n', i)
      i = end < 0 ? text.length : end - 1
    } else if (c === '&' && (text[i + 1] === '>' || text[i - 1] === '>')) {
      word = (word ?? '') + c // Umleitung wie `2>&1`, kein Trenner
    } else if ('{}'.includes(c) && word !== null) {
      word += c // `a{b,c}` und `${x}` gehören zum Wort
    } else if (';&|\n(){}`'.includes(c)) {
      endCommand()
    } else if (/\s/.test(c)) {
      endWord()
    } else {
      word = (word ?? '') + c
    }
  }
  endCommand()
  return [...commands, ...nested.flatMap(split)]
}

const PREFIXES = new Set([
  'do', 'then', 'else', 'elif', 'if', 'while', 'until', '!',
  'time', 'exec', 'command', 'nohup', 'env', 'sudo', 'caffeinate', 'nice', 'builtin'
])
const SHELLS = new Set(['sh', 'bash', 'zsh'])
export const nameOf = (word) => word.split('/').pop()

/** Streicht, was vor dem eigentlichen Programm steht: `FOO=1 nohup timeout 60 npm …` */
function bare(words) {
  let rest = words
  while (rest.length) {
    const [first] = rest
    if (/^\w+=/.test(first) || PREFIXES.has(first)) rest = rest.slice(1)
    else if (/^g?timeout$/.test(nameOf(first))) {
      const seconds = rest.findIndex((w, i) => i > 0 && /^\d/.test(w))
      rest = rest.slice(seconds > 0 ? seconds + 1 : 1)
    } else if (rest !== words && first.startsWith('-')) rest = rest.slice(1) // Schalter von env, nice, caffeinate
    else break
  }
  return rest
}

/** Alle Befehle als Wortlisten, auch die in `bash -c "…"`. */
export function commandsIn(command, depth = 0) {
  return split(withoutHeredocs(command)).flatMap((words) => {
    const own = bare(words)
    if (!own.length) return []
    const script = SHELLS.has(nameOf(own[0])) ? own.findIndex((w) => /^-\w*c$/.test(w)) : -1
    return script > 0 && own[script + 1] && depth < 3 ? commandsIn(own[script + 1], depth + 1) : [own]
  })
}
