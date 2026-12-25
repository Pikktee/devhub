import SwiftUI

/// Nur da, wenn etwas läuft oder wartet: Meist ist die Schlange leer.
struct QueueSection: View {
    let work: WorkStore

    var body: some View {
        if !work.running.isEmpty || !work.waiting.isEmpty {
            SectionTitle("Schwere Läufe")
            ForEach(work.running) { run in
                WorkRow(id: run.id, title: run.title, detail: "Läuft · \(run.folder)", color: .green, help: run.cwd, work: work) {
                    Menu {
                        // Der Lauf selbst geht weiter; das ist für einen, der hängt.
                        Button("Platz freigeben") { Task { await work.perform(.free, on: run) } }
                    } label: {
                        Image(systemName: "ellipsis").accessibilityLabel("Mehr zu \(run.title)")
                    }
                    .menuStyle(.borderlessButton)
                    .menuIndicator(.hidden)
                    .fixedSize()
                }
            }
            ForEach(Array(work.waiting.enumerated()), id: \.element.id) { index, run in
                WorkRow(id: run.id, title: run.title, detail: "Wartet, Platz \(index + 1) · \(run.folder)", color: .secondary.opacity(0.35), help: run.cwd, work: work) {
                    if index > 0 {
                        IconButton("arrow.up", "\(run.title) vorziehen") { await work.perform(.first, on: run) }
                    }
                }
            }
        }
    }
}

struct ServerSection: View {
    let work: WorkStore
    @State private var showsStopped = false

    var body: some View {
        let running = work.servers.filter { !$0.isStopped }
        let stopped = work.servers.filter(\.isStopped)
        SectionTitle("Server")
        if running.isEmpty { Notice("Kein Server läuft.") }
        ForEach(running) { ServerRow(server: $0, work: work) }
        if !stopped.isEmpty {
            Button {
                showsStopped.toggle()
            } label: {
                Label("\(stopped.count) gestoppt", systemImage: showsStopped ? "chevron.down" : "chevron.right")
                    .font(.callout)
                    .foregroundStyle(.secondary)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .padding(.horizontal, 14)
            .padding(.vertical, 6)
            if showsStopped {
                ForEach(stopped) { ServerRow(server: $0, work: work) }
            }
        }
    }
}

private struct ServerRow: View {
    let server: Server
    let work: WorkStore
    @Environment(\.openURL) private var openURL

    var body: some View {
        WorkRow(id: server.id, title: server.title, detail: detail, color: color, help: server.url?.absoluteString ?? "", work: work) {
            if server.isStopped {
                IconButton("play", "\(server.title) starten") { await work.perform(.up, on: server) }
            } else {
                if let url = server.url {
                    IconButton("arrow.up.right.square", "\(server.title) im Browser öffnen") { openURL(url) }
                }
                if !server.foreign {
                    IconButton("arrow.clockwise", "\(server.title) neu starten") { await work.perform(.restart, on: server) }
                    IconButton("stop", "\(server.title) stoppen") { await work.perform(.down, on: server) }
                }
            }
        }
    }

    private var detail: String {
        let text = switch server.state {
        case "läuft": "Läuft"
        case "teilweise": "Läuft teilweise"
        default: "Gestoppt"
        }
        return server.foreign ? "\(text), nicht von devhub gestartet" : text
    }

    private var color: Color {
        if server.isStopped { return .secondary.opacity(0.35) }
        return server.foreign || server.state == "teilweise" ? .yellow : .green
    }
}

private struct WorkRow<Actions: View>: View {
    let id: String
    let title: String
    let detail: String
    let color: Color
    let help: String
    let work: WorkStore
    @ViewBuilder let actions: Actions

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 10) {
                Circle().fill(color).frame(width: 8, height: 8).accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 1) {
                    Text(title).lineLimit(1).truncationMode(.middle)
                    Text(detail).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                }
                .help(help)
                Spacer(minLength: 8)
                if work.busy.contains(id) {
                    ProgressView().controlSize(.small)
                } else {
                    HStack(spacing: 10) { actions }
                }
            }
            if let message = work.messages[id] {
                HStack(alignment: .top) {
                    Text(message).font(.caption).lineLimit(6).fixedSize(horizontal: false, vertical: true)
                    Spacer()
                    Button("OK") { work.dismiss(id) }.controlSize(.small)
                }
                .padding(10)
                .background(.quaternary, in: .rect(cornerRadius: 6))
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 5)
    }
}

private struct IconButton: View {
    let symbol: String
    let label: String
    let action: () async -> Void

    init(_ symbol: String, _ label: String, action: @escaping () async -> Void) {
        self.symbol = symbol
        self.label = label
        self.action = action
    }

    var body: some View {
        Button { Task { await action() } } label: {
            Image(systemName: symbol).frame(width: 18, height: 18).contentShape(.rect)
        }
        .buttonStyle(.borderless)
        .help(label)
        .accessibilityLabel(label)
    }
}
