import Foundation
import Observation

/// Ein Gerät, wie `GET /api/devices` es liefert. Alle Regeln (wer dunkel bleiben darf, wer
/// belegt hat) stehen im Hub; hier wird nur angezeigt.
struct Device: Decodable, Identifiable, Equatable {
    struct Claim: Decodable, Equatable {
        let owner: String
        let note: String?
        let until: Double
        let sessionTitle: String?
    }

    let id: String
    let name: String
    let model: String?
    let os: String?
    let platform: String
    let state: String
    let panel: String?
    let test: Bool
    let problem: String?
    let claim: Claim?
}

/// Ein Eintrag je Projekt und Profil, aus `GET /api/overview`.
struct Server: Identifiable, Equatable {
    let project: String
    let profile: String
    let title: String
    /// Name der Claude-Sitzung. Worktrees heißen oft wie gewürfelt.
    let session: String?
    let state: String
    let url: URL?
    /// Nicht von devhub gestartet. Der Hub beendet nur, was ihm gehört, also gibt es hier keine Knöpfe.
    let foreign: Bool
    let since: Date?
    let lastUse: LastUse?
    let memory: Double
    let logs: [Log]

    struct Log: Equatable { let name: String; let file: URL }

    var id: String { "\(project)#\(profile)" }
    var isStopped: Bool { state == "gestoppt" }
}

/// Arbeitsspeicher, auch der komprimierte und ausgelagerte.
func memorySize(_ bytes: Double) -> String { Int64(bytes).formatted(.byteCount(style: .memory)) }

/// Wann ein Server zuletzt benutzt wurde. Ohne `exact` reicht die Beobachtung nicht weiter zurück.
struct LastUse: Decodable, Equatable {
    let at: String
    let exact: Bool

    var date: Date? { Date(hubTime: at) }
    var text: String? {
        guard let date else { return nil }
        if !exact { return "Seit mindestens \(date.age()) unbenutzt" }
        return Date.now.timeIntervalSince(date) < 120 ? "Gerade benutzt" : "Zuletzt benutzt vor \(date.age())"
    }
}

/// Ein schwerer Lauf in der Warteschlange.
struct Run: Decodable, Identifiable, Equatable {
    let id: String
    let label: String
    let cwd: String
    let startedAt: String?
    let project: String?
    let worktree: String?
    let sessionTitle: String?
    let waitsFor: String?
    let pausedAt: String?
    let progress: Progress?
    let memory: Double?

    struct Progress: Decodable, Equatable { let percent: Double?; let text: String }
    /// Wie es um den Lauf steht, der Balken dazu kommt aus `progress.percent`.
    var status: String {
        let time = pausedAt == nil ? since.map { "Läuft seit \($0.age())" } ?? "Läuft" : "Angehalten, Speicher knapp"
        return [time, progress?.text, (memory ?? 0) > 0 ? memorySize(memory!) : nil].compactMap(\.self).joined(separator: " · ")
    }

    var since: Date? { startedAt.flatMap(Date.init(hubTime:)) }

