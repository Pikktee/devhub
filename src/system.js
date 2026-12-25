import { execFile } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { stat, statfs } from 'node:fs/promises'
import { cpus, homedir, loadavg, totalmem } from 'node:os'
import { basename, join } from 'node:path'
import { claudeHome } from './paths.js'
import { snapshot } from './queue.js'
import { displayNameOf, load as loadRegistry } from './registry.js'
import { placeOf, titleOfSession } from './sessions.js'
import * as stateStore from './state.js'
import { timestamp } from './util/fmt.js'
import { readJson } from './util/json.js'
import { measureMemory } from './util/memory.js'

/**
 * Wie es dem Rechner geht und wer ihn gerade beschäftigt.
 *
 * Alles ohne Adminrechte und ohne Zusatzprogramm. Temperatur und Lüfter fehlen deshalb.
 */
export const SAMPLE_MS = 15_000
const FOOTPRINT_MS = 115_000
const HISTORY_POINTS = 240 // eine Stunde
const STALE_MS = 48 * 60 * 60_000
const GB = 1024 ** 3

const run = (file, args, { timeout = 5000, partial = false } = {}) =>
  new Promise((resolve) => {
    const env = { ...process.env, LC_ALL: 'C' }
    execFile(file, args, { env, timeout, maxBuffer: 32 * 1024 * 1024 }, (err, stdout) => resolve(err && !partial ? null : stdout))
  })

/* ---------- Werte ---------- */

const ticks = () =>
  cpus().reduce(
    (sum, { times }) => {
      const all = Object.values(times).reduce((a, b) => a + b, 0)
      return { idle: sum.idle + times.idle, all: sum.all + all }
    },
    { idle: 0, all: 0 }
  )
const busyBetween = (a, b) => (b.all > a.all ? Math.round(100 * (1 - (b.idle - a.idle) / (b.all - a.all))) : 0)

const diskName = (path) => path.match(/^\/Volumes\/([^/]+)/)?.[1] ?? 'Interne Platte'

/** Die Platten, auf denen gearbeitet wird: die des Benutzerordners und die der Projektordner. */
async function measureDisks(roots) {
  const found = new Map()
  for (const path of [homedir(), ...roots]) {
    try {
      const [{ dev }, { blocks, bavail, bsize }] = await Promise.all([stat(path), statfs(path)])
      if (!found.has(dev)) found.set(dev, { name: diskName(path), total: blocks * bsize, free: bavail * bsize })
    } catch {
      /* gerade nicht eingehängt */
    }
  }
  return [...found.values()]
}

/* ---------- Bewertung ---------- */

/** Platten zählt der Finder in Tausendern, Arbeitsspeicher in 1024ern. Für Warnungen reicht eine Zählweise. */
export const gigabytes = (bytes, digits = 0) => `${(bytes / 1e9).toFixed(digits).replace('.', ',')} GB`

/** Auf kleinen Platten zählt der Anteil: 15 GB frei sind auf einem 64-GB-Stick nicht knapp. */
export const diskLevel = ({ free, total }) => {
  if (free > total * 0.15) return 'ok'
  return free < 8e9 ? 'bad' : free < 20e9 ? 'warn' : 'ok'
}
export const memoryLevel = ({ available, pressure }) =>
  pressure >= 4 || available < 10 ? 'bad' : pressure >= 2 || available < 20 ? 'warn' : 'ok'

/** `cpu` ist der Schnitt der letzten Minute, sonst hieße jeder kurze Ausschlag „stark ausgelastet". */
export function assess({ cpu, memory, disks }) {
  const problems = []
  const low = memoryLevel(memory)
  if (low !== 'ok') problems.push({ level: low, kind: 'memory', text: `Arbeitsspeicher ist knapp, noch ${memory.available} % verfügbar` })
  for (const disk of disks) {
    const level = diskLevel(disk)
    if (level !== 'ok') problems.push({ level, kind: 'disk', text: `${disk.name} ist fast voll, noch ${gigabytes(disk.free)} frei` })
  }
  return { load: cpu >= 80 ? 'Stark ausgelastet' : cpu >= 40 ? 'Gut beschäftigt' : 'Ruhig', busy: cpu >= 80, problems }
}

/* ---------- Verbraucher ---------- */

