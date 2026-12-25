import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

process.env.DEVHUB_CONFIG_DIR = mkdtempSync(join(tmpdir(), 'devhub-config-'))
process.env.DEVHUB_STATE_DIR = mkdtempSync(join(tmpdir(), 'devhub-state-'))
// Ob dieser Rechner gerade Speicher übrig hat, soll kein Testergebnis ändern.
process.env.DEVHUB_MIN_MEMORY = '0'

const ports = await import('../src/ports.js')
const registryStore = await import('../src/registry.js')
const { suggestDisplayName, describeProject } = await import('../src/discovery.js')
const { applyBlock, ensureGitignore, localContractText, portableContractText, removeBlock, START, END, GITIGNORE_START } =
  await import('../src/adapters/contract.js')
const { launchJsonFor } = await import('../src/adapters/claude.js')
const { parseArgs } = await import('../src/cli.js')
const { githubBrowseUrl, githubInfoFor, remoteUrlFromConfig } = await import('../src/git.js')
const { bindHostFor, networkHostFor, networkUrlFor } = await import('../src/net.js')

test('Slot bestimmt beide Ports', () => {
  assert.equal(ports.portFor(90, 'frontend'), 5190)
  assert.equal(ports.portFor(90, 'backend'), 8790)
  assert.equal(ports.portFor(91, 'backend'), 8791, 'Journeys smoke-API behält ihre vertraute Nummer')
  assert.deepEqual(ports.describePort(5114), { role: 'frontend', slot: 14 })
  assert.throws(() => ports.portFor(9, 'frontend'), /außerhalb/)
})

test('Adressen folgen dem Anzeigenamen, nicht dem Ordner', () => {
  assert.equal(ports.hostFor('Maptale', 'default'), 'maptale.localhost')
  assert.equal(ports.hostFor('Maptale', 'smoke'), 'maptale-smoke.localhost')
  assert.equal(ports.hostFor('Quality Touch', 'default'), 'quality-touch.localhost')
  assert.equal(ports.hostFor('Patina', 'default'), 'patina.localhost')
  assert.equal(ports.slugifyLabel('Sperrmüll-Termine FFM'), 'sperrmull-termine-ffm')
  assert.equal(ports.urlFor('Maptale', 'default', 5120), 'http://maptale.localhost:5120')
  assert.equal(ports.urlForRole('frontend', 'Maptale', 'default', 5120), 'http://maptale.localhost:5120')
  assert.equal(ports.urlForRole('backend', 'Maptale', 'default', 8720), 'http://127.0.0.1:8720')
})

test('Slots werden vergeben und nie wiederverwendet', () => {
  const registry = { settings: {}, projects: {}, retiredSlots: [] }
  const a = registryStore.addProject(registry, { name: 'eins', path: '/tmp/eins' })
  const b = registryStore.addProject(registry, { name: 'zwei', path: '/tmp/zwei' })
  assert.notEqual(a.slot, b.slot)

  registryStore.setProfileSlot(registry, 'eins', 'smoke')
  assert.ok(registryStore.slotFor(registry, 'eins', 'smoke') > 0)

  registryStore.removeProject(registry, 'eins')
  const c = registryStore.addProject(registry, { name: 'drei', path: '/tmp/drei' })
  assert.ok(!registry.retiredSlots.includes(c.slot))
  assert.ok(registry.retiredSlots.includes(a.slot), 'der alte Slot bleibt gesperrt')
})

test('fester Slot kann nicht doppelt vergeben werden', () => {
  const registry = { settings: {}, projects: {}, retiredSlots: [] }
  registryStore.addProject(registry, { name: 'journey', path: '/tmp/journey', slot: 90 })
  assert.throws(() => registryStore.addProject(registry, { name: 'anderes', path: '/tmp/x', slot: 90 }), /vergeben/)
})

test('Vertragsblock ist idempotent und lässt Fremdtext stehen', () => {
  const eigen = '# Mein Projekt\n\nEigener Text.\n'
  const eins = applyBlock(eigen, 'REGEL A')
  const zwei = applyBlock(eins, 'REGEL A')
  assert.equal(eins, zwei)
  assert.ok(eins.startsWith('# Mein Projekt'))
  assert.ok(eins.includes(START) && eins.includes(END))

  const ersetzt = applyBlock(eins, 'REGEL B')
  assert.ok(ersetzt.includes('REGEL B'))
  assert.ok(!ersetzt.includes('REGEL A'))
  assert.ok(ersetzt.startsWith('# Mein Projekt'))
})

