import { spawn } from 'node:child_process'
import { isAbsolute, resolve } from 'node:path'
import * as registryStore from '../registry.js'
import * as stateStore from '../state.js'
import { describeProject, listProjects, listWorktreeInstances, scanRoots } from '../discovery.js'
import {
  down,
  downAll,
  instanceStatus,
  logFileFor,
  pruneWorktrees,
  registerWorktree,
  restart,
  sinceOf,
  up
} from '../supervisor.js'
import { listWorktrees, worktreeInfo } from '../git.js'
import { agentContext, readAgentFile } from '../agents.js'
import { linkRuleFiles } from '../adapters/link.js'
import { syncAll, syncGlobal, syncProject, unsyncProject } from '../sync.js'
import { cleanProjectArtifacts, listProjectArtifacts } from '../clean.js'
import { serviceStatus } from '../service.js'
import { instance } from '../paths.js'
import { clearHubLog, recordEvent, readHubLogTail } from '../history.js'
import { createActivity } from '../activity.js'
import { assertOpenablePath, openLocalPath } from '../open.js'
import { tailLog } from '../logs.js'
import { listDevices, setDisplay } from '../devices/index.js'
import { claim, release } from '../devices/claims.js'
import { setMonitors } from '../monitors.js'
import { freeSlot, moveToFront, snapshot } from '../queue.js'
import { placeOf, titleOfFolder } from '../sessions.js'
import { createMonitor, staleServers } from '../system.js'
import { createCode, remoteStatus, setRemote, unpair } from '../remote.js'
import { bonjourHost, lanAddress, networkHostFor } from '../net.js'

/** Worktrees, die git kennt, devhub aber noch nicht gestartet hat - damit man sie sieht. */
function pendingWorktreesOf(registry, project) {
  if (project.worktree || !project.adopted || !project.worktrees?.length) return []
  const started = new Set(Object.values(registry.worktrees ?? {}).map((w) => w.path))
  return listWorktrees(project.path)
    .filter((w) => !w.missing && !started.has(w.path))
    .map((w) => ({ path: w.path, branch: w.branch, label: registryStore.worktreeLabel(w) }))
}

const activity = createActivity()
export const monitor = createMonitor({ activity })

export async function systemState() {
  const [now, { projects }] = await Promise.all([monitor.read(), sharedOverview()])
  return { ...now, stale: staleServers(projects) }
}

/** Die Schlange, dazu wo und in welcher Sitzung jeder Lauf entstand. */
async function describedQueue() {
  const { running, waiting } = await snapshot()
  const described = (ticket) => ({ ...ticket, ...placeOf(ticket), memory: monitor.memoryOfRun(ticket) })
  return { running: running.map(described), waiting: waiting.map(described) }
}

async function projectPayload(registry, project) {
  const profiles = []
  if (project.adopted) {
    for (const profile of Object.keys(project.profiles)) {
      const status = await instanceStatus(project, profile, stateStore.get(project.name, profile))
      for (const proc of status.processes) proc.memory = proc.pgid && proc.alive ? monitor.memoryOfGroup(proc.pgid) : 0
      profiles.push({ ...status, since: await sinceOf(status), lastUse: status.state === 'gestoppt' ? null : activity.lastUseOf(project.name, profile, status.startedAt) })
    }
  } else {
    for (const [profile, specs] of Object.entries(project.profiles)) {
      profiles.push({
        project: project.name,
        profile,
        state: 'ohne Port',
        processes: specs.map((spec) => ({ name: spec.name, role: spec.role, runner: spec.runner }))
      })
    }
  }
  return {
    name: project.name,
    displayName: project.displayName ?? project.name,
    title: project.displayName ?? project.name,
    hostLabel: project.hostLabel ?? null,
    suggestedDisplayName: project.suggestedDisplayName ?? null,
    path: project.path,
    slot: project.slot,
    profileSlots: project.profileSlots,
    adopted: project.adopted,
    stack: project.stack,
    source: project.source,
    sources: project.sources ?? {},
    problems: project.problems,
    github: project.github ?? null,
    // Worktree-Instanz: zu welchem Projekt sie gehört. Am Hauptprojekt: die
    // Ordner seiner Worktrees, damit der Mod eine Sitzung darin erkennt, auch
    // bevor sie gestartet wurde.
    worktree: project.worktree ?? null,
    sessionTitle: project.worktree ? titleOfFolder(project.path) : null,
    worktrees: project.worktrees ?? [],
    worktreeData: Boolean(project.worktreeConfig?.daten?.length),
    pendingWorktrees: pendingWorktreesOf(registry, project),
    profiles
  }
}

