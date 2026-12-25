import Foundation
import Observation

/// Ein Gerät, wie `GET /api/devices` es liefert. Alle Regeln (wer dunkel bleiben darf, wer
/// belegt hat) stehen im Hub; hier wird nur angezeigt.
struct Device: Decodable, Identifiable, Equatable {
    struct Claim: Decodable, Equatable {
        let owner: String
        let note: String?
        let until: Double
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
    let state: String
    let url: URL?
    /// Nicht von devhub gestartet. Der Hub beendet nur, was ihm gehört, also gibt es hier keine Knöpfe.
    let foreign: Bool

    var id: String { "\(project)#\(profile)" }
    var isStopped: Bool { state == "gestoppt" }
}

/// Ein schwerer Lauf in der Warteschlange.
struct Run: Decodable, Identifiable, Equatable {
    let id: String
    let label: String
    let cwd: String

    /// Der Hub hängt oft den ganzen Pfad an den Namen; hier steht der Ordner in der zweiten Zeile.
    var title: String { label.replacing(" in \(cwd)", with: "") }
    var folder: String { cwd.split(separator: "/").suffix(2).joined(separator: "/") }
}

struct Overview: Decodable {
    struct Queue: Decodable { let running: [Run]; let waiting: [Run] }
    struct Project: Decodable {
        struct Profile: Decodable {
            struct Process: Decodable { let url: String?; let role: String?; let foreign: Bool? }
            let profile: String
            let state: String
            let processes: [Process]
        }
        let name: String
        let title: String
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
                    state: profile.state,
                    url: page?.url.flatMap(URL.init(string:)),
                    foreign: profile.processes.contains { $0.foreign == true }
                )
            }
        }
    }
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
    let port: Int

    /// Der Port steht in der Registry, nicht hier: Er lässt sich in den Einstellungen ändern.
    static func fromRegistry() -> HubClient {
        struct Registry: Decodable {
            struct Settings: Decodable { let hubPort: Int? }
            let settings: Settings?
        }
        let file = FileManager.default.homeDirectoryForCurrentUser
            .appending(path: ".config/devhub/registry.json")
        let registry = (try? Data(contentsOf: file)).flatMap {
            try? JSONDecoder().decode(Registry.self, from: $0)
        }
        return HubClient(port: registry?.settings?.hubPort ?? 4000)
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

    /// Starten wartet, bis der Server antwortet. Dass etwas nicht geklappt hat, steht auch bei 200 in `warnings`.
    func server(_ server: Server, _ action: ServerAction) async throws {
        struct Body: Encodable { let profile: String }
        struct Answer: Decodable { let ok: Bool?; let warnings: [String]? }
        let data = try await send(
            "api/projects/\(Self.segment(server.project))/\(action.rawValue)",
            body: try JSONEncoder().encode(Body(profile: server.profile)), timeout: 150
        )
        let answer = try JSONDecoder().decode(Answer.self, from: data)
        if answer.ok == false {
            // Danach kommen Logzeilen, die in der Übersicht besser zu lesen sind.
            let reasons = (answer.warnings ?? []).map { warning in
                String(warning.prefix { $0 != "\n" }).replacing(" Letzte Zeilen:", with: " Mehr im Log der Übersicht.")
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
    enum Phase { case loading, ready, noHub }

    private(set) var phase = Phase.loading
    private(set) var android: [Device] = []
    private(set) var apple: [Device] = []
    /// iPhone und iPad brauchen nach einer Pause bis zu 20 s. Bis dahin steht das da, statt „nicht erreichbar".
    private(set) var askingApple = false
    private(set) var switching: Set<String> = []
    private(set) var messages: [String: String] = [:]
    private(set) var claimed: [String: Bool] = [:]

    let client: HubClient

    init(client: HubClient = .fromRegistry()) {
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
        do {
            android = try await client.devices(apple: false)
            phase = .ready
        } catch is CancellationError {
            // Fenster zu, kein Befund.
        } catch let error as URLError where error.code == .cancelled {
            // Dasselbe, so meldet es URLSession.
        } catch {
            phase = .noHub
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

/// Server und Warteschlange. Getrennt von den Geräten, weil diese Abfrage kein Telefon berührt.
@MainActor @Observable
final class WorkStore {
    private(set) var reachable = false
    private(set) var servers: [Server] = []
    private(set) var running: [Run] = []
    private(set) var waiting: [Run] = []
    private(set) var busy: Set<String> = []
    private(set) var messages: [String: String] = [:]

    let client: HubClient

    init(client: HubClient = .fromRegistry()) {
        self.client = client
    }

    func watch() async {
        while !Task.isCancelled {
            await refresh()
            try? await Task.sleep(for: .seconds(5))
        }
    }

    private func refresh() async {
        do {
            let fresh = try await client.overviewData()
            servers = fresh.servers
            running = fresh.queue.running
            waiting = fresh.queue.waiting
            reachable = true
        } catch is CancellationError {
            // Fenster zu, kein Befund.
        } catch let error as URLError where error.code == .cancelled {
            // Dasselbe, so meldet es URLSession.
        } catch {
            reachable = false
        }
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