test('Vertragsblock lässt sich wieder entfernen', () => {
  const dir = mkdtempSync(join(tmpdir(), 'devhub-unsync-'))
  const datei = join(dir, 'AGENTS.md')
  writeFileSync(datei, applyBlock('# Hallo\n', 'REGEL'))
  const entfernt = removeBlock(datei)
  assert.equal(entfernt.changed, true)
  assert.equal(entfernt.action, 'devhub-Block entfernt')
  assert.equal(readFileSync(datei, 'utf8').trim(), '# Hallo')

  writeFileSync(datei, applyBlock('', 'NUR HUB'))
  const geloescht = removeBlock(datei)
  assert.equal(geloescht.deleted, true)
  assert.equal(existsSync(datei), false)
})

test('AGENTS.md-Hinweis ist portabel, Ports nur lokal', () => {
  const portable = portableContractText({ project: 'demo' })
  assert.match(portable, /Ohne `devhub`/)
  assert.doesNotMatch(portable, /\.localhost:\d+/)
  assert.doesNotMatch(portable, /\| Profil \| Adresse \|/)

  const lokal = localContractText({
    project: 'demo',
    hubPort: 4000,
    instances: [{ profile: 'default', entries: [{ name: 'web', url: 'http://demo.localhost:5110' }] }]
  })
  assert.match(lokal, /demo\.localhost:5110/)
  assert.match(lokal, /nicht committed/)

  const dir = mkdtempSync(join(tmpdir(), 'devhub-gi-'))
  const gi = ensureGitignore(dir)
  assert.equal(gi.changed, true)
  const text = readFileSync(join(dir, '.gitignore'), 'utf8')
  assert.ok(text.includes(GITIGNORE_START))
  assert.ok(text.includes('.claude/launch.json'))
  assert.ok(text.includes('devhub.local.mdc'))
  assert.equal(ensureGitignore(dir).changed, false)
})

test('sync schreibt keine AGENTS.md mehr, nur lokale Dateien', async () => {
  const root = mkdtempSync(join(tmpdir(), 'devhub-sync-local-'))
  const dir = join(root, 'demo')
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({ name: 'demo', scripts: { dev: 'vite' }, dependencies: { vite: '6.0.0' } })
  )
  writeFileSync(join(dir, 'AGENTS.md'), '# Eigenes\n\nUnberührt.\n')

  const registry = {
    settings: { roots: [root], domainSuffix: 'localhost', hubPort: 4000 },
    projects: { demo: { path: dir, slot: 30, profileSlots: {} } },
    displayNames: {},
    retiredSlots: []
  }
  const { syncProject } = await import('../src/sync.js')
  const result = syncProject(registry, 'demo')
  assert.ok(!result.changes.some((c) => c.file.endsWith('AGENTS.md')))
  assert.ok(result.changes.some((c) => c.file.includes('devhub.local.mdc') && c.changed))
  assert.ok(result.changes.some((c) => c.file.includes('launch.json') && c.changed))
  assert.equal(readFileSync(join(dir, 'AGENTS.md'), 'utf8'), '# Eigenes\n\nUnberührt.\n')
})

test('launch.json enthält ausschließlich Attach-Einträge', () => {
  const json = launchJsonFor([
    { profile: 'default', entries: [{ name: 'web', port: 5190, url: 'http://journey.localhost:5190' }] },
    { profile: 'smoke', entries: [{ name: 'web', port: 5191, url: 'http://journey-smoke.localhost:5191' }] }
  ])
  assert.equal(json.configurations.length, 2)
  assert.equal(json.configurations[1].name, 'web-smoke')
  for (const config of json.configurations) {
    assert.ok(!('runtimeExecutable' in config), 'kein Kommando - sonst startet Claude Code selbst')
    assert.ok(!('autoPort' in config), 'autoPort erzeugt genau den zweiten Server, den wir verhindern')
    assert.ok(config.url && config.port)
  }
})

