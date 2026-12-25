import { execFile } from 'node:child_process'

/**
 * Einen Prozessbaum anhalten und wieder wecken. Gemerkt wird jeder Angehaltene mit seiner Startzeit: Stirbt der
 * oberste Prozess in der Pause, hängen seine Kinder woanders und wären über den Baum nicht mehr zu finden.
 */
function processTable() {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, LC_ALL: 'C', TZ: 'UTC' }
    execFile('/bin/ps', ['-Ao', 'pid=,ppid=,lstart='], { env, timeout: 5000, maxBuffer: 16 * 1024 * 1024 }, (err, stdout) => {
      if (err) return reject(err)
      resolve(new Map([...stdout.matchAll(/^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/gm)].map(([, pid, parent, start]) => [Number(pid), { parent: Number(parent), start }])))
    })
  })
}

/** `[{ pid, start }]`, der Prozess selbst zuerst. Wirft, wenn sich das nicht feststellen lässt. */
export async function treeOf(pid) {
  const table = await processTable()
  if (!table.has(pid)) return []
  const children = new Map()
  for (const [child, { parent }] of table) children.set(parent, [...(children.get(parent) ?? []), child])
  const found = [pid]
  for (const parent of found) for (const child of children.get(parent) ?? []) if (!found.includes(child)) found.push(child)
  return found.map((p) => ({ pid: p, start: table.get(p).start }))
}

export const same = (a, b) => a.pid === b.pid && a.start === b.start

export function signal(processes, name) {
  for (const { pid } of processes) {
    try {
      process.kill(pid, name)
    } catch {
      /* schon weg */
    }
  }
}

/** Nur wer noch derselbe ist: PIDs werden neu vergeben. */
export async function stillThere(processes) {
  const table = await processTable()
  return processes.filter(({ pid, start }) => table.get(pid)?.start === start)
}

/** Scheitert die Prüfung, geht das Wecken vor: Einem Laufenden schadet SIGCONT nicht, ein Schlafender bliebe es für immer. */
export async function thaw(processes) {
  signal((await stillThere(processes).catch(() => processes)).reverse(), 'SIGCONT')
}
