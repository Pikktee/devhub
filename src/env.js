import { existsSync, realpathSync } from 'node:fs'
import { delimiter, dirname, join } from 'node:path'
import { home } from './paths.js'

/**
 * Unter launchd erbt ein Job ein minimales PATH ohne Homebrew und ohne den
 * Node, mit dem der Hub selbst läuft. Ein `npm run dev` scheitert dann mit
 * "command not found" - und zwar erst im Log, wo es niemand sieht.
 */
/**
 * Homebrew löscht beim Aktualisieren den Ordner mit der Versionsnummer, auf den `process.execPath` zeigt.
 * Der Verweis in `bin` bleibt.
 */
export function stableNode() {
  const same = (path) => {
    try {
      return realpathSync(path) === realpathSync(process.execPath)
    } catch {
      return false
    }
  }
  return ['/opt/homebrew/bin/node', '/usr/local/bin/node'].find(same) ?? process.execPath
}

export function childPath(basePath = process.env.PATH ?? '') {
  const candidates = [
    dirname(process.execPath),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    join(home, '.volta', 'bin'),
    join(home, '.bun', 'bin'),
    join(home, '.local', 'bin'),
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin'
  ]
  const seen = new Set()
  const parts = []
  for (const part of [...basePath.split(delimiter), ...candidates]) {
    if (!part || seen.has(part)) continue
    if (!existsSync(part)) continue
    seen.add(part)
    parts.push(part)
  }
  return parts.join(delimiter)
}

export function substitute(value, vars) {
  return String(value).replace(/\{(\w+)\}/g, (match, key) => (key in vars ? String(vars[key]) : match))
}

export function substituteAll(input, vars) {
  if (Array.isArray(input)) return input.map((item) => substitute(item, vars))
  const out = {}
  for (const [key, value] of Object.entries(input ?? {})) out[key] = substitute(value, vars)
  return out
}

/** Daran erkennen Werkzeuge, dass ein Coding-Agent sie startet. Astro löst sich dann selbst ab und entkommt der Prozessgruppe. */
const AGENT_MARKS = new Set([
  'CLAUDECODE', 'AI_AGENT', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_CODE_MESSAGING_SOCKET', 'CLAUDE_CODE_MESSAGING_TOKEN',
  'CODEX_THREAD_ID', 'GEMINI_CLI', 'CURSOR_AGENT', 'CURSOR_TRACE_ID', 'ANTIGRAVITY_AGENT', 'ANTIGRAVITY_PROJECT_ID', 'OPENCODE'
])

export function childEnv(extra = {}) {
  // Der Platz gehört dem schweren Lauf, nicht dem Server, den er nebenbei startet.
  const { HEAVY_SLOT_HELD: _held, ...inherited } = process.env
  const env = Object.fromEntries(Object.entries(inherited).filter(([key]) => !AGENT_MARKS.has(key)))
  return {
    ...env,
    PATH: childPath(),
    FORCE_COLOR: '0',
    BROWSER: 'none',
    ...extra
  }
}
