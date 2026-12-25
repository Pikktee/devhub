import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { basename, isAbsolute, join, normalize, sep } from 'node:path'
import { readJson } from './util/json.js'
import { portFor, slugifyLabel, urlForRole, worktreePortFor } from './ports.js'
import { BIND_ALL, networkUrlFor } from './net.js'
import { repoRoot } from './paths.js'
import { githubInfoFor, listWorktrees, realPath, worktreeInfo } from './git.js'

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.next', '.venv', '__pycache__'])
const SUBDIR_CANDIDATES = ['web', 'app', 'frontend', 'client', 'site', 'landing', 'ui']
const COMPOSE_FILES = ['docker-compose.yml', 'docker-compose.yaml', 'compose.yml', 'compose.yaml']

/** Vite und Verwandte akzeptieren `--strictPort`; Next kennt es nicht und weicht
 *  immer aus - dort muss der Hub nach dem Start selbst nachsehen. */
const STRICT_PORT_FRAMEWORKS = new Set(['vite', 'astro', 'nuxt', 'svelte-kit'])

export function packageManagerFor(dir) {
  if (existsSync(join(dir, 'pnpm-lock.yaml'))) return 'pnpm'
  if (existsSync(join(dir, 'yarn.lock'))) return 'yarn'
  if (existsSync(join(dir, 'bun.lockb')) || existsSync(join(dir, 'bun.lock'))) return 'bun'
  return 'npm'
}

function frameworkFor(pkg) {
  const deps = { ...(pkg?.dependencies ?? {}), ...(pkg?.devDependencies ?? {}) }
  if (deps.next) return 'next'
  if (deps.nuxt) return 'nuxt'
  if (deps.astro) return 'astro'
  if (deps['@sveltejs/kit']) return 'svelte-kit'
  if (deps.remotion || deps['@remotion/cli']) return 'remotion'
  if (deps.vite) return 'vite'
  if (deps['react-scripts']) return 'cra'
  return pkg ? 'node' : null
}

/**
 * Ohne Host-Flag lauschen Vite und Verwandte nur auf Loopback - aus dem LAN
 * kommt dann niemand an. Next kennt `--host` nicht, dort heißt es `--hostname`;
 * alles Übrige liest die Umgebungsvariable HOST.
 */
function hostArgsFor(framework) {
  if (framework === 'next') return ['--hostname', BIND_ALL]
  if (['vite', 'astro', 'nuxt', 'svelte-kit'].includes(framework)) return ['--host', BIND_ALL]
  return []
}

function composeFileIn(dir) {
  return COMPOSE_FILES.map((f) => join(dir, f)).find((f) => existsSync(f))
}

const lastPackage = new Map()
/**
 * Eine Sitzung schreibt gerade daran, oder ein Merge ist offen: Dann gilt der letzte lesbare Stand.
 * Sonst nähme eine einzige kaputte Datei allen Projekten die Übersicht.
 */
function readPackage(file) {
  try {
    const pkg = readJson(file, null)
    lastPackage.set(file, pkg)
    return pkg
  } catch {
    return lastPackage.get(file) ?? null
  }
}

function hasPythonMarkers(dir) {
  if (existsSync(join(dir, 'requirements.txt')) || existsSync(join(dir, 'pyproject.toml'))) return true
  try {
    return readdirSync(dir).some((f) => f.endsWith('.py'))
  } catch {
    return false
  }
}

/** Wo liegt das Startskript? Etliche Projekte haben es in `web/` oder `landing/`
 *  - die bestehenden launch.json belegen das mit ihren `--prefix`-Aufrufen. */
function findNodeDir(dir) {
  const rootPkg = readPackage(join(dir, 'package.json'))
  if (rootPkg?.scripts?.dev || rootPkg?.scripts?.start) return { dir, pkg: rootPkg, rel: '.' }
  for (const sub of SUBDIR_CANDIDATES) {
    const pkg = readPackage(join(dir, sub, 'package.json'))
    if (pkg?.scripts?.dev || pkg?.scripts?.start) return { dir: join(dir, sub), pkg, rel: sub }
  }
  return rootPkg ? { dir, pkg: rootPkg, rel: '.' } : null
}

