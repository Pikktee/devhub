import { timestamp } from '../util/fmt.js'

/**
 * iPhone und iPad für die Fernbedienung. Welche es gibt, weiß der Mac sofort. Ob eines gesperrt ist, sagt nur das
 * Gerät, und ein ruhendes braucht dafür bis zu 25 s. Deshalb steht jedes gleich da, der Zustand kommt nach.
 */
const FRESH_MS = 20_000
const KEEP_MS = 2 * 60_000
export const CHECKING = 'wird geprüft'

export function createAppleLive({ list, complete, now = Date.now }) {
  const known = new Map() // Kennung → { at, device, asking }

  function ask(base) {
    const entry = known.get(base.id) ?? { at: 0 }
    known.set(base.id, entry)
    if (entry.asking || now() <= entry.at + FRESH_MS) return
    entry.asking = complete(base)
      .then((device) => Object.assign(entry, { device, at: now() }))
      .catch((err) => console.error(`${timestamp()} devhub  Fernbedienung, ${base.name}: ${err.message}`))
      .finally(() => (entry.asking = null))
  }

  return async function devices() {
    const all = await list()
    for (const base of all) ask(base)
    return all.map((base) => {
      const { device, at } = known.get(base.id)
      return { ...base, state: device && now() < at + KEEP_MS ? device.state : CHECKING }
    })
  }
}
