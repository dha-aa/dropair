import AppKit
import QuickLookThumbnailing
import UniformTypeIdentifiers

/// One transfer, shown as a card.
final class Card: ObservableObject, Identifiable {
    enum Stage { case asking, choosing, waiting, moving, done, failed }

    let isIncoming: Bool
    let files: [Event.File]
    let sources: [URL] // the files being sent
    let isHotspot: Bool // from the phone whose hotspot this Mac uses
    var engineId: Int?
    var engine: Engine?
    private var started: Date?

    @Published var stage: Stage
    @Published var device = ""
    @Published var pin = ""
    @Published var phones: [Event.Phone] = []
    @Published var link: String?
    @Published var showsCode = false
    @Published var alwaysAccept = false
    @Published var bytes: Int64 = 0
    @Published var saved: [URL] = []
    @Published var message = ""
    @Published private(set) var picture: NSImage

    init(request: Event) {
        isIncoming = true
        files = request.files ?? []
        sources = []
        isHotspot = request.hotspot ?? false
        engineId = request.id
        stage = .asking
        picture = Card.icon(for: files)
        device = request.device ?? ""
        pin = request.pin ?? ""
    }

    init(sending urls: [URL]) {
        isIncoming = false
        sources = urls
        isHotspot = false
        files = urls.map { url in
            let size = (try? url.resourceValues(forKeys: [.fileSizeKey]))?.fileSize ?? 0
            return Event.File(name: url.lastPathComponent, size: Int64(size))
        }
        stage = .choosing
        picture = Card.icon(for: files)
        showPicture(of: urls[0])
    }

    private static func icon(for files: [Event.File]) -> NSImage {
        let type = files.first.flatMap { UTType(filenameExtension: ($0.name as NSString).pathExtension) }
        return NSWorkspace.shared.icon(for: type ?? .data)
    }

    /// Replaces the icon with what is in the file, if macOS can show that.
    func showPicture(of file: URL) {
        let request = QLThumbnailGenerator.Request(fileAt: file, size: CGSize(width: 48, height: 48), scale: 2, representationTypes: .thumbnail)
        QLThumbnailGenerator.shared.generateBestRepresentation(for: request) { [weak self] thumbnail, _ in
            guard let image = thumbnail?.nsImage else { return }
            DispatchQueue.main.async { self?.picture = image }
        }
    }

    var title: String { files.count == 1 ? files[0].name : "\(files.count) files" }

    var total: Int64 { files.reduce(0) { $0 + $1.size } }

    var bytesPerSecond: Double? {
        guard let started, bytes > 0 else { return nil }
        let seconds = Date().timeIntervalSince(started)
        return seconds > 0.5 ? Double(bytes) / seconds : nil
    }

    func moved(to bytes: Int64) {
        if started == nil { started = Date() }
        stage = .moving
        self.bytes = bytes
    }
}

/// Everything that is going on. The cards only call the methods here.
final class Transfers: ObservableObject {
    static let folder = FileManager.default.urls(for: .downloadsDirectory, in: .userDomainMask)[0]
    private static let retryAfter = 5.0
    private static let doneFor = 6.0

    @Published private(set) var cards: [Card] = []
    private(set) var isVisible = false
    private(set) var status = "Starting…"
    private var receiver: Engine?
    private let settings: UserDefaults

    init(settings: UserDefaults = .standard) {
        self.settings = settings
    }

    /// Phones that needn't ask, by name. Names can be faked, so this only counts on the phone's own hotspot.
    private(set) var trusted: [String] {
        get { settings.stringArray(forKey: "trustedPhones") ?? [] }
        set { settings.set(newValue, forKey: "trustedPhones") }
    }

    func distrust(_ device: String) {
        trusted.removeAll { $0 == device }
    }

    // MARK: receiving

    func setVisible(_ visible: Bool) {
        isVisible = visible
        if visible {
            startReceiver()
        } else {
            status = "Not visible to phones"
            receiver?.stop()
        }
    }