export function detectStack(dir) {
  const node = findNodeDir(dir)
  const compose = composeFileIn(dir)
  const python = hasPythonMarkers(dir)
  const staticIndex = existsSync(join(dir, 'index.html'))

  if (node?.pkg) {
    const framework = frameworkFor(node.pkg)
    return {
      kind: 'node',
      framework,
      packageManager: packageManagerFor(node.dir),
      workdir: node.rel,
      script: node.pkg.scripts?.dev ? 'dev' : node.pkg.scripts?.start ? 'start' : null,
      alsoCompose: Boolean(compose)
    }
  }
  if (compose) return { kind: 'compose', framework: 'compose', composeFile: basename(compose) }
  if (python) return { kind: 'python', framework: 'python' }
  if (staticIndex) return { kind: 'static', framework: 'static' }
  return { kind: 'unknown', framework: null }
}

function normalizeSpec(raw, index) {
  const role = raw.role ?? raw.rolle ?? (index === 0 ? 'frontend' : 'backend')
  return {
    name: raw.name ?? (role === 'frontend' ? 'web' : 'api'),
    runner: raw.runner ?? 'process',
    role,
    cwd: raw.cwd ?? '.',
    env: raw.env ?? {},
    cmd: raw.cmd ?? [],
    dir: raw.dir,
    composeFile: raw.composeFile ?? raw.compose,
    service: raw.service,
    healthPath: raw.healthPath ?? '/',
    readyTimeoutMs: raw.readyTimeoutMs,
    paths: Array.isArray(raw.paths ?? raw.pfade) ? (raw.paths ?? raw.pfade) : undefined
  }
}

/** Bevorzugt `devhub.json`; `dev.json` bleibt als Legacy-Fallback. */
function findDevhubConfigFile(dir) {
  const preferred = join(dir, 'devhub.json')
  if (existsSync(preferred)) return preferred
  const legacy = join(dir, 'dev.json')
  if (existsSync(legacy)) return legacy
  return null
}

const DEVJSON_KEYS = new Set(['$schema', 'profiles', 'profile', 'displayName', 'title', 'name', 'worktree'])
const WORKTREE_KEYS = new Set(['daten', 'data', 'env'])

/** Der Plan schreibt `profile`/`rolle`, englische Schlüssel sind ebenso erlaubt -
 *  eine Datei, die schon existiert, soll nicht an einer Vokabel scheitern.
 *  `profiles` ist optional: eine Datei ohne Profile ergänzt nur (Titel, Worktree),
 *  die Profile werden dann weiter abgeleitet. */
export function readDevJson(dir) {
  const file = findDevhubConfigFile(dir)
  if (!file) return null
  const raw = readJson(file)
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`${file}: erwartet ein Objekt`)
  const name = basename(file)
  // Ein Tippfehler wie `worktre` soll auffallen, statt still nichts zu bewirken.
  const warnings = Object.keys(raw)
    .filter((key) => !DEVJSON_KEYS.has(key))
    .map((key) => `${name}: unbekannter Schlüssel "${key}" wird ignoriert`)

  const profilesRaw = raw.profiles ?? raw.profile
  if (profilesRaw !== undefined && (!profilesRaw || typeof profilesRaw !== 'object' || Array.isArray(profilesRaw))) {
    throw new Error(`${file}: "profiles" muss ein Objekt sein`)
  }
  const profiles = {}
  for (const [profile, specs] of Object.entries(profilesRaw ?? {})) {
    if (!Array.isArray(specs)) throw new Error(`${file}: Profil "${profile}" muss eine Liste sein`)
    profiles[profile] = specs.map(normalizeSpec)
  }

  let worktree = null
  if (raw.worktree !== undefined) {
    if (!raw.worktree || typeof raw.worktree !== 'object' || Array.isArray(raw.worktree)) {
      throw new Error(`${file}: "worktree" muss ein Objekt sein`)
    }
    for (const key of Object.keys(raw.worktree)) {
      if (!WORKTREE_KEYS.has(key)) warnings.push(`${name}: unbekannter Schlüssel "worktree.${key}" wird ignoriert`)
    }
    const daten = raw.worktree.daten ?? raw.worktree.data ?? []
    if (!Array.isArray(daten) || daten.some((d) => typeof d !== 'string')) {
      throw new Error(`${file}: "worktree.daten" muss eine Liste von Pfaden sein`)
    }
    const env = raw.worktree.env ?? {}
    if (typeof env !== 'object' || Array.isArray(env)) throw new Error(`${file}: "worktree.env" muss ein Objekt sein`)
    worktree = { daten, env }
  }

  return { profiles, worktree, warnings, file }
}

