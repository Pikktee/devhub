import { closeSync, existsSync, openSync, readdirSync, readSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'
import { worktreeInfo } from './git.js'
import { claudeHome } from './paths.js'
import { displayNameOf, load as loadRegistry } from './registry.js'

/**
 * Worktrees heißen oft wie gewürfelt. Lesbar ist der Name der Claude-Sitzung, die darin arbeitet.
 * Er steht in deren Verlauf unter `~/.claude/projects`, immer wieder neu, deshalb genügt das Ende der Datei.
 */
const projectsDir = join(process.env.CLAUDE_CONFIG_DIR || claudeHome, 'projects')
const TAIL_BYTES = 256 * 1024
const KEEP_MS = 30_000

const remembered = new Map()
/** Die Übersicht fragt alle paar Sekunden, ein Name ändert sich selten. Auch „keiner" wird gemerkt. */
function remember(key, find) {
  const hit = remembered.get(key)
  if (hit && Date.now() < hit.until) return hit.value
  const value = find()
  remembered.set(key, { value, until: Date.now() + KEEP_MS })
  return value
}

function tailOf(file) {
  const { size } = statSync(file)
  const start = Math.max(0, size - TAIL_BYTES)
  const buffer = Buffer.alloc(size - start)
  const fd = openSync(file, 'r')
  try {
    readSync(fd, buffer, 0, buffer.length, start)
  } finally {
    closeSync(fd)
  }
  return buffer.toString('utf8')
}

/** Der selbst vergebene Name gewinnt gegen den, den Claude sich ausdenkt. */
export function titleIn(transcript) {
  const found = {}
  for (const line of transcript.split('\n')) {
    if (!/^\{"type":"(custom|ai)-title"/.test(line)) continue
    try {
      const entry = JSON.parse(line)
      found[entry.type] = entry.customTitle ?? entry.aiTitle
    } catch {
      /* wird gerade geschrieben */
    }
  }
  const title = found['custom-title'] || found['ai-title']
  return typeof title === 'string' ? title.replace(/\s+/g, ' ').trim().slice(0, 100) || null : null
}

function titleOfFile(file) {
  try {
    return titleIn(tailOf(file))
  } catch {
    return null
  }
}

const list = (dir) => {
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}

/** Eindeutig, wenn ein Lauf oder eine Belegung die Kennung ihrer Sitzung mitbringt. */
export function titleOfSession(id) {
  if (!/^[\w-]{8,64}$/.test(id ?? '')) return null
  return remember(`id:${id}`, () => {
    const file = list(projectsDir).map((dir) => join(projectsDir, dir, `${id}.jsonl`)).find((path) => existsSync(path))
    return file ? titleOfFile(file) : null
  })
}

/** Sonst die jüngste Sitzung des Ordners. Claude ersetzt im Ordnernamen alles außer Buchstaben und Ziffern. */
export function titleOfFolder(path) {
  return remember(`dir:${path}`, () => {
    const dir = join(projectsDir, path.replace(/[^A-Za-z0-9]/g, '-'))
    const files = list(dir)
      .filter((name) => name.endsWith('.jsonl'))
      .map((name) => join(dir, name))
      .map((file) => ({ file, at: statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0 }))
      .sort((a, b) => b.at - a.at)
    for (const { file } of files.slice(0, 3)) {
      const title = titleOfFile(file)
      if (title) return title
    }
    return null
  })
}

/** Projekt, Worktree und Sitzung zu einem Ordner. Im Hauptordner arbeiten viele Sitzungen, geraten wird dort nicht. */
export function placeOf({ cwd, session }) {
  const info = worktreeInfo(cwd)
  const registry = loadRegistry()
  const known = Object.entries(registry.projects ?? {}).find(([, entry]) => entry.path === info?.mainPath)?.[0]
  return {
    project: known ? displayNameOf(registry, known) : basename(info?.mainPath ?? cwd),
    worktree: info?.isWorktree ? info.folder : null,
    sessionTitle: titleOfSession(session) ?? (info?.isWorktree ? titleOfFolder(info.root) : null)
  }
}
