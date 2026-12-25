import { describe, expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'
import type { Engine } from 'claude-code/testing'

import type { Device, Queue } from '../hooks/hub'

/**
 * Eine nachgestellte Hub-API: dieselben Pfade und Formen wie src/server/api.js,
 * die Antworten aus einem veränderbaren Zustand. `reachable: false` spielt den
 * Fall „kein Hub“: die Verbindung scheitert, wie bei einem geschlossenen Port.
 */
type FakeHub = {
  reachable: boolean
  journeyState: 'läuft' | 'teilweise' | 'gestoppt'
  worktreeStarted: boolean
  posts: string[]
  statuses: (string | undefined)[]
  opened: string[][]
  queue: Queue
  devices: Device[]
  clock?: ReturnType<typeof mock.clock>
}

const ROOT = '/Users/test/Dev'
const WORKTREE = `${ROOT}/journey/.claude/worktrees/optionen`

function overview(hub: FakeHub) {
  const listening = hub.journeyState === 'läuft'
  return {
    hub: { port: 4100 },
    summary: {},
    conflicts: [],
    queue: hub.queue,
    projects: [
      {
        name: 'journey',
        displayName: 'Maptale',
        path: `${ROOT}/journey`,
        adopted: true,
        worktrees: [WORKTREE],
        profiles: [
          {
            profile: 'default',
            state: hub.journeyState,
            processes: [
              { name: 'web', role: 'frontend', port: 5123, url: 'http://maptale.localhost:5123', listening, foreign: false },
              {
                name: 'api',
                role: 'backend',
                port: 8723,
                url: 'http://127.0.0.1:8723',
                listening: listening || hub.journeyState === 'teilweise',
                foreign: false
              }
            ]
          }
        ]
      },
      ...(hub.worktreeStarted
        ? [
            {
              name: 'journey@optionen',
              displayName: 'Maptale · optionen',
              path: WORKTREE,
              adopted: true,
              worktree: { of: 'journey', label: 'optionen' },
              profiles: [
                {
                  profile: 'default',
                  state: 'läuft',
                  processes: [
                    { name: 'web', role: 'frontend', port: 5210, url: 'http://optionen.maptale.localhost:5210', listening: true, foreign: false }
                  ]
                }
              ]
            }
          ]
        : []),
      {
        name: 'onwriting',
        displayName: 'Patina',
        path: `${ROOT}/onwriting`,
        adopted: true,
        profiles: [
          {
            profile: 'default',
            state: 'gestoppt',
            processes: [{ name: 'web', role: 'frontend', port: 5127, url: 'http://patina.localhost:5127', listening: false }]
          }
        ]
      }
    ]
  }
}

function fakeHub(on: On, { cwd = `${ROOT}/journey/src`, reachable = true } = {}): FakeHub {
  const hub: FakeHub = { reachable, journeyState: 'läuft', worktreeStarted: false, posts: [], statuses: [], opened: [], queue: { running: [], waiting: [] }, devices: [] }
  mock.env(on, { HOME: '/Users/test' })
  hub.clock = mock.clock(on)
  on('fs.read', ($, e) => {
    if (e.path === '/Users/test/.config/devhub/registry.json') return { value: JSON.stringify({ settings: { hubPort: 4100 } }) }
    throw new Error('ENOENT')
  })
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: cwd }))
  on('session.id', () => ({ value: 'ich' }))
  on('command.register', ($, e) => ({ value: { command: e.name } }))
  on('tool.register', ($, e) => ({ value: { tool: `mcp__devhub__${e.name}` } }))
  on('ui.status', ($, e) => {
    hub.statuses.push(e.text)
    return { value: undefined }
  })
  on('ui.invalidate', () => ({ value: undefined }))
  on('process.run', ($, e) => {
    hub.opened.push([...e.argv])
    return { value: { exitCode: 0, stdout: '', stderr: '' } }
  })
  on('http.fetch', ($, e) => {
    if (!hub.reachable) throw new Error('connect ECONNREFUSED 127.0.0.1:4100')
    const url = new URL(e.url)
    expect(url.host).toBe('127.0.0.1:4100')
    const json = (body: unknown, status = 200) => ({ value: { status, ok: status < 300, headers: {}, text: JSON.stringify(body) } })
    if (url.pathname === '/api/overview') return json(overview(hub))
    if (url.pathname === '/api/devices') return json({ devices: hub.devices })
    if (url.pathname === '/api/system')
      return json({ cpu: { percent: 82, other: 7 }, memory: { available: 41.6 }, problems: [{ text: 'Platte fast voll' }], byCpu: [{ name: 'Film', percent: 60 }], byMemory: [{ name: 'Studio', bytes: 1.5 * 1024 ** 3 }] })
    if (url.pathname === '/api/worktrees/up' && e.init?.method === 'POST') {
      hub.posts.push(`worktree-up ${e.init.body}`)
      hub.worktreeStarted = true
      return json({ name: 'journey@optionen', ok: true, warnings: [] })
    }
    const action = url.pathname.match(/^\/api\/projects\/([^/]+)\/(up|down|restart)$/)
    if (action && e.init?.method === 'POST') {
      hub.posts.push(`${action[2]} ${action[1]} ${e.init.body}`)
      hub.journeyState = action[2] === 'down' ? 'gestoppt' : 'läuft'
      return json({ ok: true, warnings: [] })
    }
    if (url.pathname === '/api/projects/journey/logs') {
      const proc = url.searchParams.get('process') ?? 'web'
      const lines =
        proc === 'api'
          ? ['{"level":30,"msg":"request completed"}', '{"level":50,"msg":"database locked"}', 'Error: listen EADDRINUSE :::8723']
          : ['VITE ready in 300 ms']
      return json({ project: 'journey', profile: 'default', process: proc, processes: ['web', 'api'], lines })
    }
    return json({ error: 'unbekannt' }, 404)
  })
  return hub
}