/**
 * Abgeleitete Profile sind die Grundlage, ein Profil aus devhub.json ersetzt nur
 * das gleichnamige. Wer ein Profil `smoke` einträgt, verliert so nicht still das
 * abgeleitete `default`.
 */
function mergedProfiles(dir, stack, { network, problems }) {
  let devJson = null
  try {
    devJson = readDevJson(dir)
  } catch (err) {
    problems.push(err.message)
  }
  problems.push(...(devJson?.warnings ?? []))

  const inferred = inferProfiles(dir, stack, { network }) ?? {}
  const profiles = {}
  const sources = {}
  for (const [profile, specs] of Object.entries(inferred)) {
    profiles[profile] = specs
    sources[profile] = 'abgeleitet'
  }
  for (const [profile, specs] of Object.entries(devJson?.profiles ?? {})) {
    profiles[profile] = specs
    sources[profile] = basename(devJson.file)
  }
  const distinct = [...new Set(Object.values(sources))]
  const source = distinct.length ? distinct.join(' + ') : 'unbekannt'
  return { profiles, sources, source, devJson }
}

/**
 * Script-Args an den Paketmanager. npm/yarn brauchen `--` als Trenner; pnpm
 * reicht alles nach dem Script-Namen durch - ein zusätzliches `--` landet im
 * Kindprozess. Next sieht dann `dev -- --port` und nimmt `--port` als Verzeichnis.
 */
function packageRunCmd(packageManager, script, args) {
  if (packageManager === 'pnpm') {
    return [packageManager, 'run', script, ...args]
  }
  return [packageManager, 'run', script, '--', ...args]
}

/**
 * `npx serve public -l 3000` - Vercel-serve kennt kein `--port`; an `npm run`
 * angehängt crasht es. Stattdessen liefert der Hub den Ordner selbst aus.
 */
function servePublicDir(scriptBody) {
  if (!scriptBody || typeof scriptBody !== 'string') return null
  if (!/(?:^|[\s/])serve(?:@|\s|$)/.test(scriptBody)) return null
  const tokens = scriptBody.trim().split(/\s+/).filter(Boolean)
  const idx = tokens.findIndex((t) => t === 'serve' || t.startsWith('serve@'))
  if (idx < 0) return null
  const next = tokens[idx + 1]
  if (next && !next.startsWith('-')) return next
  return '.'
}

/** Node-API unter server/ (Maptale) oder uv-start neben web/ (Schnappster). */
function inferApiSpec(dir, { network = false } = {}) {
  const bindEnv = network ? { HOST: BIND_ALL } : {}
  const serverPkg = readPackage(join(dir, 'server', 'package.json'))
  if (serverPkg?.scripts?.dev || serverPkg?.scripts?.start) {
    const script = serverPkg.scripts.dev ? 'dev' : 'start'
    const pm = packageManagerFor(join(dir, 'server'))
    return normalizeSpec({
      name: 'api',
      role: 'backend',
      cwd: 'server',
      env: { PORT: '{port}', ...bindEnv },
      cmd: [pm, 'run', script]
    })
  }

  // Python-API am Root, Frontend in web/ - `uv run start --prod` startet nur die API.
  if (
    existsSync(join(dir, 'pyproject.toml')) &&
    existsSync(join(dir, 'web', 'package.json')) &&
    (existsSync(join(dir, 'uv.lock')) || existsSync(join(dir, '.venv')))
  ) {
    return normalizeSpec({
      name: 'api',
      role: 'backend',
      cwd: '.',
      env: bindEnv,
      cmd: ['uv', 'run', 'start', '--prod', '--skip-tests', '--port', '{port}']
    })
  }

  return null
}

