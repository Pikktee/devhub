import ServiceManagement
import SwiftUI

struct PanelView: View {
    let store: DeviceStore
    let work: WorkStore
    @State private var contentHeight: CGFloat = 200

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    if work.reachable { QueueSection(work: work) }
                    SectionTitle("Testgeräte")
                    DeviceList(store: store)
                    // Zuletzt, weil die Liste lang werden kann
                    if work.reachable { ServerSection(work: work) }
                }
                .padding(.bottom, 8)
                .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { contentHeight = $0 }
            }
            .scrollBounceBehavior(.basedOnSize)
            // Ein ScrollView hat keine eigene Höhe: so hoch wie der Inhalt, aber nie höher als der Bildschirm.
            .frame(height: min(contentHeight, 560))
            Divider()
            PanelFooter(overview: store.client.overview)
        }
        .frame(width: 340)
        .task {
            async let devices: Void = store.watch()
            async let servers: Void = work.watch()
            _ = await (devices, servers)
        }
    }
}

struct SectionTitle: View {
    let text: String

    init(_ text: String) { self.text = text }

    var body: some View {
        Text(text)
            .font(.headline)
            .accessibilityAddTraits(.isHeader)
            .padding(.horizontal, 14)
            .padding(.top, 12)
            .padding(.bottom, 4)
    }
}

private struct DeviceList: View {
    let store: DeviceStore

    var body: some View {
        switch store.phase {
        case .loading:
            ProgressView().controlSize(.small).frame(maxWidth: .infinity).padding(14)
        case .noHub:
            Notice("devhub antwortet nicht. Im Terminal „devhub service install“ startet es neu.")
        case .ready:
            ForEach(store.android) { DeviceRow(device: $0, store: store) }
            ForEach(store.apple) { DeviceRow(device: $0, store: store) }
            if store.apple.isEmpty && store.askingApple {
                Notice("Suche iPhone und iPad …")
            } else if store.isEmpty {
                Notice("Kein Gerät verbunden.")
            }
        }
    }
}

struct Notice: View {
    let text: String

    init(_ text: String) { self.text = text }

    var body: some View {
        Text(text)
            .font(.callout)
            .foregroundStyle(.secondary)
            .fixedSize(horizontal: false, vertical: true)
            .padding(.horizontal, 14)
            .padding(.vertical, 8)
    }
}

private struct DeviceRow: View {
    let device: Device
    let store: DeviceStore

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 10) {
                Circle().fill(DeviceState.color(device.state)).frame(width: 8, height: 8)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 1) {
                    Text(device.name).lineLimit(1)
                    Text(DeviceState.text(device.state)).font(.caption).foregroundStyle(.secondary)
                    if let claim = device.claim { ClaimLine(claim: claim) }
                }
                .help([device.model, device.os].compactMap(\.self).joined(separator: ", "))
                Spacer(minLength: 8)
                // Nur Testgeräte dürfen entsperrt dunkel bleiben, die anderen haben keinen Schalter.
                if device.test, device.platform == "android", let panel = device.panel, device.state != "gesperrt" {
                    DisplaySwitch(id: device.id, name: device.name, isOn: panel == "on", store: store)
                }
            }
            if let problem = device.problem {
                Text(problem).font(.caption).foregroundStyle(.orange)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if let message = store.messages[device.id] {
                MessageBox(id: device.id, text: message, retry: store.claimed[device.id], store: store)
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 6)
    }
}

private struct ClaimLine: View {
    let claim: Device.Claim

    var body: some View {
        let until = Date(timeIntervalSince1970: claim.until / 1000).formatted(date: .omitted, time: .shortened)
        let what = claim.note.flatMap { $0.isEmpty ? nil : $0 } ?? (claim.owner as NSString).lastPathComponent
        Text("Belegt bis \(until): \(what)")
            .font(.caption)
            .foregroundStyle(.secondary)
            .lineLimit(2)
            .help(claim.owner)
    }
}

private struct DisplaySwitch: View {
    let id: String
    let name: String
    let isOn: Bool
    let store: DeviceStore

    var body: some View {
        if store.switching.contains(id) {
            ProgressView().controlSize(.small)
        } else {
            HStack(spacing: 6) {
                Text("Display").font(.caption).foregroundStyle(.secondary).accessibilityHidden(true)
                Toggle("Display \(name)", isOn: Binding(
                    get: { isOn },
                    set: { on in Task { await store.setDisplay(id, on: on) } }
                ))
                .toggleStyle(.switch)
                .controlSize(.small)
                .labelsHidden()
            }
            .help(isOn ? "Display ausschalten, das Gerät bleibt wach" : "Display einschalten")
        }
    }
}

private struct MessageBox: View {
    let id: String
    let text: String
    /// Die gewünschte Stellung, wenn „Trotzdem" etwas nützt.
    let retry: Bool?
    let store: DeviceStore

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(text).font(.caption).fixedSize(horizontal: false, vertical: true)
            HStack {
                Spacer()
                Button(retry == nil ? "OK" : "Abbrechen") { store.dismiss(id) }
                if let retry {
                    Button("Trotzdem") { Task { await store.setDisplay(id, on: retry, force: true) } }
                }
            }
            .controlSize(.small)
        }
        .padding(10)
        .background(.quaternary, in: .rect(cornerRadius: 6))
    }
}

private struct PanelFooter: View {
    let overview: URL
    @Environment(\.openURL) private var openURL
    @State private var startsAtLogin = SMAppService.mainApp.status == .enabled

    var body: some View {
        HStack {
            Button("Übersicht öffnen") { openURL(overview) }
            Spacer()
            Menu {
                Toggle("Beim Anmelden starten", isOn: Binding(
                    get: { startsAtLogin },
                    set: { on in
                        try? on ? SMAppService.mainApp.register() : SMAppService.mainApp.unregister()
                        startsAtLogin = SMAppService.mainApp.status == .enabled
                    }
                ))
                Divider()
                Button("Beenden") { NSApp.terminate(nil) }
            } label: {
                Image(systemName: "gearshape").accessibilityLabel("Einstellungen")
            }
            .menuIndicator(.hidden)
            .fixedSize()
        }
        .buttonStyle(.borderless)
        .menuStyle(.borderlessButton)
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
    }
}

/// Die Wörter kommen vom Hub; hier bekommen sie Farbe und einen Handgriff ohne Befehl.
private enum DeviceState {
    static func color(_ state: String) -> Color {
        switch state {
        case "bereit": .green
        case "gesperrt": .yellow
        case "dunkel": .secondary
        default: .secondary.opacity(0.35)
        }
    }

    static func text(_ state: String) -> String {
        switch state {
        case "bereit": "Bereit"
        case "dunkel": "Bereit, Display aus"
        case "gesperrt": "Gesperrt, bitte am Gerät entsperren"
        case "nicht erreichbar": "Nicht erreichbar, ans Kabel oder ins WLAN"
        default: "Zustand unbekannt"
        }
    }
}
