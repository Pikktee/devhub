import { spawn } from 'node:child_process'
import { accessSync, constants as access, existsSync } from 'node:fs'
import { constants } from 'node:os'
import { basename, dirname, resolve } from 'node:path'
import * as registryStore from './registry.js'
import { expandPath } from './registry.js'
import * as stateStore from './state.js'
import { describeProject, listProjects, projectIndex, projectNameForPath, scanRoots } from './discovery.js'
import {
  down,
  downAll,
  logFileFor,
  pruneWorktrees,
  registerWorktree,
  restart,
  statusOf,
  up
} from './supervisor.js'
import { worktreeInfo } from './git.js'
import { isAlive, listenerOn, probePort } from './probe.js'
import { agentContext, readAgentFile } from './agents.js'
import { inspectLink, linkRuleFiles } from './adapters/link.js'
import { syncAll, syncGlobal, unsyncProject } from './sync.js'
import { cleanProjectArtifacts } from './clean.js'
import { installService, serviceStatus, uninstallService } from './service.js'
import { startHub } from './server/index.js'
import { runSetup } from './setup.js'
import { bytes, color, dateTime, duration, table } from './util/fmt.js'
import { portFor, worktreePortFor } from './ports.js'
import { networkHostFor } from './net.js'
import { listDevices, markAsTest, setDisplay } from './devices/index.js'
import { assertFree, claim, ownerOf, release } from './devices/claims.js'
import { selectDevice } from './devices/parse.js'
import { createCode, loadRemote, setRemote, tailnetAddress, unpair } from './remote.js'
import { savedLastUse } from './activity.js'
import { signal as sendTo, stillThere, treeOf } from './freeze.js'
import { guard } from './queue-guard.js'
import { acquire, freeSlot, moveToFront, snapshot } from './queue.js'
import { deliver } from './alerts.js'
import { tailLog } from './logs.js'
import { createMonitor, gigabytes } from './system.js'

const ALIASES = {
  profil: 'profile',
  alle: 'all',
  projekt: 'project',
  prozess: 'process',
  slot: 'slot',
  'profil-slot': 'profileSlot',
  folgen: 'follow',
  zeilen: 'lines',
  probelauf: 'dryRun',
  'trocken': 'dryRun',
  'dry-run': 'dryRun',
  global: 'global',
  'ohne-global': 'noGlobal',
  hook: 'hook',
  'ohne-mod': 'noMod',
  'no-mod': 'noMod',
  port: 'port',
  datei: 'file',
  richtung: 'direction',
  finder: 'finder',
  ordner: 'finder',
  'dateien-behalten': 'keepFiles',
  'keep-files': 'keepFiles',
  'deps-loeschen': 'cleanDeps',
  'clean-deps': 'cleanDeps',
  titel: 'displayName',
  title: 'displayName',
  anzeigename: 'displayName',
  aus: 'off',
  f: 'follow',
  n: 'lines',
  p: 'profile',
  wurzel: 'wurzel',
  root: 'wurzel',
  w: 'wurzel',
  daten: 'data',
  notiz: 'note',
  stunden: 'hours',
  erzwingen: 'force',
  allein: 'alone'
}

const BOOLEAN_FLAGS = new Set(['all', 'follow', 'dryRun', 'global', 'noGlobal', 'hook', 'noMod', 'json', 'help', 'finder', 'on', 'off', 'keepFiles', 'cleanDeps', 'data', 'force', 'alone'])

export function parseArgs(argv) {
  const positionals = []
  const flags = {}
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]
    if (!token.startsWith('-')) {
      positionals.push(token)
      continue
    }
    const raw = token.replace(/^--?/, '')
    const [key, inlineValue] = raw.split('=')
    const name = ALIASES[key] ?? key
    if (inlineValue !== undefined) {
      flags[name] = inlineValue
      continue
    }
    if (BOOLEAN_FLAGS.has(name)) {
      flags[name] = true
      continue
    }
    const next = argv[i + 1]
    if (next === undefined || next.startsWith('-')) {
      flags[name] = true
      continue
    }
    flags[name] = next
    i++
  }
  return { positionals, flags }
}

const dot = (state) =>
  state === 'läuft' ? color.green('●') : state === 'teilweise' ? color.yellow('●') : color.dim('○')

function fail(message) {
  console.error(color.red('Fehler: ') + message)
  process.exitCode = 1
}

const looksLikePath = (given) => given === '.' || given === '..' || given.includes('/') || given.startsWith('~')

function projectAbove(registry, dir) {
  const index = projectIndex(registry)
  for (let cur = dir; ; cur = dirname(cur)) {
    const name = projectNameForPath(registry, cur, index)
    if (name) return name
    if (dirname(cur) === cur) return null
  }
}

/**
 * Projekt oder Worktree-Instanz zu einem Argument. Ohne Argument oder mit Pfad
 * (auch `.`) entscheidet Git: in einem Worktree ist der Ordnername nicht der
 * Projektname - hieße er zufällig wie ein Projekt, träfe man das Hauptprojekt.
 * `register` nimmt einen unbekannten Worktree auf (nur bei up); `worktrees:
 * false` für Befehle, die nur Projekte kennen.
 */
async function resolveName(registry, given, { register = false, worktrees = true, command = 'status' } = {}) {
  if (given && !looksLikePath(given)) {
    // Ein Agent im Worktree, der der allgemeinen Regel folgt, träfe sonst still das Hauptprojekt.
    const here = worktreeInfo(process.cwd())
    if (here?.isWorktree && projectNameForPath(registry, here.mainPath) === given) {
      console.warn(
        color.yellow('! ') +
          `Du stehst in einem Worktree von ${given}. "devhub ${command} ${given}" meint das Hauptprojekt mit dessen Code - für den Worktree: "devhub ${command} ."`
      )
    }
    return given
  }
  const dir = given ? resolve(expandPath(given)) : process.cwd()
  const info = worktreeInfo(dir)
  if (info?.isWorktree) {
    if (!worktrees) {
      const main = projectNameForPath(registry, info.mainPath)
      throw new Error(`Im Worktree gilt das Hauptprojekt - "devhub ${command} ${main ?? '<projekt>'}"`)
    }
    const known = registryStore.worktreeByPath(registry, info.root)
    if (known) return known
    if (!register) {
      throw new Error(
        command === 'forget'
          ? `Der Worktree ${info.root} ist nicht aufgenommen - nichts freizugeben`
          : `Der Worktree ${info.root} läuft noch nicht unter devhub - "devhub up ${given ?? '.'}" startet ihn`
      )
    }
    return registerWorktree(info)
  }
  const byPath = projectAbove(registry, dir)
  if (byPath || given) {
    if (!byPath) throw new Error(`${dir} gehört zu keinem Projekt von devhub`)
    return byPath
  }
  const here = basename(process.cwd())
  if (registry.projects[here] || scanRoots(registry.settings.roots).some((p) => p.name === here)) return here
  return null
}

// ---------------------------------------------------------------- status