    /// Der Hub hängt oft den ganzen Pfad an den Namen; hier steht der Ordner in der zweiten Zeile.
    private var name: String { label.replacing(" in \(cwd)", with: "").replacing(#/^(ba|z)?sh -l?c /#, with: "") }
    var title: String { sessionTitle ?? name }
    var place: String {
        let folder = project.map { [$0, worktree].compactMap(\.self).joined(separator: " · ") }
            ?? cwd.split(separator: "/").suffix(2).joined(separator: "/")
        return sessionTitle == nil ? folder : "\(name) · \(folder)"
    }
}

struct Overview: Decodable {
    struct Queue: Decodable { let running: [Run]; let waiting: [Run] }
    struct Project: Decodable {
        struct Profile: Decodable {
            struct Process: Decodable { let name: String; let url: String?; let role: String?; let foreign: Bool?; let logFile: String?; let memory: Double? }
            let profile: String
            let state: String
            let since: String?
            let lastUse: LastUse?
            let processes: [Process]
        }
        let name: String
        let title: String
        let sessionTitle: String?
        let adopted: Bool
        let profiles: [Profile]
    }

    let queue: Queue
    let projects: [Project]

    var servers: [Server] {
        projects.filter(\.adopted).flatMap { project in
            project.profiles.map { profile in
                let page = profile.processes.first { $0.role == "frontend" } ?? profile.processes.first
                return Server(
                    project: project.name,
                    profile: profile.profile,
                    title: profile.profile == "default" ? project.title : "\(project.title) · \(profile.profile)",
                    session: project.sessionTitle,
                    state: profile.state,
                    url: page?.url.flatMap(URL.init(string:)),
                    foreign: profile.processes.contains { $0.foreign == true },
                    since: profile.since.flatMap(Date.init(hubTime:)),
                    lastUse: profile.lastUse,
                    memory: profile.processes.reduce(0) { $0 + ($1.memory ?? 0) },
                    logs: profile.processes.compactMap { process in
                        process.logFile.map { Server.Log(name: process.name, file: URL(fileURLWithPath: $0)) }
                    }
                )
            }
        }
    }
}

extension Date {
    /// Der Hub schreibt Millisekunden mit, `ISO8601Format` erwartet sie sonst nicht.
    init?(hubTime: String) {
        guard let date = try? Date(hubTime, strategy: Date.ISO8601FormatStyle(includingFractionalSeconds: true)) else { return nil }
        self = date
    }

    /// „2 Tage“, „3 Std.“: So fällt auf, was vergessen wurde.
    func age(now: Date = .now) -> String {
        let minutes = max(0, Int(now.timeIntervalSince(self) / 60))
        if minutes >= 2880 { return "\(minutes / 1440) Tagen" }
        if minutes >= 1440 { return "einem Tag" }
        if minutes >= 60 { return "\(minutes / 60) Std." }
        return minutes == 0 ? "einem Moment" : "\(minutes) Min."
    }
}

enum ServerOrder: String, CaseIterable {
    case unused = "Lange unbenutzt", oldest = "Älteste zuerst", newest = "Neueste zuerst", name = "Name"

    /// Ohne bekannte Zeit ans Ende, in jeder Richtung.
    func sort(_ servers: [Server]) -> [Server] {
        if self == .name { return servers.sorted { $0.title.localizedStandardCompare($1.title) == .orderedAscending } }
        let timed = servers.map { (server: $0, time: self == .unused ? $0.lastUse?.date : $0.since) }
        let known = timed.filter { $0.time != nil }.sorted { self == .newest ? $0.time! > $1.time! : $0.time! < $1.time! }
        return (known + timed.filter { $0.time == nil }).map(\.server)
    }
}

/// Die Fernbedienung, aus `GET /api/remote`. Der Code selbst steht nur in der Antwort, die ihn erzeugt.
struct Remote: Decodable, Equatable {
    struct Paired: Decodable, Identifiable, Equatable { let id: String; let name: String; let pairedAt: String }
    let enabled: Bool
    let address: String?
    let port: Int
    let codeUntil: Double?
    let devices: [Paired]
    let code: String?
}

enum ServerAction: String { case up, down, restart }
enum RunAction: String { case first, free }

enum HubError: LocalizedError {
    /// Eine andere Sitzung benutzt das Gerät. Nur das lässt sich mit „Trotzdem" übergehen.
    case claimed(String)
    case refused(String)

    var errorDescription: String? {
        switch self {
        case .claimed(let text), .refused(let text): text
        }
    }
}

/// Spricht mit dem Hub auf dieser Maschine.
struct HubClient {
    /// Nur für Proben. Sonst gilt, was in der Registry steht, bei jeder Anfrage neu: Der Port lässt sich ändern.
    var fixedPort: Int?
    var port: Int { fixedPort ?? Self.registeredPort() }

    private static func registeredPort() -> Int {
        struct Registry: Decodable {
            struct Settings: Decodable { let hubPort: Int? }
            let settings: Settings?
        }
        let file = FileManager.default.homeDirectoryForCurrentUser
            .appending(path: ".config/devhub/registry.json")
        let registry = (try? Data(contentsOf: file)).flatMap {
            try? JSONDecoder().decode(Registry.self, from: $0)
        }
        return registry?.settings?.hubPort ?? 4000
    }

    var overview: URL { URL(string: "http://devhub.localhost:\(port)")! }

    func devices(apple: Bool) async throws -> [Device] {
        struct Answer: Decodable { let devices: [Device] }
        let data = try await send("api/devices", query: apple ? nil : "apple=0")
        return try JSONDecoder().decode(Answer.self, from: data).devices
    }

    func setDisplay(_ id: String, on: Bool, force: Bool) async throws {
        struct Body: Encodable { let display: String; let force: Bool }
        let body = try JSONEncoder().encode(Body(display: on ? "on" : "off", force: force))
        _ = try await send("api/devices/\(Self.segment(id))/display", body: body)
    }

    func overviewData() async throws -> Overview {
        try JSONDecoder().decode(Overview.self, from: try await send("api/overview"))
    }

    func machine() async throws -> Machine {
        try JSONDecoder().decode(Machine.self, from: try await send("api/system"))
    }

    /// Der Hub wartet kurz, damit die Hand von der Maus ist.
    func monitorsOff() async throws {
        _ = try await send("api/monitors", body: Data(#"{"display":"off"}"#.utf8))
    }

    func queue() async throws -> Overview.Queue {
        try JSONDecoder().decode(Overview.Queue.self, from: try await send("api/queue"))
    }

    func remote() async throws -> Remote {
        try JSONDecoder().decode(Remote.self, from: try await send("api/remote"))
    }

    func setRemote(enabled: Bool) async throws -> Remote {
        try JSONDecoder().decode(Remote.self, from: try await send("api/remote", body: JSONEncoder().encode(["enabled": enabled])))
    }

    func pairingCode() async throws -> Remote {
        try JSONDecoder().decode(Remote.self, from: try await send("api/remote/code", body: Data("{}".utf8)))
    }

    func unpair(_ id: String) async throws -> Remote {
        try JSONDecoder().decode(Remote.self, from: try await send("api/remote/devices/\(Self.segment(id))/unpair", body: Data("{}".utf8)))
    }

    /// Starten wartet, bis der Server antwortet. Wie lange, bestimmt der Hub je Prozess (bis zu 10 Minuten). Dass etwas nicht geklappt hat, steht auch bei 200 in `warnings`.
    func server(_ server: Server, _ action: ServerAction) async throws {
        struct Body: Encodable { let profile: String }
        struct Answer: Decodable { let ok: Bool?; let warnings: [String]? }
        let data = try await send(
            "api/projects/\(Self.segment(server.project))/\(action.rawValue)",
            body: try JSONEncoder().encode(Body(profile: server.profile)), timeout: 1800
        )
        let answer = try JSONDecoder().decode(Answer.self, from: data)
        if answer.ok == false {
            // Danach kommen Logzeilen, die in der Übersicht besser zu lesen sind.
            let reasons = (answer.warnings ?? []).map { warning in
                String(warning.prefix { $0 != "\n" }).replacing(" Letzte Zeilen:", with: " Mehr steht im Log.")
            }
            throw HubError.refused(reasons.isEmpty ? "Das hat nicht geklappt." : reasons.joined(separator: "\n"))
        }
    }

    func run(_ id: String, _ action: RunAction) async throws {
        _ = try await send("api/queue/\(Self.segment(id))/\(action.rawValue)", body: Data("{}".utf8))
    }

    /// Projektnamen können Schrägstriche enthalten (`t640/beacon`).
    private static func segment(_ text: String) -> String {
        text.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? text
    }

    private func send(_ path: String, query: String? = nil, body: Data? = nil, timeout: Double = 45) async throws -> Data {
        var parts = URLComponents(string: "http://127.0.0.1:\(port)")!
        parts.percentEncodedPath = "/" + path
        parts.query = query
        var request = URLRequest(url: parts.url!, timeoutInterval: timeout)
        if let body {
            request.httpMethod = "POST"
            request.httpBody = body
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        let (data, response) = try await URLSession.shared.data(for: request)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard status == 200 else {
            struct Failure: Decodable { let error: String }
            let text = (try? JSONDecoder().decode(Failure.self, from: data))?.error ?? "devhub antwortet mit \(status)."
            // Der Hinweis auf --force gilt der Kommandozeile, hier gibt es einen Knopf.
            let message = text.replacing(" --force übergeht das.", with: "")
            throw status == 409 ? HubError.claimed(message) : HubError.refused(message)
        }
        return data
    }
}

@MainActor @Observable
final class DeviceStore {
    enum Phase: Equatable { case loading, ready, noHub, failed(String) }

    private(set) var phase = Phase.loading
    private(set) var android: [Device] = []
    private(set) var apple: [Device] = []
    /// iPhone und iPad brauchen nach einer Pause bis zu 20 s. Bis dahin steht das da, statt „nicht erreichbar".
    private(set) var askingApple = false
    private(set) var switching: Set<String> = []
    private(set) var messages: [String: String] = [:]
    private(set) var claimed: [String: Bool] = [:]
    private var order = AnswerOrder()

    let client: HubClient

    init(client: HubClient = HubClient()) {
        self.client = client
    }

    var isEmpty: Bool { android.isEmpty && apple.isEmpty }

    /// Nur solange das Fenster offen ist: Jede Abfrage läuft auch am Telefon und störte sonst Messungen.
    func watch() async {
        async let phones: Void = watchAndroid()
        async let pads: Void = watchApple()
        _ = await (phones, pads)
    }

    private func watchAndroid() async {
        while !Task.isCancelled {
            await refreshAndroid()
            try? await Task.sleep(for: .seconds(5))
        }
    }

    private func watchApple() async {
        while !Task.isCancelled {
            askingApple = true
            if let all = try? await client.devices(apple: true) {
                apple = all.filter { $0.platform == "ios" }
            }
            askingApple = false
            try? await Task.sleep(for: .seconds(20))
        }
    }

    private func refreshAndroid() async {
        let turn = order.next()
        do {
            let fresh = try await client.devices(apple: false)
            guard order.accept(turn) else { return }
            android = fresh
            phase = .ready
        } catch is CancellationError {
            // Fenster zu, kein Befund.
        } catch let error as URLError where error.code == .cancelled {
            // Dasselbe, so meldet es URLSession.
        } catch is URLError {
            phase = .noHub
        } catch {
            phase = .failed(error.localizedDescription)
        }
    }

    func setDisplay(_ id: String, on: Bool, force: Bool = false) async {
        guard switching.insert(id).inserted else { return }
        dismiss(id)
        do {
            try await client.setDisplay(id, on: on, force: force)
        } catch HubError.claimed(let text) {
            messages[id] = text
            claimed[id] = on
        } catch {
            messages[id] = error.localizedDescription
        }
        await refreshAndroid()
        switching.remove(id)
    }

    func dismiss(_ id: String) {
        messages[id] = nil
        claimed[id] = nil
    }
}

/// Eine langsame Abfrage von vorhin soll den Stand nach einem Knopfdruck nicht wieder überschreiben.
struct AnswerOrder {
    private var asked = 0
    private var shown = 0

    mutating func next() -> Int {
        asked += 1
        return asked
    }

    mutating func accept(_ turn: Int) -> Bool {
        guard turn > shown else { return false }
        shown = turn
        return true
    }
}

/// Was das Symbol in der Menüleiste zeigt.
enum Signal {
    case idle, heavy, noHub

    var symbol: String {
        switch self {
        case .idle: "server.rack"
        case .heavy: "hourglass"
        case .noHub: "exclamationmark.triangle"
        }
    }

    var label: String {
        switch self {
        case .idle: "devhub"
        case .heavy: "devhub, ein schwerer Lauf ist aktiv"
        case .noHub: "devhub antwortet nicht"
        }
    }
}

/// Server und Warteschlange. Getrennt von den Geräten, weil diese Abfrage kein Telefon berührt.
@MainActor @Observable
final class WorkStore {
    private(set) var signal = Signal.idle
    private(set) var problem: String?
    private(set) var restartingHub = false
    private(set) var servers: [Server] = []
    private(set) var machine: Machine?
    private(set) var running: [Run] = []
    private(set) var waiting: [Run] = []
    private(set) var busy: Set<String> = []
    private(set) var messages: [String: String] = [:]
    private var order = AnswerOrder()

    let client: HubClient

    init(client: HubClient = HubClient()) {
        self.client = client
        Task { [weak self] in
            while let self {
                await self.refreshSignal()
                try? await Task.sleep(for: .seconds(10))
            }
        }
    }

    /// Läuft auch bei geschlossenem Fenster. Die Abfrage liest nur die Schlange und berührt kein Telefon.
    private func refreshSignal() async {
        do {
            signal = try await client.queue().running.isEmpty ? .idle : .heavy
        } catch is URLError {
            signal = .noHub
        } catch {
            signal = .idle
        }
    }

    func watch() async {
        while !Task.isCancelled {
            async let fresh = try? client.machine()
            await refresh()
            let answer = await fresh
            // Fenster zu ist kein Befund, ein fehlender Hub schon.
            if !Task.isCancelled { machine = answer }
            try? await Task.sleep(for: .seconds(5))
        }
    }

    private func refresh() async {
        let turn = order.next()
        do {
            let fresh = try await client.overviewData()
            guard order.accept(turn) else { return }
            servers = fresh.servers
            running = fresh.queue.running
            waiting = fresh.queue.waiting
            problem = nil
            signal = running.isEmpty ? .idle : .heavy
        } catch is CancellationError {
            // Fenster zu, kein Befund.
        } catch let error as URLError where error.code == .cancelled {
            // Dasselbe, so meldet es URLSession.
        } catch is URLError {
            // Das sagt schon der Bereich darüber.
            signal = .noHub
            problem = nil
            servers = []
            running = []
            waiting = []
        } catch {
            problem = error.localizedDescription
        }
    }

    /// Oben steht, was läuft, was gerade schaltet und was gescheitert ist. Sonst verschwände ein Fehler in der Klappe.
    func isActive(_ server: Server) -> Bool {
        !server.isStopped || busy.contains(server.id) || messages[server.id] != nil
    }

    func restartHub() async {
        guard !restartingHub else { return }
        restartingHub = true
        problem = await HubService.restart()
        for _ in 0..<20 where problem == nil {
            try? await Task.sleep(for: .milliseconds(500))
            await refresh()
            if signal != .noHub { break }
        }
        restartingHub = false
    }

    func perform(_ action: ServerAction, on server: Server) async {
        await perform(server.id) { try await self.client.server(server, action) }
    }

    func perform(_ action: RunAction, on run: Run) async {
        await perform(run.id) { try await self.client.run(run.id, action) }
    }

    private func perform(_ id: String, _ work: () async throws -> Void) async {
        guard busy.insert(id).inserted else { return }
        messages[id] = nil
        do {
            try await work()
        } catch {
            messages[id] = error.localizedDescription
        }
        await refresh()
        busy.remove(id)
    }

    func dismiss(_ id: String) {
        messages[id] = nil
    }
}

/// Startet den Dienst über launchd neu. Der Hub selbst kann das nicht, wenn er hängt. Die Dev-Server laufen weiter.
enum HubService {
    static func restart() async -> String? {
        let domain = "gui/\(getuid())"
        let label = "dev.local.devhub"
        if await launchctl("kickstart", "-k", "\(domain)/\(label)") { return nil }
        // Nicht geladen, etwa nach einem abgebrochenen Einrichten
        let plist = FileManager.default.homeDirectoryForCurrentUser.appending(path: "Library/LaunchAgents/\(label).plist").path
        if await launchctl("bootstrap", domain, plist) { return nil }
        return "devhub ließ sich nicht starten. Im Terminal hilft „devhub service install“."
    }

    private static func launchctl(_ arguments: String...) async -> Bool {
        await withCheckedContinuation { done in
            let process = Process()
            process.executableURL = URL(fileURLWithPath: "/bin/launchctl")
            process.arguments = arguments
            process.standardError = FileHandle.nullDevice
            process.terminationHandler = { done.resume(returning: $0.terminationStatus == 0) }
            do {
                try process.run()
            } catch {
                process.terminationHandler = nil
                done.resume(returning: false)
            }
        }
    }
}

@MainActor @Observable
final class RemoteStore {
    private(set) var remote: Remote?
    private(set) var code: String?
    private(set) var message: String?
    private var messageIsFromPoll = false

    let client: HubClient

    init(client: HubClient = HubClient()) {
        self.client = client
    }

    func watch() async {
        while !Task.isCancelled {
            await load(isPoll: true) { try await self.client.remote() }
            try? await Task.sleep(for: .seconds(2))
        }
    }

    func setEnabled(_ on: Bool) async { await load { try await self.client.setRemote(enabled: on) } }
    func makeCode() async { await load { try await self.client.pairingCode() } }
    func unpair(_ id: String) async { await load { try await self.client.unpair(id) } }

    /// Die Abfrage alle zwei Sekunden räumt nur ihre eigene Meldung weg, nicht die eines Knopfdrucks.
    private func load(isPoll: Bool = false, _ ask: () async throws -> Remote) async {
        do {
            let fresh = try await ask()
            remote = fresh
            // Benutzt oder abgelaufen: Ein alter Code auf dem Schirm führte nur in die Irre.
            code = fresh.codeUntil == nil ? nil : fresh.code ?? code
            if !isPoll || messageIsFromPoll { message = nil }
        } catch is CancellationError {
        } catch let error as URLError where error.code == .cancelled {
        } catch {
            guard !isPoll || message == nil || messageIsFromPoll else { return }
            messageIsFromPoll = isPoll
            message = error is URLError ? "devhub antwortet nicht." : error.localizedDescription
        }
    }
}
