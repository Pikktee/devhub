import SwiftUI

/// Wie es dem Rechner geht, aus `GET /api/system`. Was knapp heißt, entscheidet der Hub.
struct Machine: Decodable, Equatable {
    struct Processor: Decodable, Equatable { let percent: Int }
    struct Memory: Decodable, Equatable { let available: Int }
    struct Disk: Decodable, Equatable { let name: String; let free: Double }
    struct Problem: Decodable, Equatable { let level: String; let text: String }
    struct Consumer: Decodable, Equatable { let name: String; let session: String?; let detail: String?; let cpu: Int; let memory: Double }

    let load: String
    let busy: Bool
    let cpu: Processor
    let memory: Memory
    let disks: [Disk]
    let problems: [Problem]
    let consumers: [Consumer]
}

/// Geht es dem Rechner gut, und wenn nicht, wer beschäftigt ihn?
struct MachineSection: View {
    let machine: Machine
    @State private var showsConsumers = false

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 10) {
                Circle().fill(machine.busy ? .orange : .green).frame(width: 8, height: 8).accessibilityHidden(true)
                Text(machine.load).font(.headline).accessibilityAddTraits(.isHeader)
            }
            Text(values).font(.caption).foregroundStyle(.secondary).padding(.leading, 18)
            ForEach(machine.problems, id: \.text) { problem in
                Label(problem.text, systemImage: "exclamationmark.triangle")
                    .font(.caption)
                    .foregroundStyle(problem.level == "bad" ? .red : .orange)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.leading, 18)
            }
            Button {
                showsConsumers.toggle()
            } label: {
                Label(showsConsumers ? "Wer beschäftigt ihn?" : "Am meisten: \(machine.consumers.first?.name ?? "niemand")",
                      systemImage: showsConsumers ? "chevron.down" : "chevron.right")
                    .font(.callout)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityValue(showsConsumers ? "aufgeklappt" : "zugeklappt")
            .padding(.top, 4)
            if showsConsumers {
                ForEach(machine.consumers, id: \.name) { ConsumerRow(consumer: $0) }
            }
        }
        .padding(.horizontal, 14)
        .padding(.top, 12)
        .padding(.bottom, 4)
    }

    private var values: String {
        let disk = machine.disks.prefix(1).map { "\($0.name) \(Int(($0.free / 1e9).rounded())) GB frei" }
        return (["Prozessor \(machine.cpu.percent) %", "Speicher \(machine.memory.available) % frei"] + disk).joined(separator: " · ")
    }
}

private struct ConsumerRow: View {
    let consumer: Machine.Consumer

    var body: some View {
        HStack(spacing: 10) {
            VStack(alignment: .leading, spacing: 1) {
                Text(consumer.name).lineLimit(1)
                if !detail.isEmpty { Text(detail).font(.caption).foregroundStyle(.secondary).lineLimit(1) }
            }
            Spacer(minLength: 8)
            Text("\(consumer.cpu) %").monospacedDigit()
            Text(Int64(consumer.memory).formatted(.byteCount(style: .memory)))
                .monospacedDigit()
                .foregroundStyle(.secondary)
                .frame(width: 64, alignment: .trailing)
        }
        .padding(.leading, 18)
        .padding(.vertical, 3)
        .accessibilityElement(children: .combine)
    }

    private var detail: String { [consumer.session, consumer.detail].compactMap(\.self).joined(separator: " · ") }
}
