import { loadRemote } from './remote-config.js'

/** Port 5212 am Mac steht fürs Handy unter 25212, damit nichts mit dem Server selbst zusammenstößt. */
export const VIEW_OFFSET = 20_000

/** Die Seite, die ein Mensch öffnet: das Frontend, sonst der erste Prozess mit Adresse. */
export const frontOf = (processes) => processes.find((p) => p.role === 'frontend' && p.url) ?? processes.find((p) => p.url)

/**
 * Die feste Adresse fürs Handy, unabhängig davon, ob der Server gerade läuft: Sie steht im Kontext der
 * Sitzungen, und der soll sich nicht mit jedem Start ändern.
 */
export function phoneUrlOf(port) {
  const { enabled, viewHost } = loadRemote()
  return enabled && viewHost && port ? `https://${viewHost}:${port + VIEW_OFFSET}/` : null
}
