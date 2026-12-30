import AppKit

// Draws the app icon: swift icon.swift <folder>.iconset
let folder = URL(fileURLWithPath: CommandLine.arguments[1])
try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)

func draw(_ pixels: Int) -> Data {
    let bitmap = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: pixels, pixelsHigh: pixels, bitsPerSample: 8, samplesPerPixel: 4,
                                  hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
    NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: bitmap)
    let side = Double(pixels)
    let square = NSRect(x: 0, y: 0, width: side, height: side).insetBy(dx: side * 0.098, dy: side * 0.098)
    let shape = NSBezierPath(roundedRect: square, xRadius: side * 0.18, yRadius: side * 0.18)
    NSGradient(starting: NSColor(red: 0.10, green: 0.36, blue: 0.96, alpha: 1), ending: NSColor(red: 0.20, green: 0.80, blue: 0.86, alpha: 1))!.draw(in: shape, angle: 60)

    let style = NSImage.SymbolConfiguration(pointSize: side * 0.42, weight: .bold).applying(.init(paletteColors: [.white]))
    let arrows = NSImage(systemSymbolName: "arrow.up.arrow.down", accessibilityDescription: nil)!.withSymbolConfiguration(style)!
    arrows.draw(in: NSRect(x: (side - arrows.size.width) / 2, y: (side - arrows.size.height) / 2, width: arrows.size.width, height: arrows.size.height))
    return bitmap.representation(using: .png, properties: [:])!
}

for size in [16, 32, 128, 256, 512] {
    try draw(size).write(to: folder.appendingPathComponent("icon_\(size)x\(size).png"))
    try draw(size * 2).write(to: folder.appendingPathComponent("icon_\(size)x\(size)@2x.png"))
}
