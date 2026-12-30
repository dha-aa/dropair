import Foundation

/// One line from quickshare/app.js. Which fields are set depends on `event`.
struct Event: Decodable {
    struct File: Decodable { let name: String; let size: Int64 }
    struct Phone: Decodable, Identifiable { let id: String; let name: String }

    let event: String
    var id: Int?
    var name: String?
    var device: String?
    var pin: String?
    var hotspot: Bool?
    var files: [File]?
    var phones: [Phone]?
    var link: String?
    var bytes: Int64?
    var total: Int64?
    var path: String?
    var message: String?
    var confirmed: Bool?
}

/// Runs quickshare/app.js, which does the transfers. It stops by itself when this app is gone.
final class Engine {
    private static var running: [Engine] = [] // kept until they exit, so that a cancelled one can still tell the phone
    private let process = Process()
    private let input = Pipe()
    private var rest = Data()

    /// Both are called on the main queue; `onExit` comes last.
    init(_ arguments: [String], onEvent: @escaping (Event) -> Void, onExit: @escaping () -> Void) throws {
        guard let node = Engine.node else { throw CocoaError(.fileNoSuchFile, userInfo: [NSLocalizedDescriptionKey: "Node.js is not installed. Get it from nodejs.org, then open DropAir again."]) }
        guard let script = Bundle.main.url(forResource: "app", withExtension: "js", subdirectory: "engine/quickshare") else { throw CocoaError(.fileNoSuchFile) }

        let output = Pipe()
        process.executableURL = URL(fileURLWithPath: node)
        process.arguments = [script.path] + arguments
        process.standardInput = input
        process.standardOutput = output
        process.standardError = Engine.log
        output.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            if data.isEmpty { // closed: everything it had to say has been read
                handle.readabilityHandler = nil
                return DispatchQueue.main.async {
                    Engine.running.removeAll { $0 === self }
                    onExit()
                }
            }
            DispatchQueue.main.async { self?.read(data, onEvent) }
        }
        signal(SIGPIPE, SIG_IGN) // telling something to an engine that just stopped
        try process.run()
        Engine.running.append(self)
    }

    func tell(_ message: [String: Any]) {
        guard var data = try? JSONSerialization.data(withJSONObject: message) else { return }
        data.append(UInt8(ascii: "\n"))
        try? input.fileHandleForWriting.write(contentsOf: data)
    }

    func stop() {
        process.terminate()
    }

    private func read(_ data: Data, _ onEvent: (Event) -> Void) {
        rest.append(data)
        while let end = rest.firstIndex(of: UInt8(ascii: "\n")) {
            if let event = try? JSONDecoder().decode(Event.self, from: rest[rest.startIndex..<end]) { onEvent(event) }
            rest.removeSubrange(rest.startIndex...end)
        }
    }

    /// Crashes of the engine end up here. Started afresh with the app.
    private static let log: FileHandle = {
        let file = FileManager.default.urls(for: .libraryDirectory, in: .userDomainMask)[0].appendingPathComponent("Logs/DropAir.log")
        FileManager.default.createFile(atPath: file.path, contents: nil)
        return (try? FileHandle(forWritingTo: file)) ?? .nullDevice
    }()

    /// Apps don't get the PATH of the terminal, so look where Node.js usually is.
    private static let node: String? = {
        let versions = NSHomeDirectory() + "/.nvm/versions/node"
        let nvm = ((try? FileManager.default.contentsOfDirectory(atPath: versions)) ?? [])
            .sorted { $0.compare($1, options: .numeric) == .orderedDescending }
            .map { "\(versions)/\($0)/bin/node" }
        let builtWith = Bundle.main.object(forInfoDictionaryKey: "NodePath") as? String
        return ([builtWith, "/opt/homebrew/bin/node", "/usr/local/bin/node"].compactMap { $0 } + nvm)
            .first(where: FileManager.default.isExecutableFile(atPath:))
    }()
}
