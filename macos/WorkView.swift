import SwiftUI

/// Nur da, wenn etwas läuft oder wartet: Meist ist die Schlange leer.
struct QueueSection: View {
    let work: WorkStore

    var body: some View {
        if !work.running.isEmpty || !work.waiting.isEmpty {
            SectionTitle("Schwere Läufe")
            ForEach(work.running) { run in
                WorkRow(id: run.id, title: run.title, detail: "\(run.status) · \(run.place)", color: run.pausedAt == nil ? .green : .orange, help: run.cwd, work: work, percent: run.progress?.percent) {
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
                WorkRow(id: run.id, title: run.title, detail: "\(run.waitsFor == "memory" ? "Wartet auf freien Arbeitsspeicher" : "Wartet, Platz \(index + 1)") · \(run.place)", color: .secondary.opacity(0.35), help: run.cwd, work: work) {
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
    @AppStorage("serverOrder") private var order = ServerOrder.unused

    var body: some View {
        let running = order.sort(work.servers.filter(work.isActive))
        let stopped = ServerOrder.name.sort(work.servers.filter { !work.isActive($0) })
        HStack(alignment: .firstTextBaseline) {
            SectionTitle("Server")
            Spacer()
            Menu(order.rawValue) {
                Picker("Sortierung", selection: $order) {
                    ForEach(ServerOrder.allCases, id: \.self) { Text($0.rawValue) }
                }
                .pickerStyle(.inline)
            }
            .menuStyle(.borderlessButton)
            .font(.caption)
            .fixedSize()
            .padding(.trailing, 14)
            .accessibilityLabel("Sortierung: \(order.rawValue)")
        }
        if let problem = work.problem {
            Notice(problem)
        } else if running.isEmpty {
            Notice("Kein Server läuft.")
        }
        ForEach(running) { ServerRow(server: $0, work: work, order: order) }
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
            .accessibilityValue(showsStopped ? "aufgeklappt" : "zugeklappt")
            .padding(.horizontal, 14)
            .padding(.vertical, 6)
            if showsStopped {
                ForEach(stopped) { ServerRow(server: $0, work: work, order: order) }
            }
        }
    }
}

private struct ServerRow: View {
    let server: Server
    let work: WorkStore
    let order: ServerOrder
    @Environment(\.openURL) private var openURL

    var body: some View {
        WorkRow(id: server.id, title: server.session ?? server.title, detail: server.session == nil ? detail : "\(detail) · \(server.title)", color: color, help: [server.url?.absoluteString, server.since.map { "Läuft seit \($0.age())" }].compactMap(\.self).joined(separator: "\n"), work: work) {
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
            LogMenu(server: server)
        }
    }

    /// Nach der Laufzeit sortiert steht sie auch da, sonst die letzte Benutzung.
    private var detail: String {
        server.memory > 0 ? "\(time) · \(memorySize(server.memory))" : time
    }

    private var time: String {
        if server.state == "läuft", order == .unused || order == .name, let used = server.lastUse?.text { return used }
        let text = switch server.state {
        case "läuft": "Läuft"
        case "teilweise": "Läuft teilweise"
        default: "Gestoppt"
        }
        let since = server.since.map { " seit \($0.age())" } ?? ""
        return server.foreign ? "Nicht von devhub gestartet, \(text.lowercased())\(since)" : text + since
    }

    private var color: Color {
        if server.isStopped { return .secondary.opacity(0.35) }
        return server.foreign || server.state == "teilweise" ? .yellow : .green
    }
}

private struct LogMenu: View {
    let server: Server

    var body: some View {
        // Fremde Server schreiben woandershin, und ein nie gestarteter hat noch kein Log.
        let logs = server.foreign ? [] : server.logs.filter { FileManager.default.fileExists(atPath: $0.file.path) }
        if logs.count == 1 {
            IconButton("doc.text", "Log von \(server.title) öffnen") { open(logs[0]) }
        } else if !logs.isEmpty {
            Menu {
                ForEach(logs, id: \.name) { log in Button("Log öffnen: \(log.name)") { open(log) } }
            } label: {
                Image(systemName: "doc.text").accessibilityLabel("Logs von \(server.title)")
            }
            .menuStyle(.borderlessButton)
            .menuIndicator(.hidden)
            .fixedSize()
            .help("Log öffnen")
        }
    }

    private func open(_ log: Server.Log) {
        NSWorkspace.shared.open(log.file)
    }
}

private struct WorkRow<Actions: View>: View {
    let id: String
    let title: String
    let detail: String
    let color: Color
    let help: String
    let work: WorkStore
    var percent: Double?
    @ViewBuilder let actions: Actions

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 10) {
                Circle().fill(color).frame(width: 8, height: 8).accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 1) {
                    Text(title).lineLimit(2)
                    Text(detail).font(.caption).foregroundStyle(.secondary).lineLimit(2)
                }
                .help(help)
                Spacer(minLength: 8)
                if work.busy.contains(id) {
                    ProgressView().controlSize(.small).accessibilityLabel("\(title) wird geschaltet")
                } else {
                    HStack(spacing: 10) { actions }
                }
            }
            if let percent {
                ProgressView(value: percent, total: 100).controlSize(.mini).padding(.leading, 18).accessibilityHidden(true)
            }
            if let message = work.messages[id] {
                HStack(alignment: .top) {
                    Text(message).font(.caption).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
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

struct IconButton: View {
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
