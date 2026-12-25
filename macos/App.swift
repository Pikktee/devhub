import SwiftUI

@main
struct DevhubMenuApp: App {
    @State private var store = DeviceStore()

    var body: some Scene {
        MenuBarExtra("devhub", systemImage: "iphone.gen2") {
            PanelView(store: store)
        }
        .menuBarExtraStyle(.window)
    }
}
