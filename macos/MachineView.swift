import SwiftUI

/// Wie es dem Rechner geht, aus `GET /api/system`. Was knapp heißt, entscheidet der Hub.
struct Machine: Decodable, Equatable {
    struct Processor: Decodable, Equatable { let percent: Int; let other: Int }
    struct Memory: Decodable, Equatable { let available: Int }
    struct Disk: Decodable, Equatable { let name: String; let free: Double }
    struct Problem: Decodable, Equatable { let level: String; let text: String }
    /// Wer den Prozessor braucht (`percent`) oder den Arbeitsspeicher (`bytes`). Das sind oft verschiedene.
    struct User: Decodable, Equatable { let name: String; let session: String?; let detail: String?; let percent: Int?; let bytes: Double? }

    let load: String
    let busy: Bool
    let cpu: Processor
    let memory: Memory
    let disks: [Disk]
    let problems: [Problem]
    let byCpu: [User]
    let byMemory: [User]
}

/// Geht es dem Rechner gut, und wenn nicht, wer beschäftigt ihn?
struct MachineSection: View {
    let machine: Machine
    @State private var showsUsers = false

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 10) {
                Circle().fill(machine.busy ? .orange : .green).frame(width: 8, height: 8).accessibilityHidden(true)
                Text(machine.load).font(.headline).accessibilityAddTraits(.isHeader)
            }
            Text(values).font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true).padding(.leading, 18)
            ForEach(machine.problems, id: \.text) { problem in
                Label(problem.text, systemImage: "exclamationmark.triangle")
                    .font(.caption)
                    .foregroundStyle(problem.level == "bad" ? .red : .orange)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.leading, 18)
            }
            Button {
                showsUsers.toggle()
            } label: {
                Label(showsUsers || machine.byCpu.isEmpty ? "Wer braucht was?" : "Prozessor vor allem: \(machine.byCpu[0].name)",
                      systemImage: showsUsers ? "chevron.down" : "chevron.right")
                    .font(.callout)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityValue(showsUsers ? "aufgeklappt" : "zugeklappt")
            .padding(.top, 4)
            if showsUsers {
                ListTitle("Prozessor, \(machine.cpu.percent) % belegt")
                ForEach(machine.byCpu, id: \.name) { UserRow(user: $0, value: "\($0.percent ?? 0) %") }
                UserRow(user: .init(name: "Übriges", session: nil, detail: "Kurze Befehle, kleine Programme, Systemkern", percent: nil, bytes: nil),
                        value: "\(machine.cpu.other) %")
                ListTitle("Arbeitsspeicher, die größten")
                ForEach(machine.byMemory, id: \.name) { UserRow(user: $0, value: Int64($0.bytes ?? 0).formatted(.byteCount(style: .memory))) }
            }
        }
        .padding(.horizontal, 14)
        .padding(.top, 12)
        .padding(.bottom, 4)
    }

    private var values: String {
        let disk = machine.disks.prefix(1).map { "\($0.name) \(Int(($0.free / 1e9).rounded())) GB frei" }
        return (["Prozessor \(machine.cpu.percent) %", "Arbeitsspeicher \(machine.memory.available) % frei"] + disk).joined(separator: " · ")
    }
}

private struct ListTitle: View {
    let text: String

    init(_ text: String) { self.text = text }

    var body: some View {
        Text(text).font(.caption.weight(.semibold)).foregroundStyle(.secondary).padding(.leading, 18).padding(.top, 6)
            .accessibilityAddTraits(.isHeader)
    }
}

private struct UserRow: View {
    let user: Machine.User
    let value: String

    var body: some View {
        HStack(spacing: 10) {
            VStack(alignment: .leading, spacing: 1) {
                Text(user.name).lineLimit(1)
                if !detail.isEmpty { Text(detail).font(.caption).foregroundStyle(.secondary).lineLimit(1) }
            }
            Spacer(minLength: 8)
            Text(value).monospacedDigit()
        }
        .padding(.leading, 18)
        .padding(.vertical, 3)
        .accessibilityElement(children: .combine)
    }

    private var detail: String { [user.session, user.detail].compactMap(\.self).joined(separator: " · ") }
}
