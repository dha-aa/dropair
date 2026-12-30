import AppKit
import Combine
import CoreImage.CIFilterBuiltins
import SwiftUI

// No @State in these views: it is a macro that only comes with Xcode, and this has to
// build with just the Command Line Tools.

/// The cards float below the menu bar and never take the keyboard, so nothing typed can answer them.
final class CardPanel: NSPanel {
    private var updates: AnyCancellable?

    init(transfers: Transfers) {
        super.init(contentRect: .zero, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: true)
        isOpaque = false
        backgroundColor = .clear
        hasShadow = false
        level = .statusBar
        hidesOnDeactivate = false
        collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary]
        contentView = ClickableView(rootView: CardList(transfers: transfers) { [weak self] size in
            DispatchQueue.main.async { self?.fit(size) }
        })

        // SwiftUI reports sizes only while the window is on screen, so showing it can't depend on that.
        updates = transfers.$cards.receive(on: DispatchQueue.main).sink { [weak self] cards in
            guard let self, let view = self.contentView else { return }
            if cards.isEmpty { self.orderOut(nil) } else { self.fit(view.fittingSize) }
        }
    }

    override var canBecomeKey: Bool { false }

    private func fit(_ size: CGSize) {
        guard size.height > CardList.margin * 2, let screen = NSScreen.screens.first else { return }
        let area = screen.visibleFrame
        setFrame(NSRect(x: area.maxX - size.width, y: area.maxY - size.height, width: size.width, height: size.height), display: true)
        orderFrontRegardless()
    }
}

/// Buttons work with the first click, although another app is active.
private final class ClickableView<Content: View>: NSHostingView<Content> {
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
}

struct CardList: View {
    static let margin = 14.0 // room for the shadows
    private static let maxCards = 5

    @ObservedObject var transfers: Transfers
    let onResize: (CGSize) -> Void

    var body: some View {
        VStack(spacing: 10) {
            ForEach(transfers.cards.suffix(CardList.maxCards)) { CardView(card: $0, transfers: transfers) }
        }
        .padding(CardList.margin)
        .fixedSize()
        .background(GeometryReader { Color.clear.preference(key: SizeKey.self, value: $0.size) })
        .onPreferenceChange(SizeKey.self, perform: onResize)
    }

    private struct SizeKey: PreferenceKey {
        static let defaultValue = CGSize.zero
        static func reduce(value: inout CGSize, nextValue: () -> CGSize) { value = nextValue() }
    }
}

struct CardView: View {
    /// The first is only in newer versions of macOS.
    private static let phoneSymbol = ["smartphone", "iphone"].first { NSImage(systemSymbolName: $0, accessibilityDescription: nil) != nil } ?? "iphone"