test('Anzeigenamen überleben ohne Slot und wandern bei adopt', () => {
  const registry = { settings: {}, projects: {}, displayNames: {}, retiredSlots: [] }
  assert.equal(registryStore.setDisplayName(registry, 'journey', 'Maptale'), 'Maptale')
  assert.equal(registry.displayNames.journey, 'Maptale')

  registryStore.addProject(registry, { name: 'journey', path: '/tmp/journey', slot: 90 })
  assert.equal(registry.projects.journey.displayName, 'Maptale')
  assert.equal(registry.displayNames.journey, undefined)
})

test('Anzeigename wird aus Projektquellen abgeleitet, nicht erfunden', () => {
  const root = mkdtempSync(join(tmpdir(), 'devhub-name-'))
  const withTitle = join(root, 'journey')
  mkdirSync(withTitle)
  writeFileSync(
    join(withTitle, 'devhub.json'),
    JSON.stringify({ title: 'Maptale', profiles: { default: [{ name: 'web', role: 'frontend', cmd: ['echo'] }] } })
  )
  writeFileSync(join(withTitle, 'package.json'), JSON.stringify({ name: '@acme/journey' }))
  assert.equal(suggestDisplayName(withTitle), 'Maptale')

  const withReadme = join(root, 'anders')
  mkdirSync(withReadme)
  writeFileSync(join(withReadme, 'README.md'), '# Produktname\n\nText.\n')
  writeFileSync(join(withReadme, 'package.json'), JSON.stringify({ name: '@acme/anders' }))
  assert.equal(suggestDisplayName(withReadme), 'Produktname')

  const scopedOnly = join(root, 'scoped')
  mkdirSync(scopedOnly)
  writeFileSync(join(scopedOnly, 'package.json'), JSON.stringify({ name: '@acme/scoped' }))
  assert.equal(suggestDisplayName(scopedOnly), null)

  // H1 in CLAUDE.md ist oft nur der Dateiname - kein Produktname.
  const claudeMeta = join(root, 'pitfall-remake')
  mkdirSync(claudeMeta)
  writeFileSync(join(claudeMeta, 'CLAUDE.md'), '# CLAUDE.md\n\nRegeln.\n')
  writeFileSync(join(claudeMeta, 'AGENTS.md'), '# AGENTS.md\n\nRegeln.\n')
  assert.equal(suggestDisplayName(claudeMeta), null)

  const readmeBeatsClaude = join(root, 'spiel')
  mkdirSync(readmeBeatsClaude)
  writeFileSync(join(readmeBeatsClaude, 'CLAUDE.md'), '# CLAUDE.md\n')
  writeFileSync(join(readmeBeatsClaude, 'README.md'), '# Pitfall Remake\n')
  assert.equal(suggestDisplayName(readmeBeatsClaude), 'Pitfall Remake')

  // Vite-/CRA-Scaffold in package.json darf README nicht verdecken.
  const scaffold = join(root, 'ki-duell')
  mkdirSync(scaffold)
  mkdirSync(join(scaffold, 'frontend'))
  writeFileSync(
    join(scaffold, 'frontend', 'package.json'),
    JSON.stringify({ name: 'react-example', scripts: { dev: 'vite' } })
  )
  writeFileSync(join(scaffold, 'README.md'), '# KI-Duell – Proxy (Firebase Functions)\n\nText.\n')
  assert.equal(suggestDisplayName(scaffold), 'KI-Duell')

  // Host folgt dem Anzeigenamen; Ordner bleibt CLI-Schlüssel.
  const named = describeProject(
    {
      settings: { roots: [root], domainSuffix: 'localhost' },
      projects: { journey: { path: withTitle, slot: 20, displayName: 'Maptale', profileSlots: {} } },
      displayNames: {},
      retiredSlots: []
    },
    'journey'
  )
  assert.equal(named.hostLabel, 'maptale')
  assert.equal(named.profiles.default[0].url, 'http://maptale.localhost:5120')

  // Gespeicherter Meta-Titel aus älterer Ableitung zählt nicht als Anzeigename.
  const registry = {
    settings: { roots: [root] },
    projects: {
      'pitfall-remake': { path: claudeMeta, slot: 20, displayName: 'CLAUDE.md' }
    },
    displayNames: {},
    retiredSlots: []
  }
  const view = describeProject(registry, 'pitfall-remake')
  assert.equal(view.displayName, 'pitfall-remake')
})

