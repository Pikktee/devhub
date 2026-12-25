import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { configDir } from './paths.js'
import { withLock } from './registry.js'
import { readJson, writeJson } from './util/json.js'

/** Was die Fernbedienung sich merkt: ob sie an ist, die gekoppelten Geräte und die Adressen fürs Handy. */
export const remoteFile = join(configDir, 'remote.json')
export const REMOTE_PORT = 4010

export const sha = (text) => createHash('sha256').update(text).digest('hex')

export const loadRemote = () => ({ enabled: false, port: REMOTE_PORT, devices: [], code: null, app: null, viewHost: null, ...readJson(remoteFile, {}) })

export function changeRemote(edit) {
  return withLock(
    async () => {
      const config = loadRemote()
      const result = edit(config)
      writeJson(remoteFile, config, { mode: 0o600 })
      return result
    },
    { file: `${remoteFile}.lock` }
  )
}