const start = ($: Engine) =>
  $.session.start({ cwd: `${ROOT}/journey/src`, surface: 'terminal', isInteractive: true })

const BAND = {
  component: 'AbovePrompt',
  props: { hasSurvey: false, isWorking: false, maxRows: 10, bodyColumns: 100, scroll: { offset: 0, bodyRows: 10 }, view: {} }
} as const

describe('Statuszeile', () => {
  test('nennt den Zustand, Adresse und Name stehen im Band', async ($, on) => {
    const hub = fakeHub(on)
    await start($)
    expect(hub.statuses.at(-1)).toBe('devhub ● läuft')
  })

  test('nennt auch, dass der Server aus ist', async ($, on) => {
    const hub = fakeHub(on)
    hub.journeyState = 'gestoppt'
    await start($)
    expect(hub.statuses.at(-1)).toBe('devhub ○ aus')
  })

  test('ohne Hub bleibt sie leer', async ($, on) => {
    const hub = fakeHub(on, { reachable: false })
    await start($)
    expect(hub.statuses.filter(Boolean)).toHaveLength(0)
  })
})

describe('Band über dem Prompt', () => {
  test('zeigt die Adresse und die API, solange das Projekt läuft', async ($, on) => {
    const hub = fakeHub(on)
    await start($)
    const terminal = await $.ui.mount({ plugin: 'devhub', surface: 'terminal', ...BAND })
    expect(await terminal.findAll({ type: 'Button' })).toHaveLength(0)
    expect((await terminal.findAll({ type: 'Link' })).map((l) => l.props.href)).toEqual(['http://maptale.localhost:5123', 'http://127.0.0.1:8723'])
    await terminal.unmount()
    const desktop = await $.ui.mount({ plugin: 'devhub', surface: 'desktop', ...BAND })
    expect((await desktop.findAll({ type: 'Button' })).map((b) => b.text)).toEqual(['maptale.localhost:5123', 'api'])
    await desktop.press({ key: 'open-api' })
    await desktop.unmount()
    expect(hub.opened).toEqual([['open', 'http://127.0.0.1:8723']])
  })

  test('bietet Starten an, wenn das Projekt aus ist', async ($, on) => {
    const hub = fakeHub(on)
    hub.journeyState = 'gestoppt'
    on('ui.toast', () => ({ value: undefined }))
    await start($)
    const ui = await $.ui.mount({ plugin: 'devhub', surface: 'desktop', ...BAND })
    expect((await ui.findAll({ type: 'Button' })).map((b) => b.text)).toEqual(['Starten'])
    await ui.press({ key: 'do-up' })
    expect(hub.posts).toEqual(['up journey {"profile":"default"}'])
    await ui.unmount()
  })
})

