import AppKit
import ServiceManagement

/// DropAir in the menu bar: always visible to phones, and the target of the share menu.
@main
enum DropAir {
    static func main() {
        let delegate = AppDelegate()
        NSApplication.shared.delegate = delegate
        NSApplication.shared.setActivationPolicy(.accessory)
        withExtendedLifetime(delegate) { NSApplication.shared.run() }
    }
}

final class AppDelegate: NSObject, NSApplicationDelegate, NSMenuDelegate {
    private let transfers = Transfers()
    private lazy var panel = CardPanel(transfers: transfers)
    private let statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)

    func applicationDidFinishLaunching(_ notification: Notification) {
        statusItem.button?.image = NSImage(systemSymbolName: "arrow.up.arrow.down.circle", accessibilityDescription: "DropAir")
        statusItem.menu = NSMenu()
        statusItem.menu?.delegate = self
        _ = panel

        // Lets macOS ask for the permission now, not in the middle of the first transfer.
        DispatchQueue.global().async { _ = try? FileManager.default.contentsOfDirectory(atPath: Transfers.folder.path) }
        transfers.setVisible(!UserDefaults.standard.bool(forKey: "hidden"))
    }

    /// From the share menu (see Share.swift), or files dropped on the app.
    func application(_ application: NSApplication, open urls: [URL]) {
        transfers.send(urls.filter(\.isFileURL))
    }

    /// Opened again from Finder or Spotlight: there is no window to show, so offer to send.
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows: Bool) -> Bool {
        chooseFiles()
        return false
    }

    func applicationWillTerminate(_ notification: Notification) {
        transfers.stopEverything()
    }

    // MARK: menu

    func menuNeedsUpdate(_ menu: NSMenu) {
        menu.removeAllItems()
        func add(_ title: String, _ action: Selector?, on: Bool = false) {
            let item = NSMenuItem(title: title, action: action, keyEquivalent: "")
            item.target = self
            item.state = on ? .on : .off
            menu.addItem(item)
        }

        add(transfers.status, nil)
        add("Visible to Phones", #selector(toggleVisible), on: transfers.isVisible)
        menu.addItem(.separator())
        add("Send Files…", #selector(chooseFiles))
        add("Show Downloads", #selector(showDownloads))
        menu.addItem(.separator())
        for device in transfers.trusted {
            add("Always Accept from “\(device)”", #selector(distrust), on: true)
            menu.items.last?.representedObject = device
        }
        add("Open at Login", #selector(toggleLogin), on: SMAppService.mainApp.status == .enabled)
        add("Quit DropAir", #selector(quit))
    }

    @objc private func toggleVisible() {
        transfers.setVisible(!transfers.isVisible)
        UserDefaults.standard.set(!transfers.isVisible, forKey: "hidden")
    }

    @objc private func distrust(_ item: NSMenuItem) {
        if let device = item.representedObject as? String { transfers.distrust(device) }
    }

    @objc private func chooseFiles() {
        let dialog = NSOpenPanel()
        dialog.allowsMultipleSelection = true
        dialog.prompt = "Send"
        NSApplication.shared.activate(ignoringOtherApps: true)
        if dialog.runModal() == .OK { transfers.send(dialog.urls) }
    }

    @objc private func showDownloads() {
        NSWorkspace.shared.open(Transfers.folder)
    }

    @objc private func toggleLogin() {
        do {
            if SMAppService.mainApp.status == .enabled { try SMAppService.mainApp.unregister() } else { try SMAppService.mainApp.register() }
        } catch {
            NSAlert(error: error).runModal()
        }
        if SMAppService.mainApp.status == .requiresApproval { SMAppService.openSystemSettingsLoginItems() }
    }

    @objc private func quit() {
        NSApplication.shared.terminate(nil)
    }
}