test('Kommandozeile versteht deutsche und kurze Schalter', () => {
  assert.deepEqual(parseArgs(['up', 'journey', '--profil', 'smoke']), {
    positionals: ['up', 'journey'],
    flags: { profile: 'smoke' }
  })
  assert.deepEqual(parseArgs(['logs', 'journey', '-f', '-n', '20']), {
    positionals: ['logs', 'journey'],
    flags: { follow: true, lines: '20' }
  })
  assert.deepEqual(parseArgs(['down', '--alle']), { positionals: ['down'], flags: { all: true } })
  assert.deepEqual(parseArgs(['sync', '--probelauf']), { positionals: ['sync'], flags: { dryRun: true } })
  assert.deepEqual(parseArgs(['open', 'devhub', '--finder']), {
    positionals: ['open', 'devhub'],
    flags: { finder: true }
  })
  assert.deepEqual(parseArgs(['open', 'devhub', '--ordner']), {
    positionals: ['open', 'devhub'],
    flags: { finder: true }
  })
})

test('GitHub-Remotes werden aus der Config gelesen', () => {
  assert.equal(githubBrowseUrl('git@github.com:acme/app.git'), 'https://github.com/acme/app')
  assert.equal(githubBrowseUrl('https://github.com/acme/app.git'), 'https://github.com/acme/app')
  assert.equal(githubBrowseUrl('ssh://git@github.com/acme/app.git'), 'https://github.com/acme/app')
  assert.equal(githubBrowseUrl('git@gitlab.com:acme/app.git'), null)

  const config = `[core]
	repositoryformatversion = 0
[remote "origin"]
	url = git@github.com:example/devhub.git
	fetch = +refs/heads/*:refs/remotes/origin/*
`
  assert.equal(remoteUrlFromConfig(config), 'git@github.com:example/devhub.git')

  const dir = mkdtempSync(join(tmpdir(), 'devhub-git-'))
  mkdirSync(join(dir, '.git'))
  writeFileSync(join(dir, '.git', 'config'), config)
  assert.deepEqual(githubInfoFor(dir), {
    url: 'https://github.com/example/devhub',
    root: dir,
    label: 'example/devhub'
  })
  mkdirSync(join(dir, 'src'))
  assert.equal(githubInfoFor(join(dir, 'src')).url, 'https://github.com/example/devhub')
})

test('Artefakte auflisten und löschen bleibt im Projekt', async () => {
  const { listProjectArtifacts, cleanProjectArtifacts } = await import('../src/clean.js')
  const dir = mkdtempSync(join(tmpdir(), 'devhub-clean-'))
  mkdirSync(join(dir, 'node_modules', 'left-pad'), { recursive: true })
  writeFileSync(join(dir, 'node_modules', 'left-pad', 'index.js'), 'module.exports=1')
  mkdirSync(join(dir, '.next', 'cache'), { recursive: true })
  writeFileSync(join(dir, '.next', 'cache', 'x'), 'cache')
  writeFileSync(join(dir, 'package.json'), '{"name":"demo"}')
  writeFileSync(join(dir, 'src.js'), 'ok')

  const listed = listProjectArtifacts(dir)
  assert.equal(listed.items.length, 2)
  assert.ok(listed.bytes > 0)

  const cleaned = cleanProjectArtifacts(dir)
  assert.equal(cleaned.removed.length, 2)
  assert.equal(existsSync(join(dir, 'node_modules')), false)
  assert.equal(existsSync(join(dir, '.next')), false)
  assert.equal(existsSync(join(dir, 'src.js')), true)
  assert.equal(existsSync(join(dir, 'package.json')), true)
})

test('serve-Scripts werden nicht mit --port aufgerufen, sondern statisch ausgeliefert', () => {
  const root = mkdtempSync(join(tmpdir(), 'devhub-serve-'))
  const dir = join(root, 'overview')
  mkdirSync(join(dir, 'public'), { recursive: true })
  writeFileSync(join(dir, 'public', 'index.html'), '<h1>ok</h1>')
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({ name: 'overview', scripts: { dev: 'npx serve public -l 3000' } })
  )

  const registry = {
    settings: { roots: [root], domainSuffix: 'localhost' },
    projects: { overview: { path: dir, slot: 15, profileSlots: {}, displayName: 'Projekte-Übersicht' } },
    displayNames: {},
    retiredSlots: []
  }
  const view = describeProject(registry, 'overview')
  assert.equal(view.profiles.default[0].runner, 'static')
  assert.equal(view.profiles.default[0].dir, 'public')
  assert.equal(view.profiles.default[0].port, 5115)
})