/** „≥": Weiter zurück reicht die Beobachtung nicht. */
function usedText(use) {
  if (!use) return color.dim('-')
  const ago = Date.now() - Date.parse(use.at)
  return use.exact ? (ago < 120_000 ? 'gerade' : `vor ${duration(ago)}`) : `vor ≥ ${duration(ago)}`
}

async function cmdStatus(positionals, flags) {
  const removed = await pruneWorktrees()
  for (const name of removed) console.log(color.dim(`○ ${name} abgeräumt - der Worktree existiert nicht mehr`))
  const registry = registryStore.load()
  const only = positionals[0] ? await resolveName(registry, positionals[0], { command: 'status' }) : null
  // Worktrees direkt unter ihr Projekt, nicht alphabetisch dazwischen (journey-x vor journey@…).
  const byProject = (a, b) => a.localeCompare(b, 'de')
  const worktreesOf = (project) => Object.keys(registry.worktrees).filter((w) => registry.worktrees[w].project === project).sort(byProject)
  const placed = Object.keys(registry.projects).sort(byProject).flatMap((p) => [p, ...worktreesOf(p)])
  const orphans = Object.keys(registry.worktrees).filter((w) => !placed.includes(w))
  const names = only ? [only] : [...placed, ...orphans]

  if (!names.length) {
    console.log('Noch kein Projekt aufgenommen. "devhub list" zeigt die Kandidaten, "devhub adopt <projekt>" vergibt einen Slot.')
    return
  }

  const rows = []
  const details = []
  let running = 0
  const lastUse = savedLastUse()
  for (const name of names) {
    const status = await statusOf(registry, name)
    if (!status) {
      rows.push([color.dim('○'), name, color.dim('-'), color.red('nicht gefunden'), '', ''])
      continue
    }
    const wt = status.project.worktree
    const label = wt && !only ? `  ↳ @${wt.label}${wt.branch && wt.branch.split('/').pop() !== wt.label ? color.dim(` (${wt.branch})`) : ''}` : name
    if (!status.profiles.length) {
      rows.push([color.dim('○'), label, color.dim('-'), color.yellow('kein Startkommando'), color.dim(status.project.problems[0] ?? '-'), '', ''])
      continue
    }
    for (const profile of status.profiles) {
      if (profile.state === 'läuft') running++
      const ports = profile.processes.map((p) => p.port ?? '-').join(' · ')
      const address =
        profile.processes.find((p) => p.role === 'frontend')?.url ?? profile.processes[0]?.url ?? '-'
      const since = profile.startedAt ? duration(Date.now() - new Date(profile.startedAt)) : '-'
      rows.push([
        dot(profile.state),
        label,
        profile.profile === 'default' ? color.dim('default') : profile.profile,
        profile.state,
        profile.state === 'gestoppt' ? color.dim(address) : color.blue(address),
        ports,
        profile.state === 'gestoppt' ? color.dim('-') : since,
        profile.state === 'gestoppt' ? color.dim('-') : usedText(lastUse(name, profile.profile, profile.startedAt))
      ])
      if (only) {
        if (wt) details.push(color.dim(`  Worktree von ${wt.of} · Branch ${wt.branch ?? '(detached)'} · ${status.project.path}`))
        for (const proc of profile.processes) {
          details.push(
            `  ${proc.name.padEnd(8)} ${String(proc.role).padEnd(9)} ${proc.url ?? '-'}` +
              (proc.listening === false && profile.state !== 'gestoppt' ? color.dim(' (nicht erreichbar)') : '')
          )
          if (proc.phoneUrl) details.push(color.dim(`  ${''.padEnd(8)} ${'am Handy'.padEnd(9)} ${proc.phoneUrl}`))
          if (proc.networkUrl) {
            details.push(
              color.dim(
                `  ${''.padEnd(8)} ${'im Netz'.padEnd(9)} ${proc.networkUrl}` +
                  (proc.listening && !proc.networkListening ? ' (lauscht nur lokal)' : '')
              )
            )
          }
        }
      }
    }
  }

  console.log(table(rows, { head: ['', 'PROJEKT', 'PROFIL', 'ZUSTAND', 'ADRESSE', 'PORTS', 'SEIT', 'BENUTZT'] }))
  if (details.length) {
    console.log(color.dim('\nProzesse'))
    for (const line of details) console.log(line)
  }
  const worktreeCount = Object.keys(registry.worktrees).length
  if (!only) {
    console.log(
      color.dim(
        `\n${names.length - worktreeCount} aufgenommen${worktreeCount ? ` · ${worktreeCount} Worktree${worktreeCount === 1 ? '' : 's'}` : ''} · ${running} laufen`
      )
    )
  }
}

// ---------------------------------------------------------------- up/down

/** Zweite Adresse nur, wenn die Freigabe an ist - und ehrlich, wenn sie nicht greift. */
function netzZeilen(proc) {
  if (!proc.networkUrl) return []
  return [
    proc.networkListening
      ? `  ${color.dim('im Netz')} ${color.blue(proc.networkUrl)}`
      : color.dim(`  im Netz nicht erreichbar - ${proc.networkUrl} antwortet nicht`)
  ]
}

async function cmdUp(positionals, flags) {
  await pruneWorktrees()
  const before = registryStore.load()
  const name = await resolveName(before, positionals[0], { register: true, command: 'up' })
  if (!name) return fail('Kein Projekt angegeben und das aktuelle Verzeichnis ist keins.')
  const profile = flags.profile ?? 'default'
  const registry = registryStore.load()
  const fresh = registry.worktrees[name]
  if (fresh && !before.worktrees[name]) {
    console.log(
      `${color.green('+')} ${name} aufgenommen · Platz ${fresh.slot} · Ports ${worktreePortFor(fresh.slot, 'frontend')} / ${worktreePortFor(fresh.slot, 'backend')}`
    )
    for (const gone of Object.keys(before.worktrees).filter((w) => !registry.worktrees[w])) {
      console.log(color.dim(`↳ Platz von ${gone} übernommen - lief nicht; sein nächstes "devhub up" vergibt ihm einen neuen`))
    }
  }
  const sep = fresh ? ' · ' : '/'

  const result = await up(name, { profile, registry, data: Boolean(flags.data) })
  for (const item of result.data?.copied ?? []) console.log(`${color.dim('↳')} kopiert: ${item}`)
  for (const item of result.data?.skipped ?? []) console.warn(color.yellow('! ') + `übersprungen: ${item}`)
  if (!result.changed && result.processes.length) {
    console.log(`${color.dim('○')} ${name}${sep}${profile} läuft bereits - nichts zu tun`)
  }
  for (const proc of result.processes) {
    if (proc.ready === false) continue
    console.log(`${color.green('●')} ${name}${sep}${proc.name} → ${color.blue(proc.url)}`)
    for (const zeile of netzZeilen(proc)) console.log(zeile)
  }
  for (const warning of result.warnings) console.warn(color.yellow('! ') + warning)
  if (result.warnings.length) process.exitCode = 1
}