describe('Kontextblock', () => {
  test('enthält die echten Adressen des Projekts', async ($, on) => {
    fakeHub(on)
    on('prompt.context', ($, e) => ({ blocks: e.blocks }))
    await start($)
    const { blocks } = await $.prompt.context({ blocks: [{ name: 'currentDate', text: 'heute' }] })
    const block = blocks.find((b) => b.name === 'devhub')
    expect(block?.text).toContain('- web (frontend): http://maptale.localhost:5123')
    expect(block?.text).toContain('- api (backend): http://127.0.0.1:8723')
    expect(block?.text).toContain('devhub up journey')
  })

  test('fehlt ohne Hub', async ($, on) => {
    fakeHub(on, { reachable: false })
    on('prompt.context', ($, e) => ({ blocks: e.blocks }))
    await start($)
    const { blocks } = await $.prompt.context({ blocks: [] })
    expect(blocks).toHaveLength(0)
  })
})

describe('Bash-Sperre', () => {
  test('sperrt einen Dev-Server-Start mit konkretem Befehl und Zustand', async ($, on) => {
    const hub = fakeHub(on)
    hub.journeyState = 'gestoppt'
    on('tool.call', () => ({ result: { stdout: 'sollte nie laufen' } }))
    await start($)
    const ran = await $.tool.call({ tool: 'Bash', command: 'cd web && npm run dev' })
    expect(ran.deny).toContain('devhub up journey')
    expect(ran.deny).toContain('gerade aus')
  })

  test('nennt die laufenden Adressen, wenn schon alles läuft', async ($, on) => {
    fakeHub(on)
    on('tool.call', () => ({ result: { stdout: '' } }))
    await start($)
    const ran = await $.tool.call({ tool: 'Bash', command: 'pnpm dev' })
    expect(ran.deny).toContain('läuft bereits')
    expect(ran.deny).toContain('http://maptale.localhost:5123')
  })

  test('ohne Hub keine Sperre', async ($, on) => {
    fakeHub(on, { reachable: false })
    on('tool.call', () => ({ result: { stdout: 'gestartet' } }))
    await start($)
    const ran = await $.tool.call({ tool: 'Bash', command: 'npm run dev' })
    expect(ran.deny).toBeUndefined()
  })
})

describe('Schwere Läufe', () => {
  const ticket = (session: string, extra = {}) => ({ id: session, label: 'Volle Tests', session, ...extra })
  const run = ($: Engine, command = 'npm test 2>&1 | tail', extra = {}) => $.tool.call({ tool: 'Bash', command, ...extra })
  /** Jeder Befehl dauert so lange, wie der Test es will. */
  const taking = (on: On, hub: FakeHub, ms: () => number) =>
    on('tool.call', async () => {
      await hub.clock!.advance(ms())
      return { result: { stdout: 'ok' } }
    })

  test('ein kurzer Lauf bleibt unbehelligt', async ($, on) => {
    const hub = fakeHub(on)
    taking(on, hub, () => 20_000)
    await start($)
    for (let i = 0; i < 2; i++) expect((await run($)).context).toBeUndefined()
  })

  test('nach einem langen Lauf kommt der Hinweis, der nächste gehört in die Schlange', async ($, on) => {
    const hub = fakeHub(on)
    taking(on, hub, () => 90_000)
    await start($)
    expect((await run($)).context?.join()).toContain('90 s gedauert')
    expect((await run($)).deny).toContain('devhub run --name "Volle Tests"')
    expect((await run($, 'npm test -- test/a.test.ts')).deny).toBeUndefined()
    expect((await run($, "devhub run --name x -- zsh -c 'npm test'")).deny).toBeUndefined()
  })

  test('wer sich selbst anmeldet, bekommt keinen Hinweis', async ($, on) => {
    const hub = fakeHub(on)
    taking(on, hub, () => {
      hub.queue = { running: [ticket('ich')], waiting: [] }
      return 90_000
    })
    await start($)
    expect((await run($)).context).toBeUndefined()
    expect((await run($)).deny).toBeUndefined()
  })

  test('im Hintergrund genügt ein Hinweis', async ($, on) => {
    const hub = fakeHub(on)
    taking(on, hub, () => 0)
    await start($)
    expect((await run($, 'xcodebuild build', { run_in_background: true })).context?.join()).toContain('Xcode-Bau')
    expect((await run($, 'xcodebuild build', { run_in_background: true })).context).toBeUndefined()
  })

  test('die Statuszeile nennt den eigenen Platz, fremde Läufe nicht', async ($, on) => {
    const hub = fakeHub(on)
    hub.queue = { running: [ticket('andere')], waiting: [ticket('dritte'), ticket('ich')] }
    await start($)
    expect(hub.statuses.at(-1)).toContain('Lauf wartet, 1 davor')
    hub.queue = { running: [ticket('andere')], waiting: [] }
    await hub.clock!.advance(5000)
    expect(hub.statuses.at(-1)).not.toContain('Lauf')
  })
})