test('Frontend+API werden aus server/ bzw. web/+Python abgeleitet', () => {
  const root = mkdtempSync(join(tmpdir(), 'devhub-duo-'))

  const maptale = join(root, 'journey')
  mkdirSync(join(maptale, 'server'), { recursive: true })
  writeFileSync(
    join(maptale, 'package.json'),
    JSON.stringify({ name: 'maptale', scripts: { dev: 'vite' }, dependencies: { vite: '6.0.0' } })
  )
  writeFileSync(
    join(maptale, 'server', 'package.json'),
    JSON.stringify({ name: 'maptale-server', scripts: { dev: 'tsx watch src/index.ts' } })
  )

  const schnapp = join(root, 'schnappster')
  mkdirSync(join(schnapp, 'web'), { recursive: true })
  writeFileSync(join(schnapp, 'pyproject.toml'), '[project]\nname = "schnappster"\n')
  writeFileSync(join(schnapp, 'uv.lock'), 'version = 1\n')
  writeFileSync(
    join(schnapp, 'web', 'package.json'),
    JSON.stringify({ name: 'web', scripts: { dev: 'next dev' }, dependencies: { next: '15.0.0' } })
  )

  const registry = {
    settings: { roots: [root], domainSuffix: 'localhost' },
    projects: {
      journey: { path: maptale, slot: 20, profileSlots: {}, displayName: 'Maptale' },
      schnappster: { path: schnapp, slot: 17, profileSlots: {}, displayName: 'Schnappster' }
    },
    displayNames: {},
    retiredSlots: []
  }

  const j = describeProject(registry, 'journey')
  assert.equal(j.profiles.default.length, 2)
  assert.equal(j.profiles.default[0].name, 'web')
  assert.equal(j.profiles.default[0].role, 'frontend')
  assert.equal(j.profiles.default[0].env.MAPTALE_API, '{backendUrl}')
  assert.equal(j.profiles.default[1].name, 'api')
  assert.equal(j.profiles.default[1].role, 'backend')
  assert.equal(j.profiles.default[1].port, 8720)
  assert.equal(j.profiles.default[1].cwd, 'server')
  assert.equal(j.profiles.default[0].url, 'http://maptale.localhost:5120')
  assert.equal(j.profiles.default[1].url, 'http://127.0.0.1:8720')

  const s = describeProject(registry, 'schnappster')
  assert.equal(s.profiles.default[0].role, 'frontend')
  assert.equal(s.profiles.default[0].env.NEXT_PUBLIC_API_URL, '{backendUrl}')
  assert.equal(s.profiles.default[1].name, 'api')
  assert.deepEqual(s.profiles.default[1].cmd.slice(0, 3), ['uv', 'run', 'start'])
  assert.equal(s.profiles.default[1].port, 8717)
  assert.equal(s.profiles.default[0].port, 5117)
  assert.equal(s.profiles.default[1].url, 'http://127.0.0.1:8717')
})