/** Worktree-Instanzen direkt hinter ihr Projekt - so stehen sie in der Liste darunter. */
function withWorktrees(projects, worktrees) {
  const ordered = []
  for (const project of projects) {
    ordered.push(project, ...worktrees.filter((w) => w.worktree.of === project.name))
  }
  const placed = new Set(ordered)
  return [...ordered, ...worktrees.filter((w) => !placed.has(w))]
}

/**
 * Jede offene Claude-Sitzung fragt alle 5 Sekunden, und eine Übersicht liest dutzende Ordner.
 * Wer gleichzeitig oder kurz danach fragt, bekommt deshalb dieselbe Antwort.
 */
const OVERVIEW_TTL_MS = 2000
let recent = null

export function forgetOverview() {
  recent = null
}

export function sharedOverview() {
  if (recent && Date.now() < recent.until) return recent.answer
  const entry = { until: Infinity, answer: overview() }
  recent = entry
  // Die Frist zählt ab der Antwort: Unter Last dauert das Messen selbst länger.
  entry.answer.then(
    () => (entry.until = Date.now() + OVERVIEW_TTL_MS),
    () => {
      if (recent === entry) recent = null
    }
  )
  return entry.answer
}

export async function overview() {
  await pruneWorktrees()
  const registry = registryStore.load()
  const projects = await Promise.all(
    (() => {
      const all = listProjects(registry)
      return withWorktrees(all, listWorktreeInstances(registry, new Map(all.map((p) => [p.name, p]))))
    })().map((project) =>
      projectPayload(registry, project)
    )
  )

  const running = projects.flatMap((p) => p.profiles).filter((p) => p.state === 'läuft').length
  const partial = projects.flatMap((p) => p.profiles).filter((p) => p.state === 'teilweise').length
  const conflicts = projects
    .flatMap((p) => p.profiles.flatMap((profile) => profile.processes.map((proc) => ({ ...proc, project: p.name, profile: profile.profile }))))
    .filter((proc) => proc.foreign)
  const memory = projects
    .flatMap((p) => p.profiles.flatMap((profile) => profile.processes))
    .reduce((sum, proc) => sum + (proc.memory ?? 0), 0)

  return {
    hub: {
      port: registry.settings.hubPort,
      instance,
      domainSuffix: registry.settings.domainSuffix,
      network: { access: Boolean(registry.settings.networkAccess), host: networkHostFor(registry.settings) },
      editor: registry.settings.editor ?? 'cursor',
      service: serviceStatus(),
      roots: registry.settings.roots
    },
    summary: {
      total: projects.filter((p) => !p.worktree).length,
      adopted: projects.filter((p) => p.adopted && !p.worktree).length,
      worktrees: projects.filter((p) => p.worktree).length,
      running,
      partial,
      memory,
      conflicts: conflicts.length
    },
    conflicts,
    queue: await describedQueue(),
    projects
  }
}

/**
 * Wer über die Oberfläche schaltet, hat keinen Ordner. Er gilt als eigener Besitzer, damit
 * er eine Sitzung nicht stört, ohne es zu merken: Der Hub antwortet mit 409, `force` übergeht das.
 */
const deviceCaller = (body) => ({
  owner: typeof body.owner === 'string' && body.owner ? body.owner : 'devhub-Oberfläche',
  force: body.force === true
})