function inferProfiles(dir, stack, { network = false } = {}) {
  if (stack.kind === 'node' && stack.script) {
    const node = findNodeDir(dir)
    const scriptBody = node?.pkg?.scripts?.[stack.script]
    const serveDir = servePublicDir(scriptBody)
    if (serveDir) {
      const rel =
        stack.workdir && stack.workdir !== '.' ? join(stack.workdir, serveDir) : serveDir
      return {
        default: [
          normalizeSpec({
            name: 'web',
            role: 'frontend',
            runner: 'static',
            env: network ? { HOST: BIND_ALL } : {},
            dir: rel
          })
        ]
      }
    }

    const api = inferApiSpec(dir, { network })
    const strict = STRICT_PORT_FRAMEWORKS.has(stack.framework)
    const portArgs = ['--port', '{port}']
    if (strict) portArgs.push('--strictPort')
    if (network) portArgs.push(...hostArgsFor(stack.framework))
    const cmd = packageRunCmd(stack.packageManager, stack.script, portArgs)

    // Frontend kennt die API-Adresse oft fest (8787/8000) - auf den Slot umbiegen.
    // {backendUrl} statt fester Loopback-Adresse: im Netzmodus läuft die Seite in
    // einem fremden Browser, für den 127.0.0.1 das eigene Gerät wäre.
    const frontendEnv = { PORT: '{port}' }
    if (network) frontendEnv.HOST = BIND_ALL
    if (api) {
      frontendEnv.MAPTALE_API = '{backendUrl}'
      frontendEnv.NEXT_PUBLIC_API_URL = '{backendUrl}'
    }

    const web = normalizeSpec({
      name: 'web',
      role: 'frontend',
      cwd: stack.workdir,
      env: frontendEnv,
      cmd
    })

    // Anzeige: Frontend zuerst (Übersicht/Adresse). Startreihenfolge steuert der Supervisor.
    return { default: api ? [web, api] : [web] }
  }
  if (stack.kind === 'compose') {
    return {
      default: [
        normalizeSpec({ name: 'stack', runner: 'compose', role: 'frontend', composeFile: stack.composeFile })
      ]
    }
  }
  if (stack.kind === 'static') {
    return {
      default: [
        normalizeSpec({ name: 'web', runner: 'static', role: 'frontend', env: network ? { HOST: BIND_ALL } : {}, dir: '.' })
      ]
    }
  }
  if (stack.kind === 'python') {
    return inferPythonProfiles(dir, { network })
  }
  return null
}

/** Flask/FastAPI-übliche Einstiege: app.py liest oft PORT aus der Umgebung. */
const PYTHON_ENTRYPOINTS = ['app.py', 'main.py', 'server.py', 'wsgi.py']

function pythonInterpreter(dir) {
  for (const rel of ['.venv/bin/python', 'venv/bin/python']) {
    if (existsSync(join(dir, rel))) return rel
  }
  return 'python3'
}

function hasPythonVenv(dir) {
  return existsSync(join(dir, '.venv', 'bin', 'python')) || existsSync(join(dir, 'venv', 'bin', 'python'))
}

function inferPythonProfiles(dir, { network = false } = {}) {
  const entry = PYTHON_ENTRYPOINTS.find((name) => existsSync(join(dir, name)))
  if (!entry) return null
  return {
    default: [
      normalizeSpec({
        name: 'web',
        role: 'frontend',
        cwd: '.',
        env: { PORT: '{port}', ...(network ? { HOST: BIND_ALL } : {}) },
        cmd: [pythonInterpreter(dir), entry]
      })
    ]
  }
}

/**
 * „Kein Startkommando gefunden" stimmt formal, hilft aber niemandem: die
 * meisten dieser Ordner sollen gar keinen Server haben. Drei Fälle, drei Sätze.
 */
