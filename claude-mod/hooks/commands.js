import { commandsIn, nameOf } from './shell.js'

/**
 * Befehle, die einen Dev-Server starten oder den Rechner lange auslasten. Reines ESM ohne Abhängigkeiten,
 * damit Node (Tests) und die Mod-Umgebung es beide lesen.
 */
const MANAGERS = new Set(['npm', 'pnpm', 'yarn', 'bun'])
const RUNNERS = new Set(['npx', 'bunx', 'uvx', 'pnpx'])
const VALUE_FLAGS = new Set(['--prefix', '-C', '--dir', '--cwd', '--filter', '-F', '-w', '--workspace', '-p', '--package', '--with', '--project', '-f'])

const isRedirect = (word) => /^\d*&?[<>]/.test(word)

/** Wörter ohne Schalter, deren Werte und Umleitungen, bis `--`. */
function operands(words) {
  const out = []
  for (let i = 0; i < words.length && words[i] !== '--'; i++) {
    if (VALUE_FLAGS.has(words[i]) || /^\d*&?[<>]+$/.test(words[i])) i++
    else if (!words[i].startsWith('-') && !isRedirect(words[i])) out.push(words[i])
  }
  return out
}

/** `npx vitest run` → `vitest run`: Es zählt, was am Ende läuft. */
function unwrapped(words) {
  const [first, ...rest] = words
  const name = nameOf(first)
  const [verb] = operands(rest)
  const viaManager = (MANAGERS.has(name) && ['exec', 'dlx', 'x'].includes(verb)) || (name === 'uv' && verb === 'run')
  if (!RUNNERS.has(name) && !viaManager) return [name, ...rest]
  let at = viaManager ? rest.indexOf(verb) + 1 : 0
  while (at < rest.length && rest[at].startsWith('-')) at += VALUE_FLAGS.has(rest[at]) ? 2 : 1
  return at < rest.length ? unwrapped(rest.slice(at)) : [name, ...rest]
}

/** Das Skript hinter `npm run x`, `npm test`, `pnpm x`. */
function scriptOf(name, args) {
  if (!MANAGERS.has(name)) return null
  const [first, second] = operands(args)
  if (first === 'run' || first === 'run-script') return second ?? null
  return first === 't' ? 'test' : (first ?? null)
}

const isHelp = (args) => args.some((a) => ['--help', '-h', '--version', '-v'].includes(a))

function startsServer([name, ...args]) {
  if (isHelp(args)) return false
  const script = scriptOf(name, args)
  if (script) return /^dev($|:)/.test(script)
  const [verb, second] = operands(args)
  if (name === 'vite') return !['build', 'optimize', 'preview'].includes(verb)
  if (name === 'next' || name === 'astro') return verb === 'dev' && !['stop', 'logs', 'status'].includes(second)
  if (name === 'uvicorn' || name === 'serve') return true
  if (/^python[\d.]*$/.test(name)) return args[0] === '-m' && ['http.server', 'uvicorn'].includes(args[1])
  if (name === 'docker') return verb === 'compose' && args.includes('up')
  return name === 'docker-compose' && args.includes('up')
}

/** Der Befehl, der einen Dev-Server starten würde, sonst undefined. */
export function matchDevServerStart(command) {
  return commandsIn(command).map(unwrapped).find(startsServer)?.slice(0, 4).join(' ')
}

/** Nennt der Aufruf einzelne Dateien? Dann ist es eine Auswahl und schnell vorbei. */
const picksFiles = (args) =>
  args.some((a, i) => {
    const before = args[i - 1] ?? ''
    return !a.startsWith('-') && !isRedirect(a) && !VALUE_FLAGS.has(before) && !/^\d*&?[<>]+$/.test(before) && /\/|\.\w+$/.test(a)
  })

function heavyName([name, ...args]) {
  if (isHelp(args)) return undefined
  if (name === 'xcodebuild') {
    if (args.some((a) => /^-(list|show|export|resolve|import|download|runFirstLaunch)/.test(a))) return undefined
    return args.some((a) => a.startsWith('test')) ? 'Xcode-Tests' : 'Xcode-Bau'
  }
  if (name === 'gradlew' || name === 'gradle') {
    const task = args.map((a) => a.split(':').pop()).find((a) => /^(assemble|bundle|build|test|check|connected|install|lint)/.test(a))
    return task && !args.includes('--tests') ? `Android: ${task}` : undefined
  }
  if (name === 'remotion') return operands(args)[0] === 'render' ? 'Video rendern' : undefined
  const script = scriptOf(name, args)
  if (script === 'test') return picksFiles(args) ? undefined : 'Volle Tests'
  if (script) return /^e2e($|:)/.test(script) ? 'Browser-Tests' : /^build($|:)/.test(script) ? 'Bau' : undefined
  if (name === 'vitest') return args.includes('run') && !picksFiles(args) ? 'Volle Tests' : undefined
  if (name === 'playwright') return operands(args)[0] === 'test' && !picksFiles(args) ? 'Browser-Tests' : undefined
  return undefined
}

/** Wie der schwere Lauf in der Warteschlange heißen soll, sonst undefined. Wer sich selbst anmeldet, zählt nicht. */
export function heavyRunIn(command) {
  if (/\bqueue (enter|hold)\b|HEAVY_SLOT_HELD=1|heavy-slot/.test(command)) return undefined
  const commands = commandsIn(command)
  if (commands.some(([first, second]) => /^(devhub|dev)$/.test(nameOf(first)) && second === 'run')) return undefined
  return commands.map(unwrapped).map(heavyName).find(Boolean)
}
