import assert from 'node:assert/strict'
import test from 'node:test'
import { heavyRunIn, matchDevServerStart } from '../claude-mod/hooks/commands.js'
import { commandsIn } from '../claude-mod/hooks/shell.js'

const DEV = ['npm', 'run', 'dev'].join(' ')

test('erkennt Startbefehle, egal was davor steht', () => {
  for (const command of [
    DEV,
    `cd web && ${DEV}`,
    `cd web && ${DEV} -- --port 3000 &`,
    `PORT=1 nohup ${DEV} > x.log 2>&1 &`,
    `bash -lc "cd web; ${DEV}"`,
    `timeout 20 ${DEV}`,
    `x=$(${DEV})`,
    `if true; then ${DEV}; fi`,
    `(cd a && ${DEV})`,
    'npm --prefix web run dev',
    'pnpm dev',
    'pnpm --filter web dev',
    'yarn dev',
    'bun run dev:web',
    'npx vite',
    'npx --yes vite --host',
    'next dev',
    'npx next dev -p 3',
    'uvicorn app:app --reload',
    'uv run uvicorn app:app',
    '.venv/bin/uvicorn a:b',
    'python3 -m http.server 8000',
    'npx serve dist',
    'docker compose up -d',
    'docker compose -f x.yml up'
  ])
    assert.ok(matchDevServerStart(command), command)
})

test('sperrt nicht, was nur den Text enthält', () => {
  for (const command of [
    `git commit -m "Doku: ${DEV} erklärt"`,
    `grep -rn "${DEV}" docs`,
    `cat > x.md <<'EOF'\n${DEV}\nuvicorn a:b\nEOF\nls`,
    `python3 - <<E\nprint("${DEV}")\nE`,
    `echo '${DEV}'`,
    `# ${DEV}\nls`,
    'npx vitest run',
    'npx vite build',
    'npx vite --version',
    'npm run devtools:check',
    'npm install vite',
    'rg "docker compose up"',
    'pip install uvicorn',
    'docker compose ps',
    'npx astro dev stop 2>&1',
    'python3 -c "import http.server"'
  ])
    assert.equal(matchDevServerStart(command), undefined, command)
})

test('erkennt schwere Läufe, aber nicht einzelne Testdateien', () => {
  const heavy = {
    'cd ios && xcodebuild -scheme App build | tail -5': 'Xcode-Bau',
    'xcodebuild test -scheme App': 'Xcode-Tests',
    './gradlew :app:assembleDebug 2>&1 | tail': 'Android: assembleDebug',
    'npm test 2>&1 | tail -15': 'Volle Tests',
    'npm run test > "$S/suite.txt" 2>&1': 'Volle Tests',
    'npx vitest run': 'Volle Tests',
    'npm --prefix web/app run build': 'Bau',
    'npx playwright test --trace off': 'Browser-Tests'
  }
  for (const [command, name] of Object.entries(heavy)) assert.equal(heavyRunIn(command), name, command)
  for (const command of [
    'npm test -- test/a.test.ts',
    'npx vitest run src/a.test.ts',
    'npx vitest',
    'xcodebuild -list',
    './gradlew test --tests Foo',
    './gradlew tasks',
    'npx playwright test e2e/a.spec.ts',
    'devhub run -- npm test',
    'devhub run --name X -- ./gradlew build',
    'git commit -m "npm test läuft"',
    'npm run typecheck',
    'ffmpeg -i a b',
    'cat gradlew'
  ])
    assert.equal(heavyRunIn(command), undefined, command)
})

test('übersteht kaputte Eingaben', () => {
  for (const command of ['', '"', "'", '$(', '<<E', 'a "$(b', '\\', '}{', 'timeout', 'env', 'npx', 'bash -c'])
    assert.ok(Array.isArray(commandsIn(command)))
})