function diagnose(dir, stack) {
  if (stack.kind === 'python') {
    return 'Python-Projekt ohne erkennbaren Einstieg (app.py/main.py) - Startkommando in devhub.json festlegen'
  }

  let unterprojekte = []
  try {
    unterprojekte = readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.') && !SKIP_DIRS.has(entry.name))
      .filter((entry) => detectStack(join(dir, entry.name)).kind !== 'unknown')
      .map((entry) => entry.name)
  } catch {
    /* nicht lesbar - dann eben ohne */
  }

  if (unterprojekte.length >= 2) {
    return `Sammelordner mit ${unterprojekte.length} Unterprojekten - einzeln aufnehmen, z. B. "devhub adopt ${basename(dir)}/${unterprojekte[0]}"`
  }
  if (unterprojekte.length === 1) {
    return `Startbares liegt in ${unterprojekte[0]}/ - "devhub adopt ${basename(dir)}/${unterprojekte[0]}"`
  }
  return 'Kein Server erkennbar - falls doch einer laufen soll, devhub.json anlegen'
}

export function scanRoots(roots) {
  const found = []
  for (const root of roots) {
    let entries = []
    try {
      entries = readdirSync(root, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) continue
      const path = join(root, entry.name)
      if (path === repoRoot) continue // der Hub verwaltet sich nicht selbst
      found.push({ name: entry.name, path })
    }
  }
  return found.sort((a, b) => a.name.localeCompare(b.name, 'de'))
}

