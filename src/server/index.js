import http from 'node:http'
import { basename, join } from 'node:path'
import { instance, repoRoot } from '../paths.js'
import { serveStatic } from '../http/files.js'
import { forgetOverview, monitor, routes, sharedOverview, systemState } from './api.js'
import { createAlerts } from '../alerts.js'
import { controlHandler, CONTROL_PORT, testRunFile } from '../devices/control.js'
import { deviceById, keepRemote, tailnetAddress } from '../remote.js'
import { keepViews } from '../views.js'
import { trimLogs } from '../logs.js'
import { reclaimDetached } from '../supervisor.js'
import { timestamp } from '../util/fmt.js'

const UI_DIR = join(repoRoot, 'ui')

/**
 * Der Hub zeigt Regeln, Skills und Sitzungsspeicher an - das bleibt auf dieser
 * Maschine. Deshalb nur 127.0.0.1, und ein Host-Kopf, der auch dorthin zeigt
 * (sonst könnte eine fremde Seite per DNS-Rebinding hier anklopfen).
 */
function hostAllowed(req) {
  const host = (req.headers.host ?? '').split(':')[0].toLowerCase()
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1' || host.endsWith('.localhost')
}

const OWN_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', 'devhub.localhost'])

/**
 * Nur die eigene Oberfläche darf aus dem Browser schreiben. `*.localhost` mit
 * beliebigem Port wären die Dev-Server selbst - ein fremdes Skript in einer App
 * (oder ungeprüfter Branch-Code im Worktree) könnte sonst über /api/open oder den
 * Editor-Befehl Programme starten. CLI und Mod schicken keinen Origin.
 */
function originAllowed(req) {
  const origin = req.headers.origin
  if (!origin) return true
  try {
    const url = new URL(origin)
    const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80))
    return OWN_HOSTS.has(url.hostname.toLowerCase()) && port === req.socket.localPort
  } catch {
    return false
  }
}

/** Ein Formular oder `fetch` ohne Preflight kann kein JSON als Content-Type setzen. */
function writeAllowed(req) {
  if (req.method === 'GET' || req.method === 'HEAD') return true
  return /^application\/json\b/i.test(req.headers['content-type'] ?? '')
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > 1_000_000) {
        reject(new Error('Anfrage zu groß'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      if (!raw) return resolve({})
      try {
        resolve(JSON.parse(raw))
      } catch {
        reject(new Error('Ungültiges JSON'))
      }
    })
    req.on('error', reject)
  })
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(body)
}

export function createHub() {
  // Was hier durchfällt, beendete sonst den Hub: `/%` ist keine gültige Adresse, kommt aber vor.
  return http.createServer((req, res) =>
    handle(req, res).catch((err) => {
      console.error(`${timestamp()} devhub  ${req.method} ${req.url}: ${err.message}`)
      if (!res.headersSent) sendJson(res, err instanceof URIError || err.code === 'ERR_INVALID_URL' ? 400 : 500, { error: 'Diese Anfrage versteht der Hub nicht' })
      else res.destroy()
    })
  )
}

async function handle(req, res) {
  if (!hostAllowed(req) || !originAllowed(req)) {
    return sendJson(res, 403, { error: 'Nur über localhost erreichbar' })
  }
  if (!writeAllowed(req)) {
    return sendJson(res, 415, { error: 'Schreibende Anfragen nur mit Content-Type application/json' })
  }

  const url = new URL(req.url, 'http://localhost')
  const path = url.pathname

  if (path.startsWith('/api/')) {
    const route = routes.find((r) => r.method === req.method && r.pattern.test(path))
    if (!route) return sendJson(res, 404, { error: `Keine Route für ${req.method} ${path}` })
    try {
      const params = path.match(route.pattern).slice(1).map(decodeURIComponent)
      const body = req.method === 'POST' ? await readBody(req) : {}
      const result = await route.handler(req, params, url.searchParams, body).finally(() => {
        // Wer gerade etwas geschaltet hat, will danach nicht den alten Stand sehen.
        if (req.method !== 'GET') forgetOverview()
      })
      return sendJson(res, 200, result)
    } catch (err) {
      console.error(`${timestamp()} devhub  ${req.method} ${path}: ${err.message}`)
      return sendJson(res, err.status ?? 500, { error: err.message })
    }
  }

  return serveStatic(req, res, UI_DIR, { spa: true })
}

export function startHub({ port }) {
  const server = createHub()
  return new Promise((resolvePromise, reject) => {
    server.once('error', (err) => {
      if (err.code === 'EADDRINUSE') {
        reject(new Error(`Port ${port} ist belegt - läuft der Hub schon? "devhub service status" zeigt es.`))
        return
      }
      reject(err)
    })
    server.listen(port, '127.0.0.1', () => {
      console.log(`${timestamp()} devhub  Übersicht auf http://devhub.localhost:${port}`)
      const handle = controlHandler({ find: deviceById })
      const own = () => (testRunFile() ? [{ port: CONTROL_PORT, host: 'bedienen', handle }] : [])
      const stopRemote = keepRemote({ overview: sharedOverview, forgetOverview, system: systemState })
      server.once('close', stopRemote)
      server.once('close', keepViews({ overview: sharedOverview, address: tailnetAddress, own }))
      // Eine zweite Instanz zum Entwickeln meldete sonst alles doppelt.
      monitor.start(instance === 'default' ? createAlerts() : undefined)
      reclaimDetached().catch((err) => console.error(`${timestamp()} devhub  Abgelöste Server nicht geprüft: ${err.message}`))
      server.once('close', monitor.stop)
      const trim = () => trimLogs().forEach(({ file, before }) => console.log(`${timestamp()} devhub  Log gekürzt: ${basename(file)} war ${Math.round(before / 1e6)} MB groß`))
      if (instance === 'default') {
        trim()
        const trimmer = setInterval(trim, 60 * 60_000)
        server.once('close', () => clearInterval(trimmer))
      }
      resolvePromise(server)
    })
    for (const signal of ['SIGTERM', 'SIGINT']) {
      process.on(signal, () => {
        console.log(`${timestamp()} devhub  beendet sich - die Dev-Server laufen weiter`)
        server.close(() => process.exit(0))
        // Eine hängende Anfrage soll das Beenden nicht aufhalten, sonst scheitert das Neuladen.
        setTimeout(() => server.closeAllConnections(), 1000)
      })
    }
  })
}