async function cmdDown(positionals, flags) {
  const registry = registryStore.load()
  if (flags.all) {
    const results = await downAll({ registry })
    if (!results.length) return console.log('Es läuft nichts.')
    for (const result of results) console.log(`${color.dim('○')} ${result.project}/${result.profile} gestoppt`)
    return
  }
  const name = await resolveName(registry, positionals[0], { command: 'down' })
  if (!name) return fail('Kein Projekt angegeben. "devhub down --alle" stoppt alles.')
  const result = await down(name, { profile: flags.profile ?? 'default', registry })
  if (!result.known) return console.log(`${name}/${flags.profile ?? 'default'} war nicht als laufend vermerkt.`)
  console.log(`${color.dim('○')} ${name}/${result.profile} gestoppt (${result.stopped.join(', ') || 'nichts'})`)
  for (const warning of result.warnings) console.warn(color.yellow('! ') + warning)
}

async function cmdRestart(positionals, flags) {
  const registry = registryStore.load()
  const name = await resolveName(registry, positionals[0], { command: 'restart' })
  if (!name) return fail('Kein Projekt angegeben.')
  const result = await restart(name, { profile: flags.profile ?? 'default', registry, data: Boolean(flags.data) })
  for (const proc of result.processes) {
    console.log(`${color.green('●')} ${name}/${proc.name} → ${color.blue(proc.url)}`)
    for (const zeile of netzZeilen(proc)) console.log(zeile)
  }
  for (const warning of result.warnings) console.warn(color.yellow('! ') + warning)
}

// ---------------------------------------------------------------- logs

async function cmdLogs(positionals, flags) {
  const registry = registryStore.load()
  const name = await resolveName(registry, positionals[0], { command: 'logs' })
  if (!name) return fail('Kein Projekt angegeben.')
  const profile = flags.profile ?? 'default'
  const project = describeProject(registry, name)
  const specs = project?.profiles[profile] ?? []
  const procName = flags.process ?? specs[0]?.name
  if (!procName) return fail(`Kein Prozess in ${name}/${profile} bekannt.`)

  const file = logFileFor(name, profile, procName)
  if (!existsSync(file)) return fail(`Kein Log unter ${file}`)

  if (flags.follow) {
    const tail = spawn('tail', ['-n', String(flags.lines ?? 40), '-f', file], { stdio: 'inherit' })
    await new Promise((r) => tail.on('exit', r))
    return
  }
  console.log(tailLog(file, Number(flags.lines ?? 40)).join('\n'))
}

// ---------------------------------------------------------------- ports/list

async function cmdPorts() {
  const registry = registryStore.load()
  const rows = []
  for (const [name, entry] of Object.entries(registry.projects).sort((a, b) => a[0].localeCompare(b[0], 'de'))) {
    const slots = [['default', entry.slot], ...Object.entries(entry.profileSlots ?? {})]
    for (const [profile, slot] of slots) {
      const frontend = portFor(slot, 'frontend')
      const backend = portFor(slot, 'backend')
      const busyFront = await probePort(frontend)
      const busyBack = await probePort(backend)
      rows.push([
        name,
        profile === 'default' ? color.dim('default') : profile,
        String(slot),
        busyFront ? color.green(String(frontend)) : String(frontend),
        busyBack ? color.green(String(backend)) : color.dim(String(backend))
      ])
    }
  }
  for (const [name, entry] of Object.entries(registry.worktrees).sort((a, b) => a[0].localeCompare(b[0], 'de'))) {
    const frontend = worktreePortFor(entry.slot, 'frontend')
    const backend = worktreePortFor(entry.slot, 'backend')
    rows.push([
      name,
      color.dim('worktree'),
      String(entry.slot),
      (await probePort(frontend)) ? color.green(String(frontend)) : String(frontend),
      (await probePort(backend)) ? color.green(String(backend)) : color.dim(String(backend))
    ])
  }
  console.log(table(rows, { head: ['PROJEKT', 'PROFIL', 'SLOT', 'FRONTEND', 'BACKEND'] }))
  console.log(color.dim('\nGrün = belegt. Frontend 51NN, Backend 87NN - die Nummer verrät den Slot. Worktrees: 52NN / 88NN.'))
}

async function cmdList() {
  const registry = registryStore.load()
  const projects = listProjects(registry)
  const rows = projects.map((project) => [
    project.adopted ? color.green('✓') : color.dim('·'),
    project.displayName === project.name ? project.name : `${project.displayName} ${color.dim(`(${project.name})`)}`,
    project.stack?.framework ?? project.stack?.kind ?? '-',
    project.adopted ? String(project.slot) : color.dim('-'),
    project.source,
    project.problems.length ? color.yellow(project.problems[0]) : ''
  ])
  console.log(table(rows, { head: ['', 'PROJEKT', 'ART', 'SLOT', 'QUELLE', 'HINWEIS'] }))
  const open = projects.filter((p) => !p.adopted).length
  console.log(
    color.dim(`\n${projects.length - open} aufgenommen · ${open} ohne Slot ("devhub adopt <projekt>")`)
  )
}

// ---------------------------------------------------------------- adopt

async function cmdAdopt(positionals, flags) {
  const registry = registryStore.load()
  const given = positionals[0]
  if (!given) return fail('Aufruf: dev adopt <projekt> [--slot N] [--profil smoke]')

  const asPath = resolve(given)
  const name = existsSync(asPath) && given.includes('/') ? basename(asPath) : given
  const path = existsSync(asPath) && given.includes('/') ? asPath : scanRoots(registry.settings.roots).find((p) => p.name === name)?.path

  if (!path) return fail(`${name} liegt in keinem bekannten Wurzelverzeichnis (${registry.settings.roots.join(', ')})`)

  if (flags.profile && registry.projects[name]) {
    const slot = registryStore.setProfileSlot(registry, name, flags.profile, flags.slot ? Number(flags.slot) : undefined)
    registryStore.save(registry)
    console.log(`${color.green('✓')} ${name}/${flags.profile} bekommt Slot ${slot} → ${portFor(slot, 'frontend')} / ${portFor(slot, 'backend')}`)
    return
  }

  const entry = registryStore.addProject(registry, {
    name,
    path,
    slot: flags.slot ? Number(flags.slot) : undefined,
    displayName: flags.displayName
  })
  if (flags.profile) registryStore.setProfileSlot(registry, name, flags.profile)
  if (!entry.displayName) {
    const suggested = describeProject(registry, name)?.suggestedDisplayName
    if (suggested && suggested !== name) registryStore.setDisplayName(registry, name, suggested)
  }
  registryStore.save(registry)

  const project = describeProject(registry, name)
  const label = project.displayName === name ? name : `${project.displayName} (${name})`
  console.log(`${color.green('✓')} ${label} aufgenommen · Slot ${entry.slot} · ${path}`)
  for (const [profile, specs] of Object.entries(project.profiles)) {
    for (const spec of specs) {
      if (spec.url) console.log(`  ${profile}/${spec.name} → ${color.blue(spec.url)}`)
    }
  }
  console.log(color.dim(`  Quelle: ${project.source}`))
  for (const problem of project.problems) console.warn(color.yellow('  ! ') + problem)
  console.log(color.dim(`\n"devhub sync --projekt ${name}" schreibt lokale Agent-Dateien (Cursor-Regel, launch.json).`))
}

