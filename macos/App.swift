import SwiftUI

@main
struct DevhubMenuApp: App {
    @State private var store = DeviceStore()
    @State private var work = WorkStore()

    var body: some Scene {
        MenuBarExtra {
            PanelView(store: store, work: work)
        } label: {
            // Das Symbol sagt auch bei geschlossenem Fenster, ob gerade etwas den Rechner auslastet.
            Image(systemName: work.signal.symbol).accessibilityLabel(work.signal.label)
        }
        .menuBarExtraStyle(.window)
    }
}
