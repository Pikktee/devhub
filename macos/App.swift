import SwiftUI

@main
struct DevhubMenuApp: App {
    @State private var store = DeviceStore()
    @State private var work = WorkStore()

    var body: some Scene {
        MenuBarExtra("devhub", systemImage: "server.rack") {
            PanelView(store: store, work: work)
        }
        .menuBarExtraStyle(.window)
    }
}