async function deviceById(id) {
  // Nur Android wird geschaltet; für eine Belegung zählt auch ein iPhone.
  const device =
    (await listDevices({ apple: false })).find((d) => d.id === id) ?? (await listDevices()).find((d) => d.id === id)
  if (!device) throw Object.assign(new Error(`Kein Gerät ${id}`), { status: 404 })
  return device
}

export const routes = [
  {
    method: 'GET',
    pattern: /^\/api\/devices$/,
    // `apple=0` antwortet sofort; iPhone und iPad brauchen nach einer Pause viele Sekunden.
    handler: async (_req, _params, query) => ({ devices: await listDevices({ apple: query.get('apple') !== '0' }) })
  },
  {
    method: 'POST',
    pattern: /^\/api\/devices\/([^/]+)\/display$/,
    handler: async (_req, [id], _query, body) => ({
      display: await setDisplay(await deviceById(id), body.display, deviceCaller(body))
    })
  },
  {
    method: 'POST',
    pattern: /^\/api\/devices\/([^/]+)\/claim$/,
    handler: async (_req, [id], _query, body) => ({
      claim: await claim(await deviceById(id), {
        ...deviceCaller(body),
        note: String(body.note ?? ''),
        session: typeof body.session === 'string' ? body.session : null,
        hours: Number(body.hours ?? 2)
      })
    })
  },
  {
    method: 'POST',
    pattern: /^\/api\/devices\/([^/]+)\/release$/,
    handler: async (_req, [id], _query, body) => {
      await release(await deviceById(id), deviceCaller(body))
      return { claim: null }
    }
  },
  {
    method: 'GET',
    pattern: /^\/api\/system$/,
    handler: async () => systemState()
  },
  {
    method: 'GET',
    pattern: /^\/api\/queue$/,
    handler: async () => describedQueue()
  },
  {
    method: 'POST',
    pattern: /^\/api\/queue\/([^/]+)\/first$/,
    handler: async (_req, [id]) => moveToFront(id)
  },
  {
    method: 'POST',
    pattern: /^\/api\/queue\/([^/]+)\/free$/,
    handler: async (_req, [id]) => freeSlot(id)
  },
  {
    method: 'GET',
    pattern: /^\/api\/remote$/,
    handler: async () => remoteStatus()
  },
  {
    method: 'POST',
    pattern: /^\/api\/remote$/,
    handler: async (_req, _params, _query, body) => {
      await setRemote(body.enabled === true)
      return remoteStatus()
    }
  },
  {
    method: 'POST',
    pattern: /^\/api\/remote\/code$/,
    handler: async () => ({ code: await createCode(), ...remoteStatus() })
  },
  {
    method: 'POST',
    pattern: /^\/api\/remote\/devices\/([^/]+)\/unpair$/,
    handler: async (_req, [id]) => {
      await unpair(id)
      return remoteStatus()
    }
  },
  {
    method: 'POST',
    pattern: /^\/api\/monitors$/,
    handler: async (_req, _params, _query, body) => {
      await setMonitors(body.display === 'on', { delayMs: 1500 })
      return {}
    }
  },
  {
    method: 'GET',
    pattern: /^\/api\/overview$/,
    handler: async () => sharedOverview()
  },
  {
    method: 'GET',
    pattern: /^\/api\/projects\/([^/]+)$/,
    handler: async (_req, [name]) => {
      const registry = registryStore.load()
      const project = describeProject(registry, name)
      if (!project) throw Object.assign(new Error(`${name} ist unbekannt`), { status: 404 })
      return projectPayload(registry, project)
    }
  },
  {
    method: 'POST',
    pattern: /^\/api\/projects\/([^/]+)\/up$/,
    handler: async (_req, [name], _query, body) => up(name, { profile: body.profile ?? 'default', data: Boolean(body.data) })
  },
  {
    // Ein Worktree, den der Hub noch nicht kennt, hat noch keinen Namen - der Pfad nimmt ihn auf.
    method: 'POST',
    pattern: /^\/api\/worktrees\/up$/,
    handler: async (_req, _params, _query, body) => {
      // Relativ hieße: relativ zum Arbeitsordner des Hubs - nie gemeint.
      const info = typeof body.path === 'string' && isAbsolute(body.path) ? worktreeInfo(body.path) : null
      if (!info?.isWorktree) throw Object.assign(new Error(`${body.path ?? '?'} ist kein Git-Worktree`), { status: 400 })
      await pruneWorktrees()
      const name = await registerWorktree(info)
      return { name, ...(await up(name, { data: Boolean(body.data) })) }
    }
  },
  {
    method: 'POST',
    pattern: /^\/api\/projects\/([^/]+)\/down$/,
    handler: async (_req, [name], _query, body) => down(name, { profile: body.profile ?? 'default' })
  },
  {
    method: 'POST',
    pattern: /^\/api\/projects\/([^/]+)\/restart$/,
    handler: async (_req, [name], _query, body) => restart(name, { profile: body.profile ?? 'default' })
  },
  {
    method: 'POST',
    pattern: /^\/api\/projects\/([^/]+)\/adopt$/,
    handler: async (_req, [name], _query, body) => {
      const registry = registryStore.load()
      const found = scanRoots(registry.settings.roots).find((p) => p.name === name)
      if (!found) throw Object.assign(new Error(`${name} liegt in keinem Wurzelverzeichnis`), { status: 404 })
      if (body.profile) {
        const slot = registryStore.setProfileSlot(registry, name, body.profile, body.slot)
        registryStore.save(registry)
        return { name, profile: body.profile, slot }
      }
      const entry = registryStore.addProject(registry, {
        name,
        path: found.path,
        slot: body.slot,
        displayName: body.displayName ?? body.title
      })
      if (!entry.displayName) {
        const suggested = describeProject(registry, name)?.suggestedDisplayName
        if (suggested && suggested !== name) registryStore.setDisplayName(registry, name, suggested)
      }
      registryStore.save(registry)
      return { name, slot: entry.slot, displayName: registryStore.displayNameOf(registry, name) ?? name }
    }
  },
  {
    method: 'GET',
    pattern: /^\/api\/projects\/([^/]+)\/artifacts$/,
    handler: async (_req, [name]) => {
      const registry = registryStore.load()
      const project = describeProject(registry, name)
      if (!project) throw Object.assign(new Error(`${name} ist unbekannt`), { status: 404 })
      const artifacts = listProjectArtifacts(project.path)
      return { project: name, path: project.path, ...artifacts }
    }
  },
  {
    method: 'POST',
    pattern: /^\/api\/projects\/([^/]+)\/forget$/,
    handler: async (_req, [name], _query, body) => {
      const registry = registryStore.load()
      if (registry.worktrees[name]) {
        await down(name)
        await registryStore.withLock(async () => {
          const fresh = registryStore.load()
          registryStore.removeWorktree(fresh, name)
          registryStore.save(fresh, { worktrees: true })
        })
        recordEvent({ type: 'forget', project: name, summary: 'Worktree-Platz freigegeben', lines: [] })
        return { name, removed: true }
      }
      const entry = registry.projects[name]
      if (!entry) {
        throw Object.assign(new Error(`${name} ist nicht aufgenommen`), { status: 404 })
      }
      const slot = entry.slot
      const projectPath = entry.path
      const unsync = body.unsync === undefined ? true : Boolean(body.unsync)
      const cleanDeps = Boolean(body.cleanDeps ?? body.depsLoeschen)
      const files = unsync ? unsyncProject(registry, name) : { changes: [], log: [] }
      const clean = cleanDeps ? cleanProjectArtifacts(projectPath) : { removed: [] }
      const removed = registryStore.removeProject(registry, name)
      registryStore.save(registry)
      const changed = (files.changes ?? []).filter((c) => c.changed)
      recordEvent({
        type: 'forget',
        project: name,
        summary: `Slot ${slot} entfernt · ${changed.length} Dateiänderung${changed.length === 1 ? '' : 'en'}`,
        lines: [
          `Slot ${slot} bleibt gesperrt`,
          ...changed.map((c) => `${c.action ?? 'geändert'}: ${c.file}`),
          ...(clean.removed ?? []).map((r) => `gelöscht: ${r.name}`)
        ]
      })
      return {
        name,
        removed,
        slot,
        slotHinweis: `Slot ${slot} bleibt gesperrt und wird nicht neu vergeben`,
        unsync: files,
        clean
      }
    }
  },
  {
    method: 'POST',
    pattern: /^\/api\/projects\/([^/]+)\/display-name$/,
    handler: async (_req, [name], _query, body) => {
      const registry = registryStore.load()
      const project = describeProject(registry, name)
      if (!project) throw Object.assign(new Error(`${name} ist unbekannt`), { status: 404 })
      const displayName = registryStore.setDisplayName(registry, name, body.displayName ?? body.title ?? '')
      registryStore.save(registry)
      const resolved = displayName ?? describeProject(registry, name).displayName
      return { name, displayName: resolved, title: resolved }
    }
  },
  {
    method: 'GET',
    pattern: /^\/api\/projects\/([^/]+)\/agents$/,
    handler: async (_req, [name], query) => {
      const registry = registryStore.load()
      const project = describeProject(registry, name)
      if (!project) throw Object.assign(new Error(`${name} ist unbekannt`), { status: 404 })
      const includeGlobal = query.get('global') !== '0' && registry.settings.showGlobalAgentContext
      return { name, path: project.path, ...agentContext(project.path, { includeGlobal }) }
    }
  },
  {
    method: 'GET',
    pattern: /^\/api\/projects\/([^/]+)\/agents\/file$/,
    handler: async (_req, [name], query) => {
      const registry = registryStore.load()
      const project = describeProject(registry, name)
      if (!project) throw Object.assign(new Error(`${name} ist unbekannt`), { status: 404 })
      const file = query.get('path')
      if (!file) throw Object.assign(new Error('Parameter "path" fehlt'), { status: 400 })
      return readAgentFile(project.path, resolve(file), {
        includeGlobal: registry.settings.showGlobalAgentContext
      })
    }
  },
  {
    method: 'POST',
    pattern: /^\/api\/projects\/([^/]+)\/link$/,
    handler: async (_req, [name], _query, body) => {
      const registry = registryStore.load()
      const project = describeProject(registry, name)
      if (!project) throw Object.assign(new Error(`${name} ist unbekannt`), { status: 404 })
      const result = linkRuleFiles(project.path, { direction: body.direction, dryRun: Boolean(body.dryRun) })
      if (!result.changed) throw Object.assign(new Error(result.message), { status: 409 })
      return result
    }
  },
  {
    method: 'GET',
    pattern: /^\/api\/projects\/([^/]+)\/logs$/,
    handler: async (_req, [name], query) => {
      const profile = query.get('profile') ?? 'default'
      const registry = registryStore.load()
      const project = describeProject(registry, name)
      const specs = project?.profiles[profile] ?? []
      const proc = query.get('process') ?? specs[0]?.name
      // Name und Prozess landen im Dateinamen - nur, was das Projekt wirklich hat.
      if (!proc || !specs.some((s) => s.name === proc)) {
        throw Object.assign(new Error('Kein solcher Prozess'), { status: 404 })
      }
      const file = logFileFor(name, profile, proc)
      return {
        project: name,
        profile,
        process: proc,
        file,
        processes: specs.map((s) => s.name),
        lines: tailLog(file, Number(query.get('lines') ?? 300))
      }
    }
  },
  {
    method: 'POST',
    pattern: /^\/api\/sync$/,
    handler: async (_req, _params, _query, body) => {
      const registry = registryStore.load()
      const results = body.project
        ? [syncProject(registry, body.project, { dryRun: Boolean(body.dryRun) })]
        : syncAll(registry, { dryRun: Boolean(body.dryRun) })
      const global = body.global ? syncGlobal({ dryRun: Boolean(body.dryRun), withHook: Boolean(body.hook), withMod: body.mod !== false }) : []
      if (!body.dryRun) {
        const changed = [...results.flatMap((r) => r.changes ?? []), ...global].filter((c) => c.changed)
        recordEvent({
          type: 'sync',
          project: body.project ?? (body.global ? 'global' : 'alle'),
          summary: `${changed.length} Datei${changed.length === 1 ? '' : 'en'} geändert`,
          lines: changed.map((c) => `${c.action ?? 'geändert'}: ${c.file}`)
        })
      }
      return { results, global }
    }
  },
  {
    method: 'GET',
    pattern: /^\/api\/hub-log$/,
    handler: async (_req, _params, query) => readHubLogTail(Number(query.get('lines') ?? 200))
  },
  {
    method: 'DELETE',
    pattern: /^\/api\/hub-log$/,
    handler: async () => clearHubLog()
  },
  {
    method: 'POST',
    pattern: /^\/api\/down-all$/,
    handler: async () => ({ stopped: await downAll() })
  },
  {
    method: 'POST',
    pattern: /^\/api\/open$/,
    handler: async (_req, _params, _query, body) => {
      const registry = registryStore.load()
      if (body.url) {
        // `open` mit einem Dateipfad oder file:// führte ein Programm aus - nur Web-Adressen.
        if (!/^https?:\/\//i.test(String(body.url))) {
          throw Object.assign(new Error('Nur http(s)-Adressen lassen sich öffnen'), { status: 400 })
        }
        spawn('open', [body.url], { detached: true, stdio: 'ignore' }).unref()
        return { opened: body.url }
      }
      if (body.path) {
        const target = assertOpenablePath(registry, body.path)
        return openLocalPath(target, {
          finder: Boolean(body.finder),
          editor: registry.settings.editor ?? 'cursor'
        })
      }
      const project = describeProject(registry, body.project)
      if (!project) throw Object.assign(new Error('Unbekanntes Projekt'), { status: 404 })
      return openLocalPath(project.path, { finder: Boolean(body.finder), folder: true, editor: registry.settings.editor ?? 'cursor' })
    }
  },
  {
    method: 'GET',
    pattern: /^\/api\/health$/,
    handler: async () => ({ ok: true, instance, time: new Date().toISOString() })
  },
  {
    method: 'GET',
    pattern: /^\/api\/settings$/,
    handler: async () => {
      const registry = registryStore.load()
      // Gemessen statt gespeichert: die Oberfläche soll zeigen, was gerade gilt.
      return {
        ...registryStore.publicSettings(registry.settings),
        networkAddress: lanAddress(),
        bonjourHost: await bonjourHost()
      }
    }
  },
  {
    method: 'POST',
    pattern: /^\/api\/settings$/,
    handler: async (_req, _params, _query, body) => {
      const registry = registryStore.load()
      const { settings, warnings } = registryStore.applySettingsPatch(registry, body ?? {})
      registryStore.save(registry)
      recordEvent({
        type: 'settings',
        project: 'hub',
        summary: 'Einstellungen gespeichert',
        lines: [
          `Wurzeln: ${settings.roots.join(', ')}`,
          `Hub-Port ${settings.hubPort} · ${settings.domainSuffix}`,
          `Netzwerk-Freigabe: ${settings.networkAccess ? `an (${networkHostFor(settings) ?? 'keine Adresse gefunden'})` : 'aus'}`,
          `Editor ${settings.editor}`,
          `Agent-Kontext global: ${settings.showGlobalAgentContext ? 'an' : 'aus'}`,
          `Timeout ${Math.round(settings.readyTimeoutMs / 1000)}s`,
          ...warnings
        ]
      })
      return { settings, warnings }
    }
  }
]