/** `ps` schreibt verbrauchte Rechenzeit als `MM:SS.hh`, `HH:MM:SS` oder mit Tagen davor (`2-03:04:05`). */
export function parseCpuTime(text) {
  const [, days, clock] = text.match(/^(?:(\d+)-)?([\d:.]+)$/) ?? []
  return clock ? clock.split(':').reduce((sum, part) => sum * 60 + Number(part), 0) + Number(days ?? 0) * 86_400 : 0
}

export function parseProcesses(text) {
  const list = []
  for (const line of (text ?? '').split('\n')) {
    const [, pid, ppid, pgid, time, rss, command] = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+([\d:.-]+)\s+(\d+)\s+(.+)$/) ?? []
    if (pid) list.push({ pid: +pid, ppid: +ppid, pgid: +pgid, time: parseCpuTime(time), rss: rss * 1024, command })
  }
  return list
}

/**
 * Belegter Speicher je Prozess, wie ihn die Aktivitätsanzeige nennt. `ps` lässt weg, was macOS komprimiert oder
 * ausgelagert hat: Ein ruhender Server mit 900 MB stünde dort mit 10 MB.
 */
export function parseFootprints(text) {
  const unit = { B: 1, K: 1024, M: 1024 ** 2, G: 1024 ** 3 }
  return new Map([...(text ?? '').matchAll(/^\s*(\d+)\*?\s+(\d+)([BKMG])/gm)].map(([, pid, n, u]) => [Number(pid), n * unit[u]]))
}

/** Speicher dieser Prozesse und allem, was sie gestartet haben. */
export function memoryOfTree(processes, pids) {
  const children = new Map()
  for (const p of processes) children.set(p.ppid, [...(children.get(p.ppid) ?? []), p])
  const byPid = new Map(processes.map((p) => [p.pid, p]))
  const found = new Set(pids.filter((pid) => byPid.has(pid)))
  for (const pid of found) for (const child of children.get(pid) ?? []) found.add(child.pid)
  return [...found].reduce((sum, pid) => sum + byPid.get(pid).rss, 0)
}

/** Rechenzeit seit der vorigen Messung. Wer damals noch nicht lief, hat alles seitdem verbraucht. */
export function spentSince(processes, before) {
  return processes.map((p) => {
    const earlier = before.get(p.pid)
    return { ...p, cpu: earlier === undefined || p.time < earlier ? p.time : p.time - earlier }
  })
}

const SYSTEM = /^(\/System\/|\/usr\/(libexec|sbin|bin)\/|\/sbin\/|\/bin\/|\/Library\/Apple\/)/
const INTERPRETER = /^(node|python[\d.]*|ruby|bash|zsh|sh|bun|deno|perl)$/i