async function cmdForget(positionals, flags) {
  const given = positionals[0]
  if (!given) return fail('Aufruf: devhub forget <projekt> | <projekt@worktree> | .')
  const name = await resolveName(registryStore.load(), given, { command: 'forget' })
  if (registryStore.load().worktrees[name]) {
    await down(name)
    await registryStore.withLock(async () => {
      const fresh = registryStore.load()
      registryStore.removeWorktree(fresh, name)
      registryStore.save(fresh, { worktrees: true })
    })
    console.log(`${color.dim('○')} ${name} entfernt - der Platz ist wieder frei, der Worktree selbst bleibt unberührt.`)
    return
  }
  const registry = registryStore.load()
  if (!registry.projects[name]) return fail(`${name} war nicht aufgenommen`)
  const slot = registry.projects[name].slot
  const projectPath = registry.projects[name].path
  if (!flags.keepFiles) {
    const files = unsyncProject(registry, name)
    for (const change of files.changes.filter((c) => c.changed)) {
      console.log(`  ${color.dim('−')} ${change.file.replace(files.path, '.')}${change.action ? color.dim(` · ${change.action}`) : ''}`)
    }
  }
  if (flags.cleanDeps) {
    const clean = cleanProjectArtifacts(projectPath)
    for (const item of clean.removed) {
      console.log(`  ${color.dim('−')} ${item.path.replace(projectPath, '.')}`)
    }
    if (!clean.removed.length) console.log(`  ${color.dim('·')} keine node_modules/.next o. Ä. gefunden`)
  }
  registryStore.removeProject(registry, name)
  registryStore.save(registry)
  console.log(`${color.dim('○')} ${name} entfernt - Slot ${slot} bleibt gesperrt, damit alte Adressen nichts Fremdes öffnen.`)
}

// ---------------------------------------------------------------- sync

async function cmdSync(positionals, flags) {
  const registry = registryStore.load()
  const dryRun = Boolean(flags.dryRun)
  const only = flags.project ?? positionals[0]
  // `--global` allein meint nur die Regeln für alle Projekte. Die Projekte selbst bekämen sonst ungefragt Dateien.
  const results = flags.global && !only ? [] : syncAll(registry, { dryRun, only })

  for (const result of results) {
    const changed = result.changes.filter((c) => c.changed)
    if (!changed.length) {
      console.log(`${color.dim('○')} ${result.project} - nichts zu ändern`)
      continue
    }
    console.log(`${color.green('✓')} ${result.project}`)
    for (const change of changed) {
      const rel = change.file.replace(result.path, '.')
      console.log(`  ${change.adapter.padEnd(8)} ${rel}${change.backup ? color.dim(' (Sicherung angelegt)') : ''}`)
      if (change.action) console.log(color.dim(`           ${change.action}${change.detail ? ` - ${change.detail}` : ''}`))
    }
  }

  if (flags.global) {
    const changes = syncGlobal({ dryRun, withHook: Boolean(flags.hook), withMod: !flags.noMod })
    console.log(`\n${color.green('✓')} global`)
    for (const change of changes.filter((c) => c.changed)) {
      console.log(`  ${change.adapter.padEnd(8)} ${change.file}`)
      if (change.action) console.log(color.dim(`           ${change.action}${change.detail ? ` - ${change.detail}` : ''}`))
    }
    for (const change of changes.filter((c) => !c.changed && c.action === 'Hook übersprungen')) {
      console.log(color.dim(`  ${change.action}: ${change.detail}`))
    }
  }

  if (dryRun) console.log(color.dim('\nProbelauf - es wurde nichts geschrieben.'))
}

// ---------------------------------------------------------------- agents

async function cmdAgents(positionals, flags) {
  const registry = registryStore.load()
  const name = await resolveName(registry, positionals[0], { worktrees: false, command: 'agents' })
  if (!name) return fail('Kein Projekt angegeben.')
  const project = describeProject(registry, name)
  if (!project) return fail(`${name} ist unbekannt`)

  const includeGlobal = !flags.noGlobal && registry.settings.showGlobalAgentContext

  if (flags.file) {
    const result = readAgentFile(project.path, resolve(flags.file), { includeGlobal })
    if (result.directory) {
      console.log(result.children.map((c) => (c.directory ? `${c.name}/` : c.name)).join('\n'))
      return
    }
    console.log(result.content)
    if (result.truncated) console.log(color.dim('\n… gekürzt'))
    return
  }

  const context = agentContext(project.path, { includeGlobal })
  const render = (title, entries) => {
    if (!entries.length) return
    console.log(`\n${color.bold(title)}`)
    console.log(
      table(
        entries.map((entry) => [
          entry.agent,
          entry.label + (entry.directory ? '/' : ''),
          entry.directory ? `${entry.entries} Einträge` : `${Math.max(1, Math.round(entry.size / 1024))} kB`,
          entry.kind,
          color.dim(dateTime(entry.modified))
        ])
      )
    )
  }

  console.log(`${color.bold(name)} ${color.dim(project.path)}`)
  render('Im Projekt', context.repo)
  render('Global', context.global)

  console.log(`\n${color.bold('AGENTS.md / CLAUDE.md')}`)
  console.log(`  ${LINK_MARKER[context.link.state]} ${context.link.message}`)
  if (context.link.safe) console.log(color.dim(`    verknüpfen: dev link ${name}`))

  if (context.gaps.length) {
    console.log(`\n${color.bold('Lücken')}`)
    for (const gap of context.gaps) console.log(`  ${color.yellow('·')} ${gap.path} - ${gap.hint}`)
  }
  console.log(color.dim(`\nInhalt ansehen: dev agents ${name} --datei <pfad>`))
}

// ---------------------------------------------------------------- link

const LINK_MARKER = {
  verknüpft: color.green('✓'),
  'nur-eine': color.yellow('·'),
  gleich: color.yellow('·'),
  verschieden: color.red('✗'),
  kaputt: color.red('✗'),
  keine: color.dim('-')
}