    @ObservedObject var card: Card
    let transfers: Transfers

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            header
            details
        }
        .padding(14)
        .frame(width: 340, alignment: .leading)
        .modifier(Glass())
    }

    private var header: some View {
        HStack(alignment: .top, spacing: 12) {
            Image(nsImage: card.picture)
                .resizable()
                .aspectRatio(contentMode: .fill)
                .frame(width: 44, height: 44)
                .clipShape(RoundedRectangle(cornerRadius: 6))
            VStack(alignment: .leading, spacing: 2) {
                Text(heading).font(.headline).lineLimit(2)
                Text(subheading).font(.subheadline).foregroundStyle(Color.primary.opacity(0.7)).lineLimit(2).truncationMode(.middle)
            }
            Spacer(minLength: 0)
            Button { transfers.dismiss(card) } label: { Image(systemName: "xmark").font(.caption.bold()).padding(4) }
                .buttonStyle(.plain)
                .foregroundStyle(Color.primary.opacity(0.7))
                .accessibilityLabel(card.stage == .done || card.stage == .failed ? "Close" : "Cancel")
        }
    }

    private var heading: String {
        switch card.stage {
        case .asking: return "\(card.device) wants to send"
        case .choosing: return "Send to a phone"
        case .waiting: return "Accept on \(card.device)"
        case .moving: return card.isIncoming ? "Receiving from \(card.device)" : "Sending to \(card.device)"
        case .done: return card.isIncoming ? "Saved in Downloads" : "Sent to \(card.device)"
        case .failed: return card.isIncoming ? "Not received" : "Not sent"
        }
    }

    private var subheading: String {
        "\(card.title) · \(size(card.total))"
    }

    @ViewBuilder private var details: some View {
        switch card.stage {
        case .asking:
            HStack {
                Text("PIN \(card.pin)").font(.callout.monospacedDigit()).foregroundStyle(Color.primary.opacity(0.7))
                    .help("The phone shows the same PIN")
                Spacer()
                Button("Decline") { transfers.answer(card, accept: false) }.buttonStyle(ActionStyle())
                Button("Accept") { transfers.answer(card, accept: true) }.buttonStyle(ActionStyle(isMain: true))
            }
            if card.isHotspot {
                Button { card.alwaysAccept.toggle() } label: {
                    Label("Always accept from this phone on its hotspot", systemImage: card.alwaysAccept ? "checkmark.square.fill" : "square")
                        .font(.callout)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityAddTraits(card.alwaysAccept ? .isSelected : [])
            }
        case .choosing: chooser
        case .waiting:
            HStack(spacing: 8) {
                ProgressView().controlSize(.small)
                Text(card.pin.isEmpty ? "Connecting…" : "PIN \(card.pin)").font(.callout.monospacedDigit()).foregroundStyle(Color.primary.opacity(0.7))
            }
        case .moving:
            VStack(alignment: .leading, spacing: 6) {
                ProgressBar(fraction: card.total > 0 ? min(1, Double(card.bytes) / Double(card.total)) : 1)
                Text(progress).font(.caption.monospacedDigit()).foregroundStyle(Color.primary.opacity(0.7))
            }
        case .done:
            if !card.message.isEmpty { note(card.message) }
            if card.isIncoming {
                HStack {
                    Spacer()
                    Button("Show in Finder") {
                        NSWorkspace.shared.activateFileViewerSelecting(card.saved)
                        transfers.dismiss(card)
                    }.buttonStyle(ActionStyle())
                    if card.saved.count == 1 {
                        Button("Open") {
                            NSWorkspace.shared.open(card.saved[0])
                            transfers.dismiss(card)
                        }.buttonStyle(ActionStyle(isMain: true))
                    }
                }
            }
        case .failed:
            note(card.message)
            if !card.isIncoming {
                HStack {
                    Spacer()
                    Button("Try Again") { transfers.retry(card) }.buttonStyle(ActionStyle(isMain: true))
                }
            }
        }
    }

    @ViewBuilder private var chooser: some View {
        if card.phones.isEmpty {
            HStack(spacing: 8) {
                ProgressView().controlSize(.small)
                Text("On the phone, open Quick Share and tap Receive.").font(.callout).foregroundStyle(Color.primary.opacity(0.7))
            }
            if card.showsCode, let link = card.link, let code = qrCode(link) {
                Image(nsImage: code).interpolation(.none).resizable().frame(width: 150, height: 150)
                    .padding(10).background(.white, in: RoundedRectangle(cornerRadius: 12))
                    .frame(maxWidth: .infinity)
                    .accessibilityLabel("QR code to scan with the phone’s camera")
            } else {
                Button("Phone not showing up? Use a QR code") { card.showsCode = true }.buttonStyle(.link).font(.callout)
            }
        } else {
            HStack(alignment: .top, spacing: 8) {
                ForEach(card.phones.prefix(4)) { phone in
                    Button { transfers.choose(phone, for: card) } label: {
                        VStack(spacing: 6) {
                            Image(systemName: CardView.phoneSymbol).font(.system(size: 24)).foregroundStyle(.white)
                                .frame(width: 54, height: 54).background(Color.accentColor.gradient, in: Circle())
                            Text(phone.name).font(.caption).lineLimit(2).multilineTextAlignment(.center)
                        }
                        .frame(width: 72)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                }
            }
            .frame(maxWidth: .infinity)
        }
    }

    private func note(_ text: String) -> some View {
        Text(text).font(.callout).foregroundStyle(Color.primary.opacity(0.7)).fixedSize(horizontal: false, vertical: true)
    }

    private var progress: String {
        let speed = card.bytesPerSecond.map { " · \(size(Int64($0)))/s" } ?? ""
        return "\(size(card.bytes)) of \(size(card.total))\(speed)"
    }

    private func size(_ bytes: Int64) -> String {
        ByteCountFormatter.string(fromByteCount: bytes, countStyle: .file)
    }

    private func qrCode(_ text: String) -> NSImage? {
        let filter = CIFilter.qrCodeGenerator()
        filter.message = Data(text.utf8)
        guard let output = filter.outputImage, let image = CIContext().createCGImage(output, from: output.extent) else { return nil }
        return NSImage(cgImage: image, size: output.extent.size)
    }
}

/// Liquid Glass where macOS has it.
private struct Glass: ViewModifier {
    private let shape = RoundedRectangle(cornerRadius: 24, style: .continuous)

    func body(content: Content) -> some View {
        if #available(macOS 26.0, *) {
            content.glassEffect(.regular, in: shape)
        } else {
            content.background(.regularMaterial, in: shape).shadow(color: .black.opacity(0.25), radius: 8, y: 3)
        }
    }
}

// The cards' window is never the active one, and macOS draws its own buttons and progress
// bars grey there, as if they were switched off. So these are drawn here.

private struct ActionStyle: ButtonStyle {
    var isMain = false

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.body.weight(.medium))
            .foregroundStyle(isMain ? Color.white : Color.primary)
            .padding(.horizontal, 14)
            .padding(.vertical, 6)
            .background(isMain ? Color.accentColor : Color.primary.opacity(0.12), in: Capsule())
            .opacity(configuration.isPressed ? 0.7 : 1)
            .contentShape(Capsule())
    }
}

private struct ProgressBar: View {
    let fraction: Double

    var body: some View {
        GeometryReader { area in
            Capsule().fill(Color.primary.opacity(0.15))
            Capsule().fill(Color.accentColor).frame(width: max(area.size.height, area.size.width * fraction))
        }
        .frame(height: 6)
        .accessibilityElement()
        .accessibilityLabel("Progress")
        .accessibilityValue("\(Int(fraction * 100)) percent")
    }
}