describe('Belegte Testgeräte', () => {
  const phone = (owner: string): Device => ({
    id: 'ABC', name: 'Testtelefon', platform: 'android', state: 'dunkel', routes: [{ serial: 'ABC' }, { serial: '10.0.0.5:5555' }],
    claim: { owner, note: 'Messung', sessionTitle: 'Akku messen', until: 1 }
  })
  const adb = ($: Engine, command: string) => $.tool.call({ tool: 'Bash', command })

  test('warnt einmal, wenn eine andere Sitzung es belegt hat', async ($, on) => {
    const hub = fakeHub(on)
    hub.devices = [phone(`${ROOT}/anderes`)]
    on('tool.call', () => ({ result: { stdout: 'ok' } }))
    await start($)
    expect((await adb($, 'adb devices')).context).toBeUndefined()
    expect((await adb($, 'adb -s ZZZ shell ls')).context).toBeUndefined()
    expect((await adb($, 'adb -s 10.0.0.5:5555 shell ls')).context?.join()).toContain('belegt von Akku messen (Messung)')
    expect((await adb($, 'adb shell ls')).context).toBeUndefined()
  })

  test('schweigt bei der eigenen Belegung', async ($, on) => {
    const hub = fakeHub(on)
    hub.devices = [phone(`${ROOT}/journey`)]
    on('tool.call', () => ({ result: { stdout: 'ok' } }))
    await start($)
    expect((await adb($, 'adb shell ls')).context).toBeUndefined()
  })
})

describe('/devhub für den Rechner', () => {
  test('queue, system und devices', async ($, on) => {
    const hub = fakeHub(on, { cwd: '/Users/test/woanders' })
    hub.queue = { running: [{ id: 'a', label: 'Bau', session: null, sessionTitle: 'App' }], waiting: [{ id: 'b', label: 'Tests', session: null, waitsFor: 'memory' }] }
    await start($)
    const ask = async (args: string) => (await $.command.run({ command: 'devhub', args } as never)).text
    expect(await ask('queue')).toContain('Bau · App')
    expect(await ask('queue')).toContain('wartet auf freien Arbeitsspeicher')
    expect(await ask('system')).toContain('Prozessor 82 %, Arbeitsspeicher 42 % verfügbar')
    expect(await ask('system')).toContain('⚠ Platte fast voll')
    expect(await ask('system')).toContain('Studio 1,5 GB')
    expect(await ask('devices')).toBe('Keine Android-Testgeräte gefunden')
  })
})

describe('Port-Warnung', () => {
  test('warnt bei einem Port, der einem anderen Projekt gehört', async ($, on) => {
    fakeHub(on)
    on('tool.call', () => ({ result: { stdout: 'ok' } }))
    await start($)
    const ran = await $.tool.call({ tool: 'Bash', command: 'curl -s http://localhost:5127/health' })
    expect(ran.context?.join('\n')).toContain('Port 5127 gehört zum Projekt onwriting (Patina)')
  })

  test('schweigt bei den eigenen Ports und beim Hub', async ($, on) => {
    fakeHub(on)
    on('tool.call', () => ({ result: { stdout: 'ok' } }))
    await start($)
    const ran = await $.tool.call({ tool: 'Bash', command: 'curl http://127.0.0.1:8723/api && curl 127.0.0.1:4100/api/overview' })
    expect(ran.context).toBeUndefined()
  })

  test('meldet einen Port, den niemand kennt', async ($, on) => {
    fakeHub(on)
    on('tool.call', () => ({ result: { stdout: 'ok' } }))
    await start($)
    const ran = await $.tool.call({ tool: 'Bash', command: 'open http://localhost:5173' })
    expect(ran.context?.join('\n')).toContain('Port 5173 gehört keinem Projekt im Hub')
  })
})

