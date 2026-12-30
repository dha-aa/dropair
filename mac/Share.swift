import AppKit
import UniformTypeIdentifiers

/// "DropAir" in the share menu. Hands the files to the app, which shows the phones.
@objc(ShareController)
final class ShareController: NSViewController {
    private static let keepCopiesFor = 24 * 60 * 60.0

    override func loadView() {
        view = NSView() // nothing to see here
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        guard let context = extensionContext else { return }
        Task { @MainActor in
            do {
                var files: [URL] = []
                for item in context.inputItems.compactMap({ $0 as? NSExtensionItem }) {
                    for attachment in item.attachments ?? [] { files.append(try await self.file(from: attachment)) }
                }
                // This extension is in DropAir.app/Contents/PlugIns.
                let app = Bundle.main.bundleURL.deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
                let configuration = NSWorkspace.OpenConfiguration()
                configuration.activates = false
                _ = try await NSWorkspace.shared.open(files, withApplicationAt: app, configuration: configuration)
                context.completeRequest(returningItems: nil)
            } catch {
                context.cancelRequest(withError: error)
            }
        }
    }

    private func file(from attachment: NSItemProvider) async throws -> URL {
        if attachment.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier) {
            let item = try await attachment.loadItem(forTypeIdentifier: UTType.fileURL.identifier)
            if let url = item as? URL { return url }
            if let data = item as? Data, let url = URL(dataRepresentation: data, relativeTo: nil) { return url }
        }

        // A picture that isn't a file yet, for example copied out of a document.
        let types = attachment.registeredTypeIdentifiers
        if types.allSatisfy({ [UTType.image.identifier, UTType.tiff.identifier].contains($0) }) {
            let item = try await attachment.loadItem(forTypeIdentifier: types.first ?? UTType.image.identifier)
            return try save(picture: item, name: attachment.suggestedName ?? "Picture")
        }

        // Some apps share the contents of a file.
        let type = types.first ?? UTType.data.identifier
        let name = attachment.suggestedName
        return try await withCheckedThrowingContinuation { continuation in
            _ = attachment.loadFileRepresentation(forTypeIdentifier: type) { url, error in
                // The file is gone after this callback.
                continuation.resume(with: Result {
                    guard let url else { throw error ?? CocoaError(.fileReadUnknown) }
                    let copy = try ShareController.newFile(name: name ?? url.lastPathComponent, type: type)
                    try FileManager.default.copyItem(at: url, to: copy)
                    return copy
                })
            }
        }
    }

    /// As PNG: phones don't show TIFF, which is what bare pictures are on a Mac.
    private func save(picture item: NSSecureCoding, name: String) throws -> URL {
        var image = item as? NSImage
        if let data = item as? Data {
            image = try NSImage(data: data) ?? NSKeyedUnarchiver.unarchivedObject(ofClass: NSImage.self, from: data)
        }
        guard let tiff = image?.tiffRepresentation,
              let png = NSBitmapImageRep(data: tiff)?.representation(using: .png, properties: [:]) else { throw CocoaError(.fileReadCorruptFile) }
        let copy = try ShareController.newFile(name: name, type: UTType.png.identifier)
        try png.write(to: copy)
        return copy
    }

    /// A place for a copy. Also removes old ones: when a transfer ends, this extension is long gone.
    private static func newFile(name: String, type: String) throws -> URL {
        let files = FileManager.default
        let copies = files.temporaryDirectory.appendingPathComponent("Shared", isDirectory: true)
        for old in (try? files.contentsOfDirectory(at: copies, includingPropertiesForKeys: [.creationDateKey])) ?? [] {
            let created = (try? old.resourceValues(forKeys: [.creationDateKey]))?.creationDate ?? .distantPast
            if Date().timeIntervalSince(created) > keepCopiesFor { try? files.removeItem(at: old) }
        }
        let folder = copies.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try files.createDirectory(at: folder, withIntermediateDirectories: true)

        let file = folder.appendingPathComponent(name.replacingOccurrences(of: "/", with: "_"))
        guard file.pathExtension.isEmpty, let ending = UTType(type)?.preferredFilenameExtension else { return file }
        return file.appendingPathExtension(ending)
    }
}
