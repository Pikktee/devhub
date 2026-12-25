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
        _ = try await send("api/devices/\(id)/display", body: body)
    }

    private func send(_ path: String, query: String? = nil, body: Data? = nil) async throws -> Data {
        var parts = URLComponents(string: "http://127.0.0.1:\(port)")!
        parts.path = "/" + path
        parts.query = query
        var request = URLRequest(url: parts.url!, timeoutInterval: 45)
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