async function cmdLink(positionals, flags) {
  const registry = registryStore.load()
  const dryRun = Boolean(flags.dryRun)
  // Im Worktree ohne Argument: der Bericht über alle Projekte statt eines Fehlers.
  const hier = flags.all ? null : await resolveName(registry, null, { worktrees: false, command: 'link' }).catch(() => null)
  const einzeln = positionals[0] ?? hier

  if (!einzeln && !flags.all) {
    const rows = listProjects(registry)
      .map((project) => ({ project, zustand: inspectLink(project.path) }))
      .filter(({ zustand }) => zustand.state !== 'keine')
      .map(({ project, zustand }) => [
        LINK_MARKER[zustand.state],
        project.name,
        zustand.state === 'verknüpft' ? zustand.direction : zustand.state,
        color.dim(zustand.message)
      ])
    console.log(table(rows, { head: ['', 'PROJEKT', 'ZUSTAND', ''] }))
    const offen = rows.filter((r) => r[0] === color.yellow('·')).length
    console.log(
      color.dim(
        `\n${offen} Projekt${offen === 1 ? '' : 'e'} könnten verknüpft werden: "devhub link <projekt>" oder "devhub link --alle".` +
          '\nNur anzeigen - es wurde nichts geändert.'
      )
    )
    return
  }

  const namen = einzeln ? [einzeln] : listProjects(registry).map((p) => p.name)
  for (const name of namen) {
    const project = describeProject(registry, name)
    if (!project) {
      fail(`${name} ist unbekannt`)
      continue
    }
    const vorher = inspectLink(project.path)
    if (!vorher.safe) {
      if (einzeln || vorher.state === 'verschieden' || vorher.state === 'kaputt') {
        console.log(`${LINK_MARKER[vorher.state]} ${name} - ${vorher.message}`)
      }
      continue
    }
    const ergebnis = linkRuleFiles(project.path, { direction: flags.direction, dryRun })
    console.log(
      ergebnis.changed
        ? `${color.green('✓')} ${name} - ${ergebnis.message}`
        : `${color.yellow('·')} ${name} - ${ergebnis.message}`
    )
  }
  if (dryRun) console.log(color.dim('\nProbelauf - es wurde nichts geändert.'))
}

// ---------------------------------------------------------------- doctor

async function cmdDoctor() {
  const registry = registryStore.load()
  const findings = []

  const seen = new Map()
  for (const [name, entry] of Object.entries(registry.projects)) {
    for (const [profile, slot] of [['default', entry.slot], ...Object.entries(entry.profileSlots ?? {})]) {
      const previous = seen.get(slot)
      if (previous) findings.push(['Fehler', `Slot ${slot} doppelt: ${previous} und ${name}/${profile}`])
      seen.set(slot, `${name}/${profile}`)
    }
  }

  for (const project of listProjects(registry)) {
    for (const problem of project.problems) findings.push(['Hinweis', `${project.name}: ${problem}`])
    const link = inspectLink(project.path)
    if (link.state === 'verschieden' || link.state === 'kaputt') {
      findings.push(['Warnung', `${project.name}: AGENTS.md/CLAUDE.md - ${link.message}`])
    }
  }

  const netzHost = networkHostFor(registry.settings)
  if (netzHost) findings.push(['Gut', `Netzwerk-Freigabe an - Projekte zusätzlich unter http://${netzHost}:<port>`])

  for (const instance of stateStore.all()) {
    for (const proc of instance.processes ?? []) {
      const busy = await probePort(proc.port)
      if (!busy) {
        findings.push(['Hinweis', `${instance.project}/${proc.name}: als laufend vermerkt, aber ${proc.port} antwortet nicht`])
        continue
      }
      // Worktrees gibt devhub nie ins Netz, für sie ist „nur lokal“ richtig.
      if (netzHost && !registry.worktrees?.[instance.project] && !(await probePort(proc.port, { hosts: [netzHost] }))) {
        findings.push([
          'Hinweis',
          `${instance.project}/${proc.name}: lauscht nur lokal - ${netzHost}:${proc.port} antwortet nicht. Nach dem Umstellen einmal "devhub restart ${instance.project}".`
        ])
      }
    }
  }

  for (const [name, entry] of Object.entries(registry.projects)) {
    for (const [profile, slot] of [['default', entry.slot], ...Object.entries(entry.profileSlots ?? {})]) {
      for (const role of ['frontend', 'backend']) {
        const port = portFor(slot, role)
        if (!(await probePort(port))) continue
        const recorded = stateStore.get(name, profile)?.processes?.some((p) => p.port === port)
        if (recorded) continue
        const listener = await listenerOn(port)
        findings.push(['Warnung', `${port} (${name}/${profile}/${role}) ist von ${listener?.command ?? '?'} (PID ${listener?.pid ?? '?'}) belegt, nicht vom Hub`])
      }
    }
  }

  const service = serviceStatus()
  findings.push([service.loaded ? 'Gut' : 'Hinweis', `launchd: ${service.summary}`])

  const hubBusy = await probePort(registry.settings.hubPort)
  findings.push([hubBusy ? 'Gut' : 'Hinweis', `Hub auf ${registry.settings.hubPort}: ${hubBusy ? 'erreichbar' : 'antwortet nicht'}`])

  const marker = { Fehler: color.red('✗'), Warnung: color.yellow('!'), Hinweis: color.dim('·'), Gut: color.green('✓') }
  console.log(table(findings.map(([kind, text]) => [marker[kind], text])))
}

// ---------------------------------------------------------------- setup

async function cmdSetup(_positionals, flags) {
  const { steps, roots, hubPort } = await runSetup({ wurzel: flags.wurzel })
  for (const { step, ok, detail } of steps) {
    console.log(`${ok ? color.green('✓') : color.red('✗')} ${step.padEnd(14)} ${detail}`)
  }
  console.log('')
  console.log(`Projektwurzel: ${roots.join(', ')}`)
  console.log(`Übersicht:     http://devhub.localhost:${hubPort}`)
  console.log(color.dim('Als Nächstes: devhub list · devhub adopt <ordner> · devhub sync · devhub up <ordner>'))
}

// ---------------------------------------------------------------- service/serve

async function cmdServe(_positionals, flags) {
  const registry = registryStore.load()
  const port = Number(flags.port ?? registry.settings.hubPort)
  await startHub({ port })
}

async function cmdService(positionals) {
  const action = positionals[0] ?? 'status'
  if (action === 'install') {
    const result = await installService()
    console.log(`${color.green('✓')} ${result.message}`)
    return
  }
  if (action === 'uninstall') {
    const result = await uninstallService()
    console.log(`${color.dim('○')} ${result.message}`)
    return
  }
  const status = serviceStatus()
  console.log(status.summary)
  if (status.plist) console.log(color.dim(status.plist))
}

function revealInFinder(project) {
  spawn('open', [project.path], { detached: true, stdio: 'ignore' }).unref()
  console.log(`${color.blue(project.path)} im Finder`)
}

async function cmdReveal(positionals) {
  const registry = registryStore.load()
  const name = await resolveName(registry, positionals[0])
  if (!name) return fail('Projekt angeben (oder im Projektordner stehen)')
  const project = describeProject(registry, name)
  if (!project) return fail(`Unbekanntes Projekt ${name}`)
  revealInFinder(project)
}

