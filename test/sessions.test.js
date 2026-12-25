import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

process.env.DEVHUB_CONFIG_DIR = mkdtempSync(join(tmpdir(), 'devhub-config-'))
process.env.DEVHUB_STATE_DIR = mkdtempSync(join(tmpdir(), 'devhub-state-'))
const claude = (process.env.CLAUDE_CONFIG_DIR = mkdtempSync(join(tmpdir(), 'devhub-claude-')))

const { placeOf, titleIn, titleOfSession } = await import('../src/sessions.js')

const line = (type, title) => `${JSON.stringify({ type: `${type}-title`, [`${type}Title`]: title })}\n`
function transcript(folder, id, text) {
  const dir = join(claude, 'projects', folder.replace(/[^A-Za-z0-9]/g, '-'))
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, `${id}.jsonl`), text)
  return join(dir, `${id}.jsonl`)
}

test('der zuletzt selbst vergebene Name gewinnt', () => {
  assert.equal(titleIn(line('custom', 'alt') + line('custom', 'Mein  Name') + line('ai', 'Ausgedacht')), 'Mein Name')
  assert.equal(titleIn(line('ai', 'Ausgedacht') + '{"type":"custom-title","customT'), 'Ausgedacht')
  assert.equal(titleIn('{"type":"user","text":"{\\"type\\":\\"custom-title\\"}"}\n'), null)
})

test('ein Worktree heißt nach seiner Sitzung, der Hauptordner nur mit Kennung', () => {
  const main = realpathSync(mkdtempSync(join(tmpdir(), 'devhub-haupt-')))
  const git = (...args) => execFileSync('git', ['-C', main, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { stdio: 'ignore' })
  git('init', '-q')
  git('commit', '-q', '--allow-empty', '-m', 'x')
  const worktree = join(main, '.claude', 'worktrees', 'wild-hopper-1a2b')
  git('worktree', 'add', '-q', worktree)
  mkdirSync(join(worktree, 'server'))

  appendFileSync(transcript(worktree, 'aaaaaaaa-1', 'x'.repeat(400_000) + '\n'), line('custom', 'Karten schneller laden'))
  transcript(main, 'bbbbbbbb-2', line('custom', 'Andere Arbeit'))

  assert.deepEqual({ ...placeOf({ cwd: join(worktree, 'server') }), project: null }, { project: null, worktree: 'wild-hopper-1a2b', sessionTitle: 'Karten schneller laden' })
  assert.equal(placeOf({ cwd: main }).sessionTitle, null)
  assert.equal(placeOf({ cwd: main, session: 'bbbbbbbb-2' }).sessionTitle, 'Andere Arbeit')
  assert.equal(titleOfSession('../../etc/passwd'), null)
})
