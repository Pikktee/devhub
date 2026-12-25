import net from 'node:net'

/**
 * Verbindung zu einem Port auf dem iPhone, durchs Kabel. macOS bringt den Vermittler dafür mit (usbmuxd).
 * So muss am iPhone nichts im WLAN lauschen.
 */
const SOCKET = '/var/run/usbmuxd'

const message = (fields) => {
  const value = (v) => (typeof v === 'number' ? `<integer>${v}</integer>` : `<string>${v}</string>`)
  const dict = Object.entries({ ClientVersionString: 'devhub', ProgName: 'devhub', ...fields }).map(([k, v]) => `<key>${k}</key>${value(v)}`)
  const body = Buffer.from(`<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict>${dict.join('')}</dict></plist>`)
  const head = Buffer.alloc(16)
  head.writeUInt32LE(16 + body.length, 0)
  head.writeUInt32LE(1, 4)
  head.writeUInt32LE(8, 8)
  return Buffer.concat([head, body])
}

/** Schickt eine Anfrage und liefert die Antwort samt Verbindung, denn nach `Connect` gehört sie dem Gerät. */
function ask(fields, path) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(path)
    let seen = Buffer.alloc(0)
    const onData = (chunk) => {
      seen = Buffer.concat([seen, chunk])
      if (seen.length < 16 || seen.length < seen.readUInt32LE(0)) return
      socket.off('data', onData).off('error', reject).off('close', onClose).setTimeout(0)
      resolve({ socket, text: seen.subarray(16, seen.readUInt32LE(0)).toString() })
    }
    const onClose = () => reject(new Error('usbmuxd hat die Verbindung geschlossen'))
    socket.on('data', onData).on('error', reject).on('close', onClose)
    socket.setTimeout(5000, () => socket.destroy(new Error('usbmuxd antwortet nicht')))
    socket.write(message(fields))
  })
}

export const parseDevices = (text) =>
  text
    .split('<key>Properties</key>')
    .slice(1)
    .map((part) => {
      const value = (key) => part.match(new RegExp(`<key>${key}</key>\\s*<(?:integer|string)>([^<]+)`))?.[1]
      return { id: Number(value('DeviceID')), usb: value('ConnectionType') === 'USB', udid: value('SerialNumber') }
    })

/** Was gerade wirklich am Kabel hängt, nicht nur im WLAN. */
export async function onCable({ path = SOCKET } = {}) {
  const { socket, text } = await ask({ MessageType: 'ListDevices' }, path)
  socket.destroy()
  return parseDevices(text).filter((d) => d.usb)
}

export async function connectTo(udid, port, { path = SOCKET } = {}) {
  const found = (await onCable({ path })).find((d) => d.udid === udid)
  if (!found) throw Object.assign(new Error('Das iPhone hängt nicht am Kabel.'), { status: 409 })
  // Der Port steht in Netzwerk-Bytefolge.
  const { socket, text } = await ask({ MessageType: 'Connect', DeviceID: found.id, PortNumber: ((port & 255) << 8) | (port >> 8) }, path)
  const code = Number(text.match(/<key>Number<\/key>\s*<integer>(\d+)/)?.[1] ?? -1)
  if (code === 0) return socket
  socket.destroy()
  throw Object.assign(new Error(`Am iPhone antwortet nichts auf Port ${port}`), { code: 'NOT_LISTENING' })
}
