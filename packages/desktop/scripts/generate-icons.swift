import AppKit
import CoreGraphics

let desktopRoot = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
let assets = desktopRoot.appendingPathComponent("assets")
let webPublic = desktopRoot.deletingLastPathComponent().appendingPathComponent("web/public")
let sourceURL = assets.appendingPathComponent("kulo-icon-source.png")
guard let source = NSImage(contentsOf: sourceURL) else {
    fatalError("Cannot load Kulo icon source: \(sourceURL.path)")
}

func render(size: Int, scale: Int = 1, to file: URL, draw: (CGContext) -> Void) throws {
    guard let bitmap = NSBitmapImageRep(
        bitmapDataPlanes: nil, pixelsWide: size, pixelsHigh: size,
        bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true,
        isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0
    ), let context = NSGraphicsContext(bitmapImageRep: bitmap) else {
        fatalError("Cannot create icon bitmap")
    }
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = context
    context.imageInterpolation = .high
    context.cgContext.clear(CGRect(x: 0, y: 0, width: size, height: size))
    draw(context.cgContext)
    NSGraphicsContext.restoreGraphicsState()
    bitmap.size = NSSize(width: size / scale, height: size / scale)
    guard let png = bitmap.representation(using: .png, properties: [:]) else {
        fatalError("Cannot encode icon PNG")
    }
    try png.write(to: file, options: .atomic)
}

enum Ink { case black, white, amber }

// Coordinates follow the 1254 px app artwork, measured from its upper left.
// Keep the open shoulders and the paw overlapping the right lens at every scale.
func drawCat(_ cg: CGContext, ink: Ink, width: CGFloat, appIcon: Bool = false) {
    let gold = CGColor(srgbRed: 1, green: appIcon ? 0.66 : 0.585, blue: 0.02, alpha: 1)
    let line = ink == .amber ? gold : (ink == .black ? NSColor.black : NSColor.white).cgColor
    func move(_ x: CGFloat, _ y: CGFloat) { cg.move(to: CGPoint(x: x, y: y)) }
    func to(_ x: CGFloat, _ y: CGFloat) { cg.addLine(to: CGPoint(x: x, y: y)) }
    func curve(_ x1: CGFloat, _ y1: CGFloat, _ x2: CGFloat, _ y2: CGFloat, _ x: CGFloat, _ y: CGFloat) {
        cg.addCurve(to: CGPoint(x: x, y: y), control1: CGPoint(x: x1, y: y1), control2: CGPoint(x: x2, y: y2))
    }
    cg.setLineCap(.round)
    cg.setLineJoin(.round)
    cg.setLineWidth(width)
    cg.setStrokeColor(line)
    // Higher left ear, arched brow and low right ear.
    move(178, 483)
    curve(198, 243, 270, 72, 373, 69)
    curve(443, 66, 544, 159, 605, 256)
    move(486, 273)
    curve(584, 248, 707, 250, 814, 280)
    curve(929, 208, 1077, 157, 1136, 196)
    curve(1220, 248, 1222, 514, 1160, 684)
    // Cheek and left shoulder.
    move(133, 615)
    curve(100, 733, 156, 836, 249, 902)
    if appIcon {
        curve(122, 997, 41, 1104, -10, 1241)
    } else {
        curve(158, 971, 81, 1052, 40, 1128)
    }
    cg.strokePath()

    // One continuous frame, including the tapered bridge and the cut-in for the paw.
    move(96, 520)
    curve(102, 437, 360, 461, 507, 551)
    curve(573, 589, 598, 566, 665, 549)
    curve(792, 508, 1037, 531, 1076, 575)
    curve(1086, 587, 1084, 605, 1075, 625)
    curve(987, 603, 903, 675, 923, 770)
    curve(802, 850, 645, 841, 583, 662)
    curve(568, 620, 541, 627, 520, 668)
    curve(419, 857, 155, 807, 100, 553)
    curve(97, 540, 96, 529, 96, 520)
    cg.closePath()
    if ink == .amber {
        cg.setFillColor(CGColor(srgbRed: 1, green: 0.275, blue: 0.015, alpha: 1))
        cg.fillPath()
        cg.saveGState()
        move(136, 563)
        curve(134, 480, 243, 495, 306, 506)
        curve(426, 526, 533, 568, 498, 657)
        curve(432, 835, 153, 779, 136, 563)
        move(610, 666)
        curve(580, 522, 903, 542, 988, 579)
        curve(1007, 587, 1023, 598, 1020, 616)
        curve(963, 623, 910, 675, 915, 750)
        curve(805, 834, 633, 811, 610, 666)
        cg.clip()
        let colors = [CGColor(srgbRed: 0.95, green: 0.38, blue: 0.17, alpha: 1),
                      CGColor(srgbRed: 1, green: 0.69, blue: 0.17, alpha: 1)]
        let gradient = CGGradient(colorsSpace: CGColorSpace(name: CGColorSpace.sRGB), colors: colors as CFArray, locations: nil)!
        cg.drawLinearGradient(gradient, start: CGPoint(x: 565, y: 482), end: CGPoint(x: 538, y: 805),
                              options: [.drawsBeforeStartLocation, .drawsAfterEndLocation])
        cg.setStrokeColor(CGColor(srgbRed: 1, green: 0.96, blue: 0.83, alpha: 1))
        cg.setLineWidth(max(31, width * 0.65))
        move(185, 586)
        curve(209, 557, 247, 538, 283, 536)
        move(867, 647)
        curve(896, 617, 933, 598, 962, 602)
        cg.strokePath()
        cg.restoreGState()
    } else {
        cg.setFillColor(line)
        cg.fillPath()
    }

    // The paw passes in front of the right lens.
    move(1048, 1170)
    curve(979, 978, 979, 873, 958, 832)
    curve(877, 730, 952, 604, 1064, 622)
    curve(1153, 635, 1208, 759, 1253, 908)
    cg.strokePath()
    cg.setLineWidth(width * 0.8)
    if appIcon { cg.setStrokeColor(NSColor.white.cgColor) }
    move(38, 778)
    curve(65, 757, 93, 744, 124, 738)
    move(55, 846)
    curve(81, 821, 110, 804, 144, 793)
    move(508, 775)
    to(547, 738)
    to(582, 776)
    if width < 40 {
        move(1029, 672)
        to(1050, 698)
        move(1062, 656)
        to(1083, 681)
    }
    cg.strokePath()
}

