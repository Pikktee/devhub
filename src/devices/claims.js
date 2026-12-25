import { join } from 'node:path'
import { worktreeInfo } from '../git.js'
import { stateDir } from '../paths.js'
import { withLock } from '../registry.js'
import { readJson, writeJson } from '../util/json.js'

export const claimsFile = join(stateDir, 'device-claims.json')

/** Der Ordner der Sitzung. Aus einem Unterordner aufgerufen ist es dieselbe Sitzung. */
export const ownerOf = (dir = process.cwd()) => worktreeInfo(dir)?.root ?? dir

/** Gültige Belegungen. Abgelaufene zählen nicht, sonst sperrt eine beendete Sitzung ewig. */
export function activeClaims(now = Date.now()) {
  const all = readJson(claimsFile, {})
  return Object.fromEntries(Object.entries(all).filter(([, claim]) => claim?.until > now))
}

export function assertFree(device, owner, claims = activeClaims()) {
  const claim = claims[device.id]
  if (!claim || claim.owner === owner) return
  throw Object.assign(
    new Error(`${device.name} ist belegt von ${claim.owner}${claim.note ? ` (${claim.note})` : ''}. --force übergeht das.`),
    { status: 409 }
  )
}

/** Mit Sperre: Von zwei Sitzungen, die gleichzeitig belegen, darf nur eine gewinnen. */
function change(device, { owner, force = false }, edit) {
  return withLock(
    async () => {
      const claims = activeClaims()
      if (!force) assertFree(device, owner, claims)
      edit(claims)
      writeJson(claimsFile, claims)
      return claims[device.id] ?? null
    },
    { file: `${claimsFile}.lock` }
  )
}

export async function claim(device, { owner, note = '', hours = 2, session = null, force = false }) {
  if (!Number.isFinite(hours) || hours <= 0 || hours > 24)
    throw Object.assign(new Error('Stunden: eine Zahl zwischen 0 und 24'), { status: 400 })
  return change(device, { owner, force }, (claims) => {
    claims[device.id] = { owner, note, session, until: Date.now() + hours * 3600_000 }
  })
}

/** Eine fremde Belegung bleibt stehen: Ein Skript löschte so schon die einer laufenden Messung. */
export async function release(device, { owner, force = false }) {
  return change(device, { owner, force }, (claims) => delete claims[device.id])
}