test('pnpm-Startkommando ohne doppeltes -- (Next würde --port sonst als Verzeichnis lesen)', () => {
  const root = mkdtempSync(join(tmpdir(), 'devhub-pnpm-'))
  const dir = join(root, 'site')
  mkdirSync(dir)
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({
      name: 'site',
      scripts: { dev: 'next dev' },
      dependencies: { next: '15.0.0' }
    })
  )
  writeFileSync(join(dir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n')

  const registry = {
    settings: { roots: [root] },
    projects: { site: { path: dir, slot: 14, profileSlots: {} } },
    displayNames: {},
    retiredSlots: []
  }
  const view = describeProject(registry, 'site')
  assert.equal(view.stack.packageManager, 'pnpm')
  assert.deepEqual(view.profiles.default[0].cmd, ['pnpm', 'run', 'dev', '--port', '{port}'])

  writeFileSync(join(dir, 'package.json'), JSON.stringify({
    name: 'site',
    scripts: { dev: 'vite' },
    dependencies: { vite: '6.0.0' }
  }))
  // ohne pnpm-lock → npm; dort bleibt der Trenner
  unlinkSync(join(dir, 'pnpm-lock.yaml'))
  const npmView = describeProject(registry, 'site')
  assert.equal(npmView.stack.packageManager, 'npm')
  assert.deepEqual(npmView.profiles.default[0].cmd, [
    'npm',
    'run',
    'dev',
    '--',
    '--port',
    '{port}',
    '--strictPort'
  ])
})

test('Python/Flask mit app.py wird abgeleitet', () => {
  const root = mkdtempSync(join(tmpdir(), 'devhub-py-'))
  const dir = join(root, 'sperrmuell')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'requirements.txt'), 'flask\n')
  writeFileSync(join(dir, 'app.py'), 'print("hi")\n')
  mkdirSync(join(dir, '.venv', 'bin'), { recursive: true })
  writeFileSync(join(dir, '.venv', 'bin', 'python'), '')

  const registry = {
    settings: { roots: [root], domainSuffix: 'localhost' },
    projects: { sperrmuell: { path: dir, slot: 21, profileSlots: {} } },
    displayNames: {},
    retiredSlots: []
  }
  const view = describeProject(registry, 'sperrmuell')
  assert.equal(view.source, 'abgeleitet')
  assert.equal(view.problems.length, 0)
  assert.equal(view.profiles.default.length, 1)
  assert.equal(view.profiles.default[0].role, 'frontend')
  assert.equal(view.profiles.default[0].env.PORT, '{port}')
  assert.deepEqual(view.profiles.default[0].cmd, ['.venv/bin/python', 'app.py'])
  assert.equal(view.profiles.default[0].port, 5121)
})

test('Python ohne venv warnt vor fehlenden Abhängigkeiten', () => {
  const root = mkdtempSync(join(tmpdir(), 'devhub-py-novenv-'))
  const dir = join(root, 'demo')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'requirements.txt'), 'flask\n')
  writeFileSync(join(dir, 'app.py'), 'print("hi")\n')

  const registry = {
    settings: { roots: [root], domainSuffix: 'localhost' },
    projects: { demo: { path: dir, slot: 22, profileSlots: {} } },
    displayNames: {},
    retiredSlots: []
  }
  const view = describeProject(registry, 'demo')
  assert.equal(view.source, 'abgeleitet')
  assert.deepEqual(view.profiles.default[0].cmd, ['python3', 'app.py'])
  assert.match(view.problems.join(' '), /Kein venv/)
})

test('--deps-loeschen wird als cleanDeps erkannt', () => {
  assert.equal(parseArgs(['forget', 'demo', '--deps-loeschen']).flags.cleanDeps, true)
  assert.equal(parseArgs(['forget', 'demo', '--clean-deps']).flags.cleanDeps, true)
})

test('Settings-Patch validiert und expandiert Wurzeln', () => {
  const registry = {
    settings: { ...registryStore.DEFAULT_SETTINGS },
    projects: {},
    displayNames: {},
    retiredSlots: []
  }
  const { settings, warnings } = registryStore.applySettingsPatch(registry, {
    roots: ['~/Dev', '~/Dev'],
    hubPort: 4002,
    domainSuffix: 'localhost',
    editor: 'code',
    showGlobalAgentContext: false,
    readyTimeoutMs: 45000
  })
  assert.equal(settings.roots.length, 1)
  assert.ok(settings.roots[0].endsWith('/Dev'))
  assert.equal(settings.hubPort, 4002)
  assert.equal(settings.editor, 'code')
  assert.equal(settings.showGlobalAgentContext, false)
  assert.equal(settings.readyTimeoutMs, 45000)
  assert.ok(warnings.some((w) => /Port/i.test(w)))
  assert.throws(
    () => registryStore.applySettingsPatch(registry, { hubPort: 80 }),
    /1024/
  )
  assert.throws(
    () => registryStore.applySettingsPatch(registry, { roots: [] }),
    /Wurzel/
  )
})