    private func startReceiver() {
        guard isVisible, receiver == nil else { return }
        do {
            receiver = try Engine(["receive", Transfers.folder.path], onEvent: { [weak self] in self?.received($0) }, onExit: { [weak self] in
                guard let self else { return }
                self.receiver = nil
                for card in self.cards where card.isIncoming && card.stage != .done && card.stage != .failed { self.close(card) }
                DispatchQueue.main.asyncAfter(deadline: .now() + (self.isVisible ? Transfers.retryAfter : 0)) { self.startReceiver() }
            })
        } catch {
            status = error.localizedDescription
        }
    }

    private func received(_ event: Event) {
        switch event.event {
        case "ready": status = "Visible as “\(event.name ?? "")”"
        case "stopped": status = event.message ?? "Phones can’t see this Mac"
        case "request":
            let card = Card(request: event)
            cards.append(card)
            if card.isHotspot && trusted.contains(card.device) { answer(card, accept: true) }
        default:
            guard let card = cards.first(where: { $0.isIncoming && $0.engineId == event.id && $0.stage != .failed }) else { return }
            switch event.event {
            case "over": close(card)
            case "progress": card.moved(to: event.bytes ?? 0)
            case "saved":
                card.saved.append(URL(fileURLWithPath: event.path ?? ""))
                if card.saved.count == 1 { card.showPicture(of: card.saved[0]) }
                if card.saved.count == card.files.count { finish(card) }
            case "failed":
                if card.stage == .asking { close(card) } else { fail(card, event.message) }
            default: break
            }
        }
    }

    func answer(_ card: Card, accept: Bool) {
        if accept && card.alwaysAccept && card.isHotspot { trusted = trusted.filter { $0 != card.device } + [card.device] }
        receiver?.tell(["do": "answer", "id": card.engineId ?? 0, "accept": accept])
        if accept { card.moved(to: 0) } else { close(card) }
    }

    // MARK: sending

    func send(_ urls: [URL]) {
        guard !urls.isEmpty else { return }
        let card = Card(sending: urls)
        cards.append(card)
        do {
            card.engine = try Engine(["send"] + urls.map(\.path), onEvent: { [weak self, weak card] event in
                if let self, let card { self.sending(card, event) }
            }, onExit: { [weak self, weak card] in
                guard let self, let card else { return }
                card.engine = nil
                if card.stage != .done && card.stage != .failed { self.fail(card, "DropAir stopped unexpectedly.") }
            })
        } catch {
            fail(card, error.localizedDescription)
        }
    }

    private func sending(_ card: Card, _ event: Event) {
        switch event.event {
        case "searching": card.link = event.link
        case "phones": card.phones = event.phones ?? []
        case "connecting":
            card.device = event.device ?? ""
            card.stage = .waiting
        case "asked": card.pin = event.pin ?? ""
        case "progress": card.moved(to: event.bytes ?? 0)
        case "sent":
            if event.confirmed != true { card.message = "\(card.device) didn’t confirm it. Check there." }
            finish(card)
        case "failed": fail(card, event.message)
        default: break
        }
    }

    func choose(_ phone: Event.Phone, for card: Card) {
        card.engine?.tell(["do": "choose", "phone": phone.id])
    }

    func retry(_ card: Card) {
        close(card)
        send(card.sources)
    }

    // MARK: ending

    private func finish(_ card: Card) {
        card.stage = .done
        DispatchQueue.main.asyncAfter(deadline: .now() + Transfers.doneFor) { [weak self] in self?.close(card) }
    }

    private func fail(_ card: Card, _ message: String?) {
        let text = message ?? "Something went wrong."
        card.message = text.prefix(1).uppercased() + text.dropFirst()
        card.stage = .failed
    }

    /// The card's close button, at any stage.
    func dismiss(_ card: Card) {
        switch card.stage {
        case .asking: return answer(card, accept: false)
        case .moving where card.isIncoming: receiver?.tell(["do": "cancel", "id": card.engineId ?? 0])
        case .choosing, .waiting, .moving: card.engine?.tell(["do": "cancel"])
        case .done, .failed: break
        }
        close(card)
    }

    private func close(_ card: Card) {
        cards.removeAll { $0 === card }
    }

    func stopEverything() {
        isVisible = false
        receiver?.stop()
        for card in cards { card.engine?.stop() }
    }
}