func renderApp(size: Int, inset: CGFloat = 0.09375, radius: CGFloat = 0.22, to file: URL) throws {
    try render(size: size, to: file) { cg in
        let canvas = NSRect(x: 0, y: 0, width: size, height: size)
        let frame = canvas.insetBy(dx: CGFloat(size) * inset, dy: CGFloat(size) * inset)
        if radius > 0 {
            NSBezierPath(roundedRect: frame, xRadius: frame.width * radius, yRadius: frame.height * radius).addClip()
        }
        source.draw(in: frame, from: .zero, operation: .sourceOver, fraction: 1)
        // Reinforce subpixel details only on small desktop app frames.
        if inset > 0 && size < 64 {
            let unit = frame.width / 1254
            cg.translateBy(x: frame.minX, y: frame.maxY)
            cg.scaleBy(x: unit, y: -unit)
            drawCat(cg, ink: .amber, width: 0.78 / unit, appIcon: true)
        }
    }
}

func renderTray(size: Int, scale: Int = 1, ink: Ink, badge: Bool = false, to file: URL) throws {
    try render(size: size, scale: scale, to: file) { cg in
        let pixels = CGFloat(size)
        let inset = max(CGFloat(scale), pixels * 0.04)
        let unit = (pixels - 2 * inset) / 1280
        cg.translateBy(x: inset, y: pixels - inset)
        cg.scaleBy(x: unit, y: -unit)
        cg.translateBy(x: 0, y: 16)
        drawCat(cg, ink: ink, width: max(20, (scale == 2 ? 1.48 : 1.0) / unit))
        if badge {
            let dot = CGRect(x: 978, y: -46, width: 338, height: 338)
            let gap = max(44, 0.8 / unit)
            cg.saveGState()
            cg.setBlendMode(.clear)
            cg.fillEllipse(in: dot.insetBy(dx: -gap, dy: -gap))
            cg.restoreGState()
            cg.setFillColor(CGColor(srgbRed: 1, green: 0.235, blue: 0.19, alpha: 1))
            cg.fillEllipse(in: dot)
        }
    }
}

let manager = FileManager.default
try manager.createDirectory(at: webPublic, withIntermediateDirectories: true)
try renderApp(size: 512, inset: 0, radius: 0.14, to: webPublic.appendingPathComponent("kulo-icon.png"))
try renderApp(size: 32, inset: 0, radius: 0.14, to: webPublic.appendingPathComponent("favicon-32.png"))
try renderApp(size: 180, inset: 0, radius: 0, to: webPublic.appendingPathComponent("apple-touch-icon.png"))
try renderApp(size: 1024, to: assets.appendingPathComponent("kulo-icon.png"))
try renderApp(size: 512, to: assets.appendingPathComponent("kulo-icon-512.png"))

let themed: [(String, Ink, Bool)] = [
    ("kulo-tray-light", .amber, false), ("kulo-tray-dark", .white, false),
    ("kulo-tray-badge-light", .amber, true), ("kulo-tray-badge-dark", .white, true),
]
let mac: [(String, Ink, Bool)] = [("kulo-trayTemplate", .black, false), ("kulo-tray-badge-black", .black, true)]
for (name, ink, badge) in themed + mac {
    for scale in [1, 2] {
        let suffix = scale == 2 ? "@2x" : ""
        try renderTray(size: 22 * scale, scale: scale, ink: ink, badge: badge,
                       to: assets.appendingPathComponent("\(name)\(suffix).png"))
    }
}
if let path = CommandLine.arguments.dropFirst().first {
    let frames = URL(fileURLWithPath: path)
    for value in CommandLine.arguments.dropFirst(2) {
        guard let size = Int(value), (16...256).contains(size) else { fatalError("Invalid ICO frame size") }
        try renderApp(size: size, to: frames.appendingPathComponent("kulo-\(size).png"))
        for (name, ink, badge) in themed {
            try renderTray(size: size, ink: ink, badge: badge, to: frames.appendingPathComponent("\(name)-\(size).png"))
        }
    }
}
let temporary = manager.temporaryDirectory.appendingPathComponent("kulo-icons-\(UUID().uuidString)")
let iconset = temporary.appendingPathComponent("kulo.iconset")
try manager.createDirectory(at: iconset, withIntermediateDirectories: true)
defer { try? manager.removeItem(at: temporary) }
for points in [16, 32, 128, 256, 512] {
    for scale in [1, 2] {
        let suffix = scale == 2 ? "@2x" : ""
        try renderApp(size: points * scale, to: iconset.appendingPathComponent("icon_\(points)x\(points)\(suffix).png"))
    }
}
let iconutil = Process()
iconutil.executableURL = URL(fileURLWithPath: "/usr/bin/iconutil")
iconutil.arguments = ["--convert", "icns", "--output", assets.appendingPathComponent("kulo.icns").path, iconset.path]
try iconutil.run()
iconutil.waitUntilExit()
guard iconutil.terminationStatus == 0 else { fatalError("iconutil failed") }
print("Generated Kulo desktop and web icons.")