function firstMarkdownHeading(file) {
  if (!existsSync(file)) return null
  try {
    const match = readFileSync(file, 'utf8').match(/^#\s+(.+?)\s*$/m)
    const title = match?.[1]?.trim()
    return title || null
  } catch {
    return null
  }
}

/** Scoped npm-IDs und Scaffold-Reste sind keine Produktnamen. */
function humanPackageName(name) {
  if (!name || typeof name !== 'string') return null
  const trimmed = name.trim()
  if (!trimmed || trimmed.startsWith('@') || trimmed.includes('/')) return null
  if (isScaffoldPackageName(trimmed)) return null
  return trimmed
}

/** Typische Create-*-App / Vite-Platzhalter - oft unverändert im Repo. */
function isScaffoldPackageName(name) {
  if (!name || typeof name !== 'string') return true
  const lower = name.trim().toLowerCase()
  if (!lower) return true
  const banned = new Set([
    'react-example',
    'react-app',
    'my-app',
    'my-react-app',
    'vite-project',
    'vite-react',
    'vite-react-typescript',
    'vite-react-ts',
    'vite-app',
    'next-app',
    'create-next-app',
    'untitled',
    'project',
    'app',
    'website',
    'frontend',
    'backend',
    'client',
    'server',
    'web',
    'example',
    'template',
    'demo',
    'sample',
    'test'
  ])
  if (banned.has(lower)) return true
  if (/^(create|example|sample|demo|test)-/.test(lower)) return true
  if (/-(example|template|starter|demo)$/.test(lower)) return true
  return false
}

function titleFromDevJson(dir) {
  const file = findDevhubConfigFile(dir)
  let raw = null
  try {
    raw = file ? readJson(file, null) : null
  } catch {
    /* Dass devhub.json kaputt ist, steht schon bei den Problemen des Projekts. */
  }
  if (!raw || typeof raw !== 'object') return null
  for (const key of ['displayName', 'title']) {
    if (typeof raw[key] === 'string' && raw[key].trim()) return raw[key].trim()
  }
  // Top-Level-`name` nur, wenn es vom Ordner abweicht - sonst ist es oft nur der Slug.
  if (typeof raw.name === 'string' && raw.name.trim() && raw.name.trim() !== basename(dir)) {
    return raw.name.trim()
  }
  return null
}

/** Dateinamen und Meta-Titel sind keine Produktnamen (häufig `# CLAUDE.md`). */
function isMetaTitle(title, { fileBase, dirBase } = {}) {
  if (!title || typeof title !== 'string') return true
  const t = title.trim()
  if (!t) return true
  const lower = t.toLowerCase()
  const banned = new Set([
    'claude.md',
    'agents.md',
    'readme.md',
    'readme',
    'claude',
    'agents',
    'changelog',
    'license',
    'contributing'
  ])
  if (banned.has(lower)) return true
  if (isScaffoldPackageName(t)) return true
  if (fileBase && lower === fileBase.toLowerCase()) return true
  if (dirBase && lower === `${dirBase.toLowerCase()}.md`) return true
  return false
}

/** „KI-Duell – Proxy …“ → „KI-Duell“; Untertitel nach Bindestrich/Gedankenstrich weglassen. */
function primaryHeading(title) {
  const parts = title.split(/\s+(?:[\u2013\u2014]|-)\s+/)
  if (parts.length < 2) return title
  const head = parts[0].trim()
  if (head.length >= 2 && head.length <= 48) return head
  return title
}

function titleFromReadme(dir) {
  const file = join(dir, 'README.md')
  const heading = firstMarkdownHeading(file)
  if (!heading || isMetaTitle(heading, { fileBase: 'README.md', dirBase: basename(dir) })) return null
  return primaryHeading(heading)
}

/**
 * Ableitung ohne Erfindung: nur Quellen, die das Projekt selbst benennt.
 * Expliziter Registry-Eintrag hat Vorrang (siehe describeProject).
 * CLAUDE.md/AGENTS.md bewusst nicht - deren H1 ist oft nur der Dateiname.
 * README vor package.json: npm-Namen sind oft Scaffold-Reste („react-example“).
 */
export function suggestDisplayName(dir) {
  const fromDev = titleFromDevJson(dir)
  if (fromDev && !isMetaTitle(fromDev, { dirBase: basename(dir) })) return fromDev

  const fromReadme = titleFromReadme(dir)
  if (fromReadme) return fromReadme

  const node = findNodeDir(dir)
  const pkgName = humanPackageName(node?.pkg?.name)
  if (pkgName) return pkgName

  return null
}

export function resolveProject(registry, name) {
  const entry = registry.projects[name]
  if (entry) return { name, path: entry.path, slot: entry.slot, profileSlots: entry.profileSlots ?? {}, adopted: true }
  const hit = scanRoots(registry.settings.roots).find((p) => p.name === name)
  if (!hit) return null
  return { name, path: hit.path, slot: undefined, profileSlots: {}, adopted: false }
}

/** Ordner → Projektname, vorab mit echten Pfaden: wer viele Ordner nachschlägt,
 *  liest die Wurzeln so nur einmal. Aufgenommene Projekte gewinnen. */
export function projectIndex(registry) {
  const index = new Map()
  for (const found of scanRoots(registry.settings.roots)) index.set(realPath(found.path), found.name)
  for (const [name, entry] of Object.entries(registry.projects)) index.set(realPath(entry.path), name)
  return index
}

export function projectNameForPath(registry, path, index = projectIndex(registry)) {
  return index.get(realPath(path)) ?? null
}

/**
 * Host-Label aus Anzeigename; bei Kollision mit einem anderen Projekt der Ordner.
 * CLI-Identität bleibt der Ordnername - nur die Adresse folgt dem Titel.
 */
export function hostLabelFor(registry, name, displayName) {
  const preferred = slugifyLabel(displayName) || slugifyLabel(name)
  if (!preferred) return slugifyLabel(name) || 'projekt'

  const titelVon = (other) => {
    const stored = registry.projects?.[other]?.displayName ?? registry.displayNames?.[other]
    if (typeof stored === 'string' && stored.trim() && !isMetaTitle(stored.trim(), { dirBase: other })) {
      return stored.trim()
    }
    return other
  }

  const namen = new Set([
    ...Object.keys(registry.projects ?? {}),
    ...Object.keys(registry.displayNames ?? {})
  ])
  for (const other of namen) {
    if (other === name) continue
    const otherSlug = slugifyLabel(titelVon(other)) || slugifyLabel(other)
    if (otherSlug === preferred) return slugifyLabel(name) || preferred
  }
  return preferred
}

/**
 * Vollständige Sicht auf ein Projekt: woher die Profile stammen, welche Ports
 * daraus folgen und was fehlt, um es starten zu können.
 */
export function describeProject(registry, name) {
  if (registry.worktrees?.[name]) return describeWorktree(registry, name)
  const base = resolveProject(registry, name)
  if (!base) return null

  const storedRaw = registry.projects[name]?.displayName ?? registry.displayNames?.[name]
  const storedName =
    typeof storedRaw === 'string' && storedRaw.trim() && !isMetaTitle(storedRaw.trim(), { dirBase: name })
      ? storedRaw.trim()
      : null
  const suggested = existsSync(base.path) ? suggestDisplayName(base.path) : null
  const displayName = storedName || suggested || name
  const hostLabel = hostLabelFor(registry, name, displayName)

  if (!existsSync(base.path)) {
    return {
      ...base,
      displayName,
      hostLabel,
      suggestedDisplayName: suggested,
      stack: { kind: 'missing' },
      profiles: {},
      source: 'fehlt',
      problems: [`Ordner ${base.path} existiert nicht`],
      github: null
    }
  }

  const stack = detectStack(base.path)
  const github = githubInfoFor(base.path)
  const problems = []
  const { profiles, sources, source } = mergedProfiles(base.path, stack, {
    network: Boolean(registry.settings.networkAccess),
    problems
  })
  if (!Object.keys(profiles).length) problems.push(diagnose(base.path, stack))

  // Ohne venv landet man oft bei ModuleNotFoundError - lieber vorher sagen.
  if (
    stack.kind === 'python' &&
    sources.default === 'abgeleitet' &&
    existsSync(join(base.path, 'requirements.txt')) &&
    !hasPythonVenv(base.path)
  ) {
    problems.push(
      'Kein venv - einmal: python3 -m venv .venv && .venv/bin/pip install -r requirements.txt'
    )
  }

  const suffix = registry.settings.domainSuffix
  const resolved = {}
  for (const [profile, specs] of Object.entries(profiles)) {
    const slot = profile === 'default' ? base.slot : base.profileSlots[profile]
    const seen = new Set()
    resolved[profile] = specs.map((spec) => {
      if (seen.has(spec.role)) {
        problems.push(
          `Profil "${profile}": Rolle "${spec.role}" doppelt - jede Rolle hat genau einen Port, ein zweiter Prozess braucht ein eigenes Profil`
        )
      }
      seen.add(spec.role)
      const port = slot === undefined ? undefined : portFor(slot, spec.role)
      return {
        ...spec,
        port,
        url: port === undefined ? undefined : urlForRole(spec.role, hostLabel, profile, port, suffix),
        networkUrl: networkUrlFor(registry.settings, port)
      }
    })
  }

  return {
    ...base,
    displayName,
    hostLabel,
    suggestedDisplayName: suggested,
    stack,
    profiles: resolved,
    source,
    sources,
    problems,
    github,
    worktrees: listWorktrees(base.path)
      .filter((w) => !w.missing)
      .map((w) => w.path)
  }
}

/** Nur Pfade innerhalb des Projekts: ein `..` oder ein absoluter Pfad führte hinaus. */
export function safeRelative(rel) {
  if (typeof rel !== 'string' || !rel.trim() || isAbsolute(rel)) return null
  const clean = normalize(rel)
  if (clean === '.' || clean.split(sep).includes('..')) return null
  return clean
}

/**
 * Eine Worktree-Instanz sieht aus wie ein Projekt mit genau dem Profil
 * `default`: Profile aus dem Worktree-Ordner abgeleitet, devhub.json aber aus
 * dem Hauptprojekt (ein älterer Branch hat die Datei womöglich noch nicht, und
 * die Quelle der Daten liegt ohnehin dort). Immer nur lokal erreichbar:
 * ungeprüfter Branch-Code gehört nicht ins WLAN.
 */
function describeWorktree(registry, name, mains = new Map()) {
  const wt = registry.worktrees[name]
  // Die Übersicht fragt alle fünf Sekunden; ein Hauptprojekt mit mehreren Worktrees nur einmal beschreiben.
  if (!mains.has(wt.project)) mains.set(wt.project, describeProject(registry, wt.project))
  const main = mains.get(wt.project)
  const problems = []
  const mainLabel = main?.hostLabel ?? slugifyLabel(wt.project)
  const hostLabel = `${wt.label}.${mainLabel}`
  const displayName = `${main?.displayName ?? wt.project} · ${wt.label}`
  const base = {
    name,
    path: wt.path,
    slot: wt.slot,
    profileSlots: {},
    adopted: true,
    displayName,
    hostLabel,
    suggestedDisplayName: null,
    github: main?.github ?? null,
    worktree: { of: wt.project, label: wt.label, branch: wt.branch, mainPath: main?.path ?? null },
    worktrees: []
  }
  if (!main) {
    return { ...base, stack: { kind: 'missing' }, profiles: {}, source: 'fehlt', sources: {}, problems: [`Hauptprojekt ${wt.project} ist unbekannt`] }
  }
  if (!existsSync(wt.path)) {
    return { ...base, stack: { kind: 'missing' }, profiles: {}, source: 'fehlt', sources: {}, problems: [`Worktree ${wt.path} existiert nicht`] }
  }

  // Der Branch kann seit der Aufnahme gewechselt haben; die Adresse bleibt, die Anzeige nicht.
  base.worktree.branch = worktreeInfo(wt.path)?.branch ?? null
  const stack = detectStack(wt.path)
  const inferred = inferProfiles(wt.path, stack, { network: false }) ?? {}
  let devJson = null
  try {
    devJson = existsSync(main.path) ? readDevJson(main.path) : null
  } catch (err) {
    problems.push(err.message)
  }
  problems.push(...(devJson?.warnings ?? []))

  const fromFile = devJson?.profiles?.default
  // Ein fest eingetragenes 0.0.0.0 hebelte „immer nur lokal“ aus - wenigstens sagen.
  if (fromFile?.some((spec) => JSON.stringify([spec.cmd, spec.env]).includes(BIND_ALL))) {
    problems.push(`${basename(devJson.file)} bindet an ${BIND_ALL} - der Worktree wäre im lokalen Netz erreichbar`)
  }
  const specs = fromFile ?? inferred.default
  const source = fromFile ? basename(devJson.file) : inferred.default ? 'abgeleitet' : 'unbekannt'
  if (!specs) problems.push(diagnose(wt.path, stack))

  // worktree.env gewinnt: genau dafür ist es da - Werte aus der .env des
  // Hauptprojekts (eigene Adresse, Rückleit-URLs) auf diese Instanz umbiegen.
  const extraEnv = devJson?.worktree?.env ?? {}
  const suffix = registry.settings.domainSuffix
  const resolved = (specs ?? []).map((spec) => {
    const port = worktreePortFor(wt.slot, spec.role)
    return {
      ...spec,
      env: { ...spec.env, ...extraEnv },
      port,
      url: urlForRole(spec.role, hostLabel, 'default', port, suffix),
      networkUrl: undefined
    }
  })

  return {
    ...base,
    stack,
    profiles: resolved.length ? { default: resolved } : {},
    source,
    sources: resolved.length ? { default: source } : {},
    problems,
    worktreeConfig: devJson?.worktree ?? null
  }
}

/** Die registrierten Worktree-Instanzen, sortiert nach Projekt und Name. */
export function listWorktreeInstances(registry, mains = new Map()) {
  return Object.keys(registry.worktrees ?? {})
    .sort((a, b) => a.localeCompare(b, 'de'))
    .map((name) => describeWorktree(registry, name, mains))
}

export function listProjects(registry) {
  const names = new Set(Object.keys(registry.projects))
  for (const found of scanRoots(registry.settings.roots)) names.add(found.name)
  return [...names]
    .sort((a, b) => a.localeCompare(b, 'de'))
    .map((name) => describeProject(registry, name))
    .filter(Boolean)
}