export function appOf(command) {
  if (command.includes('/CoreSimulator/')) return 'iOS-Simulator'
  if (/qemu-system/.test(command)) return 'Android-Emulator'
  // Nur im Programmpfad suchen: In den Argumenten stehen auch fremde Programme.
  return command.match(/^\/(?:[^/]+\/)*?([^/]+)\.app\/Contents\//)?.[1] ?? null
}

/** Name des Programms, bei Skripten der des Skripts. Argumente bleiben draußen, darin stehen auch Schlüssel. */
export function programOf(command) {
  const app = appOf(command)
  if (app) return app
  const [file, ...args] = command.split(' ')
  const name = basename(file).replace(/:$/, '')
  if (/^(npm|npx|pnpm|yarn)$/.test(name)) return name
  if (!INTERPRETER.test(name)) return name
  // Was hinter `--require` steht, ist ein Vorspann und nicht das Skript.
  const script = args.find((arg, i) => /\.([mc]?[jt]s|py|rb|sh)$/.test(arg) && !arg.startsWith('-') && !/^(-r|--(require|import|loader))$/.test(args[i - 1]))
  return script ? basename(script) : name.toLowerCase()
}

/**
 * Fasst Prozesse nach dem zusammen, der sie gestartet hat. `owners` ordnet einer PID, `groups` einer
 * Prozessgruppe einen Namen zu; gesucht wird vom Prozess aus aufwärts, der nächste gewinnt.
 */
export function groupProcesses(processes, { owners = new Map(), groups = new Map() } = {}) {
  const byPid = new Map(processes.map((p) => [p.pid, p]))
  const ownerOf = (start) => {
    const seen = new Set()
    let top = start
    for (let p = start; p && !seen.has(p.pid); p = byPid.get(p.ppid)) {
      const owner = owners.get(p.pid) ?? groups.get(p.pgid)
      if (owner) return owner
      seen.add(p.pid)
      if (p.pid > 1) top = p
    }
    const app = appOf(start.command) ?? appOf(top.command)
    if (app && !start.command.startsWith('/System/')) return { kind: 'app', name: app }
    if (SYSTEM.test(top.command) || top.pid <= 1) return { kind: 'system', name: 'macOS' }
    return { kind: 'other', name: programOf(top.command), pid: top.pid }
  }
  const found = new Map()
  for (const p of processes) {
    const owner = ownerOf(p)
    const key = `${owner.kind}:${owner.name}:${owner.pid ?? ''}`
    const group = found.get(key) ?? { ...owner, key, cpu: 0, memory: 0, programs: new Map() }
    group.cpu += p.cpu
    group.memory += p.rss
    const name = programOf(p.command)
    const program = group.programs.get(name) ?? { cpu: 0, memory: 0 }
    group.programs.set(name, { cpu: program.cpu + p.cpu, memory: program.memory + p.rss })
    found.set(key, group)
  }
  return [...found.values()]
}

/** Fasst mehrere Messungen oder gleichnamige Gruppen zusammen. Speicher zählt nur aus der letzten Messung. */
function addGroup(into, group, { memory }) {
  into.cpu += group.cpu
  if (memory) into.memory += group.memory
  for (const [name, used] of group.programs) {
    const program = into.programs.get(name) ?? { cpu: 0, memory: 0 }
    into.programs.set(name, { cpu: program.cpu + used.cpu, memory: program.memory + (memory ? used.memory : 0) })
  }
}

function readSession(file) {
  try {
    return readJson(file, null)
  } catch {
    return null // wird gerade geschrieben
  }
}

/** Claude Code legt je laufender Sitzung `<pid>.json` ab. */
function sessionOwners() {
  const owners = new Map()
  const dir = join(process.env.CLAUDE_CONFIG_DIR || claudeHome, 'sessions')
  let names = []
  try {
    names = readdirSync(dir).filter((name) => /^\d+\.json$/.test(name))
  } catch {
    /* kein Claude Code */
  }
  for (const file of names) {
    const session = readSession(join(dir, file))
    const name = session?.name ?? titleOfSession(session?.sessionId)
    if (session) owners.set(Number(basename(file, '.json')), { kind: 'session', name: name || 'Claude-Sitzung' })
  }
  return owners
}

async function ownersOf(processes) {
  const registry = loadRegistry()
  const owners = sessionOwners()
  const groups = new Map()
  for (const [key, { path, processes: own = [] }] of Object.entries(stateStore.load().instances)) {
    const project = key.slice(0, key.lastIndexOf(':'))
    const name = (path && placeOf({ cwd: path }).sessionTitle) || displayNameOf(registry, project) || project
    for (const { pgid } of own) if (pgid) groups.set(pgid, { kind: 'server', name })
  }
  const byPid = new Map(processes.map((p) => [p.pid, p]))
  for (const ticket of (await snapshot()).running) {
    const place = placeOf(ticket)
    const owner = { kind: 'run', name: ticket.label.replace(` in ${ticket.cwd}`, ''), session: place.sessionTitle ?? place.project }
    for (const { pid } of ticket.processes) {
      owners.set(pid, owner)
      // `queue hold` hält nur den Platz. Gerechnet wird in dem Werkzeug, das es aufgerufen hat.
      const holder = byPid.get(pid)
      if (/ queue hold /.test(holder?.command ?? '') && holder.ppid > 1) owners.set(holder.ppid, owner)
    }
  }
  return { owners, groups }
}

/** Losgelöste Prozesse haben keinen Vorfahren mehr. Wo sie arbeiten, verrät meist, wozu sie gehören. */
async function namePlaces(groups) {
  const lost = groups.filter((g) => g.kind === 'other' && g.pid)
  if (!lost.length) return
  const out = await run('/usr/sbin/lsof', ['-a', '-d', 'cwd', '-Fpn', '-p', lost.map((g) => g.pid).join(',')], { partial: true })
  const cwds = new Map([...(out ?? '').matchAll(/^p(\d+)\n(?:f.*\n)?n(.+)$/gm)].map(([, pid, cwd]) => [Number(pid), cwd]))
  for (const group of lost) {
    const cwd = cwds.get(group.pid)
    if (!cwd || cwd === '/' || cwd === homedir() || /\/Library\/|^\/(System|private|usr|opt)\//.test(cwd)) continue
    const { project, sessionTitle } = placeOf({ cwd })
    group.name = sessionTitle ?? project
  }
}

/** Mehrere losgelöste Prozesse desselben Projekts sind für den Betrachter einer. */
function sameNames(groups) {
  const found = new Map()
  for (const group of groups) {
    const first = found.get(group.name)
    if (first) addGroup(first, group, { memory: true })
    else found.set(group.name, group)
  }
  return [...found.values()]
}

/**
 * Wer den Prozessor und wer den Arbeitsspeicher braucht, getrennt: Das sind oft verschiedene.
 * `samples` sind die Messungen der letzten Minute, dieselben, aus denen die Gesamtauslastung stammt.
 */
export async function rank(samples, { cores = cpus().length || 1, limit = 5 } = {}) {
  const seconds = samples.reduce((sum, sample) => sum + sample.seconds, 0) || 1
  const total = new Map()
  for (const [i, { groups }] of samples.entries()) {
    const last = i === samples.length - 1
    for (const group of groups) {
      if (!total.has(group.key)) total.set(group.key, { ...group, cpu: 0, memory: 0, programs: new Map() })
      addGroup(total.get(group.key), group, { memory: last })
    }
  }
  const by = (field) => (a, b) => b[field] - a[field]
  const all = [...total.values()]
  // Nur wer oben stehen könnte, wird nachgeschlagen: Der Ordner eines fremden Prozesses kostet einen Aufruf.
  await namePlaces([...new Set([...[...all].sort(by('cpu')).slice(0, 12), ...[...all].sort(by('memory')).slice(0, 12)])])
  const named = sameNames(all)
  const show = (group, field, value) => {
    const session = group.session && group.session !== group.name ? group.session : null
    const [detail] = [...group.programs].sort((a, b) => b[1][field] - a[1][field])[0] ?? []
    return { kind: group.kind, name: group.name, session, detail: detail === group.name ? null : detail, ...value }
  }
  return {
    byCpu: [...named]
      .sort(by('cpu'))
      .slice(0, limit)
      .map((group) => show(group, 'cpu', { percent: Math.round((group.cpu / seconds / cores) * 100) }))
      .filter((c) => c.percent >= 1),
    byMemory: [...named]
      .sort(by('memory'))
      .slice(0, limit)
      .map((group) => show(group, 'memory', { bytes: group.memory }))
  }
}

/** Server, die seit Tagen niemand benutzt hat. Oft vergessen, und jeder hält einige hundert MB. */
export function staleServers(projects, now = Date.now()) {
  return projects.flatMap((p) =>
    (p.profiles ?? [])
      .filter(({ state, since, lastUse, processes = [] }) => state === 'läuft' && since && now - Date.parse(lastUse?.at ?? since) > STALE_MS && !processes.some((x) => x.foreign))
      .map((profile) => ({
        name: p.name,
        title: p.title,
        session: p.sessionTitle ?? null,
        profile: profile.profile,
        since: profile.since,
        lastUse: profile.lastUse ?? null,
        memory: (profile.processes ?? []).reduce((sum, x) => sum + (x.memory ?? 0), 0)
      }))
  )
}

/* ---------- Beobachter im Hub ---------- */

/** Misst im Takt und merkt sich den Verlauf der letzten Stunde und die Verbraucher der letzten Minute. */
export function createMonitor({ everyMs = SAMPLE_MS, activity, ps = () => run('/bin/ps', ['-Awwo', 'pid=,ppid=,pgid=,time=,rss=,command=']), top = () => run('/usr/bin/top', ['-l', '1', '-F', '-R', '-stats', 'pid,mem']) } = {}) {
  let before = null
  let current = null
  let ranking = null
  let running = null
  let footprints = new Map()
  let weighedAt = 0
  const history = []
  const recent = []

  async function look() {
    const at = Date.now()
    const used = ticks()
    const processes = parseProcesses(await ps())
    return { at, used, processes, times: new Map(processes.map((p) => [p.pid, p.time])) }
  }

  async function measure() {
    const now = await look()
    // Unter Last scheitert `ps` manchmal. Ohne Vergleich zählte danach alle Rechenzeit seit dem Start als eben verbraucht.
    if (!now.processes.length) return current
    // Kostet 0,3 s Rechenzeit, darum nur alle zwei Minuten. Wer jünger ist, zählt so lange nach `ps`.
    if (now.at - weighedAt >= FOOTPRINT_MS) {
      const found = parseFootprints(await top())
      if (found.size) footprints = found
      weighedAt = now.at
    }
    for (const p of now.processes) p.rss = footprints.get(p.pid) ?? p.rss
    if (!before) return void (before = now)
    const [measured, disks, owners] = await Promise.all([measureMemory(), measureDisks(loadRegistry().settings.roots ?? []), ownersOf(now.processes)])
    // Eine gescheiterte Messung ist keine Speichernot: Es gilt der letzte Stand.
    const memory = measured.available === null ? (current?.memory ?? { ...measured, available: 100 }) : measured
    const seconds = (now.at - before.at) / 1000
    const spent = spentSince(now.processes, before.times)
    await activity?.observe({ at: now.at, seconds, processes: spent }).catch((err) => console.error(`${timestamp()} devhub  Nutzung: ${err.message}`))
    recent.push({
      seconds,
      percent: busyBetween(before.used, now.used),
      groups: groupProcesses(spent, owners)
    })
    before = now
    while (recent.length > Math.max(1, Math.round(60_000 / everyMs))) recent.shift()
    history.push([now.at, recent.at(-1).percent, memory.available])
    if (history.length > HISTORY_POINTS) history.shift()
    const percent = Math.round(recent.reduce((sum, r) => sum + r.percent * r.seconds, 0) / recent.reduce((sum, r) => sum + r.seconds, 0))
    current = { at: now.at, cpu: { percent, cores: cpus().length, load: loadavg()[0] }, memory, disks, ...assess({ cpu: percent, memory, disks }) }
    ranking = null
    return current
  }
  /** Zwei Messungen zugleich zählten dieselbe Zeit doppelt. */
  const sample = () => (running ??= measure().finally(() => (running = null)))

  async function read() {
    while (!current) {
      await sample()
      if (!current) await new Promise((r) => setTimeout(r, Math.min(1000, everyMs)))
    }
    const { cpu, ...rest } = current
    ranking ??= rank([...recent])
    const { byCpu, byMemory } = await ranking
    // Damit die Liste zur Gesamtzahl passt. Darin steckt auch, was zwischen zwei Messungen begann und endete.
    const other = Math.max(0, cpu.percent - byCpu.reduce((sum, c) => sum + c.percent, 0))
    return { ...rest, cpu: { ...cpu, other }, byCpu, byMemory, history }
  }

  let timer = null
  let onSample = null
  const tick = async () => {
    try {
      const state = await sample()
      // Nicht abwarten: Ein hängender Melder hielte sonst die Messung an.
      if (state) onSample?.(state, read).catch((err) => console.error(`${timestamp()} devhub  Warnungen: ${err.message}`))
    } catch (err) {
      console.error(`${timestamp()} devhub  Systemwerte: ${err.message}`)
    }
    if (timer !== undefined) timer = setTimeout(tick, current ? everyMs : Math.min(1000, everyMs)).unref()
  }

  return {
    start(check) {
      onSample = check
      timer = setTimeout(tick, 0).unref()
    },
    stop() {
      clearTimeout(timer)
      timer = undefined
      activity?.close()
    },
    read,
    /** Aus der letzten Messung, ohne neue Abfrage. */
    memoryOfGroup: (pgid) => (before?.processes ?? []).reduce((sum, p) => sum + (p.pgid === pgid ? p.rss : 0), 0),
    memoryOfRun(ticket) {
      const all = before?.processes ?? []
      const pids = ticket.processes.map((p) => p.pid)
      // `queue hold` hält nur den Platz, gerechnet wird in dem Werkzeug darüber.
      const holders = all.filter((p) => pids.includes(p.pid) && / queue hold /.test(p.command) && p.ppid > 1)
      return memoryOfTree(all, [...pids, ...holders.map((p) => p.ppid)])
    }
  }
}