async function cmdOpen(positionals, flags) {
  const registry = registryStore.load()
  const name = await resolveName(registry, positionals[0])
  if (flags.finder) {
    if (!name) return fail('Projekt angeben (oder im Projektordner stehen)')
    const project = describeProject(registry, name)
    if (!project) return fail(`Unbekanntes Projekt ${name}`)
    revealInFinder(project)
    return
  }
  if (!name) {
    spawn('open', [`http://devhub.localhost:${registry.settings.hubPort}`], { detached: true, stdio: 'ignore' }).unref()
    return
  }
  const project = describeProject(registry, name)
  const url = project?.profiles[flags.profile ?? 'default']?.[0]?.url
  if (!url) return fail(`Keine Adresse für ${name}`)
  spawn('open', [url], { detached: true, stdio: 'ignore' }).unref()
  console.log(`${color.blue(url)} geöffnet`)
}

// ---------------------------------------------------------------- help

// ---------------------------------------------------------------- Testgeräte

const DEVICE_DOTS = { bereit: color.green('●'), dunkel: color.dim('●'), gesperrt: color.yellow('●'), 'nicht erreichbar': color.dim('○') }

function claimText(claim) {
  if (!claim) return ''
  const until = new Date(claim.until).toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' })
  return `belegt bis ${until}: ${claim.note || claim.owner}`
}

async function cmdDevices(_positionals, flags) {
  const devices = await listDevices()
  if (flags.json) {
    // `own` beantwortet nur die CLI: Der Hub kennt den Ordner der Sitzung nicht.
    const owner = ownerOf()
    const withOwn = devices.map((d) => ({ ...d, claim: d.claim && { ...d.claim, own: d.claim.owner === owner } }))
    return console.log(JSON.stringify(withOwn, null, 2))
  }
  if (!devices.length) return console.log('Kein Gerät gefunden, weder an adb noch über Xcode.')
  console.log(
    table(
      devices.map((d) => [
        DEVICE_DOTS[d.state] ?? color.red('●'),
        d.name,
        color.dim([d.model, d.os].filter((v) => v && !d.name.includes(v)).join(', ')),
        d.state,
        color.dim(d.hint ?? ''),
        claimText(d.claim)
      ])
    )
  )
  for (const d of devices) if (d.problem) console.log(color.yellow('! ') + `${d.name}: ${d.problem}`)
}

async function cmdDevice([action, wanted], flags) {
  const owner = ownerOf()
  const force = Boolean(flags.force)
  const DISPLAY = { rest: 'off', ready: 'on', toggle: 'toggle' }
  const known = ['claim', 'release', 'check', 'add', 'remove']
  if (!DISPLAY[action] && !known.includes(action))
    throw new Error('devhub device rest|ready|toggle|claim|release|check|add|remove [gerät]')

  // Nur wer ein iPhone meint, wartet auf devicectl; der Schirm-Schalter soll sofort reagieren.
  let devices = await listDevices({ apple: false })
  // Ohne Namen zählt beim Schirm nur, was eingetragen ist: Das Alltagstelefon hängt oft daneben.
  if (DISPLAY[action] && !wanted) devices = devices.filter((d) => d.test)
  let device
  try {
    device = selectDevice(devices, wanted)
  } catch (err) {
    if (DISPLAY[action] || !wanted) throw err
    device = selectDevice(await listDevices(), wanted)
  }

  if (DISPLAY[action]) {
    const now = await setDisplay(device, DISPLAY[action], { owner, force })
    console.log(`${device.name}: ${now === 'off' ? 'Schirm aus, das Gerät bleibt wach und entsperrt.' : 'Schirm an.'}`)
  } else if (action === 'claim') {
    const hours = flags.hours === undefined ? 2 : Number(flags.hours)
    await claim(device, { owner, force, hours, note: typeof flags.note === 'string' ? flags.note : '', session: process.env.CLAUDE_CODE_SESSION_ID })
    console.log(`${device.name} belegt für ${hours} h`)
  } else if (action === 'release') {
    await release(device, { owner, force })
    console.log(`${device.name} frei`)
  } else if (action === 'check') {
    assertFree(device, owner)
    console.log(`${device.name} ist für diesen Ordner frei`)
  } else {
    await markAsTest(device, action === 'add')
    console.log(`${device.name} ist ${action === 'add' ? 'jetzt' : 'kein'} Testgerät${action === 'remove' ? ' mehr' : ''}`)
  }
}

// ---------------------------------------------------------------- Warteschlange

const SIGNALS = { SIGHUP: 1, SIGINT: 2, SIGTERM: 15 }

/** Ein Skript reicht das Signal nicht weiter: Ohne den ganzen Baum rechnete der Lauf weiter, obwohl sein Platz frei ist. */
async function stopTree(pid, signal) {
  const all = await treeOf(pid).catch(() => [{ pid }])
  sendTo(all, signal)
  // Ein angehaltener Prozess nimmt das Signal erst an, wenn er weiterläuft.
  sendTo(all, 'SIGCONT')
  const deadline = Date.now() + 10_000
  while (all.some((p) => isAlive(p.pid))) {
    if (Date.now() > deadline) return sendTo(await stillThere(all).catch(() => []), 'SIGKILL')
    await new Promise((r) => setTimeout(r, 100))
  }
}
const waitText = ({ position, running, memory }) =>
  `Platz ${position} in der Schlange${
    memory !== undefined
      ? `, wartet auf freien Arbeitsspeicher (${memory} % verfügbar)`
      : running.length
        ? `, gerade läuft: ${running.map((t) => t.label).join(', ')}`
        : ''
  }`

async function cmdQueue([action, ...rest], flags) {
  if (action === 'hold') return holdSlot(rest[0], Boolean(flags.alone))
  if (action === 'first') {
    if (!rest[0]) throw new Error('devhub queue first <kennung>')
    await moveToFront(rest[0])
    return console.log(`${rest[0]} ist als Nächstes dran`)
  }
  if (action === 'free') {
    if (!rest[0]) throw new Error('devhub queue free <kennung>')
    const { label } = await freeSlot(rest[0])
    return console.log(`Platz frei, der Nächste startet. Beendet ist „${label}“ damit nicht.`)
  }
  if (action) throw new Error('devhub queue [first|free <kennung>]')

  const { running, waiting } = await snapshot()
  if (flags.json) return console.log(JSON.stringify({ running, waiting }, null, 2))
  if (!running.length && !waiting.length) return console.log('Frei, niemand wartet.')
  const row = (t, mark, state, since, more) => [
    mark,
    t.id,
    t.label,
    `${state} seit ${duration(Date.now() - Date.parse(since))}${more ? ` · ${more}` : ''}`,
    color.dim(t.cwd)
  ]
  console.log(
    table([
      ...running.map((t) => (t.pausedAt ? row(t, color.yellow('‖'), 'angehalten (Speicher)', t.pausedAt) : row(t, color.green('●'), 'läuft', t.startedAt, t.progress?.text))),
      ...waiting.map((t, i) => row(t, color.dim(String(i + 1)), t.waitsFor === 'memory' ? 'wartet auf Speicher' : 'wartet', t.queuedAt))
    ])
  )
}

