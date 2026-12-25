/** Ein Prozess des Projekts, wie der Mod ihn braucht. */
export type DevhubProcess = {
  name: string
  role: string | null
  port: number | null
  url: string | null
  /** Dieselbe Seite auf einem gekoppelten Handy; nur am Frontend. */
  phoneUrl?: string | null
  listening: boolean
  foreign: boolean
}

/** Zustand in den Worten der Statuszeile. */
export type DevhubState = 'läuft' | 'teilweise' | 'aus'

/** Das Projekt der Sitzung, verdichtet aus /api/overview. */
export type DevhubView = {
  name: string
  displayName: string
  adopted: boolean
  profile: string
  state: DevhubState
  processes: DevhubProcess[]
  /** Ports aller Profile; was hier fehlt, gehört nicht zum Projekt. */
  ports: number[]
  /** Konflikte dieses Projekts (fremd belegte Ports). */
  ownConflicts: number
  /** Konflikte im ganzen Hub. */
  hubConflicts: number
  /** Die Sitzung liegt in einem Worktree, den devhub noch nicht gestartet hat. */
  worktreePending?: boolean
  worktreePath?: string
  /** Kurzname des Worktrees (meist der Branch), wenn die Sitzung in einem liegt. */
  worktreeLabel?: string
  /** Bei einem laufenden Worktree: die Adresse des Hauptprojekts, falls es läuft. */
  mainUrl?: string
}

declare module 'claude-code' {
  interface PluginState {
    devhub: { view: DevhubView | null }
  }
}