describe('Tool logs', () => {
  test('liefert die Fehlerzeilen aller Prozesse', async ($, on) => {
    fakeHub(on)
    await start($)
    const ran = await $.tool.call({ tool: 'mcp__devhub__logs' } as never)
    const text = String(ran.result)
    expect(text).toContain('## web: keine Fehlerzeilen')
    expect(text).toContain('"level":50')
    expect(text).toContain('EADDRINUSE')
    expect(text).not.toContain('request completed')
  })
})

describe('/devhub', () => {
  test('up startet über die API und meldet den neuen Zustand', async ($, on) => {
    const hub = fakeHub(on)
    hub.journeyState = 'gestoppt'
    await start($)
    const out = await $.command.run({ command: 'devhub', args: 'up' } as never)
    expect(hub.posts).toEqual(['up journey {"profile":"default"}'])
    expect(out.text).toContain('journey gestartet')
    expect(hub.statuses.at(-1)).toContain('● läuft')
  })

  test('down mit anderem Projekt', async ($, on) => {
    const hub = fakeHub(on)
    await start($)
    await $.command.run({ command: 'devhub', args: 'down onwriting' } as never)
    expect(hub.posts).toEqual(['down onwriting {"profile":"default"}'])
  })

  test('status listet die Prozesse', async ($, on) => {
    fakeHub(on)
    await start($)
    const out = await $.command.run({ command: 'devhub', args: 'status' } as never)
    expect(out.text).toContain('web')
    expect(out.text).toContain('http://127.0.0.1:8723')
  })

  test('open öffnet die Frontend-URL', async ($, on) => {
    const hub = fakeHub(on)
    await start($)
    await $.command.run({ command: 'devhub', args: 'open' } as never)
    expect(hub.opened).toEqual([['open', 'http://maptale.localhost:5123']])
  })

  test('ohne Hub ein klarer Hinweis', async ($, on) => {
    fakeHub(on, { reachable: false })
    await start($)
    const out = await $.command.run({ command: 'devhub', args: 'status' } as never)
    expect(out.text).toContain('kein Hub')
  })
})

describe('Worktrees', () => {
  const imWorktree = ($: Engine) => $.session.start({ cwd: `${WORKTREE}/src`, surface: 'terminal', isInteractive: true })

  test('ein noch unbekannter Worktree zeigt nicht das Hauptprojekt', async ($, on) => {
    const hub = fakeHub(on, { cwd: `${WORKTREE}/src` })
    on('tool.call', () => ({ result: { stdout: 'sollte nie laufen' } }))
    await imWorktree($)
    expect(hub.statuses.at(-1)).toBe('devhub ○ aus')
    const ran = await $.tool.call({ tool: 'Bash', command: 'npm run dev' })
    expect(ran.deny).toContain('devhub up .')
    expect(ran.deny).not.toContain('maptale.localhost:5123')
  })

  test('das Modell erfährt schon vor dem ersten Start, wie es den Worktree startet', async ($, on) => {
    fakeHub(on, { cwd: `${WORKTREE}/src` })
    on('prompt.context', ($, e) => ({ blocks: e.blocks }))
    await imWorktree($)
    const { blocks } = await $.prompt.context({ blocks: [] })
    const text = blocks.find((b) => b.name === 'devhub')?.text ?? ''
    expect(text).toContain('Git-Worktree von Maptale')
    expect(text).toContain('devhub up .')
    expect(text).not.toContain('5123')
  })

  test('/devhub up nimmt ihn über den Pfad auf', async ($, on) => {
    const hub = fakeHub(on, { cwd: `${WORKTREE}/src` })
    await imWorktree($)
    const out = await $.command.run({ command: 'devhub', args: 'up' } as never)
    expect(hub.posts).toEqual([`worktree-up {"path":"${WORKTREE}"}`])
    expect(out.text).toContain('journey@optionen gestartet')
  })

  test('ein gestarteter Worktree hat seine eigenen Adressen', async ($, on) => {
    const hub = fakeHub(on, { cwd: `${WORKTREE}/src` })
    hub.worktreeStarted = true
    on('prompt.context', ($, e) => ({ blocks: e.blocks }))
    await imWorktree($)
    expect(hub.statuses.at(-1)).toBe('devhub ● läuft')
    const { blocks } = await $.prompt.context({ blocks: [] })
    const text = blocks.find((b) => b.name === 'devhub')?.text ?? ''
    expect(text).toContain('http://optionen.maptale.localhost:5210')
    expect(text).toContain('devhub down journey@optionen')
    expect(text).not.toContain('5123')
  })
})