/**
 * Für Werkzeuge, die sich selbst anmelden (Vitest, Gradle, Render-Skripte): meldet "ok" und
 * hält den Platz, bis stdin zugeht. Endet das Werkzeug, auch hart, schließt sich die Pipe.
 */
async function holdSlot(label, alone) {
  if (!label) throw new Error('devhub queue hold <wer>')
  const abort = new AbortController()
  let slot
  const finish = () => {
    slot?.release()
    if (slot) process.exit(0)
    abort.abort()
  }
  process.stdin.on('end', async () => {
    await slot?.finished()
    finish()
  }).on('error', finish).resume()
  process.stdout.on('error', finish)
  for (const signal of Object.keys(SIGNALS)) process.on(signal, finish)
  slot = await acquire({
    label,
    alone,
    signal: abort.signal,
    onWait: (state) => console.log(`wait ${waitText(state)}`)
  }).catch((err) => {
    // Die offene Eingabe hielte den Prozess am Leben, und der Aufrufer wartete ewig auf „ok"
    process.stdin.destroy()
    throw err
  })
  if (abort.signal.aborted) return finish()
  // Der Lauf selbst ist, wer den Platz bestellt hat.
  slot.follow(process.ppid)
  console.log('ok')
}

async function cmdSystem([action, target], flags) {
  if (action === 'alerts') return cmdAlerts(target)
  if (action) throw new Error('devhub system [--json] | devhub system alerts <programm>|off|test')
  const { cpu, memory, disks, load, problems, byCpu, byMemory } = await createMonitor().read()
  if (flags.json) return console.log(JSON.stringify({ cpu, memory, disks, load, problems, byCpu, byMemory }, null, 2))
  console.log(`${color.bold(load)}  Prozessor ${cpu.percent} %, Arbeitsspeicher ${memory.available} % verfügbar`)
  for (const { level, text } of problems) console.log((level === 'bad' ? color.red : color.yellow)(text))
  console.log(table(disks.map((d) => [d.name, `${gigabytes(d.free)} frei`, color.dim(`von ${gigabytes(d.total)}`)])))
  const rows = (list, value) => list.map((c) => [`  ${c.name}`, value(c), color.dim([c.session, c.detail].filter(Boolean).join(' · '))])
  console.log(`\nProzessor\n${table([...rows(byCpu, (c) => `${c.percent} %`), ['  Übriges', `${cpu.other} %`, '']])}`)
  console.log(`\nArbeitsspeicher\n${table(rows(byMemory, (c) => bytes(c.bytes)))}`)
}

async function cmdAlerts(target) {
  const current = registryStore.load().settings.alertCommand
  if (!target) return console.log(current ? `Warnungen gehen an ${current}` : 'Warnungen sind aus.')
  if (target === 'test') {
    if (!current) throw new Error('Erst ein Programm einstellen: devhub system alerts <programm>')
    const { ok, problem } = await deliver(current, {
      key: `test:${Date.now()}`,
      at: new Date().toISOString(),
      level: 'test',
      title: 'Probe von devhub',
      text: 'So kommen Warnungen von devhub an.',
      values: {}
    })
    if (!ok) throw new Error(`Das Programm meldet: ${problem}`)
    return console.log('Probemeldung geschickt')
  }
  const program = target === 'off' ? undefined : resolve(target)
  if (program) accessSync(program, access.X_OK)
  await registryStore.withLock(() => {
    const registry = registryStore.load()
    registry.settings.alertCommand = program
    registryStore.save(registry)
  })
  console.log(program ? `Warnungen gehen an ${program}` : 'Warnungen sind aus.')
}

async function cmdRun(_positionals, flags, command) {
  if (!command?.length) throw new Error('devhub run [--name Text] [--allein] -- <befehl>')
  const abort = new AbortController()
  let child
  let unguard
  let unfollow
  let stopping = null
  for (const signal of Object.keys(SIGNALS)) {
    process.on(signal, () => {
      if (!child) return abort.abort(signal)
      // Strg-C im Terminal erreicht den Befehl schon selbst; ein zweites hieße „sofort abbrechen“.
      const terminal = [process.stdin, process.stdout, process.stderr].some((s) => s.isTTY)
      if (signal !== 'SIGINT' || !terminal) stopping = stopTree(child.pid, signal)
      // Angehalten hörte er nicht darauf. Wer abbricht, soll auch nicht noch einmal gebremst werden.
      unguard?.()
    })
  }

  // Wer schon einen Platz hat, wartete sonst auf sich selbst.
  let slot = null
  if (!process.env.HEAVY_SLOT_HELD) {
    let hinted = false
    try {
      slot = await acquire({
        label: typeof flags.name === 'string' ? flags.name : command.join(' ').slice(0, 80),
        alone: Boolean(flags.alone),
        pausable: true,
        signal: abort.signal,
        onWait: (state) => {
          console.error(`devhub: ${waitText(state)}`)
          if (!hinted) console.error('devhub: Startet von selbst. Agenten: im Hintergrund laufen lassen, Warten zählt als Laufzeit.')
          hinted = true
        }
      })
    } catch (err) {
      if (!abort.signal.aborted) throw err
      process.exitCode = 128 + SIGNALS[abort.signal.reason]
      return
    }
  }

  try {
    process.exitCode = await new Promise((resolve, reject) => {
      if (abort.signal.aborted) return resolve(128 + SIGNALS[abort.signal.reason])
      child = spawn(command[0], command.slice(1), { stdio: 'inherit', env: { ...process.env, HEAVY_SLOT_HELD: '1' } })
      child.once('error', (err) => {
        if (err.code !== 'ENOENT' && err.code !== 'EACCES') return reject(err)
        console.error(`devhub: ${command[0]} ${err.code === 'ENOENT' ? 'nicht gefunden' : 'ist nicht ausführbar'}`)
        resolve(err.code === 'ENOENT' ? 127 : 126)
      })
      child.once('spawn', () => {
        if (!slot) return
        slot.attach(child.pid).catch(() => {})
        unfollow = slot.follow(child.pid)
        unguard = guard({ id: slot.id, pid: child.pid, say: (text) => console.error(`devhub: ${text}`) })
      })
      child.once('exit', (code, signal) => resolve(code ?? 128 + (constants.signals[signal] ?? 9)))
    })
    await stopping
  } finally {
    unfollow?.()
    await unguard?.()
    if (process.exitCode === 0) await slot?.finished()
    slot?.release()
  }
}

// ---------------------------------------------------------------- Fernbedienung

