import SwiftUI

/// Handy koppeln und abmelden. Gleichwertig zu `devhub remote` im Terminal.
struct RemoteView: View {
    let store: RemoteStore
    let close: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 0) {
                IconButton("chevron.left", "Zurück") { close() }
                    .padding(.leading, 10)
                    .padding(.top, 8)
                SectionTitle("Fernbedienung").padding(.leading, -8)
            }
            if let remote = store.remote {
                Toggle("Vom Handy aus bedienen", isOn: Binding(
                    get: { remote.enabled },
                    set: { on in Task { await store.setEnabled(on) } }
                ))
                .toggleStyle(.switch)
                .controlSize(.small)
                .padding(.horizontal, 14)
                .padding(.vertical, 6)
                if remote.enabled {
                    Notice(remote.address == nil
                        ? "Tailscale ist nicht verbunden. Bis dahin ist der Mac vom Handy aus nicht erreichbar."
                        : "Nur gekoppelte Geräte, nur über Tailscale.")
                    PairingCode(code: store.code, until: remote.codeUntil) { await store.makeCode() }
                }
                SectionTitle("Gekoppelt")
                if remote.devices.isEmpty { Notice("Noch kein Gerät.") }
                ForEach(remote.devices) { device in
                    HStack {
                        VStack(alignment: .leading, spacing: 1) {
                            Text(device.name).lineLimit(1)
                            if let date = Date(hubTime: device.pairedAt) {
                                Text("seit \(date.formatted(date: .abbreviated, time: .shortened))").font(.caption).foregroundStyle(.secondary)
                            }
                        }
                        Spacer()
                        Button("Abmelden") { Task { await store.unpair(device.id) } }
                            .controlSize(.small)
                            .accessibilityLabel("\(device.name) abmelden")
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 5)
                }
            }
            if let message = store.message { Notice(message) }
        }
        .task { await store.watch() }
    }
}

private struct PairingCode: View {
    let code: String?
    let until: Double?
    let make: () async -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            if let code, let until {
                Text("\(code.prefix(4)) \(code.suffix(4))")
                    .font(.system(.title, design: .monospaced, weight: .semibold))
                    .textSelection(.enabled)
                    // Buchstabe für Buchstabe, sonst liest VoiceOver ein Wort
                    .accessibilityLabel("Code \(code.map(String.init).joined(separator: " "))")
                Text("Am Handy auf der devhub-Seite eintippen. Gilt einmal, bis \(Date(timeIntervalSince1970: until / 1000).formatted(date: .omitted, time: .shortened)).")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            } else {
                Button("Handy koppeln") { Task { await make() } }
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 6)
    }
}