test('ohne Freigabe bleibt alles auf Loopback', () => {
  const root = mkdtempSync(join(tmpdir(), 'devhub-netz-aus-'))
  const dir = join(root, 'journey')
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({ name: 'maptale', scripts: { dev: 'vite' }, dependencies: { vite: '6.0.0' } })
  )

  const registry = {
    settings: { roots: [root], domainSuffix: 'localhost' },
    projects: { journey: { path: dir, slot: 20, profileSlots: {}, displayName: 'Maptale' } },
    displayNames: {},
    retiredSlots: []
  }

  const web = describeProject(registry, 'journey').profiles.default[0]
  assert.equal(web.networkUrl, undefined)
  assert.ok(!web.cmd.includes('--host'), 'ohne Freigabe kein Host-Flag')
  assert.equal(web.env.HOST, undefined)
  assert.equal(bindHostFor({}), '127.0.0.1')
  assert.equal(networkHostFor({ networkAccess: false, networkHost: '192.168.0.5' }), null)
})

test('Freigabe bindet die Startkommandos und liefert eine zweite Adresse', () => {
  const root = mkdtempSync(join(tmpdir(), 'devhub-netz-'))

  const maptale = join(root, 'journey')
  mkdirSync(join(maptale, 'server'), { recursive: true })
  writeFileSync(
    join(maptale, 'package.json'),
    JSON.stringify({ name: 'maptale', scripts: { dev: 'vite' }, dependencies: { vite: '6.0.0' } })
  )
  writeFileSync(
    join(maptale, 'server', 'package.json'),
    JSON.stringify({ name: 'maptale-server', scripts: { dev: 'tsx watch src/index.ts' } })
  )

  const next = join(root, 'patina')
  mkdirSync(next, { recursive: true })
  writeFileSync(
    join(next, 'package.json'),
    JSON.stringify({ name: 'patina', scripts: { dev: 'next dev' }, dependencies: { next: '15.0.0' } })
  )

  const registry = {
    settings: { roots: [root], domainSuffix: 'localhost', networkAccess: true, networkHost: '192.168.0.5' },
    projects: {
      journey: { path: maptale, slot: 20, profileSlots: {}, displayName: 'Maptale' },
      patina: { path: next, slot: 21, profileSlots: {}, displayName: 'Patina' }
    },
    displayNames: {},
    retiredSlots: []
  }

  const [web, api] = describeProject(registry, 'journey').profiles.default
  assert.deepEqual(web.cmd.slice(-2), ['--host', '0.0.0.0'], 'Vite lauscht sonst nur auf Loopback')
  assert.equal(web.env.HOST, '0.0.0.0')
  assert.equal(web.url, 'http://maptale.localhost:5120', 'die lokale Adresse bleibt')
  assert.equal(web.networkUrl, 'http://192.168.0.5:5120')
  assert.equal(api.env.HOST, '0.0.0.0')
  assert.equal(api.networkUrl, 'http://192.168.0.5:8720')

  const seite = describeProject(registry, 'patina').profiles.default[0]
  assert.deepEqual(seite.cmd.slice(-2), ['--hostname', '0.0.0.0'], 'Next kennt --host nicht')
  assert.equal(seite.networkUrl, 'http://192.168.0.5:5121')

  assert.equal(bindHostFor(registry.settings), '0.0.0.0')
  assert.equal(networkUrlFor(registry.settings, 5120), 'http://192.168.0.5:5120')
  assert.equal(networkUrlFor(registry.settings, undefined), undefined)
})

test('Netzwerk-Host wird geprüft und normalisiert', () => {
  const registry = {
    settings: { ...registryStore.DEFAULT_SETTINGS },
    projects: {},
    displayNames: {},
    retiredSlots: []
  }
  const { settings } = registryStore.applySettingsPatch(registry, {
    networkAccess: true,
    networkHost: '  Mac-Mini-von-Henrik.local '
  })
  assert.equal(settings.networkAccess, true)
  assert.equal(settings.networkHost, 'mac-mini-von-henrik.local')

  const leer = registryStore.applySettingsPatch(registry, { networkHost: '' }).settings
  assert.equal(leer.networkHost, '', 'leer heißt: gemessene Adresse')
  assert.throws(() => registryStore.applySettingsPatch(registry, { networkHost: 'kein host!' }), /ungültig/)
})