async function cmdRemote([action, id]) {
  if (action === 'on' || action === 'off') {
    await setRemote(action === 'on')
    if (action === 'off') return console.log('Fernbedienung aus. Gekoppelte Geräte bleiben gespeichert.')
    const address = tailnetAddress()
    return console.log(
      address
        ? `Fernbedienung an, in wenigen Sekunden unter ${address}:${loadRemote().port} (nur im Tailnet)`
        : 'Fernbedienung an. Tailscale hat gerade keine Adresse; der Eingang öffnet, sobald es verbunden ist.'
    )
  }
  if (action === 'pair') {
    if (!loadRemote().enabled) throw new Error('Die Fernbedienung ist aus. Erst: devhub remote on')
    const code = await createCode()
    return console.log(`Code: ${code.slice(0, 4)} ${code.slice(4)}  (gilt einmal, 10 Minuten)`)
  }
  if (action === 'unpair') {
    const device = await unpair(id)
    if (!device) throw new Error('devhub remote unpair <kennung> - die Kennungen zeigt "devhub remote"')
    return console.log(`${device.name} ist abgemeldet`)
  }
  if (action) throw new Error('devhub remote [on|off|pair|unpair <kennung>]')
  const { enabled, port, devices } = loadRemote()
  console.log(enabled ? `an, ${tailnetAddress() ?? 'Tailscale nicht verbunden'}:${port}` : 'aus')
  if (devices.length) console.log(table(devices.map((d) => [d.id, d.name, color.dim(`gekoppelt ${dateTime(d.pairedAt)}`)])))
  else console.log('Kein Gerät gekoppelt.')
}

const HELP = `devhub - die Dev-Server gehören dem Hub, nicht der Sitzung
  Kurzform: dev (Alias)

  devhub status [projekt]              was läuft, auf welcher Nummer
  devhub up <projekt> [--profil p]     abgekoppelt starten (idempotent)
  devhub up . [--daten]                Worktree starten (eigener Platz, eigene Adresse, nur lokal);
                                       --daten kopiert vorher die Daten aus dem Hauptprojekt
  devhub down <projekt> | --alle       Prozessgruppe stoppen
  devhub restart <projekt>             stoppen und starten
  devhub logs <projekt> [-f] [-n 40]   Ausgabe des Servers
  devhub ports                         Slot- und Portvergabe
  devhub list                          alle erkannten Projekte
  devhub adopt <projekt> [--slot N]    Slot vergeben (auch --profil smoke, --titel Name)
  devhub forget <projekt@worktree>     Worktree-Platz freigeben (z. B. journey@einladungen, im Worktree: .)
  devhub forget <projekt>              aus der Registry nehmen (Slot bleibt gesperrt; lokale Hub-Dateien werden entfernt, --dateien-behalten lässt sie, --deps-loeschen räumt node_modules/.next auf)
  devhub sync [--projekt x]            lokale Agent-Dateien schreiben (--probelauf zeigt nur)
  devhub sync --global                 nur die Regeln für alle Projekte schreiben
                                       --global trägt den Claude-Code-Mod ein; --ohne-mod --hook nimmt stattdessen den Bash-Hook
  devhub agents [projekt]              Regeln, Skills und Memory des Projekts
  devhub link [projekt] [--alle]       AGENTS.md und CLAUDE.md verknüpfen (ohne Argument: Bericht)
  devhub doctor                        Kollisionen und Ungereimtheiten
  devhub setup [--wurzel Pfad]         neuen Rechner einrichten (npm link, launchd, Regeln, Claude-Code-Mod, Skill)
  devhub serve [--port 4000]           Hub im Vordergrund
  devhub service install|uninstall     launchd-Dienst
  devhub open [projekt]                im Browser öffnen (--finder / --ordner: Ordner im Finder)
  devhub reveal <projekt>              Projektordner im Finder zeigen

  devhub devices [--json]              Testgeräte: bereit, dunkel, gesperrt oder nicht erreichbar, wer sie belegt
  devhub device claim|release [gerät]  für diesen Ordner belegen (--notiz Text, --stunden 2) und freigeben
  devhub device rest|ready|toggle      Schirm des Testgeräts aus (bleibt wach, entsperrt), an, umschalten
  devhub device check [gerät]          Exit 1, wenn eine andere Sitzung es belegt hat
  devhub device add|remove <gerät>     als Testgerät eintragen; nur die dürfen dunkel bleiben

  devhub run -- <befehl>               schweren Lauf anstellen (Testsuite, Bau, Rendern); startet, sobald er dran ist,
                                       --allein lässt nichts daneben laufen (Messungen)
  devhub queue [--json]                was läuft, wer wartet
  devhub queue first <kennung>         einen Wartenden vorziehen
  devhub queue free <kennung>          Platz eines hängenden Laufs freigeben (beendet ihn nicht)
  devhub queue hold <wer>              für Werkzeuge: meldet "ok", hält den Platz, bis stdin zugeht

  devhub system [--json]               wie es dem Rechner geht und wer ihn beschäftigt
  devhub system alerts <programm>|off  Warnungen (Platte voll, Speicher knapp) an ein Programm geben, JSON auf stdin
  devhub system alerts test            Probemeldung schicken

  devhub remote                        Fernbedienung: Zustand und gekoppelte Geräte
  devhub remote on|off                 Eingang im Tailnet öffnen oder schließen
  devhub remote pair                   Code, um ein Gerät zu koppeln; unpair <kennung> meldet es ab

Ports: Frontend 51NN, Backend 87NN, NN = Slot; Worktrees 52NN / 88NN.
Adressen: <projekt>.localhost:<port>; Worktrees <branch-ende>.<projekt>.localhost:<port>,
Name <ordner>@<branch-ende> (Branch feat/einladungen → journey@einladungen).
Statt <projekt> geht auch ein Pfad (z. B. .) - in einem Worktree trifft das dessen Instanz.
`

const COMMANDS = {
  status: cmdStatus,
  up: cmdUp,
  start: cmdUp,
  down: cmdDown,
  stop: cmdDown,
  restart: cmdRestart,
  logs: cmdLogs,
  log: cmdLogs,
  ports: cmdPorts,
  list: cmdList,
  adopt: cmdAdopt,
  forget: cmdForget,
  sync: cmdSync,
  agents: cmdAgents,
  link: cmdLink,
  doctor: cmdDoctor,
  setup: cmdSetup,
  serve: cmdServe,
  service: cmdService,
  open: cmdOpen,
  reveal: cmdReveal,
  devices: cmdDevices,
  device: cmdDevice,
  run: cmdRun,
  queue: cmdQueue,
  system: cmdSystem,
  remote: cmdRemote
}

export async function main(argv) {
  // Hinter `--` steht ein fremder Befehl, dessen Schalter devhub nichts angehen.
  const split = argv.indexOf('--')
  const { positionals, flags } = parseArgs(split < 0 ? argv : argv.slice(0, split))
  const [command, ...rest] = positionals

  if (!command || command === 'help' || flags.help) {
    console.log(HELP)
    return
  }
  const handler = COMMANDS[command]
  if (!handler) {
    console.error(`Unbekanntes Kommando "${command}".\n`)
    console.log(HELP)
    process.exitCode = 2
    return
  }
  try {
    await handler(rest, flags, split < 0 ? null : argv.slice(split + 1))
  } catch (err) {
    fail(err.message)
    if (process.env.DEVHUB_DEBUG) console.error(err)
  }
}
